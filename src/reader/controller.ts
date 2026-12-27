import type {
  ReaderControllerApi,
  ReaderControllerDependencies,
  MainWindow,
  ReaderSelectionActionDefinition,
  ReaderSelectionContext,
} from '../core/contracts';
import type { EcosystemCommands } from '../core/ecosystem-commands';
import type {
  ReaderOverlayOwnerDefinition,
  ReaderSidebarSectionDefinition,
} from '../core/ecosystem-reader';
import type { ReaderJumpLocation } from '../core/navigation';
import { CleanupFailure, CleanupScope } from '../core/cleanup';
import { reportDiagnosticError } from '../core/logging';
import { DEFAULT_BINDING_SNAPSHOT } from '../input/bindings';
import { bindingsFromPreferences } from '../input/binding-preferences';
import { ReaderSelectionActionRegistry } from '../modules/reader-selection/registry';
import { isDeadObject } from '../platform/cross-compartment';
import {
  ReaderJumpHostAdapter,
  readerByTabID,
  readerInstanceID,
  readerInventory,
  readerIsClosed,
  readerOwnerWindow,
  readerPrimaryWindow,
  readerSelectedTabID,
  readerWindow,
  registerReaderEvent,
  unregisterReaderEvent,
  type ReaderEventListener,
} from '../toolkit';
import { ReaderOverlayBroker } from './overlay-broker';
import { ReaderSidebarSections } from './sidebar-sections';
import { ReaderSession } from './session';
import type { ReaderRuntime } from './types';
import {
  isTutorReader,
  type ReaderEventRuntime,
  type ReaderTimer,
  type TutorSave,
} from '../toolkit/reader';

interface PendingInjection {
  readonly reader: ReaderRuntime;
  timer: ReaderTimer | undefined;
}

export class ReaderController implements ReaderControllerApi {
  readonly #dependencies: ReaderControllerDependencies;
  readonly #jumpHost = new ReaderJumpHostAdapter();
  // An instance ID names one slot, not an object lifetime. Only its exact owner can use it.
  readonly #readers = new Map<string, PendingInjection | ReaderSession>();
  readonly #tutorReaders = new WeakSet<ReaderRuntime>();
  readonly #tutors = new Map<ReaderRuntime, { session?: ReaderSession }>();
  #registration: {
    readonly id: string;
    readonly scope: CleanupScope;
    readonly failed: WeakSet<ReaderRuntime>;
    ready: boolean;
  } | null = null;
  readonly #selectionActions = new ReaderSelectionActionRegistry();
  #overlays: ReaderOverlayBroker;
  #sidebarSections: ReaderSidebarSections;
  readonly #commands?: EcosystemCommands;
  #selectionOwner: ReaderSession | null = null;

  constructor(dependencies: ReaderControllerDependencies, commands?: EcosystemCommands) {
    this.#dependencies = dependencies;
    this.#commands = commands;
    this.#overlays = new ReaderOverlayBroker(dependencies.logger);
    this.#sidebarSections = new ReaderSidebarSections(dependencies.logger);
  }

  start(pluginId: string): void {
    if (this.#registration?.id === pluginId) return;
    this.shutdown();
    if (this.#registration) return; // An unregister hook already started a successor.
    const scope = new CleanupScope();
    const registration = {
      id: pluginId,
      scope,
      ready: false,
      failed: new WeakSet<ReaderRuntime>(),
    };
    this.#registration = registration;
    const listen = (
      name: Parameters<typeof registerReaderEvent>[0],
      handle: ReaderEventListener,
    ): void => {
      if (scope.disposed) return;
      const listener: ReaderEventListener = (event) => {
        if (registration.ready && !scope.disposed) handle(event);
      };
      try {
        registerReaderEvent(name, listener, pluginId);
      } finally {
        // Register may publish before throwing or finish after shutdown. Retire this exact pair.
        scope.add(() => unregisterReaderEvent(name, listener));
      }
    };
    try {
      listen('renderToolbar', ({ reader }) => {
        if (reader) this.#ensure(reader);
      });
      listen('renderTextSelectionPopup', (event) => this.#onSelectionPopup(event));
      if (scope.disposed) return;
      registration.ready = true;
      this.#dependencies.logger.debug('reader listeners registered');
      this.#dependencies.logger.diagnostic('reader listeners registered');
    } catch (error) {
      if (this.#registration === registration) this.shutdown();
      const message = `reader listener registration failed: ${String(error)}`;
      this.#dependencies.logger.debug(message);
      this.#dependencies.logger.diagnostic(message);
    }
  }

  /** Attaches only a live native Tutor Reader and its own isolated save capability. */
  attachTutor(reader: ReaderRuntime, save: TutorSave): () => void {
    if (typeof save !== 'function' || !isTutorReader(reader, save))
      throw new Error('Isolated Tutor Reader required');
    if (this.#tutors.has(reader)) throw new Error('Tutor Reader already attached');
    this.#tutorReaders.add(reader);
    const pdfWindow = readerPrimaryWindow(reader);
    const uiWindow = readerWindow(reader);
    if (!pdfWindow || !uiWindow || isDeadObject(uiWindow) || !uiWindow.document?.documentElement)
      throw new Error('Tutor Reader is not ready');
    const attachment: { session?: ReaderSession } = {};
    this.#tutors.set(reader, attachment);
    const release = (): void => {
      if (this.#tutors.get(reader) === attachment) this.#tutors.delete(reader);
    };
    try {
      const session = (attachment.session = new ReaderSession({
        host: this.#dependencies,
        reader,
        firstPdfWindow: pdfWindow,
        bindings: () => DEFAULT_BINDING_SNAPSHOT,
        release,
        jumpHost: this.#jumpHost,
        tutor: { save },
      }));
      if (this.#tutors.get(reader) !== attachment)
        throw new Error('Tutor Reader retired during attachment');
      session.start();
      if (this.#tutors.get(reader) !== attachment)
        throw new Error('Tutor Reader retired during startup');
      return () => session.dispose();
    } catch (error) {
      release();
      try {
        attachment.session?.dispose();
      } catch (cleanupError) {
        reportDiagnosticError(
          this.#dependencies.logger,
          'Tutor Reader cleanup failed',
          cleanupError,
        );
      }
      throw error;
    }
  }

  shutdown(): void {
    const registration = this.#registration;
    this.#registration = null;
    this.#selectionOwner = null;
    this.#selectionActions.clear();
    const readers = [...this.#readers.values()];
    this.#readers.clear();
    const tutors = [...this.#tutors.values()];
    this.#tutors.clear();
    const failure = new CleanupFailure();
    const { logger } = this.#dependencies;
    const overlays = this.#overlays;
    const sidebarSections = this.#sidebarSections;
    // A section disposer may start a successor while old native views are retiring.
    this.#overlays = new ReaderOverlayBroker(logger);
    this.#sidebarSections = new ReaderSidebarSections(logger);
    registration?.scope.dispose();
    failure.run(() => overlays.clear());
    failure.run(() => sidebarSections.clear());
    for (const entry of readers) {
      if (entry instanceof ReaderSession) failure.run(() => entry.dispose());
      else clearTimeout(entry.timer);
    }
    for (const { session } of tutors) failure.run(() => session?.dispose());
    failure.rethrow();
  }

  rescan(_window: MainWindow): void {
    const owner = this.#registration;
    let stage = 'inventory';
    try {
      const readers = readerInventory();
      if (this.#registration !== owner) return;
      stage = 'reconcile';
      this.#reconcileReaders(readers);
      stage = 'ensure';
      for (const reader of readers) {
        if (this.#registration !== owner) return;
        this.#ensure(reader);
      }
    } catch (error) {
      throw new Error(
        `Reader rescan stage=${stage} readers=[${[...this.#readers.keys()].join(',')}]`,
        { cause: error },
      );
    }
  }

  deactivateInactive(window: MainWindow, activeTabID: string | null): void {
    const activeReader = activeTabID ? readerByTabID(activeTabID) : null;
    if (activeReader && readerOwnerWindow(activeReader) === window) this.#ensure(activeReader);
    for (const session of this.#readers.values()) {
      if (!(session instanceof ReaderSession) || session.ownerWindow !== window) continue;
      if (activeReader && session.reader === activeReader) {
        session.activateInteraction();
        continue;
      }
      session.deactivateInteraction();
    }
  }

  forwardKey(event: KeyboardEvent, window: MainWindow): void {
    const tabID = readerSelectedTabID(window);
    if (!tabID) return;
    const reader = readerByTabID(tabID);
    if (!reader || readerOwnerWindow(reader) !== window) return;
    const session = this.#ensure(reader);
    if (!session || session.nativeEditableFocused()) return;
    session.focusAndHandle(event);
  }

  captureJumpLocation(tabID: string, itemID?: number): ReaderJumpLocation | null {
    return this.#jumpHost.captureJumpLocation(tabID, itemID);
  }

  restoreJumpLocation(
    window: MainWindow,
    location: ReaderJumpLocation,
    isCurrent: () => boolean,
  ): Promise<string | null> {
    return this.#jumpHost.restoreJumpLocation(window, location, isCurrent, (reader) =>
      this.#ensure(reader),
    );
  }

  async pinJumpLocation(
    window: MainWindow,
    location: ReaderJumpLocation,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!isCurrent() || isDeadObject(window) || window.closed) return false;
    const document = window.document;
    const tabID = readerSelectedTabID(window);
    if (!tabID) return false;
    const reader = readerByTabID(tabID);
    if (!reader || isDeadObject(reader) || readerOwnerWindow(reader) !== window) return false;
    const current = () =>
      isCurrent() &&
      !isDeadObject(window) &&
      !window.closed &&
      window.document === document &&
      readerSelectedTabID(window) === tabID &&
      readerByTabID(tabID) === reader;
    try {
      return (await this.#ensure(reader)?.pinJumpLocation(location, current)) ?? false;
    } catch (error) {
      if (current())
        reportDiagnosticError(this.#dependencies.logger, 'Reader comparison pin failed', error);
      return false;
    }
  }

  getSelection(): ReaderSelectionContext | null {
    return this.#selectionOwner?.selectionContext() ?? null;
  }

  registerSelectionAction(action: ReaderSelectionActionDefinition): () => void {
    return this.#selectionActions.register(action);
  }

  registerSidebarSection(definition: ReaderSidebarSectionDefinition): () => void {
    return this.#sidebarSections.register(definition);
  }

  registerOverlayOwner(definition: ReaderOverlayOwnerDefinition): () => void {
    return this.#overlays.register(definition);
  }

  #onSelectionPopup(event: ReaderEventRuntime): void {
    const params = event.params;
    const reader = event.reader;
    const instanceID = reader ? readerInstanceID(reader) : undefined;
    if (!params?.annotation || !reader || !instanceID) return;
    const session = this.#readers.get(instanceID);
    if (!(session instanceof ReaderSession) || session.reader !== reader) return;
    if (params.onAddAnnotation) session.acceptSelectionParams(params);
  }

  #ensure(reader: ReaderRuntime): ReaderSession | undefined {
    const owner = this.#registration;
    if (!owner?.ready || isDeadObject(reader) || this.#tutorReaders.has(reader)) return;
    const instanceID = readerInstanceID(reader);
    if (!instanceID || owner !== this.#registration || owner.failed.has(reader)) return;
    let entry = this.#readers.get(instanceID);
    if (entry instanceof ReaderSession && entry.reader === reader && !entry.isCurrent()) {
      // A native tab transfer keeps the Reader object and its content, but not its owner.
      // Keep the slot reserved until old listeners and wrappers are released.
      entry.dispose();
      if (owner !== this.#registration) return;
      entry = this.#readers.get(instanceID);
    }
    if (!entry) {
      const pending = { reader, timer: undefined };
      this.#readers.set(instanceID, pending);
      this.#waitAndInject(instanceID, pending, 0);
      entry = this.#readers.get(instanceID);
    }
    if (entry instanceof ReaderSession && entry.reader === reader && entry.isCurrent())
      return entry;
  }

  #waitAndInject(instanceID: string, pending: PendingInjection, attempt: number): void {
    if (this.#readers.get(instanceID) !== pending) return;
    const owner = this.#registration;
    const { reader } = pending;
    pending.timer = undefined;
    let provisional: ReaderSession | null = null;
    try {
      // Native close can outpace inventory reconciliation and destroy the pending PDF view.
      if (
        isDeadObject(reader) ||
        readerIsClosed(reader) ||
        (reader.tabID && !readerOwnerWindow(reader))
      ) {
        if (this.#readers.get(instanceID) === pending) this.#readers.delete(instanceID);
        return;
      }
      const pdfWindow = readerPrimaryWindow(reader);
      const uiWindow = readerWindow(reader);
      const ready =
        pdfWindow &&
        !isDeadObject(pdfWindow) &&
        uiWindow &&
        !isDeadObject(uiWindow) &&
        uiWindow.document?.documentElement;
      if (this.#readers.get(instanceID) !== pending) return;
      if (ready) {
        // Keep the reservation while Session construction can reenter the controller.
        const session = (provisional = new ReaderSession({
          host: this.#dependencies,
          reader,
          firstPdfWindow: pdfWindow,
          bindings: () => bindingsFromPreferences(this.#dependencies.preferences),
          release: () => {
            if (this.#selectionOwner === provisional) this.#selectionOwner = null;
            if (this.#readers.get(instanceID) === provisional) this.#readers.delete(instanceID);
          },
          jumpHost: this.#jumpHost,
          commands: this.#commands,
          overlays: this.#overlays,
          sidebarSections: this.#sidebarSections,
          selection: {
            registered: (context, isCurrent) =>
              this.#selectionActions.available(context, isCurrent),
            noteOwner: (owner) => {
              if (this.#readers.get(instanceID) === owner) this.#selectionOwner = owner;
            },
            clearOwner: (owner) => {
              if (this.#selectionOwner === owner) this.#selectionOwner = null;
            },
          },
        }));
        if (this.#readers.get(instanceID) !== pending) {
          provisional = null;
          session.dispose();
          return;
        }
        this.#readers.set(instanceID, session);
        session.start();
        if (this.#readers.get(instanceID) !== session) return;
        this.#dependencies.logger.diagnostic(
          `inject reader ${instanceID} itemID=${reader.itemID ?? '?'}`,
        );
        return;
      }
      if (attempt >= 300) {
        this.#readers.delete(instanceID);
        this.#dependencies.logger.diagnostic(
          `reader injection timed out ${instanceID} itemID=${reader.itemID ?? '?'}`,
        );
        return;
      }
      pending.timer = setTimeout(() => this.#waitAndInject(instanceID, pending, attempt + 1), 100);
    } catch (error) {
      owner?.failed.add(reader);
      if (this.#readers.get(instanceID) === pending) this.#readers.delete(instanceID);
      if (provisional) {
        try {
          provisional.dispose();
        } catch (cleanupError) {
          reportDiagnosticError(
            this.#dependencies.logger,
            'Reader injection cleanup failed',
            cleanupError,
          );
        }
      }
      const failure = new Error(`Reader injection instanceID=${instanceID} attempt=${attempt}`, {
        cause: error,
      });
      if (attempt > 0)
        reportDiagnosticError(this.#dependencies.logger, 'Reader injection failed', failure);
      throw failure;
    }
  }

  #reconcileReaders(readers: readonly ReaderRuntime[]): void {
    if (!this.#readers.size) return;
    const live = new Set(readers);
    for (const [instanceID, entry] of this.#readers) {
      if (live.has(entry.reader)) continue;
      this.#readers.delete(instanceID);
      if (!(entry instanceof ReaderSession)) {
        clearTimeout(entry.timer);
        continue;
      }
      try {
        entry.dispose();
      } catch (error) {
        throw new Error(`Reader disposal instanceID=${instanceID}`, { cause: error });
      }
    }
  }
}

import type {
  ReaderControllerApi,
  ReaderControllerDependencies,
  MainWindow,
  ReaderSelectionActionDefinition,
  ReaderSelectionContext,
} from '../core/contracts';
import type { ReaderJumpLocation } from '../core/navigation';
import { CleanupFailure } from '../core/cleanup';
import { reportDiagnosticError } from '../core/logging';
import { DEFAULT_BINDING_SNAPSHOT, resolveBindings } from '../input/bindings';
import { ReaderSelectionActionRegistry } from '../modules/reader-selection/registry';
import { isDeadObject } from '../platform/cross-compartment';
import {
  ReaderJumpHostAdapter,
  readerByTabID,
  readerInstanceID,
  readerInventory,
  readerIsClosed,
  readerPrimaryWindow,
  readerSelectedTabID,
  readerWindow,
  registerReaderEvent,
  unregisterReaderEvent,
  type ReaderEventListener,
} from '../toolkit';
import { ReaderSession } from './session';
import type { ReaderRuntime } from './types';
import {
  isTutorReader,
  type ReaderEventRuntime,
  type ReaderTimer,
  type TutorSave,
} from '../toolkit/reader';

interface PendingInjection {
  timer: ReaderTimer | undefined;
}

export class ReaderController implements ReaderControllerApi {
  readonly #dependencies: ReaderControllerDependencies;
  readonly #jumpHost = new ReaderJumpHostAdapter();
  readonly #sessions = new Map<string, ReaderSession>();
  readonly #tutorReaders = new WeakSet<ReaderRuntime>();
  readonly #tutors = new Map<ReaderRuntime, { session?: ReaderSession }>();
  readonly #pending = new Map<string, PendingInjection>();
  readonly #failedReaders = new WeakSet<ReaderRuntime>();
  #toolbarListener: ReaderEventListener | null = null;
  #selectionPopupListener: ReaderEventListener | null = null;
  #pluginID: string | null = null;
  readonly #selectionActions = new ReaderSelectionActionRegistry();
  #selectionOwner: ReaderSession | null = null;

  constructor(dependencies: ReaderControllerDependencies) {
    this.#dependencies = dependencies;
  }

  start(pluginId: string): void {
    if (this.#pluginID === pluginId) return;
    this.shutdown();
    const toolbarListener: ReaderEventListener = (event) => {
      if (this.#toolbarListener !== toolbarListener) return;
      const reader = event.reader;
      if (reader) this.#ensure(reader);
    };
    const selectionPopupListener: ReaderEventListener = (event) => {
      if (this.#selectionPopupListener === selectionPopupListener) this.#onSelectionPopup(event);
    };
    this.#toolbarListener = toolbarListener;
    this.#selectionPopupListener = selectionPopupListener;
    try {
      // Zotero returns no listener ID: teardown requires the exact event/handler pair.
      registerReaderEvent('renderToolbar', toolbarListener, pluginId);
      registerReaderEvent('renderTextSelectionPopup', selectionPopupListener, pluginId);
      this.#pluginID = pluginId;
      this.#dependencies.logger.debug('reader listeners registered');
      this.#dependencies.logger.diagnostic('reader listeners registered');
    } catch (error) {
      this.shutdown();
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
    const toolbarListener = this.#toolbarListener;
    const selectionPopupListener = this.#selectionPopupListener;
    // Retire before touching the host registry so queued callbacks cannot reclaim input.
    this.#toolbarListener = null;
    this.#selectionPopupListener = null;
    this.#pluginID = null;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    const tutors = [...this.#tutors.values()];
    this.#tutors.clear();
    const failure = new CleanupFailure();
    if (toolbarListener) {
      try {
        unregisterReaderEvent('renderToolbar', toolbarListener);
      } catch {
        // Host shutdown may already have discarded the reader registry.
      }
    }
    if (selectionPopupListener) {
      try {
        unregisterReaderEvent('renderTextSelectionPopup', selectionPopupListener);
      } catch {
        // Host shutdown may already have discarded the reader registry.
      }
    }
    for (const { timer } of pending) clearTimeout(timer);
    for (const { session } of tutors) failure.run(() => session?.dispose());
    for (const session of this.#sessions.values()) failure.run(() => session.dispose());
    this.#sessions.clear();
    this.#selectionOwner = null;
    this.#selectionActions.clear();
    failure.rethrow();
  }

  rescan(window: MainWindow): void {
    let stage = 'inventory';
    try {
      const { readers, authoritative } = readerInventory(window, (next) => {
        stage = next;
      });
      stage = 'reconcile';
      if (authoritative) this.#reconcileReaders(readers);
      stage = 'ensure';
      for (const reader of readers) this.#ensure(reader);
    } catch (error) {
      throw new Error(
        `Reader rescan stage=${stage} sessions=[${[...this.#sessions.keys()].join(',')}] pending=[${[...this.#pending.keys()].join(',')}]`,
        { cause: error },
      );
    }
  }

  deactivateInactive(window: MainWindow, activeTabID: string | null): void {
    const activeReader = activeTabID ? readerByTabID(activeTabID) : null;
    for (const session of this.#sessions.values()) {
      const ownerWindow = session.ownerWindow;
      if (
        ownerWindow ? ownerWindow !== window : activeReader ? session.reader !== activeReader : true
      )
        continue;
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
    if (!reader) return;
    this.#ensure(reader);
    const instanceID = readerInstanceID(reader);
    const session = instanceID ? this.#sessions.get(instanceID) : null;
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

  getSelection(): ReaderSelectionContext | null {
    return this.#selectionOwner?.selectionContext() ?? null;
  }

  registerSelectionAction(action: ReaderSelectionActionDefinition): () => void {
    return this.#selectionActions.register(action);
  }

  registeredSelectionActions(
    context: ReaderSelectionContext,
    isCurrent: () => boolean,
  ): readonly ReaderSelectionActionDefinition[] {
    return this.#selectionActions.available(context, isCurrent);
  }

  noteSelectionOwner(session: ReaderSession): void {
    this.#selectionOwner = session;
  }

  clearSelectionOwner(session: ReaderSession): void {
    if (this.#selectionOwner === session) this.#selectionOwner = null;
  }

  #onSelectionPopup(event: ReaderEventRuntime): void {
    if (!this.#pluginID) return;
    const params = event.params;
    const reader = event.reader;
    const instanceID = reader ? readerInstanceID(reader) : undefined;
    if (!params?.annotation || !reader || !instanceID) return;
    const session = this.#sessions.get(instanceID);
    if (session?.reader !== reader) return;
    if (params.onAddAnnotation) session.acceptSelectionParams(params);
  }

  #ensure(reader: ReaderRuntime): void {
    if (!this.#pluginID || this.#tutorReaders.has(reader)) return;
    const instanceID = readerInstanceID(reader);
    if (
      !instanceID ||
      this.#failedReaders.has(reader) ||
      this.#pending.has(instanceID) ||
      this.#sessions.has(instanceID)
    )
      return;
    const pending: PendingInjection = { timer: undefined };
    this.#pending.set(instanceID, pending);
    this.#waitAndInject(reader, instanceID, pending, 0);
  }

  #waitAndInject(
    reader: ReaderRuntime,
    instanceID: string,
    pending: PendingInjection,
    attempt: number,
  ): void {
    if (this.#pending.get(instanceID) !== pending) return;
    pending.timer = undefined;
    let provisional: ReaderSession | null = null;
    try {
      // Native close can outpace inventory reconciliation and destroy the pending PDF view.
      if (readerIsClosed(reader)) {
        this.#retirePending(instanceID, pending);
        return;
      }
      const pdfWindow = readerPrimaryWindow(reader);
      const uiWindow = readerWindow(reader);
      const ready =
        pdfWindow && uiWindow && !isDeadObject(uiWindow) && uiWindow.document?.documentElement;
      if (this.#pending.get(instanceID) !== pending) return;
      if (ready) {
        // Keep the reservation while Session construction can reenter the controller.
        const session = (provisional = new ReaderSession({
          host: this.#dependencies,
          reader,
          firstPdfWindow: pdfWindow,
          bindings: () => resolveBindings(this.#dependencies.preferences.get('bindings', '')),
          release: () => {
            if (provisional) this.#release(instanceID, provisional);
          },
          jumpHost: this.#jumpHost,
          selection: {
            registered: (context, isCurrent) => this.registeredSelectionActions(context, isCurrent),
            noteOwner: (owner) => this.noteSelectionOwner(owner),
            clearOwner: (owner) => this.clearSelectionOwner(owner),
          },
        }));
        if (this.#pending.get(instanceID) !== pending) {
          provisional = null;
          session.dispose();
          return;
        }
        this.#pending.delete(instanceID);
        this.#sessions.set(instanceID, session);
        session.start();
        this.#dependencies.logger.diagnostic(
          `inject reader ${instanceID} itemID=${reader.itemID ?? '?'}`,
        );
        return;
      }
      if (attempt >= 300) {
        this.#retirePending(instanceID, pending);
        this.#dependencies.logger.diagnostic(
          `reader injection timed out ${instanceID} itemID=${reader.itemID ?? '?'}`,
        );
        return;
      }
      pending.timer = setTimeout(
        () => this.#waitAndInject(reader, instanceID, pending, attempt + 1),
        100,
      );
    } catch (error) {
      this.#failedReaders.add(reader);
      this.#retirePending(instanceID, pending);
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
    const live = new Set(
      readers
        .map((reader) => readerInstanceID(reader))
        .filter((instanceID): instanceID is string => !!instanceID),
    );
    for (const [instanceID, session] of [...this.#sessions]) {
      if (!live.has(instanceID)) {
        try {
          session.dispose();
        } catch (error) {
          throw new Error(`Reader disposal instanceID=${instanceID}`, { cause: error });
        }
      }
    }
    for (const [instanceID, pending] of [...this.#pending]) {
      if (!live.has(instanceID)) this.#retirePending(instanceID, pending);
    }
  }

  #retirePending(instanceID: string, pending: PendingInjection): void {
    if (this.#pending.get(instanceID) !== pending) return;
    this.#pending.delete(instanceID);
    clearTimeout(pending.timer);
  }

  #release(instanceID: string, session: ReaderSession): void {
    if (this.#sessions.get(instanceID) !== session) return;
    if (this.#selectionOwner === session) this.#selectionOwner = null;
    this.#sessions.delete(instanceID);
  }
}

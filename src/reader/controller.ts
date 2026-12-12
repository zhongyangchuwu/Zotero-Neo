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
    const readers = [...this.#readers.values()];
    this.#readers.clear();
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
    for (const entry of readers) {
      if (entry instanceof ReaderSession) failure.run(() => entry.dispose());
      else clearTimeout(entry.timer);
    }
    for (const { session } of tutors) failure.run(() => session?.dispose());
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
        `Reader rescan stage=${stage} readers=[${[...this.#readers.keys()].join(',')}]`,
        { cause: error },
      );
    }
  }

  deactivateInactive(window: MainWindow, activeTabID: string | null): void {
    const activeReader = activeTabID ? readerByTabID(activeTabID) : null;
    for (const session of this.#readers.values()) {
      if (!(session instanceof ReaderSession)) continue;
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

  getSelection(): ReaderSelectionContext | null {
    return this.#selectionOwner?.selectionContext() ?? null;
  }

  registerSelectionAction(action: ReaderSelectionActionDefinition): () => void {
    return this.#selectionActions.register(action);
  }

  #onSelectionPopup(event: ReaderEventRuntime): void {
    if (!this.#pluginID) return;
    const params = event.params;
    const reader = event.reader;
    const instanceID = reader ? readerInstanceID(reader) : undefined;
    if (!params?.annotation || !reader || !instanceID) return;
    const session = this.#readers.get(instanceID);
    if (!(session instanceof ReaderSession) || session.reader !== reader) return;
    if (params.onAddAnnotation) session.acceptSelectionParams(params);
  }

  #ensure(reader: ReaderRuntime): ReaderSession | undefined {
    if (!this.#pluginID || this.#tutorReaders.has(reader)) return;
    const instanceID = readerInstanceID(reader);
    if (!instanceID || this.#failedReaders.has(reader)) return;
    let entry = this.#readers.get(instanceID);
    if (!entry) {
      const pending = { reader, timer: undefined };
      this.#readers.set(instanceID, pending);
      this.#waitAndInject(instanceID, pending, 0);
      entry = this.#readers.get(instanceID);
    }
    if (entry instanceof ReaderSession && entry.reader === reader) return entry;
  }

  #waitAndInject(instanceID: string, pending: PendingInjection, attempt: number): void {
    if (this.#readers.get(instanceID) !== pending) return;
    const { reader } = pending;
    pending.timer = undefined;
    let provisional: ReaderSession | null = null;
    try {
      // Native close can outpace inventory reconciliation and destroy the pending PDF view.
      if (readerIsClosed(reader)) {
        if (this.#readers.get(instanceID) === pending) this.#readers.delete(instanceID);
        return;
      }
      const pdfWindow = readerPrimaryWindow(reader);
      const uiWindow = readerWindow(reader);
      const ready =
        pdfWindow && uiWindow && !isDeadObject(uiWindow) && uiWindow.document?.documentElement;
      if (this.#readers.get(instanceID) !== pending) return;
      if (ready) {
        // Keep the reservation while Session construction can reenter the controller.
        const session = (provisional = new ReaderSession({
          host: this.#dependencies,
          reader,
          firstPdfWindow: pdfWindow,
          bindings: () => resolveBindings(this.#dependencies.preferences.get('bindings', '')),
          release: () => {
            if (this.#selectionOwner === provisional) this.#selectionOwner = null;
            if (this.#readers.get(instanceID) === provisional) this.#readers.delete(instanceID);
          },
          jumpHost: this.#jumpHost,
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
      this.#failedReaders.add(reader);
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

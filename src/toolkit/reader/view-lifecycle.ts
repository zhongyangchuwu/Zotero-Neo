import { CleanupFailure } from '../../core/cleanup';
import { isDeadObject } from '../../platform/cross-compartment';
import { asKeyboardEvent } from '../../platform/dom';
import { readerWindow } from './host';
import {
  leaseReaderPresentation,
  readerHasPresentation,
  readerPresentationView,
} from './presentation';
import type { PdfWindow, ReaderRuntime } from './contracts';
import type { NativeReaderViewRuntime } from './private-types';

interface TextLayerBus {
  on(type: 'textlayerrendered', listener: () => void): void;
  off(type: 'textlayerrendered', listener: () => void): void;
}

interface ViewHandlers {
  readonly window: PdfWindow;
  readonly view: NativeReaderViewRuntime;
  readonly document: Document;
  readonly cleanups: Array<() => void>;
  body?: BodySelection;
  ready: boolean;
}

interface BodySelection {
  readonly owner: object;
  release?: () => void;
  events?: { readonly bus: TextLayerBus; readonly dispose: () => void };
}

interface ReaderViewLifecycleDependencies {
  readonly reader: ReaderRuntime;
  readonly timerWindow: PdfWindow;
  readonly onKeyDown: (event: KeyboardEvent, pdfWindow: PdfWindow) => void;
  readonly onKeyUp: (event: KeyboardEvent) => void;
  readonly onPointerDown: (pdfWindow: PdfWindow, event: PointerEvent) => void;
  readonly onBlur: (pdfWindow: PdfWindow, event: FocusEvent) => void;
  readonly onSelectionChange: (pdfWindow: PdfWindow) => void;
  readonly onScroll: (pdfWindow: PdfWindow) => void;
  readonly onResize: (pdfWindow: PdfWindow) => void;
  readonly onReady?: (pdfWindow: PdfWindow) => void;
  readonly attachBodySelection?: (window: PdfWindow, current: () => boolean) => () => void;
  readonly onTextLayerRendered?: (window: PdfWindow) => void;
  readonly releaseView: (pdfWindow: PdfWindow) => void;
  readonly syncHostBridge: () => void;
}

function liveWindow(view: NativeReaderViewRuntime | undefined): PdfWindow | undefined {
  const window = view?._iframeWindow;
  return window && !isDeadObject(window) ? window : undefined;
}

function liveDocument(window: PdfWindow | undefined): Document | undefined {
  const document = window?.document;
  return document && !isDeadObject(document) ? document : undefined;
}

function textLayerBus(window: PdfWindow): TextLayerBus | undefined {
  if (isDeadObject(window)) return undefined;
  const application = (window as PdfWindow & { PDFViewerApplication?: { eventBus?: TextLayerBus } })
    .PDFViewerApplication;
  const bus = application && !isDeadObject(application) ? application.eventBus : undefined;
  return bus && !isDeadObject(bus) ? bus : undefined;
}

/**
 * Owns discovery and DOM-listener lifecycle for each split's displayed PDF or Reading Mode view.
 *
 * Feature semantics remain in ReaderSession. This owner only discovers current presentation windows,
 * attaches view-local events, releases detached views, and drives the periodic host-view rescan.
 */
export class ReaderViewLifecycle {
  readonly #dependencies: ReaderViewLifecycleDependencies;
  readonly #timerWindow: PdfWindow;
  readonly #handlers = new Map<PdfWindow, ViewHandlers>();
  #activePdfWindow: PdfWindow;
  #syncTimer: number | 'starting' | null = null;
  #disposed = false;
  #updating = false;
  #bodyOwner: object | null = null;
  #bodyDirty = false;

  constructor(dependencies: ReaderViewLifecycleDependencies) {
    this.#dependencies = dependencies;
    // The outer Reader frame survives replacement of either displayed pane.
    const outer = readerWindow(dependencies.reader);
    this.#timerWindow =
      outer && !isDeadObject(outer) && typeof outer.setInterval === 'function'
        ? outer
        : dependencies.timerWindow;
    this.#activePdfWindow = dependencies.timerWindow;
  }

  activePdfWindow(): PdfWindow {
    return this.#activePdfWindow;
  }

  setActivePdfWindow(pdfWindow: PdfWindow): void {
    if (!this.#disposed) this.#activePdfWindow = pdfWindow;
  }

  setBodySelectionActive(active: boolean): void {
    if (this.#disposed || !!this.#bodyOwner === active) return;
    this.#bodyOwner = active ? {} : null;
    this.#bodyDirty = true;
    this.#update(false);
  }

  start(): void {
    if (this.#disposed || this.#syncTimer !== null) return;
    this.#syncTimer = 'starting';
    try {
      this.sync();
      if (this.#disposed) return;
      const timer = this.#timerWindow.setInterval(() => this.sync(), 250);
      if (this.#disposed) this.#clearTimer(timer);
      else this.#syncTimer = timer;
    } finally {
      if (this.#syncTimer === 'starting') this.#syncTimer = null;
    }
  }

  sync(): void {
    this.#update(true);
  }

  #update(rescan: boolean): void {
    // Disposers may ask for another sync. A successor must not be acquired mid-release.
    if (this.#disposed || this.#updating) return;
    this.#updating = true;
    try {
      if (rescan) this.#rescan();
      if (rescan && this.#bodyOwner) this.#bodyDirty = true;
      this.#syncBodySelections();
      if (rescan && !this.#disposed) this.#dependencies.syncHostBridge();
      if (this.#bodyDirty) this.#syncBodySelections();
    } finally {
      this.#updating = false;
    }
  }

  #rescan(): void {
    const { reader } = this.#dependencies;
    const primary = readerPresentationView(reader, true);
    const secondary = readerPresentationView(reader, false);
    const primaryWindow = liveWindow(primary);
    const secondaryWindow = primary === secondary ? primaryWindow : liveWindow(secondary);
    const primaryDocument = liveDocument(primaryWindow);
    const secondaryDocument =
      secondaryWindow === primaryWindow ? primaryDocument : liveDocument(secondaryWindow);

    const active = this.#activePdfWindow;
    if (
      !(active === primaryWindow && primaryDocument) &&
      !(active === secondaryWindow && secondaryDocument)
    )
      this.#activePdfWindow =
        (primaryDocument && primaryWindow) ?? (secondaryDocument && secondaryWindow) ?? active;

    let retired: ViewHandlers[] | undefined;
    for (const [window, handlers] of this.#handlers) {
      const secondaryPane = window === secondaryWindow;
      const view = secondaryPane ? secondary : primary;
      const document = secondaryPane ? secondaryDocument : primaryDocument;
      if (
        window === (secondaryPane ? secondaryWindow : primaryWindow) &&
        handlers.view === view &&
        handlers.document === document
      )
        continue;
      handlers.ready = false;
      this.#handlers.delete(window);
      (retired ??= []).push(handlers);
    }
    if (retired) {
      const failure = new CleanupFailure();
      for (const handlers of retired) failure.run(() => this.#detach(handlers));
      failure.rethrow();
    }

    if (primary && primaryWindow && primaryDocument && primaryWindow !== secondaryWindow)
      this.#attach(primaryWindow, primary, primaryDocument);
    if (secondary && secondaryWindow && secondaryDocument)
      this.#attach(secondaryWindow, secondary, secondaryDocument);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#bodyOwner = null;
    this.#bodyDirty = false;
    const timer = this.#syncTimer;
    this.#syncTimer = null;
    const failure = new CleanupFailure();
    if (timer !== null && timer !== 'starting') failure.run(() => this.#clearTimer(timer));
    for (const [window, handlers] of this.#handlers) {
      this.#handlers.delete(window);
      failure.run(() => this.#detach(handlers));
    }
    failure.rethrow();
  }

  #clearTimer(timer: number): void {
    if (!isDeadObject(this.#timerWindow)) this.#timerWindow.clearInterval?.(timer);
  }

  #attach(pdfWindow: PdfWindow, view: NativeReaderViewRuntime, document: Document): void {
    if (this.#handlers.has(pdfWindow) || !this.#presentationCurrent(pdfWindow, view, document))
      return;
    const handlers: ViewHandlers = {
      window: pdfWindow,
      view,
      document,
      cleanups: [],
      ready: false,
    };
    const onEvent = (event: Event): void => {
      if (!this.#handlerCurrent(handlers)) return;
      const dependencies = this.#dependencies;
      switch (event.type) {
        case 'keydown': {
          const key = asKeyboardEvent(event);
          if (key) dependencies.onKeyDown(key, pdfWindow);
          break;
        }
        case 'keyup': {
          const key = asKeyboardEvent(event);
          if (key) dependencies.onKeyUp(key);
          break;
        }
        case 'pointerdown':
          dependencies.onPointerDown(pdfWindow, event as PointerEvent);
          break;
        case 'blur':
          dependencies.onBlur(pdfWindow, event as FocusEvent);
          break;
        case 'selectionchange':
          dependencies.onSelectionChange(pdfWindow);
          break;
        case 'scroll':
          dependencies.onScroll(pdfWindow);
          break;
        case 'resize':
          dependencies.onResize(pdfWindow);
          break;
      }
    };
    const scrollTarget =
      document.getElementById('viewerContainer') ??
      document.querySelector('.pdfViewer') ??
      document;
    const owns = () => this.#handlers.get(pdfWindow) === handlers;
    this.#handlers.set(pdfWindow, handlers);
    const listen = (target: EventTarget, type: string, capture?: boolean): boolean => {
      const remove = () => {
        if (!isDeadObject(target)) target.removeEventListener(type, onEvent, capture);
      };
      let failure: CleanupFailure | undefined;
      try {
        target.addEventListener(type, onEvent, capture);
      } catch (error) {
        failure = new CleanupFailure();
        failure.record(error);
      }
      const owned = owns();
      if (owned) handlers.cleanups.push(remove);
      else if (failure) failure.run(remove);
      else remove();
      failure?.rethrow();
      return owned;
    };
    try {
      handlers.cleanups.push(
        leaseReaderPresentation(pdfWindow, view, () => this.#handlerCurrent(handlers)),
      );
      // Only a primitive capture flag crosses into the PDF realm.
      if (
        !listen(pdfWindow, 'keydown', true) ||
        !listen(pdfWindow, 'keyup', true) ||
        !listen(pdfWindow, 'pointerdown', true) ||
        !listen(pdfWindow, 'blur', true) ||
        !listen(document, 'selectionchange') ||
        !listen(pdfWindow, 'resize') ||
        !listen(scrollTarget, 'scroll')
      )
        return;
      if (!this.#presentationCurrent(pdfWindow, view, document)) {
        this.#handlers.delete(pdfWindow);
        this.#detach(handlers);
        return;
      }
      handlers.ready = true;
      this.#dependencies.onReady?.(pdfWindow);
    } catch (error) {
      const failure = new CleanupFailure();
      failure.record(error);
      if (owns()) {
        handlers.ready = false;
        this.#handlers.delete(pdfWindow);
        failure.run(() => this.#detach(handlers));
      }
      failure.rethrow();
    }
  }

  #syncBodySelections(): void {
    let failure: CleanupFailure | undefined;
    while (this.#bodyDirty && !this.#disposed) {
      this.#bodyDirty = false;
      const owner = this.#bodyOwner;
      for (const handlers of this.#handlers.values()) {
        if (owner !== this.#bodyOwner) break;
        try {
          this.#syncBodySelection(handlers, owner);
        } catch (error) {
          (failure ??= new CleanupFailure()).record(error);
        }
      }
    }
    failure?.rethrow();
  }

  #syncBodySelection(handlers: ViewHandlers, owner: object | null): void {
    const { attachBodySelection, onTextLayerRendered } = this.#dependencies;
    const { window } = handlers;
    if (handlers.body && handlers.body.owner !== owner) this.#releaseBodySelection(handlers);
    if (!owner || this.#disposed || owner !== this.#bodyOwner) return;
    if (!attachBodySelection && !onTextLayerRendered) return;
    let body = handlers.body;
    if (!body) {
      if (!this.#handlerCurrent(handlers)) return;
      const lease: BodySelection = { owner };
      handlers.body = lease;
      const current = () =>
        handlers.body === lease && this.#bodyOwner === owner && this.#handlerCurrent(handlers);
      try {
        const release = attachBodySelection?.(window, current);
        if (handlers.body === lease) lease.release = release;
        else release?.();
      } catch (error) {
        if (handlers.body === lease) handlers.body = undefined;
        throw error;
      }
      if (!current()) return;
      body = lease;
    }
    if (!onTextLayerRendered) return;
    const bus = textLayerBus(window);
    if (bus === body.events?.bus) return;
    const previous = body.events;
    body.events = undefined;
    previous?.dispose();
    if (
      !bus ||
      handlers.body !== body ||
      owner !== this.#bodyOwner ||
      !this.#handlerCurrent(handlers) ||
      textLayerBus(window) !== bus ||
      typeof bus.on !== 'function' ||
      typeof bus.off !== 'function'
    )
      return;
    const listener = (): void => {
      if (
        handlers.body?.events === events &&
        this.#bodyOwner === owner &&
        this.#handlerCurrent(handlers) &&
        textLayerBus(window) === bus
      )
        onTextLayerRendered(window);
    };
    const events = {
      bus,
      dispose: () => {
        if (!isDeadObject(bus)) bus.off('textlayerrendered', listener);
      },
    };
    body.events = events;
    try {
      bus.on('textlayerrendered', listener);
    } catch (error) {
      if (body.events === events) body.events = undefined;
      try {
        events.dispose();
      } finally {
        throw error;
      }
    }
    if (handlers.body !== body) events.dispose();
  }

  #releaseBodySelection(handlers: ViewHandlers): void {
    const body = handlers.body;
    if (!body) return;
    handlers.body = undefined;
    const failure = new CleanupFailure();
    if (body.events) failure.run(body.events.dispose);
    if (body.release) failure.run(body.release);
    failure.rethrow();
  }

  #handlerCurrent(handlers: ViewHandlers): boolean {
    return (
      handlers.ready && this.#presentationCurrent(handlers.window, handlers.view, handlers.document)
    );
  }

  #presentationCurrent(
    window: PdfWindow,
    view: NativeReaderViewRuntime,
    document: Document,
  ): boolean {
    return (
      !this.#disposed &&
      !isDeadObject(window) &&
      readerHasPresentation(this.#dependencies.reader, view) &&
      view._iframeWindow === window &&
      liveDocument(window) === document
    );
  }

  #detach(handlers: ViewHandlers): void {
    const failure = new CleanupFailure();
    failure.run(() => this.#releaseBodySelection(handlers));
    for (const cleanup of handlers.cleanups) failure.run(cleanup);
    handlers.cleanups.length = 0;
    failure.run(() => this.#dependencies.releaseView(handlers.window));
    failure.rethrow();
  }
}

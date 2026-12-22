import { CleanupFailure, type Cleanup } from '../../core/cleanup';
import { isDeadObject } from '../../platform/cross-compartment';
import { asKeyboardEvent } from '../../platform/dom';
import { readerWindow } from './host';
import {
  leaseReaderPresentation,
  readerHasPresentation,
  readerPresentationView,
} from './presentation';
import type { PdfWindow, ReaderRuntime, ReaderViewRuntime } from './contracts';
import type { NativeReaderViewRuntime } from './private-types';

interface TextLayerBus {
  on(type: 'textlayerrendered', listener: () => void): void;
  off(type: 'textlayerrendered', listener: () => void): void;
}

// Both installation and removal walk the same ordered bindings.
const VIEW_EVENTS = [
  ['window', 'keydown', true],
  ['window', 'keyup', true],
  ['window', 'pointerdown', true],
  ['window', 'blur', true],
  ['document', 'selectionchange'],
  ['window', 'resize'],
  ['scrollTarget', 'scroll'],
] as const;

interface ViewScope {
  readonly window: PdfWindow;
  readonly view: NativeReaderViewRuntime;
  readonly document: Document;
  readonly current: () => boolean;
  readonly listener: EventListener;
  readonly scrollTarget: EventTarget;
  releasePresentation?: Cleanup;
  listening: number;
  body?: BodySelection;
}

interface BodySelection {
  readonly owner: object;
  readonly current: () => boolean;
  release?: Cleanup;
  events?: { readonly bus: TextLayerBus; readonly release: Cleanup };
}

interface ReaderViewLifecycleDependencies {
  readonly reader: ReaderRuntime;
  readonly timerWindow: PdfWindow;
  readonly isCurrent?: () => boolean;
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

function liveDocument(window: PdfWindow | undefined): Document | undefined {
  if (!window || isDeadObject(window)) return undefined;
  const document = window.document;
  return document && !isDeadObject(document) ? document : undefined;
}

function textLayerBus(window: PdfWindow): TextLayerBus | undefined {
  if (isDeadObject(window)) return undefined;
  const application = (window as PdfWindow & { PDFViewerApplication?: { eventBus?: TextLayerBus } })
    .PDFViewerApplication;
  const bus = application && !isDeadObject(application) ? application.eventBus : undefined;
  return bus && !isDeadObject(bus) ? bus : undefined;
}

function removeViewListener(
  scope: ViewScope,
  [target, type, capture]: (typeof VIEW_EVENTS)[number],
): void {
  const node = scope[target];
  if (!isDeadObject(node)) node.removeEventListener(type, scope.listener, capture);
}

/** Keep the acquisition error if the host also fails to undo a partial registration. */
function rollback(error: unknown, release: Cleanup): never {
  try {
    release();
  } finally {
    throw error;
  }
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
  #views: Map<PdfWindow, ViewScope> | null = new Map();
  #activePdfWindow: PdfWindow;
  #syncTimer: number | 'starting' | null = null;
  #bodyOwner: object | null = null;
  #updating = false;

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

  /** Borrow the mounted scope, not just its Window. A removed scope never becomes current again. */
  capture(
    window: PdfWindow,
  ): { readonly view: ReaderViewRuntime; readonly current: () => boolean } | undefined {
    const scope = this.#views?.get(window);
    return scope?.current() ? scope : undefined;
  }

  setActivePdfWindow(pdfWindow: PdfWindow): void {
    if (this.#views) this.#activePdfWindow = pdfWindow;
  }

  setBodySelectionActive(active: boolean): void {
    if (!this.#views || !!this.#bodyOwner === active) return;
    this.#bodyOwner = active ? {} : null;
    this.#update(false);
  }

  start(): void {
    if (!this.#views || this.#syncTimer !== null) return;
    this.#syncTimer = 'starting';
    try {
      this.sync();
      if (!this.#views) return;
      const timer = this.#timerWindow.setInterval(() => this.sync(), 250);
      if (this.#views) this.#syncTimer = timer;
      else this.#clearTimer(timer);
    } finally {
      if (this.#syncTimer === 'starting') this.#syncTimer = null;
    }
  }

  sync(): void {
    this.#update(true);
  }

  #update(rescan: boolean): void {
    // Disposers may ask for another sync. No successor can acquire mid-release.
    const views = this.#views;
    if (!views || this.#updating || this.#dependencies.isCurrent?.() === false) return;
    this.#updating = true;
    try {
      const { reader, syncHostBridge } = this.#dependencies;
      if (rescan) {
        this.#syncViews(
          views,
          readerPresentationView(reader, true),
          readerPresentationView(reader, false),
        );
      }
      const owner = this.#syncBodySelections(views);
      if (rescan && this.#views) syncHostBridge();
      if (owner !== this.#bodyOwner) this.#syncBodySelections(views);
    } finally {
      this.#updating = false;
    }
  }

  #syncViews(
    views: Map<PdfWindow, ViewScope>,
    primary?: NativeReaderViewRuntime,
    secondary?: NativeReaderViewRuntime,
  ): void {
    const primaryWindow = primary?._iframeWindow;
    const secondaryWindow = primary === secondary ? primaryWindow : secondary?._iframeWindow;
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

    let retired: ViewScope[] | undefined;
    for (const scope of views.values()) {
      const { window, view, document } = scope;
      if (
        window === secondaryWindow
          ? view === secondary && document === secondaryDocument
          : window === primaryWindow && view === primary && document === primaryDocument
      )
        continue;
      views.delete(window);
      (retired ??= []).push(scope);
    }
    // Revoke every outgoing scope before any host disposer can call back.
    if (retired) {
      const failure = new CleanupFailure();
      for (const scope of retired) failure.run(() => this.#releaseView(scope));
      failure.rethrow();
    }

    if (primary && primaryWindow && primaryDocument && primaryWindow !== secondaryWindow)
      this.#attach(primaryWindow, primary, primaryDocument);
    if (secondary && secondaryWindow && secondaryDocument)
      this.#attach(secondaryWindow, secondary, secondaryDocument);
  }

  dispose(): void {
    const views = this.#views;
    if (!views) return;
    this.#views = null;
    this.#bodyOwner = null;
    const timer = this.#syncTimer;
    this.#syncTimer = null;
    const failure = new CleanupFailure();
    if (timer !== null && timer !== 'starting') failure.run(() => this.#clearTimer(timer));
    failure.run(() => this.#syncViews(views));
    failure.rethrow();
  }

  #clearTimer(timer: number): void {
    if (!isDeadObject(this.#timerWindow)) this.#timerWindow.clearInterval?.(timer);
  }

  #attach(pdfWindow: PdfWindow, view: NativeReaderViewRuntime, document: Document): void {
    const views = this.#views;
    if (!views || views.has(pdfWindow)) return;
    const displayed = () =>
      this.#dependencies.isCurrent?.() !== false &&
      readerHasPresentation(this.#dependencies.reader, view) &&
      view._iframeWindow === pdfWindow &&
      liveDocument(pdfWindow) === document;
    if (!displayed()) return;
    const scrollTarget =
      document.getElementById('viewerContainer') ??
      document.querySelector('.pdfViewer') ??
      document;
    if (this.#views !== views) return;
    const owns = () => this.#views?.get(pdfWindow) === scope;
    const current = () => scope.listening === VIEW_EVENTS.length && owns() && displayed() && owns();
    const listener = (event: Event): void => {
      if (!current()) return;
      const dependencies = this.#dependencies;
      switch (event.type) {
        case 'keydown':
        case 'keyup': {
          const key = asKeyboardEvent(event);
          if (!key) return;
          if (event.type === 'keydown') dependencies.onKeyDown(key, pdfWindow);
          else dependencies.onKeyUp(key);
          return;
        }
        case 'pointerdown':
          return dependencies.onPointerDown(pdfWindow, event as PointerEvent);
        case 'blur':
          return dependencies.onBlur(pdfWindow, event as FocusEvent);
        case 'selectionchange':
          return dependencies.onSelectionChange(pdfWindow);
        case 'scroll':
          return dependencies.onScroll(pdfWindow);
        case 'resize':
          return dependencies.onResize(pdfWindow);
      }
    };
    const scope: ViewScope = {
      window: pdfWindow,
      view,
      document,
      scrollTarget,
      listener,
      current,
      listening: 0,
    };
    views.set(pdfWindow, scope);
    try {
      scope.releasePresentation = leaseReaderPresentation(pdfWindow, view, current);
      for (const binding of VIEW_EVENTS) {
        const [target, type, capture] = binding;
        try {
          scope[target].addEventListener(type, listener, capture);
        } catch (error) {
          // A host may register and then throw. Roll back in registration order if still owned.
          if (owns()) scope.listening++;
          else rollback(error, () => removeViewListener(scope, binding));
          throw error;
        }
        // Disposal could have happened before this registration finished.
        if (!owns()) return removeViewListener(scope, binding);
        scope.listening++;
      }
      if (!displayed()) {
        views.delete(pdfWindow);
        this.#releaseView(scope);
        return;
      }
      if (!owns()) return;
      this.#dependencies.onReady?.(pdfWindow);
    } catch (error) {
      if (!owns()) throw error;
      views.delete(pdfWindow);
      rollback(error, () => this.#releaseView(scope));
    }
  }

  #syncBodySelections(views: Map<PdfWindow, ViewScope>): object | null {
    let failure: CleanupFailure | undefined;
    let owner: object | null;
    do {
      owner = this.#bodyOwner;
      for (const scope of views.values()) {
        if (!this.#views || owner !== this.#bodyOwner) break;
        try {
          this.#syncBodySelection(scope, owner);
        } catch (error) {
          (failure ??= new CleanupFailure()).record(error);
        }
      }
    } while (this.#views && owner !== this.#bodyOwner);
    failure?.rethrow();
    return this.#bodyOwner;
  }

  #syncBodySelection(scope: ViewScope, owner: object | null): void {
    const { attachBodySelection, onTextLayerRendered } = this.#dependencies;
    const { window } = scope;
    if (scope.body && scope.body.owner !== owner) this.#releaseBodySelection(scope);
    if (!owner || owner !== this.#bodyOwner || (!attachBodySelection && !onTextLayerRendered))
      return;
    if (!scope.body) {
      if (!scope.current()) return;
      const current = (): boolean =>
        scope.body === body && this.#bodyOwner === owner && scope.current();
      const body: BodySelection = { owner, current };
      scope.body = body;
      try {
        body.release = attachBodySelection?.(window, current);
      } catch (error) {
        if (scope.body === body) scope.body = undefined;
        throw error;
      }
      if (scope.body !== body) body.release?.();
    }

    const body = scope.body;
    if (!onTextLayerRendered || !body) return;
    const bus = textLayerBus(window);
    if (bus === body.events?.bus) return;
    const previous = body.events;
    body.events = undefined;
    previous?.release();
    if (
      !bus ||
      !body.current() ||
      textLayerBus(window) !== bus ||
      typeof bus.on !== 'function' ||
      typeof bus.off !== 'function'
    )
      return;

    const listener = (): void => {
      if (body.events === events && body.current() && textLayerBus(window) === bus)
        onTextLayerRendered(window);
    };
    const events = {
      bus,
      release: () => {
        if (!isDeadObject(bus)) bus.off('textlayerrendered', listener);
      },
    };
    body.events = events;
    try {
      bus.on('textlayerrendered', listener);
    } catch (error) {
      body.events = undefined;
      rollback(error, events.release);
    }
    // The event bus may finish registering after a reentrant release.
    if (scope.body !== body) events.release();
  }

  #releaseBodySelection(scope: ViewScope): void {
    const body = scope.body;
    if (!body) return;
    scope.body = undefined;
    const failure = new CleanupFailure();
    if (body.events) failure.run(body.events.release);
    if (body.release) failure.run(body.release);
    failure.rethrow();
  }

  #releaseView(scope: ViewScope): void {
    const failure = new CleanupFailure();
    failure.run(() => this.#releaseBodySelection(scope));
    if (scope.releasePresentation) failure.run(scope.releasePresentation);
    for (let index = 0; index < scope.listening; index++)
      failure.run(() => removeViewListener(scope, VIEW_EVENTS[index]!));
    failure.run(() => this.#dependencies.releaseView(scope.window));
    failure.rethrow();
  }
}

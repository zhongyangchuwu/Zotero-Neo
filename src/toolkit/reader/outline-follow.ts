import { CleanupFailure, CleanupScope, type Cleanup } from '../../core/cleanup';
import {
  cloneInto,
  cloneIntoWithFunctions,
  isDeadObject,
  listenToNativeEvent,
  nativeObjectIdentity,
} from '../../platform/cross-compartment';
import { asElement, asKeyboardEvent } from '../../platform/dom';
import type { ReaderNativeOutlineEntry, ReaderRuntime } from './contracts';
import { readerIsClosed, readerOwnerWindow, readerWindow } from './host';
import { captureOutlineMotion, outlineReadingPosition } from './outline-follow-position';
import { readerPresentationView } from './presentation';
import type { NativeReaderRuntime, NativeReaderViewRuntime } from './private-types';
import {
  observeReaderSidebar,
  readerOpenSidebarPane,
  readerSidebarState,
  readerSidebarTargetHidden,
} from './sidebar';
import { visibleElement, visibleWindow } from './visibility';

const FOLLOW = 'data-zv-outline-follow';
const CURRENT = 'data-zv-outline-current';
const STYLE = `
#outlineView[${FOLLOW}] .item.active:not([${CURRENT}]) > .title { outline: none; }
#outlineView[${FOLLOW}] .item[${CURRENT}] > .title {
  outline: 3px solid var(--accent-blue50, Highlight);
  border-radius: 5px;
}
`;

type SelectOutlineEntry = (
  entries: readonly { readonly depth: number }[],
  compare: (candidate: number, other: number | null) => number | null,
) => number | null;

function release(cleanups: readonly Cleanup[]): void {
  const failure = new CleanupFailure();
  for (const cleanup of cleanups) failure.run(cleanup);
  failure.rethrow();
}

interface Presentation {
  readonly view: NativeReaderViewRuntime;
  readonly window: Window;
  readonly document: Document;
}

function activePresentation(reader: ReaderRuntime): Presentation | null {
  const internal = (reader as NativeReaderRuntime)._internalReader;
  if (!internal || isDeadObject(internal)) return null;
  const primary =
    internal._lastViewPrimary ??
    internal._state?.primary ??
    (!internal._lastView ||
      (internal._lastView !== internal._secondaryView &&
        internal._lastView !== internal._secondarySDTView));
  const view = readerPresentationView(reader, primary) as
    | (NativeReaderViewRuntime & { readonly _iframe?: HTMLIFrameElement })
    | undefined;
  const window = view?._iframeWindow;
  if (!view || !window || isDeadObject(window) || !visibleWindow(window)) return null;
  const { document } = window;
  const frame = view._iframe;
  return document?.body && (!frame || (frame.isConnected && frame.contentDocument === document))
    ? { view, window, document }
    : null;
}

interface OutlineEntry {
  readonly depth: number;
  readonly parent: number | null;
  readonly item: ReaderNativeOutlineEntry;
  readonly row: number | null;
}

function outlineEntries(outline: readonly ReaderNativeOutlineEntry[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let row = 0;
  const visit = (
    items: readonly ReaderNativeOutlineEntry[],
    parent: number | null,
    depth: number,
    displayed: boolean,
  ): void => {
    for (const item of items) {
      // Native renderItems advances even for filtered siblings, but never visits hidden descendants.
      const id = displayed ? row++ : null;
      const visible = id !== null && (item.matched !== false || item.childMatched !== false);
      const index = entries.length;
      entries.push({ item, parent, depth, row: visible ? id : null });
      if (item.items?.length) visit(item.items, index, depth + 1, visible && !!item.expanded);
    }
  };
  visit(outline, null, 0, true);
  return entries;
}

function renderedRow(
  root: HTMLElement,
  entries: readonly OutlineEntry[],
  selected: number | null,
): HTMLElement | null {
  let row: HTMLElement | null = null;
  let list: HTMLElement | null = null;
  for (let index = selected; index !== null; ) {
    const entry: OutlineEntry | undefined = entries[index];
    if (!entry) return null;
    const id = entry.row;
    const li = id === null ? null : root.ownerDocument.getElementById(`outline-${id}`);
    const item = asElement(li?.firstElementChild ?? null) as HTMLElement | null;
    if (
      li &&
      root.contains(li) &&
      item?.classList.contains('item') &&
      item.getAttribute('data-id') === String(id) &&
      li.getAttribute('aria-label') === entry.item.title &&
      (!list || list.parentElement?.parentElement === li)
    ) {
      row ??= item;
      list = li.parentElement;
    } else {
      row = null;
      list = null;
    }
    index = entry.parent;
  }
  return list?.parentElement === root ? row : null;
}

function revealNearest(window: Window, outline: HTMLElement, row: HTMLElement): void {
  if (outline.closest('#sidebarContainer')?.matches(':hover')) return;
  const sidebar = outline.closest('#sidebarContent');
  for (let scroller: HTMLElement | null = outline; scroller; scroller = scroller.parentElement) {
    if (
      scroller.clientHeight > 0 &&
      scroller.scrollHeight > scroller.clientHeight &&
      /^(auto|scroll|overlay)$/.test(window.getComputedStyle(scroller)?.overflowY ?? '')
    ) {
      const rect = row.getBoundingClientRect();
      const top = scroller.getBoundingClientRect().top + scroller.clientTop;
      const bottom = top + scroller.clientHeight;
      if (rect.top < top && rect.bottom > bottom) return;
      if (rect.top < top) scroller.scrollTop += rect.top - top;
      else if (rect.bottom > bottom) scroller.scrollTop += rect.bottom - bottom;
      return;
    }
    if (scroller === sidebar) return;
  }
}

/** One displayed view's motion signals; JSX and native selection remain owned by Zotero. */
function watchView(pane: FollowPane, request: () => void): void {
  const { document, lifetime } = pane;
  const window = pane.window as Window & typeof globalThis;
  const sections = document.querySelector('body > .sections');
  const motion = (): void => {
    if (!lifetime.disposed && !isDeadObject(window) && window.document === document) request();
  };
  listenToNativeEvent(
    lifetime,
    window,
    'scroll',
    motion,
    cloneInto({ capture: true, passive: true }, window),
  );
  listenToNativeEvent(lifetime, window, 'resize', motion);
  if (!lifetime.disposed && window.ResizeObserver) {
    const size = new window.ResizeObserver(motion);
    lifetime.add(() => size.disconnect());
    if (!lifetime.disposed) size.observe(document.getElementById('viewer') ?? document.body);
    const container = document.getElementById('viewerContainer');
    if (container && !lifetime.disposed) size.observe(container);
  }
  if (sections && !lifetime.disposed) {
    // Paginated EPUB moves by CSS offsets without firing scroll.
    const pagination = new window.MutationObserver(motion);
    lifetime.add(() => pagination.disconnect());
    if (!lifetime.disposed)
      pagination.observe(
        sections,
        cloneInto({ childList: true, attributes: true, attributeFilter: ['style'] }, window),
      );
  }
}

/** Seize only the active row's delayed native reveal, never a prototype or native selection. */
function fenceNativeReveal(row: HTMLElement, window: Window, suppress: () => boolean): Cleanup {
  const native = nativeObjectIdentity(row);
  const original = native.scrollIntoView;
  const descriptor = Object.getOwnPropertyDescriptor(native, 'scrollIntoView');
  let owned = true;
  // Xrays hide function-valued properties on the cloned holder.
  const { scrollIntoView } = nativeObjectIdentity(
    cloneIntoWithFunctions(
      {
        scrollIntoView(options?: ScrollIntoViewOptions | boolean): void {
          if (
            owned &&
            typeof options === 'object' &&
            options?.block === 'nearest' &&
            options.inline === 'nearest' &&
            suppress()
          )
            return;
          original.call(native, options);
        },
      },
      window,
    ),
  );
  const wrapper = nativeObjectIdentity(scrollIntoView);
  Object.defineProperty(native, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: wrapper,
  });
  return () => {
    owned = false;
    if (isDeadObject(native)) return;
    const current = Object.getOwnPropertyDescriptor(native, 'scrollIntoView')?.value;
    if (typeof current !== 'function' || nativeObjectIdentity(current) !== wrapper) return;
    if (descriptor) Object.defineProperty(native, 'scrollIntoView', descriptor);
    else Reflect.deleteProperty(native, 'scrollIntoView');
  };
}

interface FollowPane extends Presentation {
  readonly root: HTMLElement;
  readonly lifetime: CleanupScope;
  index?: { data: readonly ReaderNativeOutlineEntry[]; entries: OutlineEntry[] };
  moved?: () => boolean;
  row?: HTMLElement;
  arrow?: KeyboardEvent;
  reveal?: { readonly row: HTMLElement; readonly dispose: Cleanup };
}

class OutlineSurface {
  readonly #lifetime = new CleanupScope();
  #pane: FollowPane | null = null;
  #frame?: { readonly id: number };

  constructor(
    readonly window: Window & typeof globalThis,
    readonly document: Document,
    readonly reader: ReaderRuntime,
    readonly select: SelectOutlineEntry,
    readonly reportError: (error: unknown) => void,
  ) {}

  #current(): boolean {
    return (
      !this.#lifetime.disposed &&
      !isDeadObject(this.window) &&
      !readerIsClosed(this.reader) &&
      readerWindow(this.reader) === this.window &&
      this.window.document === this.document
    );
  }

  readonly #request = (): void => {
    if (!this.#current() || this.#frame) return;
    const frame = {
      id: this.window.requestAnimationFrame(() => {
        if (this.#frame !== frame) return;
        this.#frame = undefined;
        try {
          this.sync(true);
        } catch (error) {
          release([() => this.#retirePane(), () => this.reportError(error)]);
        }
      }),
    };
    this.#frame = frame;
  };

  start(): void {
    const { window, document } = this;
    const style = document.createElement('style');
    style.textContent = STYLE;
    this.#lifetime.add(() => {
      if (!isDeadObject(style)) style.remove();
    });
    document.head.append(style);
    this.#lifetime.add(
      observeReaderSidebar(window, document, (outlineChanged, appearanceChanged) => {
        if (!appearanceChanged || !this.#current()) return;
        const pane = this.#pane;
        if (pane) {
          if (outlineChanged) pane.index = undefined;
          // Patch the new native active row before its delayed native effect runs.
          try {
            if (pane.row && this.#paneCurrent(pane)) this.#patchReveal(pane);
          } catch (error) {
            this.reportError(error);
          }
        }
        this.#request();
      }),
    );
    for (const event of ['focusin', 'visibilitychange'])
      listenToNativeEvent(this.#lifetime, document, event, this.#request, true);
    listenToNativeEvent(this.#lifetime, window, 'resize', this.#request);
    listenToNativeEvent(
      this.#lifetime,
      document,
      'keydown',
      (event) => {
        const pane = this.#pane;
        if (!pane || !this.#current()) return;
        const key = asKeyboardEvent(event);
        pane.arrow =
          key &&
          (key.key === 'ArrowUp' || key.key === 'ArrowDown') &&
          pane.root.contains(asElement(event.target))
            ? key
            : undefined;
      },
      cloneInto({ capture: true, passive: true }, window),
    );
    this.sync();
  }

  #outlineRoot(state = readerSidebarState(this.reader)): HTMLElement | null {
    if (
      !state?.outline?.length ||
      readerOpenSidebarPane(state) !== 'outline' ||
      this.document.hidden
    )
      return null;
    const root = this.document.getElementById('outlineView');
    return root && !readerSidebarTargetHidden(root) && visibleElement(this.window, root)
      ? root
      : null;
  }

  #sameView(pane: FollowPane, source: Presentation | null): boolean {
    return (
      !!source &&
      pane.view === source.view &&
      pane.window === source.window &&
      pane.document === source.document
    );
  }

  #paneCurrent(pane: FollowPane): boolean {
    return (
      this.#pane === pane &&
      this.#current() &&
      this.#outlineRoot() === pane.root &&
      this.#sameView(pane, activePresentation(this.reader))
    );
  }

  #sample() {
    if (!this.#current()) return null;
    const state = readerSidebarState(this.reader);
    const data = state?.outline;
    const root = data?.length ? this.#outlineRoot(state) : null;
    const source = root ? activePresentation(this.reader) : null;
    return root && source && data ? { root, source, data } : null;
  }

  sync(render = false): void {
    let sample = this.#sample();
    let pane = this.#pane;
    if (pane && (!sample || pane.root !== sample.root || !this.#sameView(pane, sample.source))) {
      this.#retirePane();
      if (this.#pane) return;
      sample = this.#sample();
      pane = null;
    }
    if (!sample) return;
    const { root, source, data } = sample;
    if (!pane) {
      const next: FollowPane = { ...source, root, lifetime: new CleanupScope() };
      this.#pane = pane = next;
      try {
        watchView(next, () => {
          if (this.#pane === next) this.#request();
        });
      } catch (error) {
        const failure = new CleanupFailure();
        failure.record(error);
        if (this.#pane === next) failure.run(() => this.#retirePane());
        failure.rethrow();
      }
    }
    if (this.#pane !== pane || !this.#current()) return;
    if (!render) {
      if (pane.row && !root.contains(pane.row)) pane.index = undefined;
      if (pane.index?.data !== data || pane.moved?.()) this.#request();
      else if (pane.row) this.#patchReveal(pane);
      return;
    }
    pane.moved = captureOutlineMotion(pane.view, pane.window, pane.document);
    const { entries } =
      pane.index?.data === data
        ? pane.index
        : (pane.index = { data, entries: outlineEntries(data) });
    const compare = outlineReadingPosition(pane.view, pane.window, pane.document);
    const selected = compare
      ? this.select(entries, (candidate, other) => {
          const location = entries[candidate]?.item.location;
          const reference = other === null ? null : entries[other]?.item.location;
          return location && (other === null || reference)
            ? compare(location, reference ?? null)
            : null;
        })
      : null;
    if (!this.#paneCurrent(pane) || readerSidebarState(this.reader)?.outline !== data) {
      this.#request();
      return;
    }
    const row = renderedRow(root, entries, selected);
    if (!row) {
      this.#clear(pane);
      return;
    }
    const changed = pane.row !== row;
    if (changed) {
      if (pane.row && !isDeadObject(pane.row)) pane.row.removeAttribute(CURRENT);
      if (!pane.row) root.setAttribute(FOLLOW, '');
      pane.row = row;
      row.setAttribute(CURRENT, '');
    }
    this.#patchReveal(pane);
    if (changed && this.#pane === pane) revealNearest(this.window, root, row);
  }

  #patchReveal(pane: FollowPane): void {
    const { root, reveal } = pane;
    const row = root.querySelector<HTMLElement>('.item.active');
    if (row === reveal?.row) return;
    pane.reveal = undefined;
    reveal?.dispose();
    if (this.#pane !== pane || !row || typeof row.scrollIntoView !== 'function') return;
    const dispose = fenceNativeReveal(
      row,
      this.window,
      () =>
        !pane.arrow?.eventPhase &&
        this.#paneCurrent(pane) &&
        root.contains(row) &&
        row.classList.contains('active'),
    );
    if (this.#pane === pane) pane.reveal = { row, dispose };
    else dispose();
  }

  #clear(pane: FollowPane): void {
    const { root, row, reveal } = pane;
    pane.row = pane.reveal = pane.arrow = undefined;
    if (!row) return;
    release([
      () => reveal?.dispose(),
      () => {
        if (!isDeadObject(root)) root.removeAttribute(FOLLOW);
      },
      () => {
        if (!isDeadObject(row)) row.removeAttribute(CURRENT);
      },
    ]);
  }

  #retirePane(): void {
    const pane = this.#pane;
    this.#pane = null;
    if (!pane) return;
    const failure = new CleanupFailure();
    failure.run(() => this.#clear(pane));
    pane.lifetime.dispose(failure);
    failure.rethrow();
  }

  dispose(): void {
    const frame = this.#frame;
    this.#frame = undefined;
    const failure = new CleanupFailure();
    this.#lifetime.dispose(failure);
    failure.run(() => this.#retirePane());
    if (frame && !isDeadObject(this.window))
      failure.run(() => this.window.cancelAnimationFrame(frame.id));
    failure.rethrow();
  }
}

/** Observes the exact current Reader sidebar and displayed view without acquiring any input hooks. */
export function observeReaderOutline(
  reader: ReaderRuntime,
  select: SelectOutlineEntry,
  reportError: (error: unknown) => void,
): Cleanup {
  const timerWindow = readerOwnerWindow(reader) ?? readerWindow(reader);
  if (!timerWindow || isDeadObject(timerWindow) || timerWindow.closed) return () => {};
  let surface: OutlineSurface | null = null;
  let disposed = false;
  const retire = (): void => {
    const previous = surface;
    surface = null;
    previous?.dispose();
  };
  const poll = (): void => {
    if (disposed) return;
    try {
      const window = readerWindow(reader) as (Window & typeof globalThis) | undefined;
      const document =
        window && !isDeadObject(window) && !window.closed && !readerIsClosed(reader)
          ? window.document
          : null;
      if (surface && (surface.window !== window || surface.document !== document)) retire();
      if (disposed) return;
      if (surface) surface.sync();
      else if (window && document?.head && document.body) {
        const next = new OutlineSurface(window, document, reader, select, reportError);
        surface = next;
        try {
          next.start();
        } catch (error) {
          const failure = new CleanupFailure();
          failure.record(error);
          if (surface === next) failure.run(retire);
          failure.rethrow();
        }
      }
    } catch (error) {
      reportError(error);
    }
  };
  // The owner survives replaced Reader documents and dropped native notifications.
  const timer = timerWindow.setInterval(poll, 250);
  poll();
  return () => {
    if (disposed) return;
    disposed = true;
    release([
      retire,
      () => {
        if (!isDeadObject(timerWindow)) timerWindow.clearInterval(timer);
      },
    ]);
  };
}

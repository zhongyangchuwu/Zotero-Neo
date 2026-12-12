import { CleanupFailure } from '../../core/cleanup';
import {
  cloneInto,
  cloneIntoWithFunctions,
  isDeadObject,
  nativeObjectIdentity,
} from '../../platform/cross-compartment';
import { asElement, asKeyboardEvent } from '../../platform/dom';
import type { ReaderNativeOutlineEntry, ReaderRuntime } from './contracts';
import { readerIsClosed, readerOwnerWindow, readerWindow } from './host';
import { outlineReadingPosition } from './outline-follow-position';
import { readerPresentationView } from './presentation';
import type { NativeReaderRuntime, NativeReaderViewRuntime } from './private-types';
import { readerOutlineMutation, readerSidebarState } from './sidebar';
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

type Cleanup = () => void;

function release(cleanups: readonly Cleanup[]): void {
  const failure = new CleanupFailure();
  for (const cleanup of cleanups) failure.run(cleanup);
  failure.rethrow();
}

function listen(
  cleanups: Cleanup[],
  target: EventTarget,
  event: string,
  listener: EventListener,
  options: boolean | AddEventListenerOptions = false,
): void {
  const capture = typeof options === 'boolean' ? options : options.capture;
  cleanups.push(() => {
    if (!isDeadObject(target)) target.removeEventListener(event, listener, capture);
  });
  target.addEventListener(event, listener, options);
}

interface Presentation {
  readonly view: NativeReaderViewRuntime;
  readonly window: Window;
  readonly document: Document;
  dispose?: Cleanup;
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
function watchView(presentation: Presentation, request: () => void): Cleanup {
  const { document } = presentation;
  const window = presentation.window as Window & typeof globalThis;
  const cleanups: Cleanup[] = [];
  const sections = document.querySelector('body > .sections');
  let trailing: number | undefined;
  let generation = 0;
  let retired = false;
  const motion = (): void => {
    if (retired || isDeadObject(window) || window.document !== document) return;
    request();
    if (!sections || retired) return;
    const pending = ++generation;
    if (trailing !== undefined) window.clearTimeout(trailing);
    // Scrolled EPUB publishes its native start range after the scroll event.
    trailing = window.setTimeout(() => {
      if (pending === generation) {
        trailing = undefined;
        request();
      }
    }, 240);
  };
  const dispose = (): void => {
    if (retired) return;
    retired = true;
    generation += 1;
    release(cleanups.splice(0));
  };
  try {
    cleanups.push(() => {
      if (trailing !== undefined && !isDeadObject(window)) window.clearTimeout(trailing);
    });
    listen(cleanups, window, 'scroll', motion, cloneInto({ capture: true, passive: true }, window));
    listen(cleanups, window, 'resize', motion);
    if (window.ResizeObserver) {
      const size = new window.ResizeObserver(motion);
      cleanups.push(() => size.disconnect());
      size.observe(document.getElementById('viewer') ?? document.body);
      const container = document.getElementById('viewerContainer');
      if (container) size.observe(container);
    }
    if (sections) {
      // Paginated EPUB moves by CSS offsets without firing scroll.
      const pagination = new window.MutationObserver(motion);
      cleanups.push(() => pagination.disconnect());
      pagination.observe(
        sections,
        cloneInto({ childList: true, attributes: true, attributeFilter: ['style'] }, window),
      );
    }
    return dispose;
  } catch (error) {
    const failure = new CleanupFailure();
    failure.record(error);
    failure.run(dispose);
    failure.rethrow();
    throw error;
  }
}

/** Seize only the active row's delayed native reveal, never a prototype or native selection. */
function fenceNativeReveal(row: HTMLElement, window: Window, suppress: () => boolean): Cleanup {
  const native = nativeObjectIdentity(row);
  const original = native.scrollIntoView;
  const descriptor = Object.getOwnPropertyDescriptor(native, 'scrollIntoView');
  let owned = true;
  const { scrollIntoView } = cloneIntoWithFunctions(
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
  );
  const wrapper = nativeObjectIdentity(scrollIntoView);
  Object.defineProperty(native, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: wrapper,
  });
  return () => {
    owned = false;
    if (
      isDeadObject(native) ||
      Object.getOwnPropertyDescriptor(native, 'scrollIntoView')?.value !== wrapper
    )
      return;
    if (descriptor) Object.defineProperty(native, 'scrollIntoView', descriptor);
    else Reflect.deleteProperty(native, 'scrollIntoView');
  };
}

interface Highlight {
  readonly root: HTMLElement;
  row: HTMLElement;
  reveal?: { readonly row: HTMLElement; readonly dispose: Cleanup };
}

class OutlineSurface {
  readonly #cleanups: Cleanup[] = [];
  #view: Presentation | null = null;
  #index: { data: readonly ReaderNativeOutlineEntry[]; entries: OutlineEntry[] } | null = null;
  #highlight: Highlight | null = null;
  #style: HTMLStyleElement | null = null;
  #arrow: KeyboardEvent | null = null;
  #frame: number | null = null;
  #disposed = false;

  constructor(
    readonly window: Window & typeof globalThis,
    readonly document: Document,
    readonly reader: ReaderRuntime,
    readonly select: SelectOutlineEntry,
    readonly reportError: (error: unknown) => void,
  ) {}

  #current(): boolean {
    return (
      !this.#disposed &&
      !isDeadObject(this.window) &&
      !readerIsClosed(this.reader) &&
      readerWindow(this.reader) === this.window &&
      this.window.document === this.document
    );
  }

  readonly #request = (): void => {
    if (!this.#current() || this.#frame !== null) return;
    this.#frame = this.window.requestAnimationFrame(() => {
      this.#frame = null;
      try {
        this.sync(true);
      } catch (error) {
        release([() => this.#clear(), () => this.reportError(error)]);
      }
    });
  };

  start(): void {
    const { window, document } = this;
    const observer = new window.MutationObserver((records) => {
      if (!this.#current()) return;
      const changed = records.some(readerOutlineMutation);
      if (changed) this.#index = null;
      if (
        !changed &&
        !records.some(
          (record) =>
            record.type === 'attributes' && !!asElement(record.target)?.closest('#outlineView'),
        )
      )
        return;
      // Patch the new native active row in this observer turn, before its delayed effect runs.
      try {
        if (this.#highlight) this.#patchReveal(this.#highlight);
      } catch (error) {
        this.reportError(error);
      }
      this.#request();
    });
    this.#cleanups.push(() => observer.disconnect());
    observer.observe(
      document.body,
      cloneInto(
        {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['class', 'id', 'aria-label'],
        },
        window,
      ),
    );
    for (const event of ['focusin', 'visibilitychange'])
      listen(this.#cleanups, document, event, this.#request, true);
    listen(this.#cleanups, window, 'resize', this.#request);
    listen(
      this.#cleanups,
      document,
      'keydown',
      (event) => {
        if (!this.#current()) return;
        const key = asKeyboardEvent(event);
        this.#arrow =
          key &&
          (key.key === 'ArrowUp' || key.key === 'ArrowDown') &&
          this.#highlight?.root.contains(asElement(event.target))
            ? key
            : null;
      },
      cloneInto({ capture: true, passive: true }, window),
    );
    this.sync(false);
  }

  sync(render: boolean): void {
    if (!this.#current()) return;
    const state = readerSidebarState(this.reader);
    const root = this.document.getElementById('outlineView');
    const data = state?.outline;
    const next =
      state?.sidebarOpen &&
      state.sidebarView === 'outline' &&
      !this.document.hidden &&
      data?.length &&
      root &&
      !root.closest('.viewWrapper.hidden') &&
      visibleElement(this.window, root)
        ? activePresentation(this.reader)
        : null;
    const previous = this.#view;
    const changed =
      previous?.view !== next?.view ||
      previous?.window !== next?.window ||
      previous?.document !== next?.document;
    if (changed) {
      this.#view = null;
      release([() => this.#clear(), () => previous?.dispose?.()]);
      if (next && this.#current()) {
        this.#view = next;
        try {
          const stop = watchView(next, () => {
            if (this.#view === next) this.#request();
          });
          if (this.#view === next) next.dispose = stop;
          else stop();
        } catch (error) {
          if (this.#view === next) this.#view = null;
          throw error;
        }
      }
    }
    if (!this.#current()) return;
    if (!next || !root || !data) {
      this.#index = null;
      return;
    }
    if (!render) {
      if (
        changed ||
        this.#index?.data !== data ||
        (this.#highlight && this.#highlight.root !== root)
      )
        this.#request();
      else if (this.#highlight) this.#patchReveal(this.#highlight);
      return;
    }
    const { entries } =
      this.#index?.data === data
        ? this.#index
        : (this.#index = { data, entries: outlineEntries(data) });
    const compare = outlineReadingPosition(next.view, next.window, next.document);
    const selected = compare
      ? this.select(entries, (candidate, other) => {
          const location = entries[candidate]?.item.location;
          const reference = other === null ? null : entries[other]?.item.location;
          return location && (other === null || reference)
            ? compare(location, reference ?? null)
            : null;
        })
      : null;
    const row = renderedRow(root, entries, selected);
    if (!this.#current()) return;
    if (!row || this.#highlight?.root !== root) this.#clear();
    if (!row || this.#highlight?.row === row) return;
    if (this.#highlight) {
      if (!isDeadObject(this.#highlight.row)) this.#highlight.row.removeAttribute(CURRENT);
      this.#highlight.row = row;
    } else {
      this.#highlight = { root, row };
      root.setAttribute(FOLLOW, '');
    }
    if (!this.#style) {
      const style = this.document.createElement('style');
      style.textContent = STYLE;
      this.#style = style;
      this.#cleanups.push(() => {
        if (!isDeadObject(style)) style.remove();
      });
      this.document.head.append(style);
    }
    row.setAttribute(CURRENT, '');
    this.#patchReveal(this.#highlight);
    revealNearest(this.window, root, row);
  }

  #patchReveal(highlight: Highlight): void {
    const { root, reveal } = highlight;
    const row = root.isConnected ? root.querySelector<HTMLElement>('.item.active') : null;
    if (row === reveal?.row) return;
    highlight.reveal = undefined;
    reveal?.dispose();
    if (this.#highlight !== highlight || !row || typeof row.scrollIntoView !== 'function') return;
    const dispose = fenceNativeReveal(row, this.window, () => {
      if (
        this.#highlight !== highlight ||
        this.#arrow?.eventPhase ||
        !this.#current() ||
        !root.isConnected ||
        !root.contains(row) ||
        !row.classList.contains('active')
      )
        return false;
      const state = readerSidebarState(this.reader);
      return (
        !!state?.sidebarOpen &&
        state.sidebarView === 'outline' &&
        !root.closest('.viewWrapper.hidden')
      );
    });
    if (this.#highlight === highlight) highlight.reveal = { row, dispose };
    else dispose();
  }

  #clear(): void {
    const highlight = this.#highlight;
    this.#highlight = null;
    this.#arrow = null;
    if (!highlight) return;
    const { root, row, reveal } = highlight;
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

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const view = this.#view;
    const frame = this.#frame;
    this.#view = null;
    this.#frame = null;
    this.#index = null;
    this.#style = null;
    release([
      () => {
        if (frame !== null && !isDeadObject(this.window)) this.window.cancelAnimationFrame(frame);
      },
      () => this.#clear(),
      () => view?.dispose?.(),
      ...this.#cleanups.splice(0),
    ]);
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
      if (surface) surface.sync(false);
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

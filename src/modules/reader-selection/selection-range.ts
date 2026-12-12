import { CleanupFailure } from '../../core/cleanup';
import {
  beginReaderTextSelection,
  decorateReaderSelection,
  firstReaderTextPosition,
  readerTextParagraphs,
  readerSelectionIsFiltered,
  readerTextNodeAllowed,
  readerTextBoundaryPosition,
  readerTextSpans,
} from '../../toolkit/reader';
import { indexedStructuralTextPosition } from './text-boundary-motion';
import { buildMappedTextIndex, mappedTextContains, type MappedTextIndex } from './token-boundaries';
import { isDeadObject } from '../../platform/cross-compartment';
import { PDF_SELECTION_CURSOR_STYLE } from '../../ui/react/shells/reader';
import type { FlashIntent, FlashSelectionTarget } from './flash';
import { verticalTextPosition } from './text-motion';
import {
  readerTokens,
  isTextNode,
  liveTextPointer,
  setTextSelection,
  textPointer,
  tokenAtPointer,
  selectionToToken,
  tokenSelectionChoices,
  horizontalTokenSelection,
  tokenFocusUsesStart,
  compareTextPointers,
  type DirectedTokenSelection,
  type SourceToken,
} from './token-motion';
import type { PdfWindow, ReaderMode } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';

interface ReaderSelectionRangeHost {
  readonly isCurrent: (pdfWindow: PdfWindow) => boolean;
  readonly captureView: (pdfWindow: PdfWindow) => () => boolean;
  readonly themeRoot: (root: HTMLElement) => () => void;
  readonly mode: () => ReaderMode;
  readonly setModeVisual: () => void;
  readonly invalidateNativeSelection: () => void;
  readonly noteOwner: () => void;
  readonly updateIndicator: () => void;
  readonly scrollContainer: (pdfWindow: PdfWindow) => HTMLElement;
  readonly scrollBy: (pdfWindow: PdfWindow, x: number, y: number) => void;
  readonly openFlash: (pdfWindow: PdfWindow, intent: FlashIntent) => void;
}

interface SelectionView {
  readonly window: PdfWindow;
  readonly document: Document;
  readonly current: () => boolean;
  style?: SelectionStyleLease;
}

interface RangeAnchor {
  readonly view: SelectionView;
  pointer: Pointer;
  preferredX: number | null;
}

interface SelectionStyleLease {
  dispose?: () => void;
  cursor?: { readonly root: HTMLElement; untheme?: () => void };
}

/**
 * Owns Neo's temporary DOM range, not Zotero's semantic native selection.
 * Actions capture a view before querying or modifying its selection.
 */
export class ReaderSelectionRange {
  readonly #host: ReaderSelectionRangeHost;
  #anchor: RangeAnchor | null = null;
  #filter: { window: PdfWindow; release: () => void } | null = null;
  #disposed = false;
  #views = new Map<PdfWindow, SelectionView>();

  constructor(host: ReaderSelectionRangeHost) {
    this.#host = host;
  }

  enter(pdfWindow: PdfWindow): void {
    const view = this.#capture(pdfWindow);
    if (!view) return;
    this.#anchor = null;
    this.#releaseFilter();
    if (!view.current() || this.#anchor) return;
    const selection = pdfWindow.getSelection();
    const anchor =
      selection &&
      !selection.isCollapsed &&
      textPointer(selection.anchorNode, selection.anchorOffset);
    if (anchor && liveTextPointer(anchor, view.document)) {
      this.#startVisual(view, anchor);
    } else if (view.current()) this.#host.openFlash(pdfWindow, 'visual-start');
  }

  activateFlashTarget(
    intent: FlashIntent,
    pdfWindow: PdfWindow,
    target: FlashSelectionTarget,
  ): void {
    const view = this.#capture(pdfWindow);
    if (!view) return;
    const { start, end } = target;
    const live = (): boolean =>
      liveTextPointer(start, view.document) && liveTextPointer(end, view.document);
    const selection = pdfWindow.getSelection();
    if (!selection || !live() || !view.current()) return;
    const previous = this.#anchor;
    const previousPointer = previous?.pointer;
    this.#host.invalidateNativeSelection();
    if (
      !view.current() ||
      this.#anchor !== previous ||
      previous?.pointer !== previousPointer ||
      !live()
    )
      return;
    if (intent === 'visual-start') {
      this.#startVisual(view, start, end);
      return;
    }
    if (this.#host.mode() !== 'visual') return;
    const owner = this.#ensureAnchor(view);
    if (!owner) return;
    const anchor = owner.pointer;
    const previousFocus = textPointer(selection.focusNode, selection.focusOffset) ?? anchor;
    const forward = compareTextPointers(anchor, previousFocus) <= 0;
    const useStart = tokenFocusUsesStart(target, anchor, forward);
    const focus = useStart ? start : end;
    const tokens = readerTokens(pdfWindow, [anchor, focus]);
    const index = tokenAtPointer(tokens, focus, useStart ? 'start' : 'end');
    const next = index === null ? null : selectionToToken(tokens, anchor, previousFocus, index);
    this.#commit(view, owner, anchor, next ?? { anchor, focus }, null, tokens);
  }

  /** Moves the active token while retaining the whole anchor token when crossing it. */
  extendByToken(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#extend(pdfWindow, direction, 'token');
  }

  /** Chooses the nearest complete-token endpoint on the next visual line. */
  extendByTokenLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#extend(pdfWindow, direction, 'token-line');
  }

  extendByLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#extend(pdfWindow, direction, 'line');
  }

  modify(
    pdfWindow: PdfWindow,
    direction: 'forward' | 'backward',
    granularity: 'character' | 'word' | 'sentence' | 'paragraph',
    prepared?: readonly MappedTextIndex[] | null,
  ): void {
    this.#modify(pdfWindow, direction, granularity, prepared);
  }

  extendLineBoundary(pdfWindow: PdfWindow, end: boolean): void {
    this.#modify(pdfWindow, end ? 'forward' : 'backward', 'lineboundary');
  }

  swapEnds(pdfWindow: PdfWindow): void {
    const view = this.#capture(pdfWindow);
    if (!view) return;
    const owner = this.#ensureAnchor(view);
    const selection = pdfWindow.getSelection();
    if (!owner || !selection?.rangeCount || selection.isCollapsed) return;
    const anchor = owner.pointer;
    const range = selection.getRangeAt(0);
    const atStart = anchor.textNode === range.startContainer && anchor.offset === range.startOffset;
    const next = textPointer(
      atStart ? range.endContainer : range.startContainer,
      atStart ? range.endOffset : range.startOffset,
    );
    if (next) this.#commit(view, owner, anchor, { anchor: next, focus: anchor }, null);
  }

  /** Reuse tokens only inside the same synchronous action; never retain a full-document index. */
  refresh(pdfWindow: PdfWindow, autoPan: boolean, actionTokens?: readonly SourceToken[]): void {
    const view = this.#capture(pdfWindow);
    if (view) this.#refresh(view, autoPan, actionTokens);
  }

  leave(): void {
    this.#anchor = null;
    const views = this.#views;
    this.#views = new Map();
    const failure = new CleanupFailure();
    failure.run(() => this.#releaseFilter());
    for (const { style } of views.values()) if (style) failure.run(() => this.#releaseStyle(style));
    failure.rethrow();
  }

  dispose(): void {
    this.#disposed = true;
    this.leave();
  }

  releaseView(pdfWindow: PdfWindow): void {
    const view = this.#views.get(pdfWindow);
    this.#views.delete(pdfWindow);
    if (view && this.#anchor?.view === view) this.#anchor = null;
    const failure = new CleanupFailure();
    failure.run(() => this.#releaseFilter(pdfWindow));
    if (view?.style) {
      const { style } = view;
      failure.run(() => this.#releaseStyle(style));
    }
    failure.rethrow();
  }

  #capture(window: PdfWindow): SelectionView | null {
    const views = this.#views;
    const previous = views.get(window);
    if (previous?.current()) return previous;
    if (this.#disposed || isDeadObject(window) || !this.#host.isCurrent(window)) return null;
    const document = window.document;
    const captured = this.#host.captureView(window);
    const live = (): boolean =>
      !this.#disposed &&
      !isDeadObject(window) &&
      this.#host.isCurrent(window) &&
      captured() &&
      window.document === document;
    if (!live() || this.#views !== views || views.get(window) !== previous) return null;
    if (previous) this.releaseView(window);
    if (!live() || this.#views !== views || views.has(window)) return null;
    const view: SelectionView = {
      window,
      document,
      current: () =>
        this.#views === views &&
        views.get(window) === view &&
        live() &&
        this.#views.get(window) === view,
    };
    views.set(window, view);
    return view;
  }

  #releaseFilter(window?: PdfWindow): void {
    const filter = this.#filter;
    if (!filter || (window && filter.window !== window)) return;
    this.#filter = null;
    filter.release();
  }

  #startVisual(view: SelectionView, pointer: Pointer, focus?: Pointer): void {
    if (!view.current() || !liveTextPointer(pointer, view.document)) return;
    const owner: RangeAnchor = { view, pointer, preferredX: null };
    this.#anchor = owner;
    this.#releaseFilter();
    if (!this.#ownsAnchor(view, owner, pointer)) return;
    const release = beginReaderTextSelection(view.window, pointer.textNode);
    if (!this.#ownsAnchor(view, owner, pointer)) {
      release?.();
      return;
    }
    if (release) this.#filter = { window: view.window, release };
    this.#host.setModeVisual();
    if (!this.#ownsAnchor(view, owner, pointer)) return;
    if (focus) this.#commit(view, owner, pointer, { anchor: pointer, focus }, null);
    else this.#refresh(view, true);
  }

  #anchorFor(view: SelectionView): RangeAnchor | null {
    const owner = this.#anchor;
    return owner?.view === view && liveTextPointer(owner.pointer, view.document) ? owner : null;
  }

  #ensureAnchor(view: SelectionView): RangeAnchor | null {
    const previous = this.#anchor;
    const owner = this.#anchorFor(view);
    if (owner) {
      this.#normalizeFocus(view, owner);
      return view.current() && this.#anchor === owner ? owner : null;
    }
    const selection = view.window.getSelection();
    const native = selection && textPointer(selection.anchorNode, selection.anchorOffset);
    const pointer = liveTextPointer(native, view.document)
      ? native
      : firstReaderTextPosition(view.window);
    if (!view.current() || this.#anchor !== previous) return null;
    this.#anchor = pointer ? { view, pointer, preferredX: null } : null;
    return this.#anchor;
  }

  #ownsAnchor(view: SelectionView, owner: RangeAnchor, at: Pointer): boolean {
    return view.current() && this.#anchor === owner && owner.pointer === at;
  }

  #extend(window: PdfWindow, direction: -1 | 1, motion: 'token' | 'line' | 'token-line'): void {
    const view = this.#capture(window);
    if (view) this.#extendCaptured(view, direction, motion);
  }

  #extendCaptured(
    view: SelectionView,
    direction: -1 | 1,
    motion: 'token' | 'line' | 'token-line',
    invalidate = true,
  ): void {
    if (!view.current()) return;
    const owner = this.#ensureAnchor(view);
    const selection = view.window.getSelection();
    const focus = selection && textPointer(selection.focusNode, selection.focusOffset);
    if (!owner || !focus) return;
    const anchor = owner.pointer;
    const spans = motion === 'token-line' ? readerTextSpans(view.window) : undefined;
    const tokens =
      motion === 'line' ? undefined : readerTokens(view.window, [anchor, focus], spans);
    let next: DirectedTokenSelection | null | undefined;
    let preferredX: number | null = null;
    if (motion === 'token' && tokens) {
      next = horizontalTokenSelection(tokens, anchor, focus, direction);
    } else {
      const choices = tokens && tokenSelectionChoices(tokens, anchor, focus);
      const target = verticalTextPosition(
        view.window,
        focus,
        direction,
        owner.preferredX,
        choices?.map((choice) => choice.focus),
        spans,
      );
      if (target) {
        preferredX = target.preferredX;
        next = choices
          ? choices.find((choice) => choice.focus === target.pointer)
          : { anchor, focus: target.pointer };
      }
    }
    if (
      !next ||
      !this.#ownsAnchor(view, owner, anchor) ||
      !liveTextPointer(next.anchor, view.document) ||
      !liveTextPointer(next.focus, view.document)
    )
      return;
    if (invalidate) this.#host.invalidateNativeSelection();
    this.#commit(view, owner, anchor, next, preferredX, tokens);
  }

  #modify(
    window: PdfWindow,
    direction: 'forward' | 'backward',
    granularity: 'character' | 'word' | 'sentence' | 'paragraph' | 'lineboundary',
    prepared?: readonly MappedTextIndex[] | null,
  ): void {
    const view = this.#capture(window);
    if (!view) return;
    const owner = this.#ensureAnchor(view);
    const anchor = owner?.pointer;
    if (owner) owner.preferredX = null;
    if (!view.current() || this.#anchor !== owner) return;
    this.#host.invalidateNativeSelection();
    if (!view.current() || this.#anchor !== owner || owner?.pointer !== anchor) return;
    const selection = window.getSelection();
    if (granularity === 'sentence' || granularity === 'paragraph') {
      const focus = selection && textPointer(selection.focusNode, selection.focusOffset);
      const paragraphs = prepared ?? readerTextParagraphs(window)?.map(buildMappedTextIndex);
      const current = focus && paragraphs?.findIndex((index) => mappedTextContains(index, focus));
      if (owner && anchor && focus && paragraphs && current != null && current >= 0) {
        const target = indexedStructuralTextPosition(
          paragraphs,
          focus,
          direction,
          granularity,
          current,
        );
        if (target) {
          this.#commit(view, owner, anchor, { anchor, focus: target }, null);
          return;
        }
        if (!prepared) {
          this.#refresh(view, true);
          return;
        }
      }
      this.#extendCaptured(view, direction === 'forward' ? 1 : -1, 'token', false);
      return;
    }
    if (view.current() && this.#anchor === owner && owner?.pointer === anchor) {
      selection?.modify('extend', direction, granularity);
      if (this.#anchor === owner && owner?.pointer === anchor) this.#refresh(view, true);
    }
  }

  /** All directed ranges commit through the same exact-view and live-source fences. */
  #commit(
    view: SelectionView,
    owner: RangeAnchor,
    previous: Pointer,
    { anchor, focus }: DirectedTokenSelection,
    preferredX: number | null,
    tokens?: readonly SourceToken[],
  ): void {
    if (
      !this.#ownsAnchor(view, owner, previous) ||
      !liveTextPointer(anchor, view.document) ||
      !liveTextPointer(focus, view.document)
    )
      return;
    const selection = view.window.getSelection();
    if (!selection || !this.#ownsAnchor(view, owner, previous)) return;
    owner.pointer = anchor;
    owner.preferredX = preferredX;
    setTextSelection(selection, anchor, focus);
    if (this.#ownsAnchor(view, owner, anchor)) this.#refresh(view, true, tokens);
  }

  #normalizeFocus(view: SelectionView, owner: RangeAnchor): void {
    const { window, document } = view;
    if (!readerSelectionIsFiltered(window)) return;
    const selection = window.getSelection();
    const node = selection?.focusNode;
    if (
      !selection ||
      !node ||
      isDeadObject(node) ||
      (isTextNode(node) && readerTextNodeAllowed(window, node))
    )
      return;
    const anchor = owner.pointer;
    const boundary = document.createRange();
    boundary.setStart(node, selection.focusOffset);
    boundary.collapse(true);
    const reverse = boundary.comparePoint(anchor.textNode, anchor.offset) > 0;
    const focus = readerTextBoundaryPosition(
      window,
      node,
      selection.focusOffset,
      reverse ? 'backward' : 'forward',
    );
    if (focus && liveTextPointer(focus, document) && this.#ownsAnchor(view, owner, anchor))
      setTextSelection(selection, anchor, focus);
  }

  #refresh(view: SelectionView, autoPan: boolean, actionTokens?: readonly SourceToken[]): void {
    if (!view.current()) return;
    const { window, document } = view;
    const cursor = view.style?.cursor?.root;
    if (cursor && !isDeadObject(cursor)) cursor.replaceChildren();
    if (!view.current() || this.#host.mode() !== 'visual') return;
    const lease = this.#style(view);
    if (!lease) return;
    const current = view.current;
    const owner = this.#anchorFor(view);
    if (owner) this.#normalizeFocus(view, owner);
    const selection = window.getSelection();
    const anchor = owner?.pointer;
    const focus = (selection && textPointer(selection.focusNode, selection.focusOffset)) ?? anchor;
    if (!focus || !liveTextPointer(focus, document) || !current()) return;
    const range = document.createRange();
    range.setStart(focus.textNode, focus.offset);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;

    const tokens = actionTokens ?? readerTokens(window, anchor ? [focus, anchor] : [focus]);
    const forward = !anchor || compareTextPointers(anchor, focus) <= 0;
    const token = tokenAtPointer(tokens, focus, forward ? 'end' : 'start');
    if (token !== null) this.#showActiveToken(view, tokens[token]!, current, lease);
    if (!current()) return;
    this.#host.noteOwner();
    if (!current()) return;
    this.#host.updateIndicator();
    if (!autoPan || !current()) return;
    const container = this.#host.scrollContainer(window);
    if (!current()) return;
    if (rect.top < 20) this.#host.scrollBy(window, 0, rect.top - 40);
    else if (rect.bottom > container.clientHeight - 20)
      this.#host.scrollBy(window, 0, rect.bottom - container.clientHeight + 40);
  }

  #style(view: SelectionView): SelectionStyleLease | undefined {
    if (view.style) return view.style.dispose ? view.style : undefined;
    const lease: SelectionStyleLease = {};
    view.style = lease;
    try {
      const dispose = decorateReaderSelection(view.window);
      if (view.current()) {
        lease.dispose = dispose;
        return lease;
      }
      dispose();
    } finally {
      if (!lease.dispose) delete view.style;
    }
  }

  #showActiveToken(
    view: SelectionView,
    { start, end }: SourceToken,
    current: () => boolean,
    lease: SelectionStyleLease,
  ): void {
    if (
      !current() ||
      !liveTextPointer(start, view.document) ||
      !liveTextPointer(end, view.document)
    )
      return;
    const range = view.document.createRange();
    range.setStart(start.textNode, start.offset);
    range.setEnd(end.textNode, end.offset);
    for (const rect of Array.from(range.getClientRects() ?? [])) {
      if (!current()) return;
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)
      )
        continue;
      const root = lease.cursor
        ? lease.cursor.untheme && lease.cursor.root
        : this.#mountCursor(view.document, lease, current);
      if (!root || isDeadObject(root)) return;
      const marker = view.document.createElement('span');
      marker.dataset.zvCursor = 'token';
      marker.setAttribute('aria-hidden', 'true');
      marker.style.cssText = PDF_SELECTION_CURSOR_STYLE;
      marker.style.left = `${rect.left}px`;
      marker.style.top = `${rect.top}px`;
      marker.style.width = `${rect.width}px`;
      marker.style.height = `${rect.height}px`;
      if (!current()) return;
      try {
        root.appendChild(marker);
      } finally {
        if (!current() && !isDeadObject(marker)) marker.remove();
      }
    }
  }

  #mountCursor(
    document: Document,
    lease: SelectionStyleLease,
    current: () => boolean,
  ): HTMLElement | undefined {
    const body = document.body;
    if (!body) return;
    const root = document.createElement('div');
    root.className = 'neo-appearance neo-reader-overlay';
    root.style.display = 'contents';
    const cursor: NonNullable<SelectionStyleLease['cursor']> = { root };
    lease.cursor = cursor;
    const failure = new CleanupFailure();
    failure.run(() => {
      body.appendChild(root);
      if (!current()) return;
      const untheme = this.#host.themeRoot(root);
      if (current()) cursor.untheme = untheme;
      else untheme();
    });
    if (cursor.untheme) return root;
    if (lease.cursor === cursor) delete lease.cursor;
    if (!isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }

  #releaseStyle({ dispose, cursor }: SelectionStyleLease): void {
    const failure = new CleanupFailure();
    failure.run(() => dispose?.());
    failure.run(() => cursor?.untheme?.());
    if (cursor && !isDeadObject(cursor.root)) failure.run(() => cursor.root.remove());
    failure.rethrow();
  }
}

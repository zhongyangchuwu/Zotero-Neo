import { CleanupFailure } from '../../core/cleanup';
import {
  beginReaderTextSelection,
  captureReaderSelection,
  decorateReaderSelection,
  firstReaderTextPosition,
  readerTextParagraphs,
  readerSelectionIsFiltered,
  readerTextNodeAllowed,
  readerTextBoundaryPosition,
  readerTextSpans,
} from '../../toolkit/reader';
import { resolveStructuralTextPosition } from './text-boundary-motion';
import type { MappedTextIndex } from './token-boundaries';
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
  anchor?: Pointer;
  preferredX: number | null;
  releaseFilter?: () => void;
  // null reserves the style while its synchronous host setup can re-enter the range owner.
  releaseStyle?: (() => void) | null;
  cursor?: SelectionCursor;
}

interface SelectionAction {
  readonly view: SelectionView;
  readonly selection: Selection | null;
  readonly current: () => boolean;
  readonly matches: () => boolean;
}

type NativeGranularity = 'character' | 'word' | 'lineboundary';
type NativeMotion = { direction: 'forward' | 'backward'; granularity: NativeGranularity };

interface SelectionCursor {
  readonly root: HTMLElement;
  untheme?: () => void;
}

/**
 * Owns Neo's temporary DOM range, not Zotero's semantic native selection.
 * Actions capture a view before querying or modifying its selection.
 */
export class ReaderSelectionRange {
  readonly #host: ReaderSelectionRangeHost;
  #active: SelectionView | null = null;
  #revision = 0;
  #disposed = false;
  #views = new Map<PdfWindow, SelectionView>();

  constructor(host: ReaderSelectionRangeHost) {
    this.#host = host;
  }

  enter(pdfWindow: PdfWindow): void {
    const action = this.#action(pdfWindow);
    if (!action?.matches()) return;
    this.#clearAnchor();
    const { selection, view } = action;
    const anchor =
      selection &&
      !selection.isCollapsed &&
      textPointer(selection.anchorNode, selection.anchorOffset);
    if (anchor && liveTextPointer(anchor, view.document)) this.#startVisual(action, anchor);
    else {
      this.#releaseFilter();
      if (action.matches()) this.#host.openFlash(pdfWindow, 'visual-start');
    }
  }

  activateFlashTarget(
    intent: FlashIntent,
    pdfWindow: PdfWindow,
    target: FlashSelectionTarget,
  ): void {
    let action = this.#action(pdfWindow);
    if (!action?.selection) return;
    const { start, end } = target;
    if (!this.#rangeIsLive(action, start, end)) return;
    this.#host.invalidateNativeSelection();
    if (!this.#rangeIsLive(action, start, end)) return;
    if (intent === 'visual-start') {
      this.#startVisual(action, start, end);
      return;
    }
    if (this.#host.mode() !== 'visual') return;
    action = this.#prepare(action);
    const anchor = action?.view.anchor;
    if (!action || !anchor) return;
    const previousFocus = this.#focus(action.selection) ?? anchor;
    const useStart = tokenFocusUsesStart(
      target,
      anchor,
      compareTextPointers(anchor, previousFocus) <= 0,
    );
    const focus = useStart ? start : end;
    const tokens = readerTokens(pdfWindow, [anchor, focus]);
    if (!action.current()) return;
    const index = tokenAtPointer(tokens, focus, useStart ? 'start' : 'end');
    const next = index === null ? null : selectionToToken(tokens, anchor, previousFocus, index);
    this.#commit(action, next ?? { anchor, focus }, false, tokens);
  }

  /** Moves the active token while retaining the whole anchor token when crossing it. */
  extendByToken(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#move(pdfWindow, direction, 'token');
  }

  /** Chooses the nearest complete-token endpoint on the next visual line. */
  extendByTokenLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#move(pdfWindow, direction, 'token-line');
  }

  extendByLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    this.#move(pdfWindow, direction, 'line');
  }

  modify(
    pdfWindow: PdfWindow,
    direction: 'forward' | 'backward',
    granularity: 'character' | 'word' | 'sentence' | 'paragraph',
    prepared?: readonly MappedTextIndex[] | null,
  ): void {
    this.#move(pdfWindow, direction === 'forward' ? 1 : -1, granularity, prepared);
  }

  extendLineBoundary(pdfWindow: PdfWindow, end: boolean): void {
    this.#move(pdfWindow, end ? 1 : -1, 'lineboundary');
  }

  swapEnds(pdfWindow: PdfWindow): void {
    const action = this.#prepare(this.#action(pdfWindow));
    const anchor = action?.view.anchor;
    const { selection } = action ?? {};
    if (!action || !anchor || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const atStart = anchor.textNode === range.startContainer && anchor.offset === range.startOffset;
    const next = textPointer(
      atStart ? range.endContainer : range.startContainer,
      atStart ? range.endOffset : range.startOffset,
    );
    if (next) this.#commit(action, { anchor: next, focus: anchor });
  }

  /** Reuse tokens only inside the same synchronous action; never retain a full-document index. */
  refresh(pdfWindow: PdfWindow, autoPan: boolean, actionTokens?: readonly SourceToken[]): void {
    const action = this.#action(pdfWindow);
    if (action) this.#refresh(action, autoPan, actionTokens);
  }

  leave(): void {
    this.#clearAnchor();
    const views = this.#views;
    this.#views = new Map();
    const failure = new CleanupFailure();
    for (const view of views.values()) this.#release(view, failure);
    failure.rethrow();
  }

  dispose(): void {
    this.#disposed = true;
    this.leave();
  }

  releaseView(pdfWindow: PdfWindow): void {
    const view = this.#views.get(pdfWindow);
    this.#views.delete(pdfWindow);
    if (this.#active === view) this.#clearAnchor();
    if (!view) return;
    const failure = new CleanupFailure();
    this.#release(view, failure);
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
    // Retiring the old presentation can synchronously admit its successor.
    if (!live() || this.#views !== views || views.has(window)) return null;
    const view: SelectionView = {
      window,
      document,
      preferredX: null,
      current: () =>
        this.#views === views &&
        views.get(window) === view &&
        live() &&
        this.#views.get(window) === view,
    };
    views.set(window, view);
    return view;
  }

  #release(view: SelectionView, failure: CleanupFailure): void {
    if (view.releaseFilter) failure.run(view.releaseFilter);
    if (view.releaseStyle) failure.run(view.releaseStyle);
    const { cursor } = view;
    failure.run(() => cursor?.untheme?.());
    if (cursor && !isDeadObject(cursor.root)) failure.run(() => cursor.root.remove());
  }

  #releaseFilter(): void {
    for (const view of this.#views.values()) {
      const release = view.releaseFilter;
      if (!release) continue;
      delete view.releaseFilter;
      release();
      return;
    }
  }

  #clearAnchor(): void {
    if (!this.#active) return;
    delete this.#active.anchor;
    this.#active.preferredX = null;
    this.#active = null;
  }

  #setAnchor(view: SelectionView, anchor: Pointer, preferredX: number | null): void {
    if (view !== this.#active) this.#clearAnchor();
    this.#active = view;
    view.anchor = anchor;
    view.preferredX = preferredX;
  }

  #action(window: PdfWindow): SelectionAction | undefined {
    const revision = ++this.#revision;
    const view = this.#capture(window);
    if (view)
      return this.#snapshot(
        view,
        () => this.#revision === revision && view.current() && this.#revision === revision,
      );
  }

  #snapshot(view: SelectionView, current: () => boolean): SelectionAction | undefined {
    if (!current()) return;
    const selection = view.window.getSelection();
    if (!current()) return;
    const matches = selection
      ? captureReaderSelection(view.window, selection)
      : () => view.window.getSelection() === null;
    return { view, selection, current, matches: () => current() && matches() && current() };
  }

  #startVisual(action: SelectionAction, anchor: Pointer, focus?: Pointer): void {
    if (!action.matches()) return;
    this.#releaseFilter();
    const { view } = action;
    if (!this.#rangeIsLive(action, anchor, focus ?? anchor)) return;
    const release = beginReaderTextSelection(view.window, anchor.textNode);
    if (!this.#rangeIsLive(action, anchor, focus ?? anchor)) {
      release?.();
      return;
    }
    if (release) view.releaseFilter = release;
    this.#host.setModeVisual();
    if (!action.matches()) return;
    if (focus) this.#commit(action, { anchor, focus });
    else {
      this.#setAnchor(view, anchor, null);
      this.#refresh(action, true);
    }
  }

  #prepare(action?: SelectionAction): SelectionAction | undefined {
    if (!action?.matches()) return;
    const { view, selection } = action;
    if (liveTextPointer(view.anchor ?? null, view.document)) return this.#normalizeFocus(action);
    const native = selection && textPointer(selection.anchorNode, selection.anchorOffset);
    const anchor = liveTextPointer(native, view.document)
      ? native
      : firstReaderTextPosition(view.window);
    if (!action.matches()) return;
    if (anchor) this.#setAnchor(view, anchor, null);
    else this.#clearAnchor();
    return action;
  }

  #focus(selection: Selection | null): Pointer | null {
    return selection && textPointer(selection.focusNode, selection.focusOffset);
  }

  #move(
    window: PdfWindow,
    direction: -1 | 1,
    motion:
      | 'token'
      | 'token-line'
      | 'line'
      | 'character'
      | 'word'
      | 'lineboundary'
      | 'sentence'
      | 'paragraph',
    prepared?: readonly MappedTextIndex[] | null,
  ): void {
    const action = this.#prepare(this.#action(window));
    if (!action) return;
    const { view, selection } = action;
    const nativeDirection = direction === 1 ? 'forward' : 'backward';
    const structural = motion === 'sentence' || motion === 'paragraph';
    const native = motion === 'character' || motion === 'word' || motion === 'lineboundary';
    if (native) {
      this.#commit(action, { direction: nativeDirection, granularity: motion }, true);
      return;
    }
    if (structural) {
      this.#host.invalidateNativeSelection();
      if (!action.matches()) return;
    }

    const { anchor } = view;
    const focus = this.#focus(selection);
    if (!anchor || !focus) return;
    if (structural) {
      const paragraphs = prepared ?? readerTextParagraphs(window);
      if (!action.current()) return;
      const target = paragraphs
        ? resolveStructuralTextPosition(paragraphs, focus, nativeDirection, motion)
        : undefined;
      if (target) {
        this.#commit(action, { anchor, focus: target });
        return;
      }
      if (!action.matches()) return;
      view.preferredX = null;
      if (target === null && !prepared) {
        this.#refresh(action, true);
        return;
      }
    }
    if (motion !== 'line' && motion !== 'token-line') {
      const tokens = readerTokens(window, [anchor, focus]);
      if (!action.current()) return;
      const next = horizontalTokenSelection(tokens, anchor, focus, direction);
      if (next) this.#commit(action, next, !structural, tokens);
      return;
    }

    const spans = readerTextSpans(window);
    if (!action.current()) return;
    const tokens =
      motion === 'token-line' ? readerTokens(window, [anchor, focus], spans) : undefined;
    const target = verticalTextPosition(
      window,
      focus,
      direction,
      view.preferredX,
      tokens && tokenSelectionChoices(tokens, anchor, focus),
      spans,
    );
    if (target)
      this.#commit(
        action,
        target.selection ?? { anchor, focus: target.pointer },
        true,
        tokens,
        target.preferredX,
      );
  }

  /** Publish Neo's direction and column only after the native selection accepted the move. */
  #commit(
    action: SelectionAction,
    next: DirectedTokenSelection | NativeMotion,
    invalidate = false,
    tokens?: readonly SourceToken[],
    preferredX: number | null = null,
  ): void {
    const updated = this.#write(action, next, invalidate);
    if (!updated) return;
    if ('anchor' in next) this.#setAnchor(action.view, next.anchor, preferredX);
    else action.view.preferredX = null;
    this.#refresh(updated, true, tokens);
  }

  #write(
    action: SelectionAction,
    next: DirectedTokenSelection | NativeMotion,
    invalidate = false,
  ): SelectionAction | undefined {
    const { view, selection, current } = action;
    const directed = 'anchor' in next;
    const ready = () =>
      directed ? this.#rangeIsLive(action, next.anchor, next.focus) : action.matches();
    if (!ready()) return;
    if (invalidate) {
      this.#host.invalidateNativeSelection();
      if (!ready()) return;
    }
    if (directed) {
      if (!selection) return;
      setTextSelection(selection, next.anchor, next.focus);
    } else selection?.modify('extend', next.direction, next.granularity);

    const updated = this.#snapshot(view, current);
    if (!updated || updated.selection !== selection || !updated.matches()) return;
    if (
      directed &&
      (selection?.anchorNode !== next.anchor.textNode ||
        selection.anchorOffset !== next.anchor.offset ||
        selection.focusNode !== next.focus.textNode ||
        selection.focusOffset !== next.focus.offset)
    )
      return;
    return updated;
  }

  #rangeIsLive(action: SelectionAction, anchor: Pointer, focus: Pointer): boolean {
    return (
      action.matches() &&
      liveTextPointer(anchor, action.view.document) &&
      liveTextPointer(focus, action.view.document)
    );
  }

  #normalizeFocus(action: SelectionAction): SelectionAction | undefined {
    const { view, selection } = action;
    const { window, document, anchor } = view;
    if (
      !anchor ||
      !liveTextPointer(anchor, document) ||
      !selection ||
      !readerSelectionIsFiltered(window)
    )
      return action;
    const { focusNode: node, focusOffset: offset } = selection;
    if (!node || isDeadObject(node) || (isTextNode(node) && readerTextNodeAllowed(window, node)))
      return action.matches() ? action : undefined;
    if (!action.matches()) return;
    const boundary = document.createRange();
    boundary.setStart(node, offset);
    boundary.collapse(true);
    const reverse = boundary.comparePoint(anchor.textNode, anchor.offset) > 0;
    const focus = readerTextBoundaryPosition(
      window,
      node,
      offset,
      reverse ? 'backward' : 'forward',
    );
    return focus ? this.#write(action, { anchor, focus }) : action.matches() ? action : undefined;
  }

  #refresh(action: SelectionAction, autoPan: boolean, actionTokens?: readonly SourceToken[]): void {
    if (!action.matches()) return;
    const { view } = action;
    const { window, document } = view;
    const cursor = view.cursor?.root;
    if (cursor && !isDeadObject(cursor)) cursor.replaceChildren();
    if (this.#host.mode() !== 'visual' || !action.matches()) return;
    if (!this.#ensureStyle(view) || !action.matches()) return;
    const updated = this.#normalizeFocus(action);
    if (!updated) return;
    const current = updated.matches;
    const anchor = liveTextPointer(view.anchor ?? null, document) ? view.anchor : undefined;
    const focus = this.#focus(updated.selection) ?? anchor ?? null;
    if (!liveTextPointer(focus, document) || !current()) return;
    const range = document.createRange();
    range.setStart(focus.textNode, focus.offset);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (!current() || !liveTextPointer(focus, document)) return;
    if (!rect.width && !rect.height) return;

    const tokens = actionTokens ?? readerTokens(window, anchor ? [focus, anchor] : [focus]);
    if (!current()) return;
    const forward = !anchor || compareTextPointers(anchor, focus) <= 0;
    const token = tokenAtPointer(tokens, focus, forward ? 'end' : 'start');
    if (token !== null) this.#showActiveToken(view, tokens[token]!, range, current);
    if (!current()) return;
    this.#host.noteOwner();
    if (!current()) return;
    this.#host.updateIndicator();
    if (!autoPan || !current()) return;
    const container = this.#host.scrollContainer(window);
    if (!current()) return;
    if (rect.top < 20) this.#host.scrollBy(window, 0, rect.top - 40);
    else {
      const height = container.clientHeight;
      if (current() && rect.bottom > height - 20)
        this.#host.scrollBy(window, 0, rect.bottom - height + 40);
    }
  }

  #ensureStyle(view: SelectionView): boolean {
    if (view.releaseStyle !== undefined) return view.releaseStyle !== null;
    view.releaseStyle = null;
    try {
      const release = decorateReaderSelection(view.window);
      if (view.current()) {
        view.releaseStyle = release;
        return true;
      }
      release();
      return false;
    } finally {
      if (view.releaseStyle === null) delete view.releaseStyle;
    }
  }

  #showActiveToken(
    view: SelectionView,
    { start, end }: SourceToken,
    range: Range,
    current: () => boolean,
  ): void {
    if (
      !current() ||
      !liveTextPointer(start, view.document) ||
      !liveTextPointer(end, view.document)
    )
      return;
    range.setStart(start.textNode, start.offset);
    range.setEnd(end.textNode, end.offset);
    const rects = range.getClientRects();
    let root: HTMLElement | undefined;
    for (let i = 0; rects && i < rects.length; i++) {
      const rect = rects[i]!;
      if (!current()) return;
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)
      )
        continue;
      root ??= view.cursor
        ? view.cursor.untheme && view.cursor.root
        : this.#mountCursor(view, current);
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

  #mountCursor(view: SelectionView, current: () => boolean): HTMLElement | undefined {
    const { document } = view;
    const body = document.body;
    if (!body) return;
    const root = document.createElement('div');
    root.className = 'neo-appearance neo-reader-overlay';
    root.style.display = 'contents';
    const cursor: SelectionCursor = { root };
    view.cursor = cursor;
    const failure = new CleanupFailure();
    failure.run(() => {
      body.appendChild(root);
      if (!current()) return;
      const untheme = this.#host.themeRoot(root);
      if (current()) cursor.untheme = untheme;
      else untheme();
    });
    if (cursor.untheme) return root;
    if (view.cursor === cursor) delete view.cursor;
    if (!isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
  }
}

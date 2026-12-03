import { CleanupFailure } from '../../core/cleanup';
import {
  beginReaderTextSelection,
  decorateReaderSelection,
  firstReaderTextPosition,
  readerTextParagraphs,
  readerSelectionIsFiltered,
  readerTextNodeAllowed,
  readerTextBoundaryPosition,
} from '../../toolkit/reader';
import { indexedStructuralTextPosition } from './text-boundary-motion';
import { buildMappedTextIndex, mappedTextContains, type MappedTextIndex } from './token-boundaries';
import { isDeadObject } from '../../platform/cross-compartment';
import { PDF_SELECTION_CURSOR_STYLE } from '../../ui/react/shells/reader';
import type { FlashIntent, FlashSelectionTarget } from './flash';
import { verticalTextPosition } from './text-motion';
import {
  readerTokens,
  tokenAtPointer,
  selectionToToken,
  tokenSelectionChoices,
  horizontalTokenSelection,
  sameTextPointer,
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
  readonly showStatus: (message: string, duration?: number) => void;
  readonly scrollContainer: (pdfWindow: PdfWindow) => HTMLElement;
  readonly scrollBy: (pdfWindow: PdfWindow, x: number, y: number) => void;
  readonly openFlash: (pdfWindow: PdfWindow, intent: FlashIntent) => void;
}

function isTextNode(node: Node | null): node is Text {
  return node?.nodeType === 3;
}

interface SelectionStyleLease {
  dispose: (() => void) | null;
  readonly current: () => boolean;
  cursorRoot: HTMLElement | null;
  unthemeCursor: (() => void) | null;
}

/**
 * Owns Neo's temporary DOM Selection compatibility range for Reader Select mode.
 *
 * Zotero's private semantic PDF selection remains authoritative for native mouse selection, but
 * it has no supported mutation seam. This owner therefore keeps only Neo's DOM-range anchor and
 * preferred vertical X while ReaderSession retains mode/input policy and native popup geometry.
 */
export class ReaderSelectionRange {
  readonly #host: ReaderSelectionRangeHost;
  #anchor: Pointer | null = null;
  #anchorWindow: PdfWindow | null = null;
  #anchorCurrent: (() => boolean) | null = null;
  #disposed = false;
  #revision = 0;
  #preferredX: number | null = null;
  #releaseFilter: (() => void) | null = null;
  readonly #styledViews = new Map<PdfWindow, SelectionStyleLease>();

  constructor(host: ReaderSelectionRangeHost) {
    this.#host = host;
  }

  enter(pdfWindow: PdfWindow): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    const releaseFilter = this.#releaseFilter;
    this.#releaseFilter = null;
    releaseFilter?.();
    const selection = pdfWindow.getSelection();
    this.#anchor = null;
    this.#anchorWindow = null;
    this.#anchorCurrent = null;
    this.#preferredX = null;
    if (
      selection &&
      !selection.isCollapsed &&
      isTextNode(selection.anchorNode) &&
      !isDeadObject(selection.anchorNode) &&
      selection.anchorNode.isConnected &&
      selection.anchorNode.ownerDocument === pdfWindow.document
    ) {
      this.#anchor = { textNode: selection.anchorNode, offset: selection.anchorOffset };
      this.#anchorWindow = pdfWindow;
      this.#anchorCurrent = current;
      this.#startFilter(pdfWindow, selection.anchorNode);
      this.#host.setModeVisual();
      if (!this.#current(pdfWindow) || !current() || this.#anchorWindow !== pdfWindow) return;
      this.refresh(pdfWindow, true);
      return;
    }
    if (current()) this.#host.openFlash(pdfWindow, 'visual-start');
  }

  activateFlashTarget(
    intent: FlashIntent,
    pdfWindow: PdfWindow,
    target: FlashSelectionTarget,
  ): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    if (
      isDeadObject(target.start.textNode) ||
      isDeadObject(target.end.textNode) ||
      !target.start.textNode.isConnected ||
      !target.end.textNode.isConnected
    )
      return;
    if (
      target.start.textNode.ownerDocument !== pdfWindow.document ||
      target.end.textNode.ownerDocument !== pdfWindow.document
    )
      return;
    const selection = pdfWindow.getSelection();
    if (!selection) return;
    const revision = this.#revision;
    this.#host.invalidateNativeSelection();
    if (!this.#current(pdfWindow) || !current() || this.#revision !== revision) return;
    this.#preferredX = null;

    if (intent === 'visual-start') {
      this.#anchor = target.start;
      this.#anchorWindow = pdfWindow;
      this.#anchorCurrent = current;
      this.#startFilter(pdfWindow, target.start.textNode);
      this.#host.setModeVisual();
      if (!this.#current(pdfWindow) || !current() || this.#anchorWindow !== pdfWindow) return;
      selection.setBaseAndExtent(
        target.start.textNode,
        target.start.offset,
        target.end.textNode,
        target.end.offset,
      );
      this.refresh(pdfWindow, true);
      if (
        this.#current(pdfWindow) &&
        this.#revision === revision &&
        current() &&
        this.#anchorWindow === pdfWindow
      )
        this.#host.showStatus('✓ selection started', 650);
      return;
    }

    if (this.#host.mode() !== 'visual') return;
    this.#ensureAnchor(pdfWindow);
    const anchor = this.#anchor;
    if (!anchor?.textNode.isConnected) return;
    const forward =
      !isTextNode(selection.focusNode) ||
      this.#comparePointers(anchor, {
        textNode: selection.focusNode,
        offset: selection.focusOffset,
      }) <= 0;
    const before = this.#comparePointers(target.end, anchor) <= 0;
    const overlapsAnchor = this.#comparePointers(target.start, anchor) < 0;
    const useStart = before || (overlapsAnchor && !forward);
    const focus = useStart ? target.start : target.end;
    const tokens = readerTokens(pdfWindow, [anchor, focus]);
    const targetIndex = tokenAtPointer(tokens, focus, useStart ? 'start' : 'end');
    const previousFocus = isTextNode(selection.focusNode)
      ? { textNode: selection.focusNode, offset: selection.focusOffset }
      : anchor;
    const directed =
      targetIndex === null ? null : selectionToToken(tokens, anchor, previousFocus, targetIndex);
    if (!this.#current(pdfWindow) || !current() || this.#revision !== revision) return;
    const nextAnchor = directed?.anchor ?? anchor;
    const nextFocus = directed?.focus ?? focus;
    this.#anchor = nextAnchor;
    selection.setBaseAndExtent(
      nextAnchor.textNode,
      nextAnchor.offset,
      nextFocus.textNode,
      nextFocus.offset,
    );
    this.refresh(pdfWindow, true);
    if (
      this.#current(pdfWindow) &&
      current() &&
      this.#revision === revision &&
      this.#anchor === nextAnchor
    )
      this.#host.showStatus('✓ selection updated', 650);
  }

  /** Moves the active token while retaining the whole anchor token when crossing it. */
  extendByToken(pdfWindow: PdfWindow, direction: -1 | 1): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    this.#ensureAnchor(pdfWindow);
    const selection = pdfWindow.getSelection();
    if (!selection || !this.#anchor || !isTextNode(selection.focusNode)) return;
    const tokens = readerTokens(pdfWindow, [
      this.#anchor,
      { textNode: selection.focusNode, offset: selection.focusOffset },
    ]);
    const next = horizontalTokenSelection(
      tokens,
      this.#anchor,
      { textNode: selection.focusNode, offset: selection.focusOffset },
      direction,
    );
    if (next) this.#applyTokenSelection(pdfWindow, next, null, current, tokens);
  }

  /** Chooses the nearest complete-token endpoint on the next visual line. */
  extendByTokenLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    this.#ensureAnchor(pdfWindow);
    const selection = pdfWindow.getSelection();
    const anchor = this.#anchor;
    if (!selection || !anchor || !isTextNode(selection.focusNode)) return;
    const focus = { textNode: selection.focusNode, offset: selection.focusOffset };
    const tokens = readerTokens(pdfWindow, [anchor, focus]);
    const choices = tokenSelectionChoices(tokens, anchor, focus);
    const target = verticalTextPosition(
      pdfWindow,
      focus,
      direction,
      this.#preferredX,
      choices.map((choice) => choice.focus),
    );
    const next = target && choices.find((choice) => sameTextPointer(choice.focus, target.pointer));
    if (next) this.#applyTokenSelection(pdfWindow, next, target.preferredX, current, tokens);
  }

  modify(
    pdfWindow: PdfWindow,
    direction: 'forward' | 'backward',
    granularity: 'character' | 'word' | 'sentence' | 'paragraph',
    prepared?: readonly MappedTextIndex[] | null,
  ): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    this.#preferredX = null;
    this.#ensureAnchor(pdfWindow);
    const anchor = this.#anchor;
    const revision = this.#revision;
    this.#host.invalidateNativeSelection();
    if (
      !this.#current(pdfWindow) ||
      !current() ||
      this.#revision !== revision ||
      this.#anchor !== anchor
    )
      return;
    const selection = pdfWindow.getSelection();
    const paragraphs =
      prepared ??
      (granularity === 'sentence' || granularity === 'paragraph'
        ? readerTextParagraphs(pdfWindow)?.map(buildMappedTextIndex)
        : null);
    if (
      paragraphs &&
      selection &&
      anchor &&
      isTextNode(selection.focusNode) &&
      (granularity === 'sentence' || granularity === 'paragraph')
    ) {
      const focus = { textNode: selection.focusNode, offset: selection.focusOffset };
      if (!paragraphs.some((index) => mappedTextContains(index, focus))) {
        this.extendByToken(pdfWindow, direction === 'forward' ? 1 : -1);
        return;
      }
      const target = indexedStructuralTextPosition(paragraphs, focus, direction, granularity);
      if (target)
        selection.setBaseAndExtent(anchor.textNode, anchor.offset, target.textNode, target.offset);
      else if (prepared) {
        this.extendByToken(pdfWindow, direction === 'forward' ? 1 : -1);
        return;
      }
    } else if (granularity === 'sentence' || granularity === 'paragraph') {
      this.extendByToken(pdfWindow, direction === 'forward' ? 1 : -1);
      return;
    } else selection?.modify('extend', direction, granularity);
    this.refresh(pdfWindow, true);
  }

  extendByLine(pdfWindow: PdfWindow, direction: -1 | 1): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    this.#ensureAnchor(pdfWindow);
    const selection = pdfWindow.getSelection();
    const anchor = this.#anchor;
    if (!selection || !anchor || !isTextNode(selection.focusNode)) return;
    const pointer = { textNode: selection.focusNode, offset: selection.focusOffset };
    const target = verticalTextPosition(pdfWindow, pointer, direction, this.#preferredX);
    if (!target) return;
    this.#host.invalidateNativeSelection();
    if (!this.#current(pdfWindow) || !current() || this.#anchor !== anchor) return;
    this.#preferredX = target.preferredX;
    selection.setBaseAndExtent(
      anchor.textNode,
      anchor.offset,
      target.pointer.textNode,
      target.pointer.offset,
    );
    this.refresh(pdfWindow, true);
  }

  extendLineBoundary(pdfWindow: PdfWindow, end: boolean): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    this.#preferredX = null;
    this.#ensureAnchor(pdfWindow);
    const anchor = this.#anchor;
    const revision = this.#revision;
    this.#host.invalidateNativeSelection();
    if (
      !this.#current(pdfWindow) ||
      !current() ||
      this.#revision !== revision ||
      this.#anchor !== anchor
    )
      return;
    pdfWindow.getSelection()?.modify('extend', end ? 'forward' : 'backward', 'lineboundary');
    this.refresh(pdfWindow, true);
  }

  swapEnds(pdfWindow: PdfWindow): void {
    if (!this.#current(pdfWindow)) return;
    this.#ensureAnchor(pdfWindow);
    const selection = pdfWindow.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed || !this.#anchor) return;
    const range = selection.getRangeAt(0);
    const anchorIsStart =
      this.#anchor.textNode === range.startContainer && this.#anchor.offset === range.startOffset;
    const focusNode = anchorIsStart ? range.endContainer : range.startContainer;
    const focusOffset = anchorIsStart ? range.endOffset : range.startOffset;
    if (!isTextNode(focusNode)) return;
    selection.setBaseAndExtent(focusNode, focusOffset, this.#anchor.textNode, this.#anchor.offset);
    this.#anchor = { textNode: focusNode, offset: focusOffset };
    this.#preferredX = null;
    this.refresh(pdfWindow, true);
  }

  /** Reuse tokens only inside the same synchronous action; never retain a full-document index. */
  refresh(pdfWindow: PdfWindow, autoPan: boolean, actionTokens?: readonly SourceToken[]): void {
    if (!this.#current(pdfWindow)) return;
    const current = this.#host.captureView(pdfWindow);
    const cursor = this.#styledViews.get(pdfWindow)?.cursorRoot;
    if (cursor && !isDeadObject(cursor)) cursor.replaceChildren();
    if (!this.#current(pdfWindow) || !current()) return;
    if (this.#host.mode() !== 'visual') return;
    const document = pdfWindow.document;
    let lease = this.#styledViews.get(pdfWindow);
    if (lease && !lease.current()) {
      this.#styledViews.delete(pdfWindow);
      this.#releaseStyle(lease);
      if (!this.#current(pdfWindow) || !current()) return;
      lease = this.#styledViews.get(pdfWindow);
    }
    if (!lease) {
      lease = { dispose: null, current, cursorRoot: null, unthemeCursor: null };
      this.#styledViews.set(pdfWindow, lease);
      try {
        const dispose = decorateReaderSelection(pdfWindow);
        if (
          this.#styledViews.get(pdfWindow) !== lease ||
          !this.#current(pdfWindow) ||
          !lease.current()
        ) {
          if (this.#styledViews.get(pdfWindow) === lease) this.#styledViews.delete(pdfWindow);
          dispose();
          return;
        }
        lease.dispose = dispose;
      } catch (error) {
        if (this.#styledViews.get(pdfWindow) === lease) this.#styledViews.delete(pdfWindow);
        throw error;
      }
    } else if (!lease.dispose) return;

    this.#normalizeFocus(pdfWindow);
    const selection = pdfWindow.getSelection();
    const focus = selection?.focusNode ?? null;
    const anchor =
      this.#anchorWindow === pdfWindow && this.#anchorCurrent?.() ? this.#anchor : null;
    const node = isTextNode(focus) ? focus : anchor?.textNode;
    const offset = isTextNode(focus) ? (selection?.focusOffset ?? 0) : (anchor?.offset ?? 0);
    if (!node || isDeadObject(node) || !node.isConnected || node.ownerDocument !== document) return;
    const range = document.createRange();
    range.setStart(node, Math.min(offset, node.length));
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return;

    const tokens =
      actionTokens ??
      readerTokens(pdfWindow, [{ textNode: node, offset }, ...(anchor ? [anchor] : [])]);
    const forward = !anchor || compareTextPointers(anchor, { textNode: node, offset }) <= 0;
    const tokenIndex = tokenAtPointer(
      tokens,
      { textNode: node, offset },
      forward ? 'end' : 'start',
    );
    if (tokenIndex !== null) {
      this.#showActiveToken(pdfWindow, tokens[tokenIndex]!, current, lease);
    }

    this.#host.noteOwner();
    if (!this.#current(pdfWindow) || !lease.current() || this.#styledViews.get(pdfWindow) !== lease)
      return;
    this.#host.updateIndicator();
    if (!this.#current(pdfWindow) || !lease.current() || this.#styledViews.get(pdfWindow) !== lease)
      return;
    if (autoPan) {
      const container = this.#host.scrollContainer(pdfWindow);
      if (
        !this.#current(pdfWindow) ||
        !lease.current() ||
        this.#styledViews.get(pdfWindow) !== lease
      )
        return;
      if (rect.top < 20) this.#host.scrollBy(pdfWindow, 0, rect.top - 40);
      else if (rect.bottom > container.clientHeight - 20)
        this.#host.scrollBy(pdfWindow, 0, rect.bottom - container.clientHeight + 40);
    }
  }

  leave(): void {
    this.#revision += 1;
    this.#anchor = null;
    this.#anchorWindow = null;
    this.#anchorCurrent = null;
    this.#preferredX = null;
    const styles = [...this.#styledViews.values()];
    this.#styledViews.clear();
    const failure = new CleanupFailure();
    const releaseFilter = this.#releaseFilter;
    this.#releaseFilter = null;
    failure.run(() => releaseFilter?.());
    for (const lease of styles) failure.run(() => this.#releaseStyle(lease));
    failure.rethrow();
  }

  dispose(): void {
    this.#disposed = true;
    this.leave();
  }

  releaseView(pdfWindow: PdfWindow): void {
    const failure = new CleanupFailure();
    if (this.#anchorWindow === pdfWindow) {
      const releaseFilter = this.#releaseFilter;
      this.#releaseFilter = null;
      this.#anchor = null;
      this.#anchorWindow = null;
      this.#anchorCurrent = null;
      this.#preferredX = null;
      failure.run(() => releaseFilter?.());
    }
    const lease = this.#styledViews.get(pdfWindow);
    this.#styledViews.delete(pdfWindow);
    if (lease) failure.run(() => this.#releaseStyle(lease));
    failure.rethrow();
  }

  #startFilter(pdfWindow: PdfWindow, anchor: Text): void {
    this.#releaseFilter?.();
    this.#releaseFilter = beginReaderTextSelection(pdfWindow, anchor);
  }

  #current(pdfWindow: PdfWindow): boolean {
    return !this.#disposed && !isDeadObject(pdfWindow) && this.#host.isCurrent(pdfWindow);
  }

  /** Commits only to the captured live view; cleanup/reentry cannot mutate its replacement. */
  #applyTokenSelection(
    pdfWindow: PdfWindow,
    next: DirectedTokenSelection,
    preferredX: number | null,
    current: () => boolean,
    actionTokens: readonly SourceToken[],
  ): void {
    if (!this.#current(pdfWindow) || !current()) return;
    const revision = this.#revision;
    const anchor = this.#anchor;
    const pointersCurrent = (): boolean =>
      [next.anchor, next.focus].every(
        (pointer) =>
          !isDeadObject(pointer.textNode) &&
          pointer.textNode.isConnected &&
          pointer.textNode.ownerDocument === pdfWindow.document &&
          pointer.offset >= 0 &&
          pointer.offset <= pointer.textNode.length,
      );
    if (!pointersCurrent()) return;
    this.#host.invalidateNativeSelection();
    if (
      !this.#current(pdfWindow) ||
      !current() ||
      this.#revision !== revision ||
      this.#anchor !== anchor ||
      !pointersCurrent()
    )
      return;
    this.#anchor = next.anchor;
    this.#anchorWindow = pdfWindow;
    this.#anchorCurrent = current;
    this.#preferredX = preferredX;
    pdfWindow
      .getSelection()
      ?.setBaseAndExtent(
        next.anchor.textNode,
        next.anchor.offset,
        next.focus.textNode,
        next.focus.offset,
      );
    if (this.#current(pdfWindow) && current()) this.refresh(pdfWindow, true, actionTokens);
  }

  /** Draws view-local, noninteractive outlines around the active token's actual glyph rectangles. */
  #showActiveToken(
    pdfWindow: PdfWindow,
    token: SourceToken,
    current: () => boolean,
    lease: SelectionStyleLease,
  ): void {
    if (!this.#current(pdfWindow) || !current()) return;
    const document = pdfWindow.document;
    if (
      token.start.textNode.ownerDocument !== document ||
      token.end.textNode.ownerDocument !== document
    )
      return;
    const range = document.createRange();
    range.setStart(token.start.textNode, token.start.offset);
    range.setEnd(token.end.textNode, token.end.offset);
    for (const rect of Array.from(range.getClientRects() ?? [])) {
      if (!this.#current(pdfWindow) || !current() || this.#styledViews.get(pdfWindow) !== lease)
        return;
      if (
        ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) ||
        rect.width <= 0 ||
        rect.height <= 0
      )
        continue;
      const root = lease.cursorRoot ?? this.#mountCursorRoot(pdfWindow, lease);
      if (!root || isDeadObject(root)) return;
      const marker = document.createElement('span');
      marker.dataset.zvCursor = 'token';
      marker.setAttribute('aria-hidden', 'true');
      marker.style.cssText = PDF_SELECTION_CURSOR_STYLE;
      marker.style.left = `${rect.left}px`;
      marker.style.top = `${rect.top}px`;
      marker.style.width = `${rect.width}px`;
      marker.style.height = `${rect.height}px`;
      try {
        root.appendChild(marker);
      } finally {
        if (!this.#current(pdfWindow) || !current() || this.#styledViews.get(pdfWindow) !== lease) {
          if (!isDeadObject(marker)) marker.remove();
        }
      }
    }
  }

  #ensureAnchor(pdfWindow: PdfWindow): void {
    if (
      this.#anchorWindow === pdfWindow &&
      this.#anchor &&
      this.#anchorCurrent?.() &&
      !isDeadObject(this.#anchor.textNode) &&
      this.#anchor.textNode.isConnected &&
      this.#anchor.textNode.ownerDocument === pdfWindow.document
    ) {
      this.#normalizeFocus(pdfWindow);
      return;
    }
    this.#anchor = null;
    this.#anchorWindow = null;
    this.#anchorCurrent = null;
    this.#preferredX = null;
    const current = this.#host.captureView(pdfWindow);
    const selection = pdfWindow.getSelection();
    const anchor = selection?.anchorNode ?? null;
    if (
      isTextNode(anchor) &&
      !isDeadObject(anchor) &&
      anchor.isConnected &&
      anchor.ownerDocument === pdfWindow.document
    )
      this.#anchor = { textNode: anchor, offset: selection?.anchorOffset ?? 0 };
    else this.#anchor = firstReaderTextPosition(pdfWindow);
    if (!current()) this.#anchor = null;
    if (this.#anchor) {
      this.#anchorWindow = pdfWindow;
      this.#anchorCurrent = current;
    }
  }

  #normalizeFocus(window: PdfWindow): void {
    if (
      !readerSelectionIsFiltered(window) ||
      this.#anchorWindow !== window ||
      !this.#anchorCurrent?.() ||
      !this.#anchor ||
      isDeadObject(this.#anchor.textNode) ||
      !this.#anchor.textNode.isConnected ||
      this.#anchor.textNode.ownerDocument !== window.document
    )
      return;
    const selection = window.getSelection();
    const focus = selection?.focusNode;
    if (!selection || !focus || (isTextNode(focus) && readerTextNodeAllowed(window, focus))) return;
    const boundary = window.document.createRange();
    boundary.setStart(focus, selection.focusOffset);
    boundary.collapse(true);
    const reverse = boundary.comparePoint(this.#anchor.textNode, this.#anchor.offset) > 0;
    const pointer = readerTextBoundaryPosition(
      window,
      focus,
      selection.focusOffset,
      reverse ? 'backward' : 'forward',
    );
    if (pointer)
      selection.setBaseAndExtent(
        this.#anchor.textNode,
        this.#anchor.offset,
        pointer.textNode,
        pointer.offset,
      );
  }

  #comparePointers(left: Pointer, right: Pointer): number {
    if (left.textNode === right.textNode) return left.offset - right.offset;
    const compare = left.textNode.compareDocumentPosition?.(right.textNode) ?? 0;
    if (compare & 4) return -1;
    if (compare & 2) return 1;
    return 0;
  }

  #mountCursorRoot(pdfWindow: PdfWindow, lease: SelectionStyleLease): HTMLElement | null {
    const document = pdfWindow.document;
    const body = document.body;
    if (!body) return null;
    const root = document.createElement('div');
    root.className = 'neo-appearance neo-reader-overlay';
    root.style.display = 'contents';
    lease.cursorRoot = root;
    const current = (): boolean =>
      this.#styledViews.get(pdfWindow) === lease && this.#current(pdfWindow) && lease.current();
    const failure = new CleanupFailure();
    failure.run(() => {
      body.appendChild(root);
      if (!current()) return;
      const untheme = this.#host.themeRoot(root);
      if (current()) lease.unthemeCursor = untheme;
      else untheme();
    });
    if (lease.unthemeCursor) return root;
    lease.cursorRoot = null;
    if (!isDeadObject(root)) failure.run(() => root.remove());
    failure.rethrow();
    return null;
  }

  #releaseStyle(lease: SelectionStyleLease): void {
    const { dispose, cursorRoot, unthemeCursor } = lease;
    lease.cursorRoot = null;
    lease.unthemeCursor = null;
    const failure = new CleanupFailure();
    failure.run(() => dispose?.());
    failure.run(() => unthemeCursor?.());
    if (cursorRoot && !isDeadObject(cursorRoot)) failure.run(() => cursorRoot.remove());
    failure.rethrow();
  }
}

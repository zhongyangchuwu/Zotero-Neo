import { CleanupFailure } from '../../core/cleanup';
import { readerReadingMode } from './presentation';
import { isDeadObject } from '../../platform/cross-compartment';
import type { Pointer } from './contracts';
import { readerTextNodeAllowed } from './text-admission';
import {
  PDF_PAGE_SELECTOR,
  PDF_TEXT_SELECTOR,
  pdfPageIndex,
  pdfSpanText,
} from './painted-text-layer';

export interface ReaderTextRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}
export interface ReaderTextSpan {
  readonly textNode: Text;
  readonly text: string;
  readonly rect: ReaderTextRect;
  readonly paragraph?: object;
  readonly sourcePageIndex?: number;
}

export function finiteTextRect(rect: ReaderTextRect): boolean {
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom)
  );
}

function* readerTextSpanStream(
  window: Window,
  pages?: ReadonlySet<number>,
): IterableIterator<ReaderTextSpan> {
  const document = window.document;
  if (readerReadingMode(window)) {
    if (pages) return;
    const root = document.getElementById('sdt-content')!;
    const walker = document.createTreeWalker(root, 4);
    let range: Range | undefined;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const textNode = node as Text;
      if (!textNode.length || !textNode.parentElement?.closest('[data-text-index]')) continue;
      range ??= document.createRange();
      range.selectNodeContents(textNode);
      const rect = range.getBoundingClientRect();
      if (!readerTextNodeAllowed(window, textNode)) continue;
      if (rect.height > 0 && finiteTextRect(rect))
        yield {
          textNode,
          text: textNode.data,
          rect,
          paragraph:
            textNode.parentElement?.closest(
              'p,figcaption,li,td,th,pre,blockquote,h1,h2,h3,h4,h5,h6',
            ) ?? root,
        };
    }
    return;
  }
  const selector = pages
    ? Array.from(
        pages,
        (page) => `.page[data-page-number="${page + 1}"] ${PDF_TEXT_SELECTOR}`,
      ).join(',')
    : PDF_TEXT_SELECTOR;
  if (!selector) return;
  const spans = document.querySelectorAll<HTMLElement>(selector);
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const textNode = pdfSpanText(span);
    if (!textNode) continue;
    const pageIndex = pdfPageIndex(span.closest?.<HTMLElement>(PDF_PAGE_SELECTOR) ?? null);
    if (pages && !pages.has(pageIndex)) continue;
    // Classify ink, not the span's line box (which includes PDF font leading).
    if (!readerTextNodeAllowed(window, textNode)) continue;
    const rect = span.getBoundingClientRect();
    if (
      finiteTextRect(rect) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.height > 0
    )
      yield {
        textNode,
        text: textNode.data,
        rect,
        ...(Number.isInteger(pageIndex) && pageIndex >= 0 ? { sourcePageIndex: pageIndex } : {}),
      };
  }
}

/** Reads displayed source text in DOM order, retaining exact source node identity for both presentations. */
export function readerTextSpans(
  window: Window,
  pages?: ReadonlySet<number>,
): readonly ReaderTextSpan[] {
  return [...readerTextSpanStream(window, pages)];
}

/** Return actual reflow paragraph groups; unstructured PDF text is not relabeled as paragraphs. */
export function readerTextParagraphs(
  window: Window,
): readonly (readonly ReaderTextSpan[])[] | null {
  if (!readerReadingMode(window)) return null;
  const paragraphs: ReaderTextSpan[][] = [];
  for (const span of readerTextSpanStream(window)) {
    const last = paragraphs.at(-1);
    if (last && last[0]!.paragraph === span.paragraph) last.push(span);
    else paragraphs.push([span]);
  }
  return paragraphs;
}

export function firstReaderTextPosition(window: Window): Pointer | null {
  for (const { textNode } of readerTextSpanStream(window)) return { textNode, offset: 0 };
  return null;
}

/** Gecko can leave a caret at an Element boundary after skipping user-select:none content. */
export function readerTextBoundaryPosition(
  window: Window,
  node: Node,
  offset: number,
  direction: 'forward' | 'backward',
): Pointer | null {
  const boundary = window.document.createRange();
  boundary.setStart(node, offset);
  boundary.collapse(true);
  const forward = direction === 'forward';
  let edge: Text | null = null;
  for (const { textNode } of readerTextSpanStream(window)) {
    if (textNode === node) return { textNode, offset: Math.min(offset, textNode.length) };
    if (forward && boundary.comparePoint(textNode, 0) >= 0) return { textNode, offset: 0 };
    if (!forward && boundary.comparePoint(textNode, textNode.length) > 0)
      return edge ? { textNode: edge, offset: edge.length } : { textNode, offset: 0 };
    edge = textNode;
  }
  return edge ? { textNode: edge, offset: edge.length } : null;
}

/** Acquires one exact-view style lease; an old release cannot remove a replacement's marker. */
export function decorateReaderSelection(window: Window): () => void {
  const document = window.document;
  const selector = 'style[data-zv-select-selection]';
  const style = document.createElement('style');
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    if (isDeadObject(window) || isDeadObject(document) || isDeadObject(style)) return;
    const failure = new CleanupFailure();
    failure.run(() => {
      if (document.querySelector(selector) === style)
        document.documentElement.removeAttribute('data-zv-select-active');
    });
    failure.run(() => style.remove());
    failure.rethrow();
  };
  try {
    document.querySelector(selector)?.remove();
    style.dataset.zvSelectSelection = '1';
    style.textContent =
      ':root[data-zv-select-active] :is(.textLayer, #sdt-content) ::selection { background-color: rgb(66, 133, 244); }';
    document.documentElement.appendChild(style);
    document.documentElement.setAttribute('data-zv-select-active', '');
    return release;
  } catch (error) {
    const failure = new CleanupFailure();
    failure.run(() => {
      throw error;
    });
    failure.run(release);
    failure.rethrow();
    throw error;
  }
}

import { finiteTextRect, type ReaderTextRect } from './text-source';
import { PDF_TEXT_SELECTOR, pdfSpanText } from './painted-text-layer';
import { visibleWindow } from './visibility';

interface PdfIdentifierTextChunk {
  readonly text: string;
  rects(start: number, end: number): readonly ReaderTextRect[];
}

interface TextSpan {
  readonly element: HTMLElement;
  readonly textNode: Text;
  readonly text: string;
  readonly rect: ReaderTextRect;
  readonly container: Element;
  readonly textLayer: Element;
  readonly page: Element | null;
  offset: number;
}

function intersectsViewport(window: Window, rect: DOMRect): boolean {
  const width = window.innerWidth || window.document.documentElement.clientWidth;
  const height = window.innerHeight || window.document.documentElement.clientHeight;
  return rect.right > 0 && rect.bottom > 0 && rect.left < width && rect.top < height;
}

function visibleElement(window: Window, element: HTMLElement): boolean {
  try {
    const style = window.getComputedStyle(element);
    return (
      !!style &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.visibility !== 'collapse'
    );
  } catch {
    return false;
  }
}

function visibleRect(window: Window, rect: DOMRect): boolean {
  return (
    finiteTextRect(rect) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.right > rect.left &&
    rect.bottom > rect.top &&
    intersectsViewport(window, rect)
  );
}

function readSpan(window: Window, element: HTMLElement): TextSpan | null {
  try {
    const textNode = pdfSpanText(element);
    if (!textNode || !element.isConnected || textNode.parentNode !== element) return null;

    const textLayer = element.closest('.textLayer');
    const container = element.parentElement;
    if (!textLayer || !container || !visibleElement(window, element)) return null;
    const rect = element.getBoundingClientRect();
    if (!visibleRect(window, rect)) return null;
    const { data: text } = textNode;
    return {
      element,
      textNode,
      text,
      rect,
      container,
      textLayer,
      page: textLayer.closest('.page'),
      offset: 0,
    };
  } catch {
    return null;
  }
}

function sameLine(left: ReaderTextRect, right: ReaderTextRect): boolean {
  const minimumHeight = Math.min(left.height, right.height);
  const overlap = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top);
  if (overlap >= minimumHeight * 0.3) return true;
  const leftCenter = (left.top + left.bottom) / 2;
  const rightCenter = (right.top + right.bottom) / 2;
  return Math.abs(leftCenter - rightCenter) <= Math.max(2, minimumHeight * 0.25);
}

function horizontalGap(left: ReaderTextRect, right: ReaderTextRect): number {
  return Math.max(0, right.left - left.right);
}

function joinsLine(left: TextSpan, right: TextSpan): boolean {
  if (
    left.container !== right.container ||
    left.textLayer !== right.textLayer ||
    left.page !== right.page ||
    !sameLine(left.rect, right.rect)
  )
    return false;
  const lineHeight = Math.min(left.rect.height, right.rect.height);
  // PDF overprint layers and reverse DOM order are not lexical continuations.
  if (right.rect.left < left.rect.right - Math.min(1, lineHeight * 0.1)) return false;
  return horizontalGap(left.rect, right.rect) <= Math.max(4, Math.min(18, lineHeight * 0.8));
}

function currentSpan(window: Window, span: TextSpan): boolean {
  const { element, textNode, text, container, textLayer, page } = span;
  return (
    element.isConnected &&
    pdfSpanText(element) === textNode &&
    textNode.parentNode === element &&
    textNode.data === text &&
    element.parentElement === container &&
    element.closest('.textLayer') === textLayer &&
    textLayer.closest('.page') === page &&
    visibleElement(window, element) &&
    visibleRect(window, element.getBoundingClientRect())
  );
}

function createChunk(
  window: Window,
  document: Document,
  spans: readonly TextSpan[],
): PdfIdentifierTextChunk {
  let text = '';
  let previous: TextSpan | undefined;
  for (const span of spans) {
    if (previous) {
      const gap = horizontalGap(previous.rect, span.rect);
      const threshold = Math.max(1, Math.min(previous.rect.height, span.rect.height) * 0.2);
      if (gap > threshold && !/\s$/u.test(previous.text) && !/^\s/u.test(span.text)) text += ' ';
    }
    span.offset = text.length;
    text += span.text;
    previous = span;
  }

  return {
    text,
    rects(start: number, end: number): readonly ReaderTextRect[] {
      if (
        !visibleWindow(window) ||
        window.document !== document ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end <= start ||
        end > text.length
      )
        return [];

      const result: ReaderTextRect[] = [];
      try {
        let range: Range | undefined;
        for (const span of spans) {
          const from = Math.max(start - span.offset, 0);
          const to = Math.min(end - span.offset, span.text.length);
          if (from >= to) continue;
          if (!currentSpan(window, span)) return [];
          range ??= document.createRange();
          range.setStart(span.textNode, from);
          range.setEnd(span.textNode, to);
          const rects = range.getClientRects();
          if (!rects) return [];
          for (const rect of rects) if (visibleRect(window, rect)) result.push(rect);
        }
      } catch {
        return [];
      }
      return result;
    },
  };
}

/** Approximate the painted text with its visible span boxes; never use it to admit links. */
export function visiblePdfInk(window: Window): readonly (readonly number[])[] {
  const { innerWidth: width, innerHeight: height, document } = window;
  const result: number[][] = [];
  const elements: NodeListOf<Element> = document.querySelectorAll(PDF_TEXT_SELECTOR);
  for (const node of elements) {
    const element = node as Element | null;
    if (!element?.textContent?.trim()) continue;
    const r = element.getBoundingClientRect();
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(width, r.right);
    const bottom = Math.min(height, r.bottom);
    if (right > left && bottom > top) result.push([left, top, right, bottom]);
  }
  return result;
}

/** Reads visible PDF.js text as independent same-line runs with source-preserving offsets. */
export function visiblePdfTextChunks(window: Window): readonly PdfIdentifierTextChunk[] {
  if (!visibleWindow(window)) return [];
  const document = window.document;
  const chunks: PdfIdentifierTextChunk[] = [];
  let line: TextSpan[] = [];
  const flush = () => {
    if (line.length) chunks.push(createChunk(window, document, line));
    line = [];
  };

  let elements: NodeListOf<Element>;
  try {
    elements = document.querySelectorAll(PDF_TEXT_SELECTOR);
  } catch {
    return [];
  }
  for (const element of elements) {
    const span = readSpan(window, element as HTMLElement);
    if (!span) {
      flush();
      continue;
    }
    const previous = line.at(-1);
    if (previous && !joinsLine(previous, span)) flush();
    line.push(span);
  }
  flush();
  return chunks;
}

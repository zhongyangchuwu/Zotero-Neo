import type { NativePdfWindow, PdfViewerRuntime } from './private-types';

export interface ReaderPaintedTextLayer {
  readonly node: Element;
  readonly marker: Element;
}

export const PDF_TEXT_SELECTOR = '.textLayer span';
export const PDF_PAGE_SELECTOR = '.page[data-page-number]';

export function pdfSpanText(span: Element): Text | null {
  const text = span.firstChild;
  return text?.nodeType === 3 && text.isConnected && (text as Text).data.length
    ? (text as Text)
    : null;
}

export function pdfTextPage(text: Text): HTMLElement | null {
  return text.parentElement?.closest?.<HTMLElement>(PDF_PAGE_SELECTOR) ?? null;
}

export function pdfPageIndex(page: HTMLElement | null): number {
  return Number(page?.dataset.pageNumber) - 1;
}

export function pdfPageView(viewer: PdfViewerRuntime | undefined, index: number) {
  return viewer?._pages?.[index] ?? viewer?.getPageView?.(index);
}

/** Find the completed text layer by page index without scanning the document's rendered text. */
export function readerPaintedTextLayer(
  window: Window,
  index: number,
): ReaderPaintedTextLayer | undefined {
  const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  const page = pdfPageView(viewer, index);
  const node = page?.div?.querySelector('.textLayer:not([hidden])');
  // PDF.js appends this sentinel only after rendering the text layer.
  const marker = node?.querySelector('.endOfContent');
  return node && marker ? { node, marker } : undefined;
}

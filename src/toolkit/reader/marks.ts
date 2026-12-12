import type { NativePdfWindow } from './private-types';

interface MarkExtraItem {
  getField?(field: 'extra'): string;
  setField?(field: 'extra', value: string): void;
  extra?: string;
}

function markPage(window: Window, pageNumber: number): HTMLElement | null {
  return window.document.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`);
}

export function readerMarkPosition(window: Window): { pageIndex: number | null; ratio: number } {
  try {
    const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
    const container = viewer?.container ?? window.document.getElementById('viewerContainer');
    if (viewer && container) {
      const pageNumber = viewer.currentPageNumber ?? 1;
      const page = markPage(window, pageNumber);
      const ratio =
        page && page.offsetHeight > 0
          ? (container.scrollTop - page.offsetTop + container.clientHeight / 2) / page.offsetHeight
          : 0;
      return { pageIndex: pageNumber - 1, ratio: Math.max(0, Math.min(1, ratio)) };
    }
    const fallback = window.document.scrollingElement ?? window.document.documentElement;
    const range = Math.max(0, fallback.scrollHeight - fallback.clientHeight);
    return { pageIndex: null, ratio: range ? fallback.scrollTop / range : 0 };
  } catch {
    return { pageIndex: null, ratio: 0 };
  }
}

export function readerMarkTolerance(
  window: Window,
  pageIndex: number | null,
  pages: number,
): number {
  if (pageIndex !== null) {
    const height = markPage(window, pageIndex + 1)?.offsetHeight ?? 0;
    return height > 0 ? 1 / height : 0.000001;
  }
  const document = window.document;
  const container = document.scrollingElement ?? document.documentElement;
  const range = container.scrollHeight - container.clientHeight;
  return range > 0 ? pages / range : 0.000001;
}
export function readerPageCount(window: Window): number {
  return (window as NativePdfWindow).PDFViewerApplication?.pdfViewer?.pagesCount ?? 1;
}
export function setReaderMarkPage(window: Window, pageIndex: number): void {
  const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  if (viewer) viewer.currentPageNumber = pageIndex + 1;
}

export function readerMarkExtra(item: MarkExtraItem | null): string {
  if (!item) return '';
  try {
    return item.getField?.('extra') ?? item.extra ?? '';
  } catch {
    return '';
  }
}
export function setReaderMarkExtra(item: MarkExtraItem, value: string): void {
  if (item.setField) item.setField('extra', value);
  else item.extra = value;
}

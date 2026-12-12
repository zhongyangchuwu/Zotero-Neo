import type { ComputedAnnotationPosition, PdfWindow } from './contracts';
import type { NativePdfWindow, PdfPageViewRuntime, PdfViewerRuntime } from './private-types';
import { PDF_PAGE_SELECTOR, pdfPageIndex, pdfPageView, pdfTextPage } from './painted-text-layer';
import { currentReaderPresentation, readerReadingMode } from './presentation';
import {
  captureReaderSelectionFilter,
  readerRangeTextNodes,
  readerSelectedTextRanges,
  readerSelectionIsFiltered,
  readerTextRangeText,
} from './text-admission';
import {
  groupReaderSelectionPages,
  pdfTextRect,
  validTextPosition,
  type ReaderSelectionPage,
  type ReaderSelectionPart,
} from './selection-pages';

type PdfSelectionPage = ReaderSelectionPage & {
  readonly viewport: PdfPageViewRuntime['viewport'];
  rects: number[][];
  text: string;
  sortIndex: string;
};

function collectPdfSelection(
  window: PdfWindow,
  selection: Selection,
  viewer: PdfViewerRuntime,
  filtered: boolean,
) {
  const document = window.document;
  const pages = new Map<number, PdfSelectionPage>();
  const bounds = new Map<HTMLElement, DOMRect>();
  const pageBounds = (page: HTMLElement) => {
    let rect = bounds.get(page);
    if (!rect) bounds.set(page, (rect = page.getBoundingClientRect()));
    return rect;
  };
  let fallbackPages: NodeListOf<HTMLElement> | undefined;
  let piece: Range | undefined;
  let incomplete = false;
  let first = Infinity;
  let last = -Infinity;
  for (const range of readerSelectedTextRanges(window, selection)) {
    const text = filtered
      ? readerTextRangeText(range).normalize('NFC').replace(/\s+/gu, ' ').trim()
      : '';
    let textPage: PdfSelectionPage | undefined;
    for (const node of readerRangeTextNodes(range, document)) {
      const source = pdfTextPage(node);
      const sourceIndex = pdfPageIndex(source);
      let fragment = range;
      if (node !== range.commonAncestorContainer) {
        fragment = piece ??= document.createRange();
        fragment.selectNodeContents(node);
        if (node === range.startContainer) fragment.setStart(node, range.startOffset);
        if (node === range.endContainer) fragment.setEnd(node, range.endOffset);
      }
      const rects = fragment.getClientRects();
      if (!rects) {
        incomplete = true;
        continue;
      }
      for (const rect of rects) {
        if (!(rect.width > 1 && rect.height > 1)) continue;
        const center = (rect.top + rect.bottom) / 2;
        let page = source;
        if (!page && !filtered) {
          // Text outside a page subtree can still have a native PDF position.
          // Only that fallback needs to inspect the viewer's page divs.
          fallbackPages ??= document.querySelectorAll<HTMLElement>(PDF_PAGE_SELECTOR);
          for (let i = 0; i < fallbackPages.length; i++) {
            const candidate = fallbackPages[i]!;
            const box = pageBounds(candidate);
            if (center >= box.top && center <= box.bottom) {
              page = candidate;
              break;
            }
          }
        }
        const index = source ? sourceIndex : pdfPageIndex(page);
        const box = page && pageBounds(page);
        if (
          !box ||
          !Number.isInteger(index) ||
          index < 0 ||
          (!filtered && !(center >= box.top && center <= box.bottom))
        ) {
          incomplete = true;
          continue;
        }
        let group = pages.get(index);
        const viewport = group ? group.viewport : pdfPageView(viewer, index)?.viewport;
        const converted = pdfTextRect(rect, box, viewport);
        if (!filtered || text) {
          if (!group) {
            group = {
              pageIndex: index,
              pageLabel: viewer._pageLabels?.[index] ?? String(index + 1),
              viewport,
              rects: [],
              sortIndex: '',
              text: '',
            };
            pages.set(index, group);
            first = Math.min(first, index);
            last = Math.max(last, index);
          }
          if (filtered && textPage && textPage !== group) incomplete = true;
          textPage = group;
        }
        if (converted) {
          for (let i = 0; i < converted.length; i++)
            converted[i] = Math.round(converted[i]! * 1000) / 1000;
        }
        if (
          !converted ||
          !converted.every(Number.isFinite) ||
          !(converted[2]! > converted[0]! && converted[3]! > converted[1]!)
        ) {
          incomplete = true;
          continue;
        }
        if (textPage) {
          if (!textPage.rects.length) {
            const y = Math.max(0, Math.floor((viewport?.height ?? 0) - converted[3]!));
            textPage.sortIndex = `${String(index).padStart(5, '0')}|000000|${String(y).padStart(5, '0')}`;
          }
          textPage.rects.push(converted);
        }
      }
    }
    if (filtered && text) {
      if (!textPage) incomplete = true;
      else textPage.text += textPage.text ? ` ${text}` : text;
    }
  }
  return { pages, incomplete, first, last };
}

/** Use the same page partition as native selection. Never bound several runs with one rectangle. */
export function filteredReaderPdfSelection(
  window: PdfWindow,
  selection: Selection,
): readonly ReaderSelectionPart[] | null {
  const viewer = (window as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  if (!viewer || !readerSelectionIsFiltered(window)) return null;
  const current = captureReaderSelectionFilter(window);
  const { pages, incomplete } = collectPdfSelection(window, selection, viewer, true);
  return !incomplete && pages.size && current()
    ? groupReaderSelectionPages([...pages.values()])
    : null;
}

function readingSelectionPosition(
  window: PdfWindow,
  selection: Selection,
  filtered: boolean,
): ComputedAnnotationPosition | null {
  const filterCurrent = captureReaderSelectionFilter(window);
  const document = window.document;
  const view = currentReaderPresentation(window);
  const current = () =>
    filterCurrent() && window.document === document && currentReaderPresentation(window) === view;
  const ranges = filtered ? readerSelectedTextRanges(window, selection) : [selection.getRangeAt(0)];
  const pages = new Map<number, (readonly number[])[]>();
  let first: { sortIndex: string; pageLabel: string } | undefined;
  const append = (page: number, rects: readonly (readonly number[])[]) => {
    let group = pages.get(page);
    if (!group) pages.set(page, (group = []));
    for (const rect of rects) group.push(rect);
  };
  for (const range of ranges) {
    if (!current()) return null;
    const annotation = view?.getAnnotationFromRange?.(range, 'highlight');
    if (!current()) return null;
    if (
      !annotation ||
      !validTextPosition(annotation.position) ||
      typeof annotation.sortIndex !== 'string' ||
      typeof annotation.pageLabel !== 'string'
    )
      return filtered
        ? { position: null, pageLabel: first?.pageLabel ?? '', failure: 'invalid-geometry' }
        : null;
    const { position, sortIndex, pageLabel } = annotation;
    if (!filtered) return { position: JSON.stringify(position), sortIndex, pageLabel };
    if (!first || sortIndex < first.sortIndex) first = annotation;
    append(position.pageIndex, position.rects);
    if (position.nextPageRects?.length) append(position.pageIndex + 1, position.nextPageRects);
  }
  if (!first) return null;
  const { sortIndex, pageLabel } = first;
  const ordered = [...pages].sort(([a], [b]) => a - b);
  const [pageIndex, rects] = ordered[0]!;
  const next = ordered[1];
  if (pages.size > 2 || (next && next[0] !== pageIndex + 1))
    return { position: null, pageLabel, failure: 'unsupported-page-span' };
  return {
    position: JSON.stringify({ pageIndex, rects, ...(next ? { nextPageRects: next[1] } : {}) }),
    sortIndex,
    pageLabel,
  };
}

/** Converts only selected text-node fragments; canvas/page boxes are not annotation text. */
export function computeSelectionPosition(
  pdfWindow: PdfWindow,
  selection: Selection,
): ComputedAnnotationPosition | null {
  if (!selection.rangeCount) return null;
  const filtered = readerSelectionIsFiltered(pdfWindow);
  if (readerReadingMode(pdfWindow)) return readingSelectionPosition(pdfWindow, selection, filtered);
  if (filtered) {
    const parts = filteredReaderPdfSelection(pdfWindow, selection);
    if (!parts?.length) return { position: null, pageLabel: '', failure: 'invalid-geometry' };
    const { position, sortIndex, pageLabel } = parts[0]!;
    if (parts.length > 1) return { position: null, pageLabel, failure: 'unsupported-page-span' };
    return { position: JSON.stringify(position), sortIndex, pageLabel };
  }
  const viewer = (pdfWindow as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  if (!viewer) return null;
  const { pages, first, last, incomplete } = collectPdfSelection(
    pdfWindow,
    selection,
    viewer,
    false,
  );
  const page = pages.get(first);
  if (!page) return null;
  const { pageLabel, sortIndex, rects } = page;
  if (last > first + 1) return { position: null, pageLabel, failure: 'unsupported-page-span' };
  if (incomplete) return { position: null, pageLabel, failure: 'invalid-geometry' };
  return {
    position: JSON.stringify({
      pageIndex: first,
      rects,
      ...(last === first ? {} : { nextPageRects: pages.get(last)!.rects }),
    }),
    sortIndex,
    pageLabel,
  };
}

/** Uses the native scroll surface where present, with the existing DOM fallback. */
export function readerScrollContainer(pdfWindow: PdfWindow): HTMLElement {
  return ((pdfWindow as NativePdfWindow).PDFViewerApplication?.pdfViewer?.container ??
    pdfWindow.document.getElementById('viewerContainer') ??
    pdfWindow.document.scrollingElement ??
    pdfWindow.document.documentElement) as HTMLElement;
}

export function readerPagePositionTop(
  pdfWindow: PdfWindow,
  position: 'top' | 'center' | 'bottom',
): number | null {
  const viewer = (pdfWindow as NativePdfWindow).PDFViewerApplication?.pdfViewer;
  const container = viewer?.container;
  if (!viewer || !container) {
    const element = readerScrollContainer(pdfWindow);
    const available = Math.max(0, element.scrollHeight - element.clientHeight);
    return position === 'top' ? 0 : position === 'bottom' ? available : available / 2;
  }
  const page = pdfWindow.document.querySelector<HTMLElement>(
    `.page[data-page-number="${viewer.currentPageNumber ?? 1}"]`,
  );
  if (!page) return null;
  const target =
    position === 'top'
      ? page.offsetTop
      : position === 'bottom'
        ? page.offsetTop + page.offsetHeight - container.clientHeight
        : page.offsetTop + page.offsetHeight / 2 - container.clientHeight / 2;
  return Math.max(0, target);
}

export function readerPageRatioTop(
  pdfWindow: PdfWindow,
  pageIndex: number,
  ratio: number,
): number | null {
  const container =
    (pdfWindow as NativePdfWindow).PDFViewerApplication?.pdfViewer?.container ??
    pdfWindow.document.getElementById('viewerContainer');
  const page = pdfWindow.document.querySelector<HTMLElement>(
    `.page[data-page-number="${pageIndex + 1}"]`,
  );
  return page && page.offsetHeight > 0 && container
    ? Math.max(0, page.offsetTop + page.offsetHeight * ratio - container.clientHeight / 2)
    : null;
}

export async function readerAnnotationPageRatio(
  pdfWindow: PdfWindow,
  annotationPosition: string | undefined,
): Promise<{ pageIndex: number; ratio: number }> {
  try {
    const parsed: unknown = JSON.parse(annotationPosition ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { pageIndex: 0, ratio: 0.5 };
    const pageIndexValue = 'pageIndex' in parsed ? parsed.pageIndex : undefined;
    const rectsValue = 'rects' in parsed ? parsed.rects : undefined;
    const pageIndex = typeof pageIndexValue === 'number' ? pageIndexValue : 0;
    if (!Array.isArray(rectsValue) || !Array.isArray(rectsValue[0]))
      return { pageIndex, ratio: 0.5 };
    const y = rectsValue[0][3] ?? rectsValue[0][1];
    if (typeof y !== 'number') return { pageIndex, ratio: 0.5 };
    const page = await (pdfWindow as NativePdfWindow).PDFViewerApplication?.pdfDocument?.getPage?.(
      pageIndex + 1,
    );
    const viewport = page?.getViewport({ scale: 1 });
    return viewport
      ? { pageIndex, ratio: Math.max(0, Math.min(1, (viewport.height - y) / viewport.height)) }
      : { pageIndex, ratio: 0.5 };
  } catch {
    return { pageIndex: 0, ratio: 0.5 };
  }
}

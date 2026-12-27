import { isDeadObject, nativeObjectIdentity } from '../../platform/cross-compartment';
import { readGeometryPage, readQuickGeometry, type PdfExtractionSource } from '../pdf-source';
import type { ReaderRuntime } from './contracts';
import { readerIsClosed, readerOwnerWindow } from './host';
import { currentReaderPresentation, readerPresentationView } from './presentation';
import type {
  NativePdfWindow,
  NativeReaderRuntime,
  NativeReaderViewRuntime,
} from './private-types';

export function readerPointerAvailable(window: Window): boolean {
  return currentReaderPresentation(window)?._tool?.type === 'pointer';
}

type OverlayHit = (pageIndex: number, x: number, y: number) => boolean;
type LinkOwner = { readonly window: Window; readonly owns: OverlayHit };
interface LinkFilter {
  owner: LinkOwner | null;
  readonly restore: () => void;
}
const linkFilters = new WeakMap<NativeReaderViewRuntime, LinkFilter>();

/** Own only the displayed presentation's internal pointer link lookup. */
export function leaseReaderInternalLinks(
  window: Window,
  owns: OverlayHit,
): (() => void) | undefined {
  const view = currentReaderPresentation(window);
  if (!view) return;
  const owner = { window, owns };
  let filter = linkFilters.get(view);
  if (!filter) {
    const original = view._getSelectableOverlay;
    if (typeof original !== 'function') return;
    const own = Object.hasOwn(view, '_getSelectableOverlay');
    const entry: LinkFilter = {
      owner,
      restore: () => {
        if (isDeadObject(view) || view._getSelectableOverlay !== wrapped) return;
        if (own) view._getSelectableOverlay = original;
        else delete view._getSelectableOverlay;
      },
    };
    const wrapped: typeof original = function (this: NativeReaderViewRuntime, position) {
      const link = original.call(this, position);
      const active = entry.owner;
      if (!active || !position || link?.type !== 'internal-link' || view._tool?.type !== 'pointer')
        return link;
      const { pageIndex, rects } = position;
      const point = rects?.[0];
      if (
        point &&
        Number.isInteger(pageIndex) &&
        pageIndex >= 0 &&
        Number.isFinite(point[0]) &&
        Number.isFinite(point[1]) &&
        currentReaderPresentation(active.window) === view &&
        active.owns(pageIndex, point[0], point[1]) &&
        entry.owner === active &&
        currentReaderPresentation(active.window) === view
      )
        return undefined;
      return link;
    };
    filter = entry;
    linkFilters.set(view, entry);
    try {
      view._getSelectableOverlay = wrapped;
    } catch (error) {
      linkFilters.delete(view);
      entry.owner = null;
      try {
        entry.restore();
      } finally {
        throw error;
      }
    }
  }
  const entry = filter;
  entry.owner = owner;
  return () => {
    if (entry.owner !== owner) return;
    entry.owner = null;
    linkFilters.delete(view);
    entry.restore();
  };
}

export interface ReaderPdfViewport {
  readonly identity: object;
  readonly presentation: object;
  readonly document: Document;
  readonly pages: readonly number[];
}

export interface LoadedPaper extends Pick<PdfExtractionSource, 'readPage' | 'readQuickPage'> {
  readonly identity: object;
  readonly pageCount: number;
  read(): Promise<Uint8Array>;
  isCurrent(): boolean;
}

/** Borrow the currently displayed proxy, never a copy loaded from disk or a second worker. */
export function loadedPaper(window: NativePdfWindow): LoadedPaper | null {
  const pdf = window.PDFViewerApplication?.pdfDocument;
  const pageCount = pdf?.numPages ?? pdf?._pdfInfo?.numPages;
  const ops = window.pdfjsLib?.OPS;
  const getData = pdf?.getData;
  const getPage = pdf?.getPage;
  if (
    !pdf ||
    !getData ||
    !getPage ||
    !ops ||
    !pageCount ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1
  )
    return null;
  const document = window.document;
  const isCurrent = () =>
    !window.closed &&
    window.document === document &&
    window.PDFViewerApplication?.pdfDocument === pdf;
  const check = () => {
    if (!isCurrent()) throw new Error('The Reader document changed');
  };
  return {
    identity: pdf,
    pageCount,
    isCurrent,
    read: async () => {
      check();
      const data = await getData.call(pdf);
      check();
      return nativeObjectIdentity(data);
    },
    async readPage(index, needGeometry, beforeGeometry) {
      check();
      // Awaiting a Reader promise restores Gecko's Xray wrapper, which hides
      // PDFPageProxy prototype methods even when the original viewer was unwrapped.
      const page = nativeObjectIdentity(await getPage.call(pdf, index + 1));
      return readGeometryPage(page, index, ops, check, needGeometry, beforeGeometry);
    },
    async readQuickPage(index, current, needPainting) {
      const checkQuick = () => {
        check();
        current();
      };
      checkQuick();
      const page = nativeObjectIdentity(await getPage.call(pdf, index + 1));
      return readQuickGeometry(page, ops, checkQuick, needPainting);
    },
  };
}

export interface ReaderPdfSource extends LoadedPaper {
  readonly realm: Window | undefined;
  viewport(window: Window, mappedPages?: readonly number[]): ReaderPdfViewport | null;
}

/** Pin the loaded primary PDF, never the attachment path or its on-disk revision. */
export function readerPdfSource(reader: ReaderRuntime): ReaderPdfSource | null {
  const native = reader as NativeReaderRuntime;
  const internal = native._internalReader;
  const primary = internal?._primaryView;
  const window = primary?._iframeWindow as NativePdfWindow | undefined;
  const document = window?.document;
  const pdf = window?.PDFViewerApplication?.pdfDocument;
  const source = window && loadedPaper(window);
  if (!window || !pdf || !source) return null;
  const count = source.pageCount;
  const itemID = reader.itemID;
  const current = (): boolean =>
    !readerIsClosed(reader) &&
    !window.closed &&
    reader.itemID === itemID &&
    native._internalReader === internal &&
    internal?._primaryView === primary &&
    primary?._iframeWindow === window &&
    window.document === document &&
    window.PDFViewerApplication?.pdfDocument === pdf;
  const fingerprints = pdf.fingerprints ?? pdf._pdfInfo?.fingerprints;
  return {
    ...source,
    realm: readerOwnerWindow(reader),
    isCurrent: current,
    viewport(targetWindow, mappedPages) {
      if (!current() || targetWindow.closed) return null;
      const document = targetWindow.document;
      const primaryPresentation = readerPresentationView(reader, true);
      const isPrimary = primaryPresentation?._iframeWindow === targetWindow;
      const presentation = isPrimary ? primaryPresentation : readerPresentationView(reader, false);
      if (presentation?._iframeWindow !== targetWindow) return null;
      const view = isPrimary ? primary : internal?._secondaryView;
      const pdfWindow = view?._iframeWindow as NativePdfWindow | undefined;
      const app = pdfWindow?.PDFViewerApplication;
      const targetPdf = app?.pdfDocument;
      if (!pdfWindow || pdfWindow.closed || !targetPdf) return null;
      const pdfDocument = pdfWindow.document;
      if (targetPdf !== pdf) {
        // A split has a separate PDF.js proxy. It must be showing the same PDF.
        const other = targetPdf.fingerprints ?? targetPdf._pdfInfo?.fingerprints;
        if (
          !fingerprints?.[0] ||
          !other ||
          fingerprints[0] !== other[0] ||
          fingerprints[1] !== other[1]
        )
          return null;
      }
      // Native Reading Mode has no PDF.js viewport. Only its exact Range→PDF
      // mappings supplied by selection may request layout through that presentation.
      const pages = new Set<number>();
      if (presentation === view) {
        const views = app?.pdfViewer?._getVisiblePages?.()?.views;
        if (!Array.isArray(views)) return null;
        for (const entry of views) {
          const id = entry?.id;
          if (Number.isSafeInteger(id) && id >= 1 && id <= count) pages.add(id - 1);
        }
      } else {
        if (!mappedPages) return null;
        for (const index of mappedPages)
          if (Number.isSafeInteger(index) && index >= 0 && index < count) pages.add(index);
      }
      if (
        !current() ||
        targetWindow.closed ||
        targetWindow.document !== document ||
        readerPresentationView(reader, isPrimary) !== presentation ||
        (isPrimary ? internal?._primaryView : internal?._secondaryView) !== view ||
        view?._iframeWindow !== pdfWindow ||
        pdfWindow.closed ||
        pdfWindow.document !== pdfDocument ||
        pdfWindow.PDFViewerApplication?.pdfDocument !== targetPdf
      )
        return null;
      return { identity: targetPdf, presentation, document, pages: [...pages] };
    },
  };
}

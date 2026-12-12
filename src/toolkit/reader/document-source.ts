import { nativeObjectIdentity } from '../../platform/cross-compartment';
import type { ReaderRuntime } from './contracts';
import { readerIsClosed, readerOwnerWindow } from './host';
import { readerPresentationView } from './presentation';
import type { NativePdfWindow, NativeReaderRuntime } from './private-types';

export interface ReaderPdfViewport {
  readonly identity: object;
  readonly presentation: object;
  readonly document: Document;
  readonly pages: readonly number[];
}

export interface ReaderPdfSource {
  readonly pageCount: number;
  readonly realm: Window | undefined;
  read(): Promise<Uint8Array>;
  isCurrent(): boolean;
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
  const getData = pdf?.getData;
  const count = pdf?.numPages ?? pdf?._pdfInfo?.numPages;
  const itemID = reader.itemID;
  if (
    !window ||
    !pdf ||
    !getData ||
    count === undefined ||
    !Number.isSafeInteger(count) ||
    count < 1
  )
    return null;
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
    pageCount: count,
    realm: readerOwnerWindow(reader),
    read: async () => nativeObjectIdentity(await getData.call(pdf)),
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

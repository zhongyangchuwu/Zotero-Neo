import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PdfDocumentSource } from './pdf-source.ts';
import type { PdfResourceStats, PdfSource } from './pdf-source.ts';

export interface BorrowedPdf extends PdfSource {
  /** A snapshot of the resources held by this source, not by the host viewer. */
  readonly stats: PdfResourceStats;
}

/** Use the host's live PDF document without closing it or cleaning up the host's pages. */
export function borrowPdf(document: PDFDocumentProxy, signal: AbortSignal): BorrowedPdf {
  return new PdfDocumentSource(document, signal);
}

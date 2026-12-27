import {
  checkParseCurrent,
  documentRect,
  record,
} from '@zotero-neo/pdf-figures/source/contracts.js';
import { mayContainDocumentCaption } from '@zotero-neo/pdf-figures/source/local-rules/caption-identity.js';
import { tableLayoutPage } from '../document-analysis/table-rules';
import { cloneInto, nativeObjectIdentity } from '../platform/cross-compartment';
import { zoteroMainWindow } from '../platform/zotero-app';
import type { LocalFigurePage } from '@zotero-neo/pdf-figures/source/local-rules/index.js';
import { pdfFigureGeometry } from '@zotero-neo/pdf-figures/source/pdf-figure-geometry.js';

export interface GeometryPage {
  readonly view: readonly number[];
  readonly rotate?: number;
  readonly userUnit?: number;
  getTextContent(): Promise<unknown>;
  getOperatorList(): Promise<object>;
}

interface PdfPage extends GeometryPage {
  cleanup(): boolean;
}

interface PDFTask {
  readonly promise: Promise<{
    readonly numPages: number;
    getPage(index: number): Promise<PdfPage>;
  }>;
  destroy(): Promise<void>;
}
interface HostPDFModule {
  readonly GlobalWorkerOptions: { workerSrc: string };
  readonly OPS: Readonly<Record<string, number>>;
  getDocument(options: {
    data: Uint8Array;
    disableFontFace: boolean;
    isEvalSupported: boolean;
    wasmUrl: string;
    useWasm?: boolean;
  }): PDFTask;
}

export interface QuickPageInfo {
  readonly box: LocalFigurePage['viewBox'];
  readonly rotation: number;
  readonly userUnit: number;
}

/** A native page whose paint operators are only loaded after text admits a caption. */
export interface QuickPdfSource {
  readonly pageCount: number;
  readQuickPage(
    index: number,
    check: () => void,
    needPainting: (text: LocalFigurePage['text'], info: QuickPageInfo) => boolean,
  ): Promise<{ info: QuickPageInfo; graphics: LocalFigurePage['graphics'] }>;
}

export interface PdfExtractionSource extends QuickPdfSource {
  readPage(
    index: number,
    needGeometry: (hasCaption: () => boolean) => boolean,
    beforeGeometry?: () => boolean | Promise<boolean>,
  ): Promise<LocalFigurePage | null>;
  destroy(): Promise<void>;
}

function* pdfTextChunks(content: unknown): Iterable<string> {
  const items = record(content)?.items;
  if (!Array.isArray(items)) throw new Error('PDF text content unavailable');
  for (const item of items) {
    const text = record(item)?.str;
    if (typeof text === 'string') yield text;
  }
}

/** Extract geometry without taking ownership of the page or its worker. */
export async function readGeometryPage(
  page: GeometryPage,
  index: number,
  ops: Readonly<Record<string, number>>,
  check: () => void,
  needGeometry: (hasCaption: () => boolean) => boolean,
  beforeGeometry?: () => boolean | Promise<boolean>,
): Promise<LocalFigurePage | null> {
  check();
  const textContent = await page.getTextContent();
  check();
  if (!needGeometry(() => mayContainDocumentCaption(pdfTextChunks(textContent)))) return null;
  check();
  // Path operators contain typed arrays. Firefox forbids indexing them through
  // an Xray; borrow the trusted PDF.js result without copying page graphics.
  const operators = nativeObjectIdentity(await page.getOperatorList());
  check();
  if (beforeGeometry) {
    const ready = beforeGeometry();
    if (typeof ready === 'boolean' ? !ready : !(await ready)) return null;
    check();
  }
  const viewBox = documentRect(page.view);
  if (!viewBox) throw new Error('PDF page bounds unavailable');
  return tableLayoutPage({
    pageIndex: index,
    viewBox,
    ...pdfFigureGeometry(textContent, operators, ops),
  });
}

const noPainting = { fnArray: [], argsArray: [] };
const noText = { items: [] };

export async function readQuickGeometry(
  page: GeometryPage,
  ops: Readonly<Record<string, number>>,
  check: () => void,
  needPainting: Parameters<QuickPdfSource['readQuickPage']>[2],
) {
  check();
  const box = documentRect(page.view);
  if (!box) throw new Error('PDF page bounds unavailable');
  const info = { box, rotation: page.rotate ?? 0, userUnit: page.userUnit ?? 1 };
  const content = await page.getTextContent();
  check();
  if (!mayContainDocumentCaption(pdfTextChunks(content))) return { info, graphics: [] };
  const { text } = pdfFigureGeometry(content, noPainting, ops);
  if (!needPainting(text, info)) return { info, graphics: [] };
  const operators = nativeObjectIdentity(await page.getOperatorList());
  check();
  return { info, graphics: pdfFigureGeometry(noText, operators, ops).graphics };
}

/** Open one in-memory host PDF.js document, owned by the caller's abort signal. */
export async function openPdfSource(
  read: () => Promise<Uint8Array>,
  signal: AbortSignal,
  window?: Window,
  options?: { useWasm?: boolean },
): Promise<PdfExtractionSource> {
  checkParseCurrent(signal);
  const host = window ?? zoteroMainWindow();
  if (!host || host.closed) throw new Error('PDF extraction host unavailable');
  const bytes = await read();
  checkParseCurrent(signal);
  if (host.closed) throw new Error('PDF extraction host unavailable');
  // Use a mutable chrome window realm for the PDF.js polyfills, not Bootstrap's module realm.
  const realm = host as Window & { Function: FunctionConstructor };
  const load = new realm.Function(
    "return ChromeUtils.importESModule('resource://zotero/reader/pdf/build/pdf.mjs', { global: 'current' });",
  );
  const module = load() as HostPDFModule;
  module.GlobalWorkerOptions.workerSrc = 'resource://zotero/reader/pdf/build/pdf.worker.mjs';
  const task = module.getDocument(
    // CCITT/JBIG2 decoding otherwise aborts embedded Forms and silently loses later paths.
    cloneInto(
      {
        data: bytes,
        disableFontFace: true,
        isEvalSupported: false,
        wasmUrl: 'resource://zotero/reader/pdf/web/wasm/',
        ...options,
      },
      host,
    ),
  );
  let disposal: Promise<void> | undefined;
  const destroy = (): Promise<void> => {
    if (!disposal) {
      // Publish retirement before invoking the host; destroy may synchronously re-enter.
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      disposal = promise;
      signal.removeEventListener('abort', abort);
      try {
        resolve(task.destroy());
      } catch (error) {
        reject(error);
      }
    }
    return disposal;
  };
  const abort = (): void => {
    void destroy().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  const check = (): void => {
    checkParseCurrent(signal);
    if (disposal || host.closed) throw new Error('PDF extraction source retired');
  };
  try {
    check();
    const pdf = await task.promise;
    check();
    if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1)
      throw new Error('PDF page count unavailable');
    return {
      pageCount: pdf.numPages,
      destroy,
      async readQuickPage(index, current, needPainting) {
        const checkQuick = () => {
          check();
          current();
        };
        checkQuick();
        const page = nativeObjectIdentity(await pdf.getPage(index + 1));
        try {
          return await readQuickGeometry(page, module.OPS, checkQuick, needPainting);
        } finally {
          if (!disposal) page.cleanup();
        }
      },
      async readPage(index, needGeometry, beforeGeometry) {
        check();
        const page = await pdf.getPage(index + 1);
        try {
          return await readGeometryPage(
            page,
            index,
            module.OPS,
            check,
            needGeometry,
            beforeGeometry,
          );
        } finally {
          // PDF.js otherwise keeps the full operator list on every visited page proxy.
          if (!disposal) page.cleanup();
        }
      },
    };
  } catch (error) {
    await destroy().catch(() => {});
    throw error;
  }
}

/** Offline quality tooling: read all painted graphics and native text without a Reader session. */
export async function pdfSourceFigurePages(
  read: () => Promise<Uint8Array>,
  signal: AbortSignal,
  maxPages: number,
  isCurrent: () => boolean = () => true,
): Promise<readonly LocalFigurePage[]> {
  const check = (): void => {
    checkParseCurrent(signal);
    if (!isCurrent()) throw new Error('Document analysis cancelled');
  };
  check();
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error('Invalid PDF page budget');
  const pdf = await openPdfSource(async () => {
    const bytes = await read();
    check();
    return bytes;
  }, signal);
  try {
    if (pdf.pageCount > maxPages) throw new Error(`PDF exceeds ${maxPages} pages`);
    const pages: LocalFigurePage[] = [];
    for (let index = 0; index < pdf.pageCount; index++) {
      check();
      const page = await pdf.readPage(index, () => {
        check();
        return true;
      });
      check();
      if (page) pages.push(page);
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

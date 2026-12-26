import { getDocument, PDFWorker, TextLayer } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask } from 'pdfjs-dist';
import { PdfDocumentSource } from './pdf-source.ts';
import type { PdfSource } from './pdf-source.ts';

export type { PdfSource, PdfTextRun } from './pdf-source.ts';

export interface WebPdfSource extends PdfSource {
  mountText(
    pageIndex: number,
    container: HTMLElement,
    scale: number,
    signal: AbortSignal,
  ): Promise<void>;
}

class WebSource extends PdfDocumentSource implements WebPdfSource {
  async mountText(
    pageIndex: number,
    container: HTMLElement,
    scale: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!(scale > 0 && Number.isFinite(scale)))
      throw new RangeError('Invalid PDF text layer scale.');
    const scope = this.scope;
    signal.throwIfAborted();
    const { viewport: baseViewport, content } = await this.pageText(pageIndex);
    scope.throwIfAborted();
    signal.throwIfAborted();
    const viewport = baseViewport.clone({ scale });
    const element = container.ownerDocument.createElement('div');
    element.className = 'textLayer';
    element.style.setProperty('--total-scale-factor', `${scale * viewport.userUnit}`);
    const layer = new TextLayer({ textContentSource: content, viewport, container: element });
    const rotated = viewport.rotation % 180 !== 0;
    element.style.width = `${rotated ? viewport.height : viewport.width}px`;
    element.style.height = `${rotated ? viewport.width : viewport.height}px`;
    // PDF.js lays runs out before page rotation; rotate that layer about its origin.
    if (viewport.rotation === 90) element.style.transform = 'rotate(90deg) translateY(-100%)';
    if (viewport.rotation === 180)
      element.style.transform = 'rotate(180deg) translate(-100%, -100%)';
    if (viewport.rotation === 270) element.style.transform = 'rotate(270deg) translateX(-100%)';
    const cancel = () => layer.cancel();
    scope.addEventListener('abort', cancel, { once: true });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await layer.render();
      scope.throwIfAborted();
      signal.throwIfAborted();
      container.replaceChildren(element);
    } catch (error) {
      scope.throwIfAborted();
      signal.throwIfAborted();
      throw error;
    } finally {
      scope.removeEventListener('abort', cancel);
      signal.removeEventListener('abort', cancel);
    }
  }
}

export async function openPdf(
  bytes: Uint8Array,
  assets: { workerSrc: string; assetRoot?: string },
  signal: AbortSignal,
): Promise<WebPdfSource> {
  signal.throwIfAborted();
  if (!assets.workerSrc) throw new Error('Set a local PDF.js module worker URL.');
  const root = assets.assetRoot
    ? new URL(`${assets.assetRoot.replace(/\/$/, '')}/`, document.baseURI)
    : undefined;
  const port = new Worker(assets.workerSrc, { type: 'module' });
  let worker: PDFWorker | undefined;
  let loading: PDFDocumentLoadingTask | undefined;
  const close = async () => {
    try {
      await loading?.destroy();
    } finally {
      worker?.destroy();
      port.terminate();
    }
  };
  const listeners = new AbortController();
  const interrupted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
      signal: listeners.signal,
    });
    port.addEventListener(
      'error',
      () => reject(new Error('Unable to start the local PDF.js worker.')),
      {
        once: true,
        signal: listeners.signal,
      },
    );
  });
  try {
    worker = PDFWorker.create({ port });
    loading = getDocument({
      // PDF.js transfers the backing buffer; leave the host's original bytes intact.
      data: new Uint8Array(bytes),
      worker,
      ...(root && {
        cMapUrl: new URL('cmaps/', root).href,
        standardFontDataUrl: new URL('standard_fonts/', root).href,
        wasmUrl: new URL('wasm/', root).href,
        iccUrl: new URL('iccs/', root).href,
      }),
    });
    const pdf = await Promise.race([loading.promise, interrupted]);
    signal.throwIfAborted();
    return new WebSource(pdf, signal, close);
  } catch (error) {
    void close().catch(() => {});
    throw error;
  } finally {
    listeners.abort();
  }
}

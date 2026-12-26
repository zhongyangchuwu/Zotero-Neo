import { getDocument, PDFWorker, VerbosityLevel } from 'resource://zotero/reader/pdf/build/pdf.mjs';
import { abortable, fetchBytes } from './v4/wasm.js';

const root = 'resource://zotero/reader/pdf/';
const resources = {
  cMapUrl: `${root}web/cmaps/`,
  standardFontDataUrl: `${root}web/standard_fonts/`,
  wasmUrl: `${root}web/wasm/`,
};

// PDF.js uses its local canvas factory for temporary rendering surfaces.
self.document = {
  baseURI: self.location.href,
  fonts: self.fonts,
  createElement(tag) {
    if (tag !== 'canvas') throw new Error('Unsupported PDF rendering surface');
    return new OffscreenCanvas(1, 1);
  },
};

/** Both sides of the PDF.js protocol come from this installation of Zotero. */
export async function openPaperPdf(data, signal, onFailure) {
  signal.throwIfAborted();
  const port = new Worker(`${root}build/pdf.worker.mjs`, { type: 'module' });
  const failure = new AbortController();
  const pdfSignal = AbortSignal.any([signal, failure.signal]);
  const fail = (event) => {
    if (event instanceof ErrorEvent) event.preventDefault();
    if (failure.signal.aborted) return;
    failure.abort(new Error('Zotero PDF.js worker failed'));
    onFailure?.();
  };
  port.addEventListener('error', fail);
  port.addEventListener('messageerror', fail);
  let worker;
  let task;
  let closing;
  const close = () => (closing ??= (async () => {
    try {
      if (task) await abortable(task.destroy(), failure.signal);
    } finally {
      port.removeEventListener('error', fail);
      port.removeEventListener('messageerror', fail);
      try {
        worker?.destroy();
      } finally {
        port.terminate();
      }
    }
  })());
  try {
    worker = PDFWorker.create({ port, verbosity: VerbosityLevel.ERRORS });
    task = getDocument({
      data, worker, ...resources, cMapPacked: true, disableFontFace: true,
      verbosity: VerbosityLevel.ERRORS, isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false, useWorkerFetch: false,
      BinaryDataFactory: class {
        fetch({ kind, filename }) {
          if (!Object.hasOwn(resources, kind) || !/^[\w.-]+$/u.test(filename) || filename === '.' || filename === '..')
            throw new Error('Invalid Zotero PDF resource name');
          return fetchBytes(new URL(filename, resources[kind]), pdfSignal);
        }
      },
    });
    const pdf = await abortable(task.promise, pdfSignal);
    pdfSignal.throwIfAborted();
    return { pdf, signal: pdfSignal, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

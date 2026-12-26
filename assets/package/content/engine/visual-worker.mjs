import { AnnotationMode, getDocument, PDFWorker, VerbosityLevel } from './pdfjs/legacy/build/pdf.mjs';
import { tableNote, visualCrop, visualText } from './visual-layout.mjs';

const resources = {
  cMapUrl: new URL('./pdfjs/cmaps/', import.meta.url).href,
  standardFontDataUrl: new URL('./pdfjs/standard_fonts/', import.meta.url).href,
  wasmUrl: new URL('./pdfjs/wasm/', import.meta.url).href,
};
const workerURL = new URL('./pdfjs/legacy/build/pdf.worker.mjs', import.meta.url);
let pdf;
let active;

// Match the packaged detector's browser PDF.js runtime without loading its inference code.
self.document = {
  baseURI: self.location.href,
  fonts: self.fonts,
  createElement(tag) {
    if (tag !== 'canvas') throw new Error('Unsupported PDF rendering surface.');
    return new OffscreenCanvas(1, 1);
  },
};

async function open(bytes) {
  const port = new Worker(workerURL, { type: 'module' });
  const fatal = (event) => {
    if (event instanceof ErrorEvent) event.preventDefault();
    port.terminate();
    self.postMessage({ type: 'fatal', message: 'The packaged PDF.js worker failed.' });
  };
  port.addEventListener('error', fatal);
  port.addEventListener('messageerror', fatal);
  const worker = PDFWorker.create({ port, verbosity: VerbosityLevel.ERRORS });
  try {
    pdf = await getDocument({
      data: bytes, worker, ...resources, cMapPacked: true, disableFontFace: true,
      verbosity: VerbosityLevel.ERRORS, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
      useWorkerFetch: false,
      BinaryDataFactory: class {
        async fetch({ kind, filename }) {
          if (!Object.hasOwn(resources, kind) || !/^[\w.-]+$/u.test(filename) || filename === '.' || filename === '..') {
            throw new Error('Invalid packaged PDF resource.');
          }
          const response = await fetch(new URL(filename, resources[kind]));
          if (!response.ok) throw new Error('Could not read a packaged PDF resource.');
          return new Uint8Array(await response.arrayBuffer());
        }
      },
    }).promise;
  } catch (error) {
    worker.destroy();
    port.terminate();
    throw error;
  }
}

async function pages(signal) {
  const result = [];
  for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
    signal.throwIfAborted();
    const page = await pdf.getPage(pageIndex + 1);
    result.push({ pageIndex, box: page.view, rotation: page.rotate, userUnit: page.userUnit });
  }
  return result;
}

async function notes(tables, signal) {
  const byPage = new Map();
  for (const table of tables) {
    let group = byPage.get(table.pageIndex);
    if (!group) byPage.set(table.pageIndex, group = []);
    group.push(table);
  }
  const result = [];
  for (const [pageIndex, group] of byPage) {
    signal.throwIfAborted();
    const page = await pdf.getPage(pageIndex + 1);
    try {
      signal.throwIfAborted();
      const content = await page.getTextContent();
      signal.throwIfAborted();
      const viewport = page.getViewport({ scale: 1 / page.userUnit });
      const runs = visualText(content, viewport);
      for (const table of group) {
        const found = tableNote(runs, viewport, table.box, table.caption);
        if (found) result.push({ index: table.index, ...found });
      }
    } finally {
      page.cleanup();
    }
  }
  return result;
}

async function raster({ pageIndex, box, longEdge }, signal) {
  const page = await pdf.getPage(pageIndex + 1);
  let canvas;
  let cancel;
  try {
    signal.throwIfAborted();
    const viewport = page.getViewport({ scale: 1 });
    const { width, height, transform } = visualCrop(page.view, viewport, box, longEdge);
    canvas = new OffscreenCanvas(width, height);
    const canvasContext = canvas.getContext('2d', { alpha: false });
    if (!canvasContext) throw new Error('Could not allocate a PDF raster surface.');
    const render = page.render({ canvasContext, viewport, transform, annotationMode: AnnotationMode.DISABLE });
    cancel = () => render.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    await render.promise;
    signal.throwIfAborted();
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    if (canvas) canvas.width = canvas.height = 0;
    page.cleanup();
  }
}

self.onmessage = async ({ data }) => {
  if (data.type === 'cancel') {
    active?.abort();
    return;
  }
  active = new AbortController();
  const { signal } = active;
  try {
    let value;
    switch (data.type) {
      case 'open':
        await open(data.bytes);
        break;
      case 'pages':
        value = await pages(signal);
        break;
      case 'notes':
        value = await notes(data.tables, signal);
        break;
      case 'render':
        value = await raster(data, signal);
        break;
    }
    signal.throwIfAborted();
    self.postMessage({ type: 'done', value });
  } catch (error) {
    self.postMessage({
      type: 'failed',
      message: signal.aborted ? 'PDF rendering was cancelled.' : error?.message || 'Could not render the source PDF.',
    });
  } finally {
    active = undefined;
  }
};

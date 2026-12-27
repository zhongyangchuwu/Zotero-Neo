import { AnnotationMode } from 'resource://zotero/reader/pdf/build/pdf.mjs';
import { openPaperPdf } from './pdf-host.mjs';
import { tableNote, visualCrop, visualText } from './visual-layout.mjs';

let pdf;
let active;

async function pageInfo(pageIndex) {
  const page = await pdf.getPage(pageIndex + 1);
  return { pageIndex, box: page.view, rotation: page.rotate, userUnit: page.userUnit };
}

async function pages(signal) {
  const result = [];
  for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
    signal.throwIfAborted();
    result.push(await pageInfo(pageIndex));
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
        pdf = (await openPaperPdf(data.bytes, signal, () => {
          self.postMessage({ type: 'fatal', message: 'The Zotero PDF.js worker failed.' });
        })).pdf;
        break;
      case 'pages':
        value = await pages(signal);
        break;
      case 'page':
        value = await pageInfo(data.pageIndex);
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

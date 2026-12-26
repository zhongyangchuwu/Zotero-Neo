import { getDocument, OPS, PDFWorker, VerbosityLevel } from './pdfjs/legacy/build/pdf.mjs';
import { analyzeDocument, engineVersion } from './v4/index.js';
import { renderInput } from './v4/raster.js';
import { decodeOutput } from './v4/decode.js';
import { INPUT_SIZE } from './v4/preprocess.js';
import { bitmapPanels } from './v4/raster-panels.js';
import { prepareRasterPdf } from './v4/raster-budget.js';
import { abortable, fetchBytes, sha256 } from './v4/wasm.js';

const pdfAssets = {
  cMapUrl: new URL('./pdfjs/cmaps/', import.meta.url).href,
  standardFontDataUrl: new URL('./pdfjs/standard_fonts/', import.meta.url).href,
  wasmUrl: new URL('./pdfjs/wasm/', import.meta.url).href,
};
const controller = new AbortController();
const { signal } = controller;

// PDF.js's local canvas factory. Font faces stay disabled as in the frozen browser entry.
self.document = {
  baseURI: self.location.href,
  fonts: self.fonts,
  createElement(tag) {
    if (tag !== 'canvas') throw new Error('Unsupported PDF rendering surface');
    return new OffscreenCanvas(1, 1);
  },
};

let started = false;
let drain = false;
let checkpoint;
self.onmessage = async ({ data }) => {
  if (data.type === 'abort') {
    drain = data.drain;
    controller.abort();
    return;
  }
  if (data.type === 'continue') {
    if (checkpoint?.page === data.page) checkpoint.resolve();
    return;
  }
  if (started || data.type !== 'scan') return;
  started = true;
  const inference = inferenceConnection(data.port);
  let result;
  try {
    result = await scan(data, inference);
    signal.throwIfAborted();
  } catch {
    result = { type: signal.aborted ? 'cancelled' : 'failed', interruptedRun: inference.interruptedRun };
  } finally {
    data.port.close();
  }
  self.postMessage(result);
};

async function pageCheckpoint(page, pdfSignal) {
  const gate = Promise.withResolvers();
  checkpoint = { page, resolve: gate.resolve };
  try {
    self.postMessage({ type: 'checkpoint', page });
    await abortable(gate.promise, pdfSignal);
  } finally {
    checkpoint = undefined;
  }
}

async function scan(data, inference) {
  signal.throwIfAborted();
  const start = performance.now();
  const stats = { initMs: 0, runMs: 0, renderMs: 0, overlapMs: 0, prefetchedPages: 0, totalMs: 0 };
  stats.inputBuffers = 0;
  stats.canvasAllocations = 0;
  const docHash = await sha256(data.pdf);
  signal.throwIfAborted();
  if (docHash !== data.hash) throw new Error('PDF bytes do not match the requested digest');
  const bytes = await prepareRasterPdf(data.pdf, signal);
  data.pdf = null;
  signal.throwIfAborted();
  const pages = [];
  const index = await withPdf(bytes, async (pdf, pdfSignal) => {
    const { numPages, canvasFactory } = pdf;
    if (!Number.isSafeInteger(numPages) || numPages < 1) throw new Error('Invalid PDF page count');
    self.postMessage({ type: 'opened', docHash, engineVersion, pageCount: numPages });
    const pipeline = pagePipeline(pdf, inference, stats, pdfSignal, pages, !data.gated);
    // The frozen analyzer controls page order. Gate before it obtains the next
    // page; batch scans do not start speculative raster work across a pause.
    const source = data.gated ? {
      numPages, canvasFactory,
      async getPage(number) {
        await pageCheckpoint(number, pdfSignal);
        pdfSignal.throwIfAborted();
        return pdf.getPage(number);
      },
    } : pdf;
    try {
      const analysis = analyzeDocument(source, OPS, pipeline, docHash, {
        signal: pdfSignal,
        onProgress(progress) {
          if (!stats.firstItemAt && progress.partialItems.length) stats.firstItemAt = Date.now();
          if (!pdfSignal.aborted) self.postMessage({ type: 'page', progress });
        },
      });
      return (await abortable(analysis, pdfSignal)).index;
    } finally {
      await pipeline.dispose();
    }
  });
  if (index.engineVersion !== engineVersion) throw new Error('Unexpected engine version');
  stats.totalMs = performance.now() - start;
  return { type: 'done', index, pages, stats };
}

function inferenceConnection(port) {
  const opened = Promise.withResolvers();
  void opened.promise.catch(() => {});
  let pending;
  let failure;
  let interruptedRun = false;
  const fail = () => {
    failure ??= new Error('Packaged inference worker failed');
    opened.reject(failure);
    const reply = pending;
    pending = undefined;
    reply?.reject(failure);
  };
  port.onmessageerror = fail;
  port.onmessage = ({ data }) => {
    if (data.type === 'opened') opened.resolve(data);
    else if (data.type === 'output' && pending) {
      const reply = pending;
      pending = undefined;
      reply.resolve(data);
    } else fail();
  };
  return {
    opened: opened.promise,
    get interruptedRun() { return interruptedRun; },
    async run(input) {
      signal.throwIfAborted();
      if (failure) throw failure;
      const reply = (pending = Promise.withResolvers());
      try {
        port.postMessage({ type: 'run', input }, [input.buffer]);
        return await abortable(reply.promise, signal);
      } finally {
        // On Skip, discard the outstanding result before handing this session
        // to the next document. Global cancellation need not wait for a Run.
        if (drain && pending === reply) await reply.promise;
        interruptedRun = signal.aborted && pending === reply;
        pending = undefined;
      }
    },
  };
}

async function withPdf(data, use) {
  const port = new Worker(new URL('./pdfjs/legacy/build/pdf.worker.mjs', import.meta.url), {
    type: 'module',
  });
  const failure = new AbortController();
  const pdfSignal = AbortSignal.any([signal, failure.signal]);
  const fail = (event) => {
    if (event instanceof ErrorEvent) event.preventDefault();
    failure.abort(new Error('Packaged PDF worker failed'));
  };
  port.addEventListener('error', fail);
  port.addEventListener('messageerror', fail);
  let worker;
  let task;
  try {
    worker = PDFWorker.create({ port, verbosity: VerbosityLevel.ERRORS });
    // The sender has transferred ownership; PDF.js may transfer this same buffer again.
    task = getDocument({
      data, worker, ...pdfAssets, cMapPacked: true, disableFontFace: true,
      verbosity: VerbosityLevel.ERRORS, isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false, useWorkerFetch: false,
      BinaryDataFactory: class {
        fetch({ kind, filename }) {
          if (!/^[\w.-]+$/u.test(filename) || filename === '.' || filename === '..')
            throw new Error('Invalid PDF resource filename');
          return fetchBytes(new URL(filename, pdfAssets[kind]), pdfSignal);
        }
      },
    });
    const pdf = await abortable(task.promise, pdfSignal);
    pdfSignal.throwIfAborted();
    return await use(pdf, pdfSignal);
  } finally {
    try {
      if (task) await abortable(task.destroy(), failure.signal);
    } finally {
      try {
        worker?.destroy();
      } finally {
        port.terminate();
      }
    }
  }
}

function pagePipeline(pdf, inference, stats, pdfSignal, pages, lookahead) {
  const stop = new AbortController();
  const rasterSignal = AbortSignal.any([pdfSignal, stop.signal]);
  let canvas;
  let scratch;
  let next;
  let previousRun;
  let detecting;
  const factory = {
    create(width, height) {
      if (!canvas) {
        canvas = pdf.canvasFactory.create(width, height);
        stats.canvasAllocations++;
      } else if (canvas.canvas.width !== width || canvas.canvas.height !== height)
        pdf.canvasFactory.reset(canvas, width, height);
      else canvas.context.reset();
      return canvas;
    },
    destroy() {
      // renderInput returns its lease; dispose() owns the canvas backing store.
    },
  };
  const newInput = () => {
    stats.inputBuffers++;
    return new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);
  };
  const clock = () => performance.timeOrigin + performance.now();
  async function raster(page, input, startedAt = clock()) {
    const renderStart = clock();
    await renderInput(page, factory, input, rasterSignal);
    const endedAt = clock();
    stats.renderMs += endedAt - renderStart;
    return { input, startedAt, endedAt };
  }
  async function prefetch(number, input) {
    const startedAt = clock();
    const page = await abortable(pdf.getPage(number), rasterSignal);
    rasterSignal.throwIfAborted();
    // PDF.js caches this exact operator-list promise on the page. The frozen
    // analyzer reuses it; text and all semantic materialization stay in order.
    await abortable(page.getOperatorList(), rasterSignal);
    return raster(page, input ?? newInput(), startedAt);
  }

  async function detect(page) {
    const { input, startedAt, endedAt } = await (next ?? raster(page, scratch ?? newInput()));
    next = undefined;
    if (lookahead && previousRun) {
      stats.prefetchedPages++;
      stats.overlapMs += Math.max(0,
        Math.min(endedAt, previousRun.startedAt + previousRun.runMs) -
        Math.max(startedAt, previousRun.startedAt));
    }
    const opened = await abortable(inference.opened, rasterSignal);
    rasterSignal.throwIfAborted();
    if (!stats.sessionId) {
      const { initMs, sessionId, threads, isolated, sharedArrayBuffer } = opened;
      Object.assign(stats, { initMs, sessionId, threads, isolated, sharedArrayBuffer });
    }
    const pending = inference.run(input);
    const number = page.pageNumber + 1;
    // Interactive scans keep one lookahead, with no more than two buffers.
    // For a paused batch the same buffer is reused only after the next gate.
    const free = scratch === input ? undefined : scratch;
    scratch = undefined;
    next = lookahead && number <= pdf.numPages ? prefetch(number, free) : undefined;
    void next?.catch(() => {});
    const { input: recycled, output, startedAt: runStart, runMs } = await pending;
    rasterSignal.throwIfAborted();
    scratch = recycled;
    previousRun = { startedAt: runStart, runMs };
    stats.runMs += runMs;
    pages.push({ pageIndex: page.pageNumber - 1, box: page.view, rotation: page.rotate, userUnit: page.userUnit });
    return decodeOutput(output, page);
  }

  return {
    detect(page) {
      detecting = detect(page);
      return detecting;
    },
    refinePanels(page, records) {
      // The current page's returned input is distinct from the lookahead.
      for (const [i, record] of records.entries()) {
        const subpanels = bitmapPanels(page, scratch, record);
        if (subpanels) records[i] = { ...record, subpanels };
      }
    },
    async dispose() {
      stop.abort();
      await Promise.allSettled([detecting, next]);
      if (canvas) pdf.canvasFactory.destroy(canvas);
    },
  };
}

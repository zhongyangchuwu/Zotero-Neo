import type { PageViewport, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api.js';
import type { Box, PageInfo } from './model.ts';

export interface PdfTextRun {
  text: string;
  box: Box;
  /** Baseline and line height in scale-1 display coordinates, for reading order. */
  baseline: Box;
  height: number;
  hasEOL: boolean;
  /** Approximate glyph span in absolute PDF coordinates, indexed by UTF-16 offsets. */
  range(from: number, to: number): Box;
}

interface RenderOptions {
  dpr?: number;
  signal?: AbortSignal;
}

interface PageState {
  page: PDFPageProxy;
  viewport: PageViewport;
  content?: Promise<TextContent>;
  runs?: PdfTextRun[];
}

export interface PdfSource {
  readonly numPages: number;
  info(pageIndex: number): Promise<PageInfo>;
  project(pageIndex: number, box: Box): Promise<Box>;
  unproject(pageIndex: number, box: Box): Promise<Box>;
  render(
    pageIndex: number,
    box: Box | null,
    cssScale: number,
    options?: RenderOptions,
  ): Promise<HTMLCanvasElement>;
  mountText?(
    pageIndex: number,
    container: HTMLElement,
    scale: number,
    signal: AbortSignal,
  ): Promise<void>;
  text(pageIndex: number): Promise<readonly PdfTextRun[]>;
  destroy(): Promise<void>;
}

export interface PdfResourceStats {
  readonly cacheEntries: number;
  readonly cachedPixels: number;
  readonly activeRenders: number;
  readonly activeTextReads: number;
  readonly pages: number;
  readonly closed: boolean;
}

const MAX_CACHE_ENTRIES = 24;
const MAX_CACHE_PIXELS = 24 * 1024 * 1024;
const MAX_RENDER_PIXELS = 128 * 1024 * 1024;

function rect(x0: number, y0: number, x1: number, y1: number): Box {
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

function project(view: PageViewport, box: Box): Box {
  const [x0, y0, x1, y1] = view.convertToViewportRectangle(box);
  return rect(x0, y0, x1, y1);
}

function newCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = canvas.height = 0;
}

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('A 2D canvas is required to display the PDF.');
  return context;
}

function copyCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = newCanvas(source.width, source.height);
  try {
    canvasContext(copy).drawImage(source, 0, 0);
    return copy;
  } catch (error) {
    releaseCanvas(copy);
    throw error;
  }
}

function textRuns(content: TextContent, viewport: PageViewport): PdfTextRun[] {
  const runs: PdfTextRun[] = [];
  let measure: CanvasRenderingContext2D | null | undefined;
  for (const item of content.items) {
    if (!('str' in item) || !item.str) continue;
    const {
      str,
      transform: [a, b, c, d, x, y],
      dir,
      hasEOL,
    } = item;
    const style = content.styles[item.fontName];
    const scaleX = Math.hypot(a, b),
      scaleY = Math.hypot(c, d);
    const vertical = style?.vertical || dir === 'ttb';
    const advance = vertical ? item.height : item.width;
    if (!(scaleX > 0 && scaleY > 0 && advance > 0)) continue;

    // The PDF text transform carries baseline, rotation and shear. Slice along the
    // baseline, then take the AABB of the four ascent/descent corners in PDF space.
    const dx = vertical ? (-c / scaleY) * advance : (a / scaleX) * advance;
    const dy = vertical ? (-d / scaleY) * advance : (b / scaleX) * advance;
    const gx = vertical ? a : c,
      gy = vertical ? b : d;
    const descent = style?.descent < 0 ? style.descent : -0.2;
    const ascent = style?.ascent > 0 ? style.ascent : 1 + descent;
    const gx0 = gx * descent,
      gx1 = gx * ascent,
      gy0 = gy * descent,
      gy1 = gy * ascent;
    function span(p: number, q: number): Box {
      const x0 = x + dx * p,
        x1 = x + dx * q,
        y0 = y + dy * p,
        y1 = y + dy * q;
      return [
        Math.min(x0, x1) + Math.min(gx0, gx1),
        Math.min(y0, y1) + Math.min(gy0, gy1),
        Math.max(x0, x1) + Math.max(gx0, gx1),
        Math.max(y0, y1) + Math.max(gy0, gy1),
      ];
    }
    const box = span(0, 1);
    const [u, v] = viewport.convertToViewportPoint(x, y);
    const [w, z] = viewport.convertToViewportPoint(x + dx, y + dy);
    const fontFamily = style?.fontFamily || 'sans-serif';
    let measuredWidth: number | undefined;
    function fraction(index: number): number {
      if (index <= 0 || index >= str.length) return index <= 0 ? 0 : 1;
      if (measure === undefined) measure = document.createElement('canvas').getContext('2d');
      if (!measure) return index / str.length;
      measure.font = `10px ${fontFamily}`;
      measuredWidth ??= measure.measureText(str).width;
      // Embedded PDF fonts needn't be installed on the host. Use PDF.js's exact run
      // extent and the font-family metrics only to distribute that extent within it.
      return measuredWidth
        ? Math.min(1, measure.measureText(str.slice(0, index)).width / measuredWidth)
        : index / str.length;
    }
    runs.push({
      text: str,
      box,
      baseline: [u, v, w, z],
      height: (vertical ? scaleX : scaleY) * viewport.userUnit,
      hasEOL,
      range(from, to) {
        if (from === 0 && to === str.length) return box;
        const p = fraction(from),
          q = fraction(to);
        return dir === 'rtl' ? span(1 - q, 1 - p) : span(p, q);
      },
    });
  }
  return runs;
}

// PDF.js doesn't expose cancellation for getPage (or its pure-XFA text path).
// Stop waiting without closing the document or retaining a listener after settlement.
function untilAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: () => void;
  return new Promise<T>((resolve, reject) => {
    cancel = () => reject(signal.reason);
    void pending.then(resolve, reject);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  }).finally(() => signal.removeEventListener('abort', cancel));
}

async function readText(page: PDFPageProxy, signal: AbortSignal): Promise<TextContent> {
  if (page.isPureXfa) return untilAbort(page.getTextContent(), signal);
  const reader = page.streamTextContent().getReader();
  const cancel = () => {
    // Zotero's PDF.js checks for an Error before marking its stream controller
    // closed. Without it late worker messages enqueue into a cancelled stream.
    void reader.cancel(new Error('Reader text extraction cancelled')).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const content: TextContent = { items: [], styles: Object.create(null), lang: null };
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return content;
      const chunk: TextContent = value;
      content.lang ??= chunk.lang;
      Object.assign(content.styles, chunk.styles);
      content.items.push(...chunk.items);
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export class PdfDocumentSource implements PdfSource {
  readonly numPages: number;
  readonly #scope = new AbortController();
  readonly #pages = new Map<number, Promise<PageState>>();
  readonly #cache = new Map<string, HTMLCanvasElement>();
  readonly #renders = new Set<Promise<void>>();
  readonly #textReads = new Set<Promise<TextContent>>();
  #cachePixels = 0;
  #closed?: Promise<void>;
  #input:
    | { pdf: PDFDocumentProxy; signal: AbortSignal; close: (() => Promise<void>) | undefined }
    | undefined;
  readonly #onAbort = () => {
    void this.destroy().catch(() => {});
  };

  constructor(pdf: PDFDocumentProxy, signal: AbortSignal, close?: () => Promise<void>) {
    signal.throwIfAborted();
    this.numPages = pdf.numPages;
    this.#input = { pdf, signal, close };
    signal.addEventListener('abort', this.#onAbort, { once: true });
  }

  get stats(): PdfResourceStats {
    return {
      cacheEntries: this.#cache.size,
      cachedPixels: this.#cachePixels,
      activeRenders: this.#renders.size,
      activeTextReads: this.#textReads.size,
      pages: this.#pages.size,
      closed: this.scope.aborted,
    };
  }

  protected get scope(): AbortSignal {
    return this.#scope.signal;
  }

  async #page(index: number): Promise<PageState> {
    const { scope } = this;
    scope.throwIfAborted();
    if (!(Number.isInteger(index) && index >= 0 && index < this.numPages)) {
      throw new RangeError(`PDF page index out of range: ${index}`);
    }
    let pending = this.#pages.get(index);
    if (!pending) {
      pending = untilAbort(this.#input!.pdf.getPage(index + 1), scope).then((page) => ({
        page,
        viewport: page.getViewport({ scale: 1 }),
      }));
      this.#pages.set(index, pending);
    }
    const state = await pending;
    scope.throwIfAborted();
    return state;
  }

  async info(pageIndex: number): Promise<PageInfo> {
    const { page } = await this.#page(pageIndex);
    const [left, bottom, right, top] = page.view;
    return {
      pageIndex,
      box: [left, bottom, right, top],
      rotation: page.rotate,
      ...(page.userUnit !== 1 && { userUnit: page.userUnit }),
    };
  }

  async project(pageIndex: number, box: Box): Promise<Box> {
    return project((await this.#page(pageIndex)).viewport, box);
  }

  async unproject(pageIndex: number, box: Box): Promise<Box> {
    const { viewport } = await this.#page(pageIndex);
    const [x0, y0] = viewport.convertToPdfPoint(box[0], box[1]);
    const [x1, y1] = viewport.convertToPdfPoint(box[2], box[3]);
    return rect(x0, y0, x1, y1);
  }

  #content(state: PageState): Promise<TextContent> {
    this.scope.throwIfAborted();
    if (!state.content) {
      const read = (state.content = readText(state.page, this.scope));
      this.#textReads.add(read);
      const forget = () => this.#textReads.delete(read);
      void read.then(forget, forget);
    }
    return state.content;
  }

  protected async pageText(pageIndex: number) {
    const state = await this.#page(pageIndex);
    return { viewport: state.viewport, content: await this.#content(state) };
  }

  async text(pageIndex: number): Promise<readonly PdfTextRun[]> {
    const state = await this.#page(pageIndex);
    const content = await this.#content(state);
    this.scope.throwIfAborted();
    return (state.runs ??= textRuns(content, state.viewport));
  }

  #remember(key: string, canvas: HTMLCanvasElement) {
    const pixels = canvas.width * canvas.height;
    if (pixels > MAX_CACHE_PIXELS || this.#cache.has(key)) return;
    while (this.#cache.size >= MAX_CACHE_ENTRIES || this.#cachePixels + pixels > MAX_CACHE_PIXELS) {
      const oldest = this.#cache.entries().next();
      if (oldest.done) break;
      const [oldKey, old] = oldest.value;
      this.#cache.delete(oldKey);
      this.#cachePixels -= old.width * old.height;
      releaseCanvas(old);
    }
    // Never return a cached element: callers can move, style, resize or draw on theirs.
    this.#cache.set(key, copyCanvas(canvas));
    this.#cachePixels += pixels;
  }

  async render(
    pageIndex: number,
    box: Box | null,
    cssScale: number,
    options: RenderOptions = {},
  ): Promise<HTMLCanvasElement> {
    const { signal, dpr = window.devicePixelRatio || 1 } = options;
    const scope = this.scope;
    signal?.throwIfAborted();
    const { page, viewport } = await this.#page(pageIndex);
    scope.throwIfAborted();
    signal?.throwIfAborted();
    const pixelScale = dpr * cssScale;
    if (!(dpr > 0 && cssScale > 0 && Number.isFinite(pixelScale)))
      throw new RangeError('Invalid PDF render scale.');

    const crop: Box = box ? project(viewport, box) : [0, 0, viewport.width, viewport.height];
    const left = Math.max(0, crop[0]),
      top = Math.max(0, crop[1]);
    const width = Math.min(viewport.width, crop[2]) - left,
      height = Math.min(viewport.height, crop[3]) - top;
    if (!(width > 0 && height > 0))
      throw new RangeError('The selected crop is outside the PDF page.');
    const pixelWidth = Math.ceil(width * pixelScale),
      pixelHeight = Math.ceil(height * pixelScale);
    if (pixelWidth > 32767 || pixelHeight > 32767 || pixelWidth * pixelHeight > MAX_RENDER_PIXELS) {
      throw new RangeError('The PDF crop is too large at this zoom.');
    }
    const key = `${pageIndex}:${left},${top},${width},${height}:${pixelScale}`;
    const cached = this.#cache.get(key);
    let canvas: HTMLCanvasElement;
    if (cached) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      canvas = copyCanvas(cached);
    } else {
      canvas = newCanvas(pixelWidth, pixelHeight);
      try {
        // As in Zotero's own page-region renderer, keep original PDF colors. Its
        // dark Blender installs per-context setters that Gecko's inline caches
        // can retain along with the canvas and its entire workbench DOM.
        const context: CanvasRenderingContext2D & { skipBlender?: boolean } = canvasContext(canvas);
        context.skipBlender = true;
        // Both inputs also support PDF.js builds whose render path reads only the context.
        const task = page.render({
          canvas,
          canvasContext: context,
          viewport,
          background: '#fff',
          transform: [pixelScale, 0, 0, pixelScale, -left * pixelScale, -top * pixelScale],
        });
        const { promise } = task;
        this.#renders.add(promise);
        const cancel = () => task.cancel();
        scope.addEventListener('abort', cancel, { once: true });
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          await promise;
          scope.throwIfAborted();
          signal?.throwIfAborted();
          this.#remember(key, canvas);
        } finally {
          scope.removeEventListener('abort', cancel);
          signal?.removeEventListener('abort', cancel);
          this.#renders.delete(promise);
        }
      } catch (error) {
        releaseCanvas(canvas);
        scope.throwIfAborted();
        signal?.throwIfAborted();
        throw error;
      }
    }
    canvas.style.width = `${width * cssScale}px`;
    canvas.style.height = `${height * cssScale}px`;
    return canvas;
  }

  destroy(): Promise<void> {
    return (this.#closed ??= this.#release());
  }

  async #release() {
    const { signal, close } = this.#input!;
    this.#input = undefined;
    signal.removeEventListener('abort', this.#onAbort);
    this.#scope.abort();
    for (const canvas of this.#cache.values()) releaseCanvas(canvas);
    this.#cache.clear();
    this.#cachePixels = 0;
    this.#pages.clear();
    const drained = Promise.allSettled([...this.#renders, ...this.#textReads]);
    try {
      if (close) await close();
    } finally {
      await drained;
    }
  }
}

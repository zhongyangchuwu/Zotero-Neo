import type { LibraryHost } from '../../src/core/visual-library.ts';
import { MAX_ZOOM, type ComparisonView } from './comparison-state.ts';

/** Limit simultaneous PDF work. Off-screen queued jobs can be removed without touching the host. */
export function queuePreviews(host: LibraryHost): LibraryHost['preview'] {
  const waiting = new Set<() => void>();
  let active = 0;
  return (ref, edge, signal) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers<Blob>();
    const cancel = () => {
      waiting.delete(run);
      reject(signal.reason);
    };
    const run = async () => {
      waiting.delete(run);
      signal.removeEventListener('abort', cancel);
      active++;
      try {
        resolve(await host.preview(ref, edge, signal));
      } catch (error) {
        reject(error);
      } finally {
        active--;
        waiting.values().next().value?.();
      }
    };
    if (active < 2) void run();
    else {
      waiting.add(run);
      signal.addEventListener('abort', cancel, { once: true });
    }
    return promise;
  };
}

interface PreviewOptions {
  view: ComparisonView;
  ratio: number;
  maxEdge: number;
  title: string;
  help: string;
  pending: string;
  unavailable: string;
  render(edge: number, signal: AbortSignal): Promise<Blob>;
  changed(): void;
}

interface Request {
  controller: AbortController;
  edge: number;
  image?: HTMLImageElement;
  url?: string;
}

function limitOffset(value: number): number {
  return Math.min(1, Math.max(-1, value));
}

export interface ComparisonPreview {
  stage: HTMLElement;
  setVisible(visible: boolean): void;
  zoom(value: number): void;
}

export function comparisonPreview(options: PreviewOptions): ComparisonPreview {
  const stage = document.createElement('div');
  stage.className = 'comparison-stage';
  stage.tabIndex = 0;
  stage.setAttribute('role', 'group');
  stage.setAttribute('aria-label', `${options.title}. ${options.help}`);
  stage.title = options.help;
  const message = document.createElement('span');
  message.className = 'comparison-preview-status';
  message.textContent = options.pending;
  stage.append(message);

  const view = options.view;
  let shown: { image: HTMLImageElement; url: string; edge: number } | undefined;
  let request: Request | undefined;
  let visible = false;
  let delay: number | undefined;
  let failedEdge = 0;
  let fitWidth = 0;
  let fitHeight = 0;
  let travelX = 0;
  let travelY = 0;
  let ratio = options.ratio;
  let pointer: { id: number; x: number; y: number } | undefined;

  function releaseShown() {
    if (!shown) return;
    shown.image.remove();
    shown.image.removeAttribute('src');
    URL.revokeObjectURL(shown.url);
    shown = undefined;
  }

  function cancelRequest() {
    if (!request) return;
    const retired = request;
    request = undefined;
    retired.controller.abort();
    if (retired.image) {
      retired.image.onload = null;
      retired.image.onerror = null;
      retired.image.removeAttribute('src');
    }
    if (retired.url) URL.revokeObjectURL(retired.url);
  }

  function paint() {
    if (!shown) return;
    shown.image.style.transform = `translate(-50%, -50%) translate(${view.x * travelX}px, ${view.y * travelY}px) scale(${view.zoom})`;
  }

  function frame() {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    fitWidth = Math.min(width, height * ratio);
    fitHeight = fitWidth / ratio;
    travelX = Math.max(0, (fitWidth * view.zoom - width) / 2);
    travelY = Math.max(0, (fitHeight * view.zoom - height) / 2);
    stage.classList.toggle('can-pan', Boolean(shown && (travelX || travelY)));
    if (shown) {
      shown.image.style.width = `${fitWidth}px`;
      shown.image.style.height = `${fitHeight}px`;
      paint();
    }
  }

  function fail(job: Request) {
    if (request !== job) return;
    failedEdge = job.edge;
    cancelRequest();
    if (!shown) {
      message.textContent = options.unavailable;
      stage.dataset.preview = 'unavailable';
    }
  }

  async function raster(edge: number) {
    cancelRequest();
    const job: Request = { controller: new AbortController(), edge };
    request = job;
    if (!shown) {
      message.textContent = options.pending;
      stage.dataset.preview = 'loading';
    }
    try {
      const blob = await options.render(edge, job.controller.signal);
      if (request !== job) return;
      const image = document.createElement('img');
      const url = URL.createObjectURL(blob);
      job.image = image;
      job.url = url;
      image.alt = options.title;
      image.draggable = false;
      image.onload = () => {
        if (request !== job) return;
        image.onload = null;
        image.onerror = null;
        request = undefined;
        releaseShown();
        failedEdge = 0;
        shown = { image, url, edge };
        ratio = image.naturalWidth / image.naturalHeight;
        message.hidden = true;
        stage.dataset.preview = 'ready';
        stage.dataset.previewEdge = String(edge);
        stage.append(image);
        refresh();
      };
      image.onerror = () => fail(job);
      image.src = url;
    } catch {
      fail(job);
    }
  }

  function refresh() {
    window.clearTimeout(delay);
    delay = undefined;
    frame();
    if (!visible || !fitWidth || !fitHeight) return;
    const pixels = Math.max(fitWidth, fitHeight) * view.zoom * (window.devicePixelRatio || 1);
    const edge = Math.min(options.maxEdge, Math.max(64, Math.ceil(pixels / 128) * 128));
    const sameResolution = shown && edge <= shown.edge && edge > shown.edge / 2;
    if (request && request.edge !== edge) cancelRequest();
    if (sameResolution || request?.edge === edge || failedEdge === edge) return;
    if (!shown) void raster(edge);
    else delay = window.setTimeout(() => void raster(edge), 110);
  }

  let size: ResizeObserver | undefined;
  function setVisible(next: boolean) {
    if (visible === next) return;
    visible = next;
    if (next) {
      failedEdge = 0;
      size ??= new ResizeObserver(refresh);
      size.observe(stage);
      refresh();
    } else {
      size?.disconnect();
      if (pointer && stage.hasPointerCapture(pointer.id)) stage.releasePointerCapture(pointer.id);
      pointer = undefined;
      stage.classList.remove('is-panning');
      window.clearTimeout(delay);
      cancelRequest();
      releaseShown();
      message.hidden = false;
      message.textContent = options.pending;
      delete stage.dataset.preview;
      delete stage.dataset.previewEdge;
      stage.classList.remove('can-pan');
    }
  }

  function pan(dx: number, dy: number) {
    const x = travelX ? limitOffset(view.x + dx / travelX) : view.x;
    const y = travelY ? limitOffset(view.y + dy / travelY) : view.y;
    if (x === view.x && y === view.y) return;
    view.x = x;
    view.y = y;
    paint();
    options.changed();
  }

  function zoom(value: number) {
    const next = Math.max(1, Math.min(MAX_ZOOM, value));
    if (next === view.zoom) return;
    view.zoom = next;
    if (next === 1) {
      view.x = 0;
      view.y = 0;
    }
    failedEdge = 0;
    refresh();
    options.changed();
  }

  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !shown || pointer || (!travelX && !travelY)) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    stage.setPointerCapture(event.pointerId);
    stage.classList.add('is-panning');
  });
  stage.addEventListener('pointermove', (event) => {
    if (pointer?.id !== event.pointerId) return;
    pan(event.clientX - pointer.x, event.clientY - pointer.y);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  });
  stage.addEventListener('lostpointercapture', (event) => {
    if (pointer?.id !== event.pointerId) return;
    pointer = undefined;
    stage.classList.remove('is-panning');
  });
  stage.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const distance = event.shiftKey ? 60 : 24;
    switch (event.key) {
      case 'ArrowUp':
        pan(0, -distance);
        break;
      case 'ArrowDown':
        pan(0, distance);
        break;
      case 'ArrowLeft':
        pan(-distance, 0);
        break;
      case 'ArrowRight':
        pan(distance, 0);
        break;
      case '=':
      case '+':
        zoom(view.zoom + 0.5);
        break;
      case '-':
        zoom(view.zoom - 0.5);
        break;
      case '0':
        zoom(1);
        break;
      default:
        return;
    }
    event.preventDefault();
  });

  return { stage, setVisible, zoom };
}

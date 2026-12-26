import type { LibraryHost, VisualRef } from '../../src/core/visual-library.ts';
import { text } from './library-text.ts';
import { el } from './view.ts';

const MAX_REQUESTS = 4;
const MAX_PRESENTATIONS = 32;
const LONG_EDGE = 480;

interface Preview {
  frame: HTMLElement;
  status: HTMLElement;
  ref: VisualRef;
  visible: boolean;
  failed: boolean;
  controller?: AbortController;
  image?: HTMLImageElement;
  url?: string;
}

export class LibraryPreviews {
  readonly #entries = new Map<Element, Preview>();
  readonly #observer: IntersectionObserver;
  #requests = 0;
  #presentations = 0;
  #destroyed = false;

  constructor(
    root: HTMLElement,
    readonly host: LibraryHost,
  ) {
    this.#observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const preview = this.#entries.get(entry.target);
          if (!preview) continue;
          preview.visible = entry.isIntersecting && entry.intersectionRatio > 0;
          if (!preview.visible) this.#release(preview);
        }
        this.#drain();
      },
      { root, threshold: 0.01 },
    );
  }

  add(frame: HTMLElement, ref: VisualRef, hasCrop: boolean) {
    const status = el(
      'span',
      'neo-library-preview-status',
      hasCrop ? text.previewLoading : text.previewUnavailable,
    );
    frame.dataset.preview = hasCrop ? 'loading' : 'unavailable';
    frame.append(status);
    if (!hasCrop) return;
    this.#entries.set(frame, { frame, status, ref, visible: false, failed: false });
    this.#observer.observe(frame);
  }

  remove(frame: HTMLElement) {
    const preview = this.#entries.get(frame);
    if (!preview) return;
    this.#entries.delete(frame);
    this.#observer.unobserve(frame);
    this.#release(preview);
  }

  destroy() {
    this.#destroyed = true;
    this.#observer.disconnect();
    for (const preview of this.#entries.values()) this.#release(preview);
    this.#entries.clear();
  }

  #release(preview: Preview) {
    preview.controller?.abort();
    const { image, url } = preview;
    if (!image || !url) return;
    preview.image = undefined;
    preview.url = undefined;
    this.#presentations--;
    image.removeAttribute('src');
    image.remove();
    URL.revokeObjectURL(url);
    if (!preview.failed) preview.frame.dataset.preview = 'loading';
  }

  #drain() {
    if (this.#destroyed) return;
    for (const preview of this.#entries.values()) {
      if (
        this.#requests >= MAX_REQUESTS ||
        this.#presentations + this.#requests >= MAX_PRESENTATIONS
      )
        break;
      if (!preview.visible || preview.failed || preview.controller || preview.image) continue;
      const controller = new AbortController();
      preview.controller = controller;
      this.#requests++;
      void this.#load(preview, controller);
    }
  }

  async #load(preview: Preview, controller: AbortController) {
    try {
      const blob = await this.host.preview(preview.ref, LONG_EDGE, controller.signal);
      if (controller.signal.aborted || !preview.visible) return;
      const image = el('img');
      image.alt = '';
      image.draggable = false;
      image.decoding = 'async';
      const url = URL.createObjectURL(blob);
      preview.url = url;
      preview.image = image;
      this.#presentations++;
      image.addEventListener(
        'load',
        () => {
          if (preview.image === image) preview.frame.dataset.preview = 'ready';
        },
        { once: true },
      );
      image.addEventListener(
        'error',
        () => {
          if (preview.image !== image) return;
          this.#fail(preview);
          this.#drain();
        },
        { once: true },
      );
      preview.frame.append(image);
      image.src = url;
    } catch {
      if (!controller.signal.aborted) this.#fail(preview);
    } finally {
      preview.controller = undefined;
      this.#requests--;
      this.#drain();
    }
  }

  #fail(preview: Preview) {
    preview.failed = true;
    this.#release(preview);
    preview.status.textContent = text.previewUnavailable;
    preview.frame.dataset.preview = 'error';
  }
}

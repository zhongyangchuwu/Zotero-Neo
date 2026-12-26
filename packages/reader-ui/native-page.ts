import type { PDFDocumentProxy, PageViewport } from 'pdfjs-dist';
import type { Box, Mention, PageInfo, VisualItem } from './model.ts';
import type { PdfSource } from './pdf-source.ts';
import { HoverPreview, type PageActions } from './reader.ts';
import type { PageSurface } from './session.ts';
import { el } from './view.ts';

interface PageView {
  div: HTMLElement;
  viewport: PageViewport;
}
interface VisiblePage {
  id: number;
  view: PageView;
}

export interface NativeApplication {
  pdfDocument: PDFDocumentProxy;
  pdfViewer: {
    container: HTMLElement;
    currentPageNumber: number;
    getPageView(index: number): PageView | undefined;
    _getVisiblePages(): { views: VisiblePage[] };
    scrollPageIntoView(options: { pageNumber: number }): void;
  };
  eventBus: {
    on(name: string, listener: () => void): void;
    off(name: string, listener: () => void): void;
  };
}

type Anchor = { node: HTMLElement; item: VisualItem; mention: Mention; box: Box };
type Layer = { node: HTMLElement; viewport: PageViewport; anchors: Anchor[] };
const paintEvents = ['updateviewarea', 'pagerendered', 'textlayerrendered', 'rotationchanging'];

function bounds(x: number, y: number, right: number, bottom: number): Box {
  return [Math.min(x, right), Math.min(y, bottom), Math.max(x, right), Math.max(y, bottom)];
}
function project(viewport: PageViewport, box: Box) {
  const [a, b, c, d] = viewport.convertToViewportRectangle(box);
  return bounds(a, b, c, d);
}
function mark(node: HTMLElement, page: PageView, box: Box) {
  const { viewport } = page;
  const [x, y, r, b] = project(viewport, box);
  node.style.left = `${(100 * x) / viewport.width}%`;
  node.style.top = `${(100 * y) / viewport.height}%`;
  node.style.width = `${(100 * (r - x)) / viewport.width}%`;
  node.style.height = `${(100 * (b - y)) / viewport.height}%`;
}

/** No PDF rendering here. Percentage marks follow PDF.js's own page box and zoom transform. */
export class NativePage implements PageSurface {
  readonly element = el('div', 'native-reader-slot');
  readonly toolbar = el('div', 'native-page-info');
  readonly #layers = new Map<number, Layer>();
  readonly #citations = new Map<number, { item: VisualItem; mention: Mention }[]>();
  readonly #preview: HoverPreview;
  readonly #layout: ResizeObserver;
  readonly #events = new AbortController();
  readonly #viewer: NativeApplication['pdfViewer'];
  #raf = 0;
  #hover?: Anchor;
  #pressed?: { anchor: Anchor; x: number; y: number };
  #flash?: HTMLElement;
  #editing?: number;
  #editedPage?: HTMLElement;
  #rotation?: number;
  clickMode: 'pin' | 'jump' = 'pin';

  constructor(
    readonly root: HTMLElement,
    readonly app: NativeApplication,
    readonly pages: PageInfo[],
    pdf: PdfSource,
    readonly actions: PageActions,
    readonly allowPointer: () => boolean,
    readonly onVisible: (views: readonly VisiblePage[]) => void,
  ) {
    this.#preview = new HoverPreview(root, pdf, actions);
    this.#viewer = app.pdfViewer;
    const { signal } = this.#events;
    const container = this.#viewer.container;
    this.#layout = new ResizeObserver(this.#reserveSpace);
    this.#layout.observe(this.element);
    for (const type of paintEvents) app.eventBus.on(type, this.#schedule);
    container.addEventListener(
      'scroll',
      () => {
        this.closePreview();
        this.#schedule();
      },
      { signal, passive: true },
    );
    container.addEventListener(
      'pointermove',
      (event) => {
        const anchor = event.buttons === 0 ? this.#hit(event) : undefined;
        if (this.#hover === anchor) return;
        this.#hover = anchor;
        if (anchor)
          this.#preview.schedule(
            anchor.node,
            anchor.item,
            anchor.mention,
            this.#equationTargets(anchor),
          );
        else this.#preview.scheduleClose();
      },
      { signal, passive: true },
    );
    container.addEventListener(
      'pointerleave',
      () => {
        this.#hover = undefined;
        this.#preview.scheduleClose();
      },
      { signal },
    );
    // The native text layer remains the pointer target: neither selection starts nor drags are cancelled.
    container.addEventListener(
      'pointerdown',
      (event) => {
        this.closePreview();
        const anchor =
          event.button === 0 && !event.shiftKey && !event.altKey ? this.#hit(event) : undefined;
        // The preview's actions remain clickable without cancelling native equation links.
        this.#pressed =
          anchor && anchor.item.kind !== 'equation'
            ? { anchor, x: event.clientX, y: event.clientY }
            : undefined;
      },
      { signal, capture: true, passive: true },
    );
    container.addEventListener(
      'pointercancel',
      () => {
        this.#pressed = undefined;
      },
      { signal },
    );
    container.addEventListener(
      'click',
      (event) => {
        const down = this.#pressed;
        this.#pressed = undefined;
        if (
          !down ||
          event.button !== 0 ||
          event.detail !== 1 ||
          event.shiftKey ||
          event.altKey ||
          Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4 ||
          !window.getSelection()?.isCollapsed ||
          this.#hit(event) !== down.anchor
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (event.metaKey || event.ctrlKey || this.clickMode === 'jump')
          actions.original(down.anchor.item);
        else actions.pin(down.anchor.item);
      },
      { signal, capture: true },
    );
  }

  get pageIndex() {
    return this.#editing ?? Math.max(0, this.#viewer.currentPageNumber - 1);
  }
  get canvas() {
    return this.#viewer.getPageView(this.pageIndex)?.div ?? null;
  }
  readonly coordinates = {
    project: async (index: number, box: Box) =>
      project(this.#viewer.getPageView(index)!.viewport, box),
    unproject: async (index: number, box: Box) => {
      const viewport = this.#viewer.getPageView(index)!.viewport;
      const [x, y] = viewport.convertToPdfPoint(box[0], box[1]);
      const [r, b] = viewport.convertToPdfPoint(box[2], box[3]);
      return bounds(x, y, r, b);
    },
  };

  readonly #reserveSpace = () => {
    const area = this.element.getBoundingClientRect();
    const container = this.#viewer.container;
    if (area.width && area.height) {
      container.style.setProperty(
        '--neo-paper-insets',
        `${area.top}px ${Math.max(0, innerWidth - area.right)}px ${Math.max(0, innerHeight - area.bottom)}px ${area.left}px`,
      );
    } else container.style.removeProperty('--neo-paper-insets');
    this.#schedule();
  };

  hasReference(pageIndex: number, x: number, y: number): boolean {
    const layer = this.#layers.get(pageIndex);
    return (
      !this.element.hidden &&
      !!layer?.node.isConnected &&
      // Keep Zotero's own links on equation references. Neo's equation preview is a passive hover.
      layer.anchors.some(
        ({ item, box: [left, bottom, right, top] }) =>
          item.kind !== 'equation' && x >= left && x <= right && y >= bottom && y <= top,
      )
    );
  }

  #hit(event: MouseEvent) {
    if (
      this.#editing !== undefined ||
      this.element.hidden ||
      this.root.querySelector('dialog[open]')
    )
      return;
    const target = event.target as Element;
    if (target.closest('a, input, textarea, button, [contenteditable=true], .textAnnotation'))
      return;
    const div = target.closest<HTMLElement>('.page[data-page-number]');
    if (!div) return;
    const layer = this.#layers.get(Number(div.dataset.pageNumber) - 1);
    if (!layer?.node.isConnected) return;
    const anchor = layer.anchors.find(({ node }) => {
      const r = node.getBoundingClientRect();
      return (
        event.clientX >= r.left &&
        event.clientX <= r.right &&
        event.clientY >= r.top &&
        event.clientY <= r.bottom
      );
    });
    return anchor && this.allowPointer() ? anchor : undefined;
  }

  #equationTargets(anchor: Anchor) {
    if (anchor.item.kind !== 'equation') return;
    let targets: Anchor[] | undefined;
    const layer = this.#layers.get(anchor.mention.pageIndex)!;
    // A citation range can link several equations at the same PDF coordinates.
    for (const other of layer.anchors) {
      if (
        other.item.id !== anchor.item.id &&
        other.item.kind === 'equation' &&
        other.mention.text === anchor.mention.text &&
        other.box.every((point, i) => point === anchor.box[i])
      )
        (targets ??= [anchor]).push(other);
    }
    return targets;
  }

  #clearLayers() {
    this.closePreview();
    for (const layer of this.#layers.values()) layer.node.remove();
    this.#layers.clear();
  }
  refresh(items: VisualItem[]) {
    this.#clearLayers();
    this.#citations.clear();
    for (const item of items)
      for (const mention of item.mentions) {
        let group = this.#citations.get(mention.pageIndex);
        if (!group) this.#citations.set(mention.pageIndex, (group = []));
        group.push({ item, mention });
      }
    this.#schedule();
  }

  readonly #schedule = () => {
    if (!this.#raf && !this.#events.signal.aborted)
      this.#raf = requestAnimationFrame(() => {
        this.#raf = 0;
        this.#paint();
      });
  };

  #paint() {
    const pageIndex = this.pageIndex;
    const number = `${pageIndex + 1} / ${this.pages.length}`;
    if (this.toolbar.textContent !== number) this.toolbar.textContent = number;
    if (this.#editing !== undefined) {
      const view = this.#viewer.getPageView(pageIndex);
      if (view && (this.#editedPage !== view.div || this.#rotation !== view.viewport.rotation)) {
        this.#editedPage = view.div;
        this.#rotation = view.viewport.rotation;
        this.actions.painted(this.pages[pageIndex], view.div);
      }
      return;
    }
    const visible = this.#viewer._getVisiblePages().views;
    this.onVisible(visible);
    for (const [index, layer] of this.#layers) {
      if (
        layer.node.isConnected &&
        visible.some(({ id, view }) => id === index + 1 && view.viewport === layer.viewport)
      )
        continue;
      layer.node.remove();
      this.#layers.delete(index);
    }
    for (const { id, view } of visible) {
      const index = id - 1;
      const citations = this.#citations.get(index);
      if (!citations || this.#layers.has(index)) continue;
      const node = el('div', 'neo-paper-references');
      node.setAttribute('aria-hidden', 'true');
      const anchors: Anchor[] = [];
      for (const { item, mention } of citations)
        for (const box of mention.boxes) {
          const anchor = el('span', 'mention-hotspot');
          anchor.dataset.mention = item.id;
          anchor.dataset.kind = item.kind;
          mark(anchor, view, box);
          anchors.push({ node: anchor, item, mention, box });
          node.append(anchor);
        }
      view.div.append(node);
      this.#layers.set(index, { node, anchors, viewport: view.viewport });
    }
  }

  setEditing(value: boolean) {
    this.#editing = value ? this.pageIndex : undefined;
    this.#editedPage = undefined;
    this.#clearLayers();
    this.#schedule();
  }

  show(index: number, boxes: Box[] = [], notify = true) {
    if (index < 0 || index >= this.pages.length) return;
    this.closePreview();
    if (this.#editing !== undefined) this.#editing = index;
    const page = this.pages[index];
    if (notify && page) this.actions.pageChanged(page, boxes);
    if (this.#viewer.currentPageNumber !== index + 1)
      this.#viewer.scrollPageIntoView({ pageNumber: index + 1 });
    this.#flash?.remove();
    const view = this.#viewer.getPageView(index);
    if (view && boxes.length) {
      const layer = (this.#flash = el('div', 'neo-paper-flash'));
      layer.dataset.flash = String(index);
      for (const box of boxes) {
        const node = el('span');
        mark(node, view, box);
        layer.append(node);
      }
      layer.addEventListener(
        'animationend',
        () => {
          layer.remove();
          if (this.#flash === layer) this.#flash = undefined;
        },
        { once: true },
      );
      view.div.append(layer);
      layer.firstElementChild?.scrollIntoView({
        block: 'center',
        inline: 'nearest',
        behavior: 'instant',
      });
    }
    this.#schedule();
  }
  closePreview() {
    this.#hover = undefined;
    this.#preview.close();
  }
  destroy() {
    this.#events.abort();
    this.#layout.disconnect();
    for (const type of paintEvents) this.app.eventBus.off(type, this.#schedule);
    cancelAnimationFrame(this.#raf);
    this.#viewer.container.style.removeProperty('--neo-paper-insets');
    this.#flash?.remove();
    this.#pressed = undefined;
    this.#clearLayers();
    this.#citations.clear();
  }
}

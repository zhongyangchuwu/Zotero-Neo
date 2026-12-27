import type { PaperJumpPin, PaperPinRaster } from '../../src/core/paper-port.ts';
import type { Box, Mention, PageInfo, VisualItem } from './model.ts';
import type { PdfSource, WebPdfSource } from './pdf.ts';
import { positionPreview } from './preview.ts';
import { button, cropOf, el, errorText, FigureView, label, place, thumbnail } from './view.ts';
import { detachedPinSource } from './pin-raster.ts';

export interface PageActions {
  pin(item: VisualItem): void;
  inspect(item: VisualItem, mention: Mention): void;
  original(item: VisualItem): void;
  pageChanged(page: PageInfo, boxes: Box[]): void;
  painted(page: PageInfo, image: HTMLElement): void;
  error(error: unknown): void;
}

type ReferenceTarget = { item: VisualItem; mention: Mention };

/** Owns a single delayed reference preview and its outstanding render. */
export class HoverPreview {
  #preview?: HTMLElement;
  #render?: AbortController;
  #openTimer?: number;
  #closeTimer?: number;

  constructor(
    readonly container: HTMLElement,
    readonly pdf: PdfSource,
    readonly actions: Pick<PageActions, 'pin' | 'original' | 'inspect'>,
  ) {}

  schedule(
    anchor: HTMLElement,
    item: VisualItem,
    mention: Mention,
    overlapping?: readonly ReferenceTarget[],
  ) {
    this.close();
    this.#openTimer = window.setTimeout(() => {
      if (!anchor.isConnected || !anchor.getClientRects().length) return;
      const preview = (this.#preview = el('section', 'hover-preview'));
      let target = item;
      let reference = mention;
      preview.dataset.kind = item.kind;
      const name = el('strong');
      const page = el('span', 'dim');
      const header = el('div', 'row');
      header.append(
        name,
        page,
        el('span', 'spacer'),
        button('×', () => this.close(), 'Close preview', 'close-button'),
      );
      const image = el('div', 'preview-image');
      const actions = el('div', 'row preview-actions');
      actions.append(
        button(
          'Pin',
          () => {
            this.close();
            this.actions.pin(target);
          },
          undefined,
          'primary',
        ),
        button('Jump to page', () => {
          this.close();
          this.actions.original(target);
        }),
        button('View discussion', () => {
          this.close();
          this.actions.inspect(target, reference);
        }),
      );
      preview.append(header);
      if (overlapping) {
        const choice = el('select');
        choice.setAttribute('aria-label', 'Equation target');
        for (const entry of overlapping) choice.add(new Option(label(entry.item)));
        choice.addEventListener('change', () => {
          const selected = overlapping[choice.selectedIndex];
          if (!selected) return;
          ({ item: target, mention: reference } = selected);
          render();
        });
        preview.append(choice);
      }
      const copy = el('p', item.kind === 'equation' ? 'reference-match' : '');
      preview.append(image, copy);
      preview.append(actions);
      preview.addEventListener('pointerenter', () => window.clearTimeout(this.#closeTimer));
      preview.addEventListener('pointerleave', () => this.scheduleClose());
      preview.addEventListener('focusin', () => window.clearTimeout(this.#closeTimer));
      preview.addEventListener('focusout', (event) => {
        if (!preview.contains(event.relatedTarget as Node | null)) this.scheduleClose();
      });
      this.container.append(preview);
      const render = () => {
        preview.dataset.preview = target.id;
        const displayName = label(target);
        name.textContent = displayName;
        preview.setAttribute('aria-label', `${displayName} preview`);
        page.textContent = `Page ${target.pageIndex + 1}`;
        const caption =
          target.kind === 'equation' ? reference.text : target.caption || reference.text;
        copy.textContent = caption;
        copy.hidden = !caption;
        this.#render?.abort();
        image.replaceChildren();
        positionPreview(preview, anchor.getBoundingClientRect());
        const { signal } = (this.#render = new AbortController());
        void thumbnail(this.pdf, target, image, image.clientWidth, image.clientHeight, signal);
      };
      render();
    }, 180);
  }

  scheduleClose() {
    window.clearTimeout(this.#openTimer);
    window.clearTimeout(this.#closeTimer);
    this.#closeTimer = window.setTimeout(() => this.close(), 220);
  }

  close() {
    window.clearTimeout(this.#openTimer);
    window.clearTimeout(this.#closeTimer);
    this.#render?.abort();
    this.#preview?.remove();
    this.#preview = undefined;
  }

  contains(node: Node | null): boolean {
    return this.#preview?.contains(node) ?? false;
  }
}

export class ReaderPage {
  readonly element = el('section', 'reader-page');
  readonly toolbar = el('div', 'page-toolbar');
  readonly #sheet = el('div', 'page-sheet');
  readonly #port = el('div', 'page-port');
  readonly #page = el('input', 'page-field');
  readonly #zoom = el('select', 'page-zoom');
  readonly #links = el('div', 'page-links');
  readonly #status = el('div', 'page-status');
  readonly #prev = button('‹', () => this.show(this.pageIndex - 1), 'Previous page');
  readonly #next = button('›', () => this.show(this.pageIndex + 1), 'Next page');
  readonly #resize: ResizeObserver;
  #items: VisualItem[] = [];
  #render?: AbortController;
  readonly #preview: HoverPreview;
  #lastWidth = 0;
  #scale = 1;
  #revision = 0;
  #flash: Box[] = [];
  #isEditing = false;
  #readingZoom = 'width';
  #origin?: Box;
  #loadedPage = -1;
  #paintedWidth = 0;
  pageIndex = 0;
  clickMode: 'pin' | 'jump' = 'pin';

  constructor(
    readonly pdf: WebPdfSource,
    readonly pages: PageInfo[],
    readonly actions: PageActions,
  ) {
    this.#preview = new HoverPreview(this.element, pdf, actions);
    this.#page.type = 'number';
    this.#page.min = '1';
    this.#page.max = String(pages.length);
    this.#page.setAttribute('aria-label', 'Page');
    this.#page.addEventListener('change', () => {
      this.show(Number(this.#page.value) - 1);
      this.#page.value = String(this.pageIndex + 1);
    });
    this.#page.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.#page.blur();
      }
    });
    this.#zoom.setAttribute('aria-label', 'Page zoom');
    this.#zoom.add(new Option('Fit width', 'width'));
    this.#zoom.add(new Option('Fit page', 'page'));
    for (const level of [0.75, 1, 1.25, 1.5, 2, 3, 4])
      this.#zoom.add(new Option(`${level * 100}%`, String(level)));
    this.#zoom.addEventListener('change', () => void this.#paint(true));
    this.toolbar.append(
      this.#prev,
      this.#page,
      el('span', 'dim', `/ ${pages.length}`),
      this.#next,
      this.#zoom,
    );
    this.#port.tabIndex = 0;
    this.#port.append(this.#sheet, this.#status);
    this.element.append(this.#port);
    this.#port.addEventListener('scroll', () => this.closePreview());
    this.#resize = new ResizeObserver(() => {
      const width = this.#port.clientWidth;
      if (!width || (width === this.#lastWidth && this.#zoom.value !== 'page')) return;
      this.#lastWidth = width;
      void this.#paint(true);
    });
    this.#resize.observe(this.#port);
  }

  show(pageIndex: number, boxes: Box[] = [], notify = true) {
    if (!Number.isInteger(pageIndex) || !this.pages[pageIndex]) return;
    this.closePreview();
    this.pageIndex = pageIndex;
    this.#flash = boxes;
    this.#prev.disabled = pageIndex === 0;
    this.#next.disabled = pageIndex + 1 === this.pages.length;
    this.#page.value = String(pageIndex + 1);
    if (notify) this.actions.pageChanged(this.pages[pageIndex], boxes);
    void this.#paint(false);
  }

  refresh(items: VisualItem[]) {
    this.#items = items;
    if (this.#loadedPage === this.pageIndex && this.#origin && !this.#isEditing)
      void this.#hotspots();
  }

  setEditing(value: boolean) {
    if (value && !this.#isEditing) {
      this.#readingZoom = this.#zoom.value;
      this.#zoom.value = 'page';
    } else if (!value && this.#isEditing) {
      this.#zoom.value = this.#readingZoom;
      this.#lastWidth = 0;
    }
    this.#isEditing = value;
    this.#links.hidden = value;
    this.closePreview();
  }

  get canvas() {
    return this.#sheet.querySelector('canvas');
  }

  async #paint(preserve: boolean) {
    const width = this.#port.clientWidth;
    if (!width) return;
    const index = this.pageIndex;
    this.#lastWidth = width;
    this.#render?.abort();
    const { signal } = (this.#render = new AbortController());
    try {
      const page = this.pages[index];
      const origin = await this.pdf.project(index, page.box);
      signal.throwIfAborted();
      const w = origin[2] - origin[0];
      const h = origin[3] - origin[1];
      const fitWidth = Math.max(0.15, (width - 48) / w);
      const scale =
        this.#zoom.value === 'width'
          ? Math.min(fitWidth, 1.55)
          : this.#zoom.value === 'page'
            ? Math.max(0.1, Math.min(fitWidth, (this.#port.clientHeight - 40) / h))
            : Number(this.#zoom.value);
      if (
        preserve &&
        this.#loadedPage === index &&
        this.#paintedWidth === w * scale &&
        !this.#flash.length
      )
        return;
      if (this.#loadedPage !== index) {
        this.#status.textContent = `Rendering page ${index + 1}…`;
        this.#sheet.classList.add('waiting');
      }
      const canvas = await this.pdf.render(index, null, scale, { signal });
      signal.throwIfAborted();
      canvas.setAttribute('aria-label', `PDF page ${index + 1}`);
      const scrollTop =
        preserve && this.#loadedPage === index ? (this.#port.scrollTop / this.#scale) * scale : 0;
      this.#scale = scale;
      this.#paintedWidth = w * scale;
      this.#origin = origin;
      this.#loadedPage = index;
      this.#links.replaceChildren();
      const textLayer = el('div', 'text-host');
      this.#sheet.replaceChildren(canvas, textLayer, this.#links);
      this.#sheet.classList.remove('waiting');
      this.#status.textContent = '';
      this.#port.scrollTop = scrollTop;
      if (!preserve) this.#port.scrollLeft = 0;
      this.actions.painted(page, canvas);
      if (!this.#isEditing) void this.#hotspots();
      if (this.#flash.length) {
        const boxes = this.#flash;
        const targets = await Promise.all(boxes.map((box) => this.pdf.project(index, box)));
        signal.throwIfAborted();
        this.#flash = [];
        let first: HTMLElement | undefined;
        for (const target of targets) {
          const flash = el('div', 'page-flash');
          flash.dataset.flash = String(index);
          place(flash, target, origin, scale);
          this.#sheet.append(flash);
          first ??= flash;
          flash.addEventListener('animationend', () => flash.remove(), { once: true });
        }
        first?.scrollIntoView({ block: 'center', inline: 'nearest' });
      }
      await this.pdf.mountText(index, textLayer, scale, signal);
    } catch (error) {
      if (!signal.aborted) {
        this.#status.textContent = errorText(error);
        this.actions.error(error);
      }
    }
  }

  async #hotspots() {
    const origin = this.#origin;
    if (!origin) return;
    const rev = ++this.#revision;
    const index = this.pageIndex;
    const items = this.#items;
    try {
      const parts = await Promise.all(
        items.flatMap((item) =>
          item.mentions
            .filter((mention) => mention.pageIndex === index)
            .flatMap((mention) =>
              mention.boxes.map(async (box) => ({
                item,
                mention,
                bounds: await this.pdf.project(index, box),
              })),
            ),
        ),
      );
      if (rev !== this.#revision || this.#loadedPage !== index) return;
      const nodes = document.createDocumentFragment();
      for (const { item, mention, bounds } of parts) {
        const hotspot = button(
          '',
          (event) => {
            event.stopPropagation();
            this.closePreview();
            if (event.metaKey || event.ctrlKey || this.clickMode === 'jump')
              this.actions.original(item);
            else this.actions.pin(item);
          },
          `Reference to ${label(item)}: ${mention.text}`,
          'mention-hotspot',
        );
        hotspot.dataset.mention = item.id;
        hotspot.dataset.kind = item.kind;
        place(hotspot, bounds, origin, this.#scale);
        hotspot.addEventListener('pointerenter', () =>
          this.#preview.schedule(hotspot, item, mention),
        );
        hotspot.addEventListener('pointerleave', () => this.#preview.scheduleClose());
        hotspot.addEventListener('focus', () => this.#preview.schedule(hotspot, item, mention));
        hotspot.addEventListener('blur', (event) => {
          if (!this.#preview.contains(event.relatedTarget as Node | null))
            this.#preview.scheduleClose();
        });
        nodes.append(hotspot);
      }
      this.#links.replaceChildren(nodes);
    } catch (error) {
      if (rev === this.#revision) this.actions.error(error);
    }
  }

  closePreview() {
    this.#preview.close();
  }

  destroy() {
    this.#resize.disconnect();
    this.#render?.abort();
    this.#revision++;
    this.closePreview();
    this.element.remove();
    this.toolbar.remove();
  }
}

interface Pinned {
  item?: VisualItem;
  view: FigureView;
  root: HTMLElement;
}

export class PinDock {
  readonly element = el('aside', 'pin-dock');
  readonly #title = el('strong');
  readonly #grid = el('div', 'pin-grid');
  readonly #toggle = button('Collapse', () => this.collapse(!this.#collapsed), 'Collapse pins');
  readonly #pins = new Map<string, Pinned>();
  #collapsed = false;

  constructor(
    readonly pdf: PdfSource,
    readonly inspect: (item: VisualItem) => void,
    readonly report: (message: string) => void,
  ) {
    this.element.hidden = true;
    this.element.setAttribute('aria-label', 'Pin dock');
    const header = el('div', 'pin-header');
    const resize = el('div', 'pin-resize');
    resize.setAttribute('role', 'separator');
    resize.setAttribute('aria-label', 'Resize pin dock');
    resize.tabIndex = 0;
    const changeWidth = (next: number) => {
      const available = this.element.parentElement?.clientWidth ?? innerWidth;
      const spare = this.#grid.querySelector('[data-trail-pin]') ? available / 4 : 380;
      this.element.style.setProperty(
        '--dock-width',
        `${Math.max(0, Math.min(available - spare, Math.max(220, next)))}px`,
      );
    };
    resize.addEventListener('pointerdown', (event) => {
      if (event.button === 0) {
        resize.setPointerCapture(event.pointerId);
        event.preventDefault();
      }
    });
    resize.addEventListener('pointermove', (event) => {
      if (resize.hasPointerCapture(event.pointerId))
        changeWidth(this.element.getBoundingClientRect().right - event.clientX);
    });
    resize.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        changeWidth(this.element.offsetWidth + (event.key === 'ArrowLeft' ? 24 : -24));
      }
    });
    header.append(this.#title, el('span', 'spacer'), this.#toggle);
    this.element.append(resize, header, this.#grid);
  }

  pin(item: VisualItem) {
    if (!cropOf(item)) {
      this.report('Draw a box before pinning this item.');
      return;
    }
    const name = label(item);
    const key = `visual:${item.id}`;
    const existing = this.#pins.get(key);
    if (existing) {
      this.collapse(false);
      existing.root.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!this.#canAdd(key)) return;
    this.#add(
      key,
      item.id,
      item.pageIndex,
      button(name, () => this.inspect(item), `Inspect pinned ${name}`),
      name,
      new FigureView(this.pdf, item, true),
      item,
    );
  }

  pinLocation(
    pin: PaperJumpPin,
    page: NonNullable<PaperJumpPin['detachedPage']>,
    raster?: PaperPinRaster,
  ): boolean {
    const key = `trail:${pin.id}`;
    if (!this.#canAdd(key)) return this.#pins.has(key);
    const rect = pin.rect ?? page.box;
    const box: Box = [
      Math.max(rect[0], page.box[0]),
      Math.max(rect[1], page.box[1]),
      Math.min(rect[2], page.box[2]),
      Math.min(rect[3], page.box[3]),
    ];
    if (!(box[0] < box[2] && box[1] < box[3])) return false;
    const name = pin.label || `Page ${pin.pageIndex + 1}`;
    const title = pin.title && pin.label ? `${pin.label} · ${pin.title}` : pin.title || name;
    const heading = el('span', 'pin-source', title);
    heading.title = title;
    const pdf = raster ? detachedPinSource(page, box, raster) : this.pdf;
    const view = new FigureView(pdf, { label: name, pageIndex: pin.pageIndex, box }, true);
    const root = this.#add(key, key, pin.pageIndex, heading, name, view);
    root.dataset.trailPin = pin.rect ? 'region' : 'page';
    return true;
  }

  #canAdd(key: string): boolean {
    if (this.#pins.has(key)) {
      this.collapse(false);
      return false;
    }
    if (this.#pins.size < 3) return true;
    this.report('Three visuals are pinned. Remove one to compare another.');
    return false;
  }

  #add(
    key: string,
    id: string,
    pageIndex: number,
    heading: HTMLElement,
    name: string,
    view: FigureView,
    item?: VisualItem,
  ): HTMLElement {
    const root = el('article', 'pin-item');
    root.dataset.pin = id;
    const header = el('div', 'pin-title');
    header.append(
      heading,
      el('span', 'dim', `p. ${pageIndex + 1}`),
      el('span', 'spacer'),
      button('×', () => this.#unpin(key), `Unpin ${name}`, 'close-button'),
    );
    root.append(header, view.element);
    this.#pins.set(key, { item, view, root });
    this.collapse(false);
    this.#grid.append(root);
    this.#update();
    return root;
  }

  #unpin(key: string) {
    const pin = this.#pins.get(key);
    if (!pin) return;
    pin.view.destroy();
    pin.root.remove();
    this.#pins.delete(key);
    this.#update();
  }

  refresh(items: VisualItem[]) {
    for (const [key, { item }] of [...this.#pins]) {
      if (!item) continue;
      const next = items.find((candidate) => candidate.id === item.id);
      if (next === item) continue;
      this.#unpin(key);
      if (next) this.pin(next);
    }
  }

  collapse(value: boolean) {
    this.#collapsed = value;
    this.element.classList.toggle('collapsed', value);
    this.#toggle.textContent = value ? 'Restore' : 'Collapse';
    this.#toggle.setAttribute('aria-label', value ? 'Restore pins' : 'Collapse pins');
  }

  #update() {
    this.element.hidden = !this.#pins.size;
    this.#title.textContent = `Pinned · ${this.#pins.size}/3`;
    this.#grid.style.gridTemplateRows = `repeat(${this.#pins.size}, minmax(0, 1fr))`;
  }

  destroy() {
    for (const pin of this.#pins.values()) pin.view.destroy();
    this.#pins.clear();
    this.element.remove();
  }
}

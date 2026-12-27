import { visualLabel } from '../../src/core/visual-label.ts';
import type { Box, VisualItem } from './model.ts';
import type { PdfSource } from './pdf.ts';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(
  text: string,
  action: (event: MouseEvent) => void,
  label?: string,
  className?: string,
) {
  const node = el('button', className, text);
  node.type = 'button';
  if (label) node.setAttribute('aria-label', label);
  node.addEventListener('click', action);
  return node;
}

export { visualLabel as label };
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
export const cropOf = (item: VisualItem) =>
  item.kind === 'equation' ? item.subjectBox : (item.subjectBox ?? item.captionBox);

export function place(node: HTMLElement, bounds: Box, origin: Box, scale: number) {
  node.style.left = `${(bounds[0] - origin[0]) * scale}px`;
  node.style.top = `${(bounds[1] - origin[1]) * scale}px`;
  node.style.width = `${(bounds[2] - bounds[0]) * scale}px`;
  node.style.height = `${(bounds[3] - bounds[1]) * scale}px`;
}

export async function thumbnail(
  pdf: PdfSource,
  item: VisualItem,
  target: HTMLElement,
  maxWidth: number,
  maxHeight: number,
  signal: AbortSignal,
) {
  const crop = cropOf(item);
  if (!crop) {
    target.textContent = 'No detected box';
    return;
  }
  try {
    const [x, y, r, b] = await pdf.project(item.pageIndex, crop);
    // Rasterize the PDF vectors at the displayed size, then let PdfSource apply device DPI.
    const scale = Math.min(
      maxWidth / (r - x),
      maxHeight / (b - y),
      item.kind === 'equation' ? 4 : 1.2,
    );
    const canvas = await pdf.render(item.pageIndex, crop, scale, { signal });
    if (!signal.aborted && target.isConnected) target.replaceChildren(canvas);
  } catch (error) {
    if (!signal.aborted) target.textContent = errorText(error);
  }
}

type FigureSource = Pick<PdfSource, 'project' | 'render'> & Partial<Pick<PdfSource, 'unproject'>>;

interface FigureRegion {
  readonly label: string;
  readonly pageIndex: number;
  readonly box: Box;
}

export class FigureView {
  readonly element = el('section', 'figure-view');
  readonly #controls = el('div', 'figure-controls');
  readonly #port = el('div', 'figure-port');
  readonly #sheet = el('div', 'figure-sheet');
  readonly #level = el('select');
  readonly #notice = el('div', 'canvas-status');
  #scale: number | 'width' | 'height' | 'fit' = 'fit';
  #usedScale = 1;
  #focus: { box: Box; label: string } | null = null;
  #render?: AbortController;
  #lensRender?: AbortController;
  #lens?: HTMLElement;
  #lensTimer?: number;
  #origin?: Box;
  #drag?: { pointer: number; x: number; y: number; left: number; top: number };
  readonly #resize: ResizeObserver;

  constructor(
    readonly pdf: FigureSource,
    readonly target: VisualItem | FigureRegion,
    readonly compact = false,
    readonly onPanelReset?: () => void,
  ) {
    this.#level.setAttribute('aria-label', 'Zoom level');
    this.#level.add(new Option('Fit', 'fit'));
    for (const scale of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5, 4]) {
      this.#level.add(new Option(`${scale * 100}%`, String(scale)));
    }
    this.#level.addEventListener('change', () => {
      this.#clearPanelFocus();
      this.#scale = this.#level.value === 'fit' ? 'fit' : Number(this.#level.value);
      void this.#paint();
    });
    this.#controls.append(
      button('−', () => this.#zoom(-1), 'Zoom out'),
      this.#level,
      button('+', () => this.#zoom(1), 'Zoom in'),
      button(compact ? 'W' : 'Fit width', () => this.#fit('width'), 'Fit width'),
      button(compact ? 'H' : 'Fit height', () => this.#fit('height'), 'Fit height'),
    );
    if (!compact && pdf.unproject)
      this.#controls.append(
        button(
          'Magnifier',
          (event) => {
            const control = event.currentTarget as HTMLButtonElement;
            if (this.#lens) {
              this.#clearLens();
              this.#lens.remove();
              this.#lens = undefined;
            } else {
              this.#lens = el('div', 'magnifier');
              this.#lens.hidden = true;
              this.element.append(this.#lens);
            }
            control.setAttribute('aria-pressed', String(Boolean(this.#lens)));
          },
          'Magnifier',
        ),
      );
    this.#port.setAttribute(
      'aria-label',
      `${'box' in target ? target.label : visualLabel(target)} canvas`,
    );
    this.#port.tabIndex = 0;
    this.#port.append(this.#sheet, this.#notice);
    this.element.append(this.#controls, this.#port);
    this.#port.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).matches('button')) return;
      this.#port.setPointerCapture(event.pointerId);
      this.#drag = {
        pointer: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        left: this.#port.scrollLeft,
        top: this.#port.scrollTop,
      };
      this.#port.classList.add('dragging');
    });
    this.#port.addEventListener('pointermove', (event) => {
      if (this.#drag?.pointer === event.pointerId) {
        this.#port.scrollLeft = this.#drag.left - event.clientX + this.#drag.x;
        this.#port.scrollTop = this.#drag.top - event.clientY + this.#drag.y;
      } else if (this.#lens) {
        this.#clearLens();
        this.#lensTimer = window.setTimeout(() => {
          void this.#showLens(event.clientX, event.clientY);
        }, 70);
      }
    });
    this.#port.addEventListener('lostpointercapture', () => {
      this.#drag = undefined;
      this.#port.classList.remove('dragging');
    });
    this.#port.addEventListener('pointerleave', () => this.#clearLens());
    this.#resize = new ResizeObserver(() => {
      if (typeof this.#scale !== 'number' || !this.#sheet.firstChild) void this.#paint();
    });
    this.#resize.observe(this.#port);
  }

  focusPanel(box: Box, label: string) {
    this.#focus = { box, label };
    this.#scale = 'fit';
    void this.#paint();
  }

  resetPanel() {
    if (!this.#clearPanelFocus()) return;
    this.#scale = 'fit';
    void this.#paint();
  }

  #clearPanelFocus() {
    if (!this.#focus) return false;
    this.#focus = null;
    this.onPanelReset?.();
    return true;
  }

  destroy() {
    this.#resize.disconnect();
    this.#render?.abort();
    this.#clearLens();
    this.element.remove();
  }

  #fit(mode: 'width' | 'height') {
    this.#scale = mode;
    this.#clearPanelFocus();
    void this.#paint();
  }

  #zoom(direction: number) {
    this.#scale = Math.max(0.25, Math.min(4, (Math.round(this.#usedScale * 4) + direction) / 4));
    this.#clearPanelFocus();
    void this.#paint();
  }

  async #paint() {
    if (!this.#port.clientWidth || !this.#port.clientHeight) return;
    const { target } = this;
    const crop = 'box' in target ? target.box : cropOf(target);
    if (!crop) {
      this.#notice.textContent = 'No detected box on this page.';
      return;
    }
    this.#render?.abort();
    this.#clearLens();
    const { signal } = (this.#render = new AbortController());
    try {
      const [origin, focused] = await Promise.all([
        this.pdf.project(target.pageIndex, crop),
        this.#focus && this.pdf.project(target.pageIndex, this.#focus.box),
      ]);
      signal.throwIfAborted();
      const viewWidth = Math.max(1, this.#port.clientWidth - 24);
      const viewHeight = Math.max(1, this.#port.clientHeight - 24);
      const [l, t, r, b] = focused ?? origin;
      const fitWidth = viewWidth / Math.max(1, r - l);
      const fitHeight = viewHeight / Math.max(1, b - t);
      const scale =
        typeof this.#scale === 'number'
          ? this.#scale
          : Math.min(
              4,
              this.#scale === 'width'
                ? fitWidth
                : this.#scale === 'height'
                  ? fitHeight
                  : Math.min(fitWidth, fitHeight) * (focused ? 0.87 : 1),
            );
      const center = this.#usedScale
        ? [
            (this.#port.scrollLeft + this.#port.clientWidth / 2 - this.#sheet.offsetLeft) /
              this.#usedScale,
            (this.#port.scrollTop + this.#port.clientHeight / 2 - this.#sheet.offsetTop) /
              this.#usedScale,
          ]
        : [0, 0];
      this.#notice.textContent = 'Rendering PDF…';
      const canvas = await this.pdf.render(target.pageIndex, crop, scale, { signal });
      signal.throwIfAborted();
      const before =
        focused && !matchMedia('(prefers-reduced-motion: reduce)')?.matches
          ? this.#sheet.getBoundingClientRect()
          : null;
      this.#usedScale = scale;
      this.#origin = origin;
      const exact = String(this.#scale);
      const fitOption = this.#level.options[0];
      fitOption.textContent = `Fit · ${Math.round(scale * 100)}%`;
      if (typeof this.#scale === 'number' && !this.#level.querySelector(`option[value="${exact}"]`))
        this.#level.add(new Option(`${Math.round(scale * 100)}%`, exact));
      this.#level.value = typeof this.#scale === 'number' ? exact : 'fit';
      this.#sheet.replaceChildren(canvas);
      this.#notice.textContent = '';
      if (focused && this.#focus) {
        const outline = el('div', 'panel-focus');
        outline.dataset.panelFocus = this.#focus.label;
        place(outline, focused, origin, scale);
        this.#sheet.append(outline);
        this.#port.scrollTo({
          left:
            this.#sheet.offsetLeft + ((l + r) / 2 - origin[0]) * scale - this.#port.clientWidth / 2,
          top:
            this.#sheet.offsetTop + ((t + b) / 2 - origin[1]) * scale - this.#port.clientHeight / 2,
        });
        if (before?.width) {
          const after = this.#sheet.getBoundingClientRect();
          const offset = `translate(${before.left - after.left}px, ${before.top - after.top}px)`;
          const zoom = this.#sheet.animate(
            [
              {
                transformOrigin: '0 0',
                transform: `${offset} scale(${before.width / after.width})`,
              },
              { transformOrigin: '0 0', transform: 'none' },
            ],
            { duration: 180, easing: 'ease-out' },
          );
          signal.addEventListener('abort', () => zoom.cancel(), { once: true });
        }
      } else if (typeof this.#scale === 'number') {
        this.#port.scrollTo({
          left: this.#sheet.offsetLeft + center[0] * scale - this.#port.clientWidth / 2,
          top: this.#sheet.offsetTop + center[1] * scale - this.#port.clientHeight / 2,
        });
      } else this.#port.scrollTo(0, 0);
    } catch (error) {
      if (!signal.aborted) this.#notice.textContent = errorText(error);
    }
  }

  #clearLens() {
    clearTimeout(this.#lensTimer);
    this.#lensRender?.abort();
    if (this.#lens) this.#lens.hidden = true;
  }

  async #showLens(x: number, y: number) {
    const origin = this.#origin;
    const lens = this.#lens;
    if (!origin || !lens || !this.pdf.unproject) return;
    const bounds = this.#sheet.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    const px = origin[0] + (x - bounds.left) / this.#usedScale;
    const py = origin[1] + (y - bounds.top) / this.#usedScale;
    const left = Math.max(origin[0], Math.min(px - 30, origin[2] - 60));
    const top = Math.max(origin[1], Math.min(py - 21, origin[3] - 42));
    const { signal } = (this.#lensRender = new AbortController());
    try {
      const box = await this.pdf.unproject(this.target.pageIndex, [
        left,
        top,
        Math.min(left + 60, origin[2]),
        Math.min(top + 42, origin[3]),
      ]);
      const canvas = await this.pdf.render(this.target.pageIndex, box, 4, { signal });
      if (signal.aborted) return;
      const parent = this.element.getBoundingClientRect();
      lens.style.left = `${Math.max(0, Math.min(x - parent.left + 14, parent.width - 246))}px`;
      lens.style.top = `${Math.max(35, Math.min(y - parent.top + 14, parent.height - 180))}px`;
      lens.replaceChildren(canvas);
      lens.hidden = false;
    } catch (error) {
      if (!signal.aborted) {
        lens.textContent = errorText(error);
        lens.hidden = false;
      }
    }
  }
}

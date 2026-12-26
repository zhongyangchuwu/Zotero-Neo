import { visualLabel } from '../../src/core/visual-label.ts';
import type { Box, PageInfo, VisualItem } from './model.ts';

interface EditorOptions {
  root: HTMLElement;
  image: HTMLElement;
  project(box: Box): Promise<Box>;
  unproject(box: Box): Promise<Box>;
  page: PageInfo;
  items: VisualItem[];
  selectedId: string | null;
  deleted?: { id: string; label: string }[];
  onSelect(id: string): void;
  onCommit(changes: { id: string; item: VisualItem | null }[]): void;
  onUndo(id: string): void;
  onReset(): void;
  onExport(): void;
  onClose(): void;
  onError(error: unknown): void;
}

type Region = {
  kind: 'subject' | 'caption' | 'footnote' | 'panel';
  index: number;
  box: Box;
  name: string;
};
type DrawMode = VisualItem['kind'] | 'subject' | 'caption' | 'footnote' | 'panel';
type Corner = 'top left' | 'top right' | 'bottom left' | 'bottom right';

function normalized(box: Box): Box {
  return [
    Math.min(box[0], box[2]),
    Math.min(box[1], box[3]),
    Math.max(box[0], box[2]),
    Math.max(box[1], box[3]),
  ];
}

function regions(item: VisualItem): Region[] {
  const result: Region[] = [];
  if (item.subjectBox)
    result.push({ kind: 'subject', index: 0, box: item.subjectBox, name: 'subject' });
  if (item.captionBox)
    result.push({ kind: 'caption', index: 0, box: item.captionBox, name: 'caption' });
  item.footnoteBoxes.forEach((box, index) =>
    result.push({ kind: 'footnote', index, box, name: `footnote ${index + 1}` }),
  );
  item.subpanels.forEach((panel, index) =>
    result.push({ kind: 'panel', index, box: panel.box, name: `panel ${panel.label}` }),
  );
  return result;
}

function putRegion(item: VisualItem, kind: Region['kind'], index: number, box: Box): void {
  if (kind === 'subject') item.subjectBox = box;
  else if (kind === 'caption') item.captionBox = box;
  else if (kind === 'footnote') item.footnoteBoxes[index] = box;
  else item.subpanels[index].box = box;
}

/** Mounts an isolated page editor. The returned function removes all editor UI and listeners. */
export function mountEditor(options: EditorOptions): () => void {
  const { root, image, page } = options;
  let items = structuredClone(options.items);
  let selectedId = options.selectedId;
  let selectedPanels = new Set<number>();
  let mode: DrawMode | null = null;
  let destroyed = false;
  let renderVersion = 0;
  let projectedPage: Box | null = null;
  let scale = 1;
  let controlsEvents = new AbortController();
  let regionEvents = new AbortController();
  let drag: {
    pointerId: number;
    startX: number;
    startY: number;
    original: Box;
    element: HTMLElement;
    corner: Corner | 'move' | 'draw';
    itemId?: string;
    region?: Region;
    mode?: DrawMode;
  } | null = null;
  const events = new AbortController();
  const signal = events.signal;

  const layer = document.createElement('div');
  layer.className = 'pvi-editor-layer';
  layer.setAttribute('aria-label', 'Page region editor');
  const panel = document.createElement('section');
  panel.className = 'pvi-editor-controls';
  panel.setAttribute('aria-label', 'Visual editor');
  root.append(layer, panel);

  function current(): VisualItem | undefined {
    return items.find((item) => item.id === selectedId);
  }
  function button(label: string, action: () => void, disabled = false): HTMLButtonElement {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.disabled = disabled;
    element.addEventListener('click', action, { signal: controlsEvents.signal });
    return element;
  }
  function commit(item: VisualItem | null, id = item?.id): void {
    if (!id) return;
    items = item
      ? [...items.filter((existing) => existing.id !== id), item]
      : items.filter((existing) => existing.id !== id);
    if (!item && selectedId === id) {
      selectedId = null;
      selectedPanels.clear();
    }
    options.onCommit([{ id, item: item ? structuredClone(item) : null }]);
    render();
  }
  function update(fn: (item: VisualItem) => void): void {
    const item = current();
    if (!item) return;
    const next = structuredClone(item);
    fn(next);
    commit(next);
  }
  function select(id: string): void {
    if (selectedId !== id) {
      selectedId = id;
      selectedPanels.clear();
      options.onSelect(id);
    }
    mode = null;
    render();
  }
  function startDraw(next: DrawMode): void {
    mode = mode === next ? null : next;
    render();
  }
  function layout(): void {
    const rect = image.getBoundingClientRect();
    Object.assign(layer.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    const port = image.closest('.page-port, #viewerContainer')?.getBoundingClientRect();
    if (port) {
      layer.style.clipPath = `inset(${Math.max(-20, port.top - rect.top)}px ${Math.max(-8, rect.right - port.right)}px ${Math.max(-8, rect.bottom - port.bottom)}px ${Math.max(-8, port.left - rect.left)}px)`;
    }
  }
  function position(element: HTMLElement, box: Box): void {
    const b = normalized(box);
    Object.assign(element.style, {
      left: `${b[0]}px`,
      top: `${b[1]}px`,
      width: `${b[2] - b[0]}px`,
      height: `${b[3] - b[1]}px`,
    });
  }
  function toLocal(box: Box): Box {
    const p = projectedPage!;
    const b = normalized(box);
    return [
      (b[0] - p[0]) * scale,
      (b[1] - p[1]) * scale,
      (b[2] - p[0]) * scale,
      (b[3] - p[1]) * scale,
    ];
  }
  async function toPdf(box: Box): Promise<Box> {
    const p = projectedPage!;
    const b = normalized(box);
    return normalized(
      await options.unproject([
        b[0] / scale + p[0],
        b[1] / scale + p[1],
        b[2] / scale + p[0],
        b[3] / scale + p[1],
      ]),
    );
  }
  function point(event: PointerEvent): [number, number] {
    const rect = layer.getBoundingClientRect();
    return [
      Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    ];
  }
  function begin(
    event: PointerEvent,
    element: HTMLElement,
    original: Box,
    corner: Corner | 'move' | 'draw',
    itemId?: string,
    region?: Region,
  ): void {
    if (event.button !== 0 || !projectedPage) return;
    event.preventDefault();
    event.stopPropagation();
    const [startX, startY] = point(event);
    drag = {
      pointerId: event.pointerId,
      startX,
      startY,
      original,
      element,
      corner,
      itemId,
      region,
      mode: mode ?? undefined,
    };
    layer.setPointerCapture(event.pointerId);
  }
  function dragBox(state: NonNullable<typeof drag>, x: number, y: number): Box {
    const dx = x - state.startX,
      dy = y - state.startY;
    const [l, t, r, b] = state.original;
    if (state.corner === 'draw') return normalized([state.startX, state.startY, x, y]);
    if (state.corner === 'move') {
      const mx = Math.max(-l, Math.min(layer.clientWidth - r, dx));
      const my = Math.max(-t, Math.min(layer.clientHeight - b, dy));
      return [l + mx, t + my, r + mx, b + my];
    }
    const edgeX = Math.max(
      0,
      Math.min(layer.clientWidth, (state.corner.includes('left') ? l : r) + dx),
    );
    const edgeY = Math.max(
      0,
      Math.min(layer.clientHeight, (state.corner.includes('top') ? t : b) + dy),
    );
    return normalized([
      state.corner.includes('left') ? edgeX : l,
      state.corner.includes('top') ? edgeY : t,
      state.corner.includes('right') ? edgeX : r,
      state.corner.includes('bottom') ? edgeY : b,
    ]);
  }
  async function finish(state: NonNullable<typeof drag>, box: Box): Promise<void> {
    // A click must not round-trip the original PDF coordinates or consume an undo step.
    if (state.corner !== 'draw' && box.every((v, i) => v === state.original[i])) {
      position(state.element, state.original);
      return;
    }
    if (box[2] - box[0] < 2 || box[3] - box[1] < 2) {
      render();
      return;
    }
    const pdfBox = await toPdf(box);
    if (destroyed) return;
    if (state.corner === 'draw' && state.mode) {
      const drawMode = state.mode;
      mode = null;
      if (drawMode === 'figure' || drawMode === 'table' || drawMode === 'equation') {
        const id = crypto.randomUUID();
        const item: VisualItem = {
          id,
          kind: drawMode,
          label: String(items.filter((it) => it.kind === drawMode).length + 1),
          pageIndex: page.pageIndex,
          subjectBox: pdfBox,
          captionBox: null,
          caption: '',
          footnoteBoxes: [],
          footnotes: [],
          subpanels: [],
          mentions: [],
          flags: drawMode === 'equation' ? [] : ['missing-caption'],
        };
        selectedId = id;
        selectedPanels.clear();
        commit(item);
        options.onSelect(id);
      } else {
        update((item) => {
          if (drawMode === 'subject') item.subjectBox = pdfBox;
          else if (drawMode === 'caption') item.captionBox = pdfBox;
          else if (drawMode === 'footnote') {
            item.footnoteBoxes.push(pdfBox);
            item.footnotes.push('');
          } else item.subpanels.push({ label: String(item.subpanels.length + 1), box: pdfBox });
        });
      }
    } else if (state.region && state.itemId) {
      const existing = items.find((item) => item.id === state.itemId);
      if (existing) {
        const next = structuredClone(existing);
        putRegion(next, state.region.kind, state.region.index, pdfBox);
        commit(next);
      }
    }
  }
  layer.addEventListener(
    'pointerdown',
    (event) => {
      if (!mode || !projectedPage || event.target !== layer) return;
      const [x, y] = point(event);
      const preview = document.createElement('div');
      preview.className = 'pvi-editor-region pvi-editor-preview';
      layer.append(preview);
      begin(event, preview, [x, y, x, y], 'draw');
    },
    { signal },
  );
  layer.addEventListener(
    'pointermove',
    (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const [x, y] = point(event);
      position(drag.element, dragBox(drag, x, y));
    },
    { signal },
  );
  layer.addEventListener(
    'pointerup',
    (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const state = drag;
      drag = null;
      const [x, y] = point(event);
      void finish(state, dragBox(state, x, y)).catch(options.onError);
    },
    { signal },
  );
  layer.addEventListener(
    'pointercancel',
    () => {
      drag = null;
      render();
    },
    { signal },
  );

  function renderControls(): void {
    controlsEvents.abort();
    controlsEvents = new AbortController();
    const signal = controlsEvents.signal;
    panel.replaceChildren();
    const heading = document.createElement('h2');
    heading.textContent = 'Edit visuals';
    panel.append(heading);
    const status = document.createElement('p');
    status.className = 'pvi-editor-status';
    status.textContent = mode
      ? `Draw ${mode} on the page. Press Escape to cancel.`
      : 'Select a region, or draw a new visual.';
    status.setAttribute('role', 'status');
    panel.append(status);
    const drawing = document.createElement('div');
    drawing.className = 'pvi-editor-actions';
    for (const kind of ['figure', 'table', 'equation'] as const) {
      const b = button(`Draw ${kind}`, () => startDraw(kind));
      b.setAttribute('aria-pressed', String(mode === kind));
      drawing.append(b);
    }
    panel.append(drawing);
    const item = current();
    if (item) {
      const label = document.createElement('label');
      label.textContent = 'Visual label';
      const input = document.createElement('input');
      input.value = item.label;
      input.addEventListener(
        'change',
        () => {
          if (!input.value.trim()) {
            input.value = item.label;
            return;
          }
          update((next) => {
            next.label = input.value.trim();
          });
        },
        { signal },
      );
      label.append(input);
      panel.append(label);
      const actions = document.createElement('div');
      actions.className = 'pvi-editor-actions';
      for (const kind of ['subject', 'caption', 'footnote', 'panel'] as const) {
        if (kind === 'panel' && item.kind === 'equation') continue;
        const b = button(`Draw ${kind}`, () => startDraw(kind));
        b.setAttribute('aria-pressed', String(mode === kind));
        actions.append(b);
      }
      actions.append(
        button(
          'Delete subject',
          () =>
            update((next) => {
              next.subjectBox = null;
            }),
          !item.subjectBox,
        ),
      );
      actions.append(
        button(
          'Delete caption',
          () =>
            update((next) => {
              next.captionBox = null;
              next.caption = '';
            }),
          !item.captionBox,
        ),
      );
      panel.append(actions);
      if (item.footnoteBoxes.length) {
        const title = document.createElement('h3');
        title.textContent = 'Footnotes';
        panel.append(title);
        item.footnoteBoxes.forEach((_, index) =>
          panel.append(
            button(`Delete footnote ${index + 1}`, () =>
              update((next) => {
                next.footnoteBoxes.splice(index, 1);
                next.footnotes.splice(index, 1);
              }),
            ),
          ),
        );
      }
      if (item.subpanels.length) {
        const title = document.createElement('h3');
        title.textContent = 'Panels';
        panel.append(title);
        item.subpanels.forEach((subpanel, index) => {
          const row = document.createElement('div');
          row.className = 'pvi-editor-panel-row';
          const check = document.createElement('input');
          check.type = 'checkbox';
          check.checked = selectedPanels.has(index);
          check.setAttribute('aria-label', `Select panel ${subpanel.label}`);
          check.addEventListener(
            'change',
            () => {
              if (check.checked) selectedPanels.add(index);
              else selectedPanels.delete(index);
              renderControls();
            },
            { signal },
          );
          const name = document.createElement('input');
          name.value = subpanel.label;
          name.setAttribute('aria-label', `Rename panel ${subpanel.label}`);
          name.addEventListener(
            'change',
            () =>
              update((next) => {
                next.subpanels[index].label = name.value;
              }),
            { signal },
          );
          row.append(
            check,
            name,
            button(`Delete panel ${subpanel.label}`, () => {
              selectedPanels.clear();
              update((next) => {
                next.subpanels.splice(index, 1);
              });
            }),
          );
          panel.append(row);
        });
        const panelActions = document.createElement('div');
        panelActions.className = 'pvi-editor-actions';
        panelActions.append(
          button(
            'Merge selected panels',
            () => {
              const indexes = [...selectedPanels].sort((a, b) => a - b);
              update((next) => {
                const parts = indexes.map((index) => next.subpanels[index]);
                const boxes = parts.map((part) => normalized(part.box));
                const box: Box = [
                  Math.min(...boxes.map((b) => b[0])),
                  Math.min(...boxes.map((b) => b[1])),
                  Math.max(...boxes.map((b) => b[2])),
                  Math.max(...boxes.map((b) => b[3])),
                ];
                next.subpanels = next.subpanels.filter((_, index) => !selectedPanels.has(index));
                next.subpanels.splice(indexes[0], 0, {
                  label: parts.map((part) => part.label).join('+'),
                  box,
                });
                selectedPanels.clear();
              });
            },
            selectedPanels.size < 2,
          ),
        );
        for (const direction of ['vertical', 'horizontal'] as const)
          panelActions.append(
            button(
              `Split panel ${direction}`,
              () => {
                const index = [...selectedPanels][0];
                update((next) => {
                  const original = next.subpanels[index];
                  const [l, b, r, t] = normalized(original.box);
                  const first: Box =
                    direction === 'vertical' ? [l, b, (l + r) / 2, t] : [l, (b + t) / 2, r, t];
                  const second: Box =
                    direction === 'vertical' ? [(l + r) / 2, b, r, t] : [l, b, r, (b + t) / 2];
                  next.subpanels.splice(
                    index,
                    1,
                    { label: `${original.label}a`, box: first },
                    { label: `${original.label}b`, box: second },
                  );
                  selectedPanels.clear();
                });
              },
              selectedPanels.size !== 1,
            ),
          );
        panel.append(panelActions);
      }
      const itemActions = document.createElement('div');
      itemActions.className = 'pvi-editor-actions';
      itemActions.append(
        button('Undo item', () => options.onUndo(item.id)),
        button('Delete visual', () => commit(null, item.id)),
      );
      panel.append(itemActions);
    }
    const footer = document.createElement('div');
    footer.className = 'pvi-editor-actions';
    footer.append(
      button('Reset all edits', () => {
        if (window.confirm('Reset all edits for this document?')) options.onReset();
      }),
      button('Export regression fixture', options.onExport),
      button('Close editor', options.onClose),
    );
    panel.append(footer);
    for (const deleted of options.deleted ?? []) {
      panel.append(button(`Restore ${deleted.label}`, () => options.onUndo(deleted.id)));
    }
  }

  async function renderRegions(version: number): Promise<void> {
    layout();
    const pageBox = normalized(await options.project(page.box));
    if (destroyed || version !== renderVersion) return;
    projectedPage = pageBox;
    scale = image.getBoundingClientRect().width / (pageBox[2] - pageBox[0]);
    const projected = await Promise.all(
      items.flatMap((item) =>
        regions(item).map(async (region) => ({
          item,
          region,
          box: toLocal(await options.project(region.box)),
        })),
      ),
    );
    if (destroyed || version !== renderVersion) return;
    regionEvents.abort();
    regionEvents = new AbortController();
    const signal = regionEvents.signal;
    layer.replaceChildren();
    layer.classList.toggle('pvi-editor-drawing', mode !== null);
    for (const { item, region, box } of projected) {
      const element = document.createElement('div');
      element.className = `pvi-editor-region pvi-editor-${region.kind}${item.id === selectedId ? ' is-selected' : ''}`;
      element.dataset.region = region.kind;
      element.setAttribute('role', 'button');
      element.tabIndex = 0;
      const name = visualLabel(item);
      element.setAttribute('aria-label', `Select ${name} ${region.name}`);
      position(element, box);
      const caption = document.createElement('span');
      caption.className = 'pvi-editor-region-label';
      caption.textContent = `${name}: ${region.name}`;
      element.append(caption);
      element.addEventListener('click', () => select(item.id), { signal });
      element.addEventListener(
        'keydown',
        (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            select(item.id);
          }
        },
        { signal },
      );
      if (item.id === selectedId) {
        element.addEventListener(
          'pointerdown',
          (event) => {
            if (!mode) begin(event, element, box, 'move', item.id, region);
          },
          { signal },
        );
        for (const corner of ['top left', 'top right', 'bottom left', 'bottom right'] as const) {
          const handle = document.createElement('button');
          handle.type = 'button';
          handle.className = `pvi-editor-handle ${corner.replace(' ', '-')}`;
          handle.setAttribute('aria-label', `Resize ${region.name} ${corner}`);
          handle.addEventListener(
            'pointerdown',
            (event) => {
              if (!mode) begin(event, element, box, corner, item.id, region);
            },
            { signal },
          );
          handle.addEventListener('click', (event) => event.stopPropagation(), { signal });
          handle.addEventListener(
            'keydown',
            (event) => {
              const delta: Record<string, [number, number]> = {
                ArrowLeft: [-1, 0],
                ArrowRight: [1, 0],
                ArrowUp: [0, -1],
                ArrowDown: [0, 1],
              };
              const direction = delta[event.key];
              if (!direction) return;
              event.preventDefault();
              event.stopPropagation();
              const factor = event.shiftKey ? 10 : 1;
              const startX = corner.includes('left') ? box[0] : box[2];
              const startY = corner.includes('top') ? box[1] : box[3];
              const state = {
                pointerId: -1,
                startX,
                startY,
                original: box,
                element,
                corner,
                itemId: item.id,
                region,
              };
              void finish(
                state,
                dragBox(state, startX + direction[0] * factor, startY + direction[1] * factor),
              ).catch(options.onError);
            },
            { signal },
          );
          element.append(handle);
        }
      }
      layer.append(element);
    }
  }
  function render(): void {
    if (destroyed) return;
    renderControls();
    const version = ++renderVersion;
    void renderRegions(version).catch(options.onError);
  }
  const observer = new ResizeObserver(() => render());
  observer.observe(image);
  window.addEventListener('scroll', layout, { signal, capture: true });
  window.addEventListener('resize', render, { signal });
  root.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && mode) {
        event.preventDefault();
        mode = null;
        render();
      }
    },
    { signal },
  );
  render();
  return () => {
    destroyed = true;
    renderVersion++;
    if (drag && layer.hasPointerCapture(drag.pointerId))
      layer.releasePointerCapture(drag.pointerId);
    drag = null;
    events.abort();
    controlsEvents.abort();
    regionEvents.abort();
    observer.disconnect();
    layer.remove();
    panel.remove();
  };
}

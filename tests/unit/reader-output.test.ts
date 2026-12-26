// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Gallery, Inspector } from '../../packages/reader-ui/gallery';
import { scanMentions } from '../../packages/reader-ui/mentions';
import type { Box, VisualItem } from '../../packages/reader-ui/model';
import type { PdfSource, PdfTextRun } from '../../packages/reader-ui/pdf';
import { ReaderOutput } from '../../packages/reader-ui/reader-output';
import type { VisualOutput } from '../../src/core/visual-library';

const crop: Box = [40, 20, 110, 100];
function visual(id: string, kind: VisualItem['kind'], label: string): VisualItem {
  return {
    id,
    kind,
    label,
    pageIndex: 0,
    subjectBox: crop,
    captionBox: null,
    caption: '',
    footnoteBoxes: [],
    footnotes: [],
    subpanels: [],
    mentions: [],
    flags: [],
  };
}
const figure = {
  ...visual('hero', 'figure', '图 2'),
  subpanels: [{ label: '（c）', box: [50, 30, 65, 50] as Box }],
};
const table = {
  ...visual('numbers', 'table', 'Table 7'),
  caption: 'Table VII: Results',
  subjectBox: null,
  captionBox: crop,
};
const equation = visual('formula', 'equation', '2');
const unboxed = { ...visual('unboxed', 'table', '8'), subjectBox: null };
const items = [figure, table, equation, unboxed];
const pdf: PdfSource = {
  numPages: 1,
  async info() {
    return { pageIndex: 0, box: [0, 0, 200, 200], rotation: 0 };
  },
  async project(_page, box) {
    return box;
  },
  async unproject(_page, box) {
    return box;
  },
  async render() {
    return document.createElement('canvas');
  },
  async text() {
    return [];
  },
  async destroy() {},
};
const actions: ConstructorParameters<typeof Gallery>[1] = {
  select() {},
  inspect() {},
  original() {},
  jump() {},
  pin() {},
  step() {},
  closeInspector() {},
  read() {},
  edit() {},
  refine() {},
};
const cleanup: (() => void)[] = [];

beforeEach(() => {
  // These tests drive action state; PDF pixel and dimensions are handled by Reader UAT.
  class NoVisibleElements {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', NoVisibleElements);
  vi.stubGlobal('ResizeObserver', NoVisibleElements);
});
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function controller(write: (request: VisualOutput) => Promise<void> = async () => {}) {
  const signal = new AbortController();
  const host = vi.fn(write);
  const notify = vi.fn();
  const output = new ReaderOutput(host, notify, signal.signal);
  cleanup.push(() => signal.abort());
  output.update(items, false, false);
  return { output, host, notify, signal };
}

function galleryWith(output?: ReaderOutput) {
  const gallery = new Gallery(pdf, actions, output);
  document.body.append(gallery.element);
  gallery.show(items, figure.id);
  cleanup.push(() => gallery.suspend());
  return gallery;
}

function control<T extends HTMLButtonElement | HTMLInputElement = HTMLButtonElement>(
  scope: HTMLElement,
  selector: string,
) {
  const node = scope.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
}

it('retains a selection across filters and summarizes every boxed visual in document order', async () => {
  const { output, host, notify } = controller();
  const gallery = galleryWith(output);
  const scope = gallery.element;
  const filter = (name: string) =>
    ([...scope.querySelectorAll('button')] as HTMLButtonElement[])
      .find((node) => node.textContent === name)!
      .click();
  expect(scope.querySelector('[data-card="numbers"]')?.getAttribute('aria-label')).toBe(
    'Inspect Table VII',
  );
  expect(control<HTMLInputElement>(scope, '[data-output-select="unboxed"]').disabled).toBe(true);
  expect(control(scope, '[data-output-menu="numbers"]').disabled).toBe(true);
  filter('Equation');
  expect(
    ([...scope.querySelectorAll('[data-card]')] as Element[]).map((card) =>
      card.getAttribute('data-card'),
    ),
  ).toEqual(['formula']);
  control(scope, '[data-output-select="formula"]').click();
  filter('Figure');
  control(scope, '[data-output-select="hero"]').click();
  control(scope, '[data-output-selected]').click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'note',
    entries: [{ item: 'hero' }, { item: 'formula' }],
    discussion: true,
    footnotes: true,
  });
  await Promise.resolve();
  expect(control<HTMLInputElement>(scope, '[data-output-select="hero"]').checked).toBe(false);
  expect(control(scope, '[data-output-selected]').disabled).toBe(true);

  gallery.search.value = 'not a caption';
  gallery.search.dispatchEvent(new Event('input'));
  expect(scope.querySelector('[data-card]')).toBeNull();
  control(scope, '[data-output-discussion]').click();
  control(scope, '[data-output-footnotes]').click();
  control(scope, '[data-output-paper]').click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'note',
    entries: [{ item: 'hero' }, { item: 'numbers' }, { item: 'formula' }],
    discussion: false,
    footnotes: false,
  });
  await Promise.resolve();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('1 without a crop omitted'));
});

it('separates a parent note, the exact selected panel and an explicit annotation command', async () => {
  const { output, host } = controller();
  const gallery = galleryWith(output);
  const card = gallery.element;
  const menu = control(card, '[data-output-menu="hero"]');
  const annotation = control(card, '[data-output-annotation="hero"]');
  expect(annotation.closest('[hidden]')).not.toBeNull();
  annotation.click();
  menu.click();
  expect(document.activeElement).toBe(annotation);
  expect(host).not.toHaveBeenCalled();
  gallery.closeMenu(true);
  expect(document.activeElement).toBe(menu);
  expect(annotation.closest('[hidden]')).not.toBeNull();

  control(card, '[data-output-main="hero"]').click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'note',
    entries: [{ item: 'hero' }],
    discussion: true,
    footnotes: true,
  });
  await Promise.resolve();
  const inspector = new Inspector(pdf, figure, actions, '', true, true, output);
  cleanup.push(() => inspector.destroy());
  document.body.append(inspector.element);
  const scope = inspector.element;
  expect(scope.querySelector('[data-output-panel]')).toBeNull();
  control(scope, '[aria-label="Focus panel c"]').click();
  const panel = control(scope, '[data-output-panel="（c）"]');
  expect(panel.textContent).toContain('图 2(c)');
  control(scope, '[data-output-main="hero"]').click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'note',
    entries: [{ item: 'hero' }],
    discussion: true,
    footnotes: true,
  });
  await Promise.resolve();
  control(scope, '[data-output-discussion]').click();
  expect(control<HTMLInputElement>(card, '[data-output-discussion]').checked).toBe(false);
  panel.click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'note',
    entries: [{ item: 'hero', panel: '（c）' }],
    discussion: false,
    footnotes: true,
  });
  await Promise.resolve();
  control(scope, '[aria-label="Zoom in"]').click();
  expect(scope.querySelector('[data-output-panel]')).toBeNull();

  menu.click();
  expect(host).toHaveBeenCalledTimes(3);
  annotation.click();
  expect(host).toHaveBeenLastCalledWith({
    mode: 'annotation',
    entries: [{ item: 'hero' }],
    discussion: false,
    footnotes: false,
  });
  expect(annotation.closest('[hidden]')).not.toBeNull();
});

it('blocks writes while collecting or pending, preserves a failed batch and drops stale entries', async () => {
  const gate = Promise.withResolvers<void>();
  const { output, host, notify } = controller();
  host.mockImplementationOnce(() => gate.promise);
  const { element } = galleryWith(output);
  const batch = control(element, '[data-output-selected]');
  control(element, '[data-output-select="hero"]').click();
  output.update(items, true, false);
  expect(batch.disabled).toBe(true);
  batch.click();
  expect(host).not.toHaveBeenCalled();

  output.update(items, false, true);
  expect(batch.disabled).toBe(true);
  control(element, '[data-output-discussion]').click();
  expect(batch.disabled).toBe(false);
  batch.click();
  batch.click();
  control(element, '[data-output-paper]').click();
  expect(host).toHaveBeenCalledTimes(1);
  gate.reject(new Error('read only'));
  await Promise.resolve();
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('read only'));
  expect(batch.disabled).toBe(false);
  expect(control<HTMLInputElement>(element, '[data-output-select="hero"]').checked).toBe(true);

  output.update([table, equation], false, false);
  expect(batch.disabled).toBe(true);
  await output.send({ kind: 'panel', item: 'hero', panel: '（c）' });
  expect(host).toHaveBeenCalledTimes(1);
});

it('omits Zotero write controls when the host does not offer output', () => {
  const gallery = galleryWith();
  const inspector = new Inspector(pdf, figure, actions, '', true);
  cleanup.push(() => inspector.destroy());
  expect(gallery.element.querySelector('.reader-output-bar, .reader-output-card')).toBeNull();
  expect(inspector.element.querySelector('.reader-output-inspector')).toBeNull();
});

it('matches parenthesized equations without confusing them with same-number tables', async () => {
  const text = 'Use Eq. (2) before consulting Table 2.';
  const run: PdfTextRun = {
    text,
    box: [0, 130, 200, 142],
    baseline: [0, 0, 200, 0],
    height: 12,
    hasEOL: false,
    range: (from, to) => [from * 5, 130, to * 5, 142],
  };
  const mentions = await scanMentions(
    { text: async () => [run] },
    [equation, visual('another-table', 'table', '2')],
    0,
  );
  expect(mentions.get(equation.id)?.map(({ text }) => text)).toEqual(['Eq. (2)']);
  expect(mentions.get('another-table')?.map(({ text }) => text)).toEqual(['Table 2']);
});

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Gallery, Inspector } from '../../packages/reader-ui/gallery';
import { scanMentions } from '../../packages/reader-ui/mentions';
import {
  adaptDetection,
  Overrides,
  type Box,
  type Mention,
  type VisualItem,
} from '../../packages/reader-ui/model';
import { NativePage, type NativeApplication } from '../../packages/reader-ui/native-page';
import type { PdfSource, PdfTextRun } from '../../packages/reader-ui/pdf';
import { ReaderOutput } from '../../packages/reader-ui/reader-output';
import { startSession } from '../../packages/reader-ui/session';
import type { VisualOutput } from '../../src/core/visual-library';

const subject: Box = [20, 30, 90, 46];
const page = { pageIndex: 0, box: [0, 0, 500, 400] as Box, rotation: 0 };
function equation(id: string, label: string): VisualItem {
  return {
    id,
    label,
    kind: 'equation',
    pageIndex: 0,
    subjectBox: subject,
    captionBox: null,
    caption: '',
    footnotes: [],
    footnoteBoxes: [],
    subpanels: [],
    mentions: [],
    flags: [],
  };
}
const pdf: PdfSource = {
  numPages: 1,
  async info() {
    return page;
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
const cleanup: (() => void)[] = [];

beforeEach(() => {
  class Offscreen {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', Offscreen);
  vi.stubGlobal('ResizeObserver', Offscreen);
});
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function buttonIn(scope: HTMLElement, selector: string) {
  const node = scope.querySelector<HTMLButtonElement>(selector);
  if (!node) throw new Error(`Missing button ${selector}`);
  return node;
}

it('matches missing equation references by exact number across English and Chinese labels', async () => {
  const text =
    'Use Eq. (2), Equation (IV), and Table 2. 由式（２ａ）可见，亦见（２ａ）式。 Eq. (2b) is different.';
  const run: PdfTextRun = {
    text,
    box: [0, 130, text.length * 5, 142],
    baseline: [0, 0, text.length * 5, 0],
    height: 12,
    hasEOL: false,
    range: (from, to) => [from * 5, 130, to * 5, 142],
  };
  const matches = await scanMentions(
    { text: async () => [run] },
    [
      equation('base', 'Equation (2)'),
      equation('part', '式（２ａ）'),
      equation('roman', 'Eq. (IV)'),
      { ...equation('table', 'Table 2'), kind: 'table' },
    ],
    0,
  );
  expect(matches.get('base')?.map((mention) => mention.text)).toEqual(['Eq. (2)']);
  expect(matches.get('part')?.map((mention) => mention.text)).toEqual(['式（２ａ）', '（２ａ）式']);
  expect(matches.get('roman')?.map((mention) => mention.text)).toEqual(['Equation (IV)']);
  expect(matches.get('table')?.map((mention) => mention.text)).toEqual(['Table 2']);
});

it('keeps a captionless equation independent of other selections and opens recognition only on click', async () => {
  const target = { ...equation('formula', '(2a)'), flags: ['missing-caption'] };
  const other = { ...equation('other', 'Table 2'), kind: 'table' as const };
  const items = [target, other];
  const latex = vi.fn();
  const actions = {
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
    latex,
  };
  const scope = new AbortController();
  const write = vi.fn(async (_request: VisualOutput) => {});
  const output = new ReaderOutput(write, () => {}, scope.signal);
  const gallery = new Gallery(pdf, actions, output);
  const inspector = new Inspector(pdf, target, actions, '', true, true, output);
  cleanup.push(
    () => scope.abort(),
    () => gallery.suspend(),
    () => inspector.destroy(),
  );
  document.body.append(gallery.element, inspector.element);
  output.update(items, false, false);
  output.toggle(other.id, true);
  gallery.show(items, target.id);
  buttonIn(gallery.element, '[data-gallery-kind="equation"]').click();

  expect(gallery.element.querySelector('[aria-label="Inspect Equation (2a)"]')).not.toBeNull();
  expect(gallery.element.querySelector('[data-card="other"]')).toBeNull();
  expect(inspector.element.textContent).not.toMatch(/No caption|missing-caption|Read equation/);
  expect(latex).not.toHaveBeenCalled();
  buttonIn(gallery.element, '[data-equation-recognize="formula"]').click();
  buttonIn(inspector.element, '[data-equation-recognize="formula"]').click();
  expect(latex.mock.calls).toEqual([[target], [target]]);

  buttonIn(gallery.element, '[data-output-main="formula"]').click();
  await Promise.resolve();
  buttonIn(inspector.element, '[data-output-main="formula"]').click();
  expect(write.mock.calls.map(([request]) => request.entries)).toEqual([
    [{ item: target.id }],
    [{ item: target.id }],
  ]);
  expect(output.selected(other.id)).toBe(true);
});

it('opens an indexed native equation as a readable crop without taking over PDF links', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 16),
  );
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => window.clearTimeout(handle));
  const root = document.createElement('div');
  const container = document.createElement('div');
  const div = document.createElement('div');
  const text = document.createElement('span');
  const link = document.createElement('a');
  div.className = 'page';
  div.dataset.pageNumber = '1';
  link.href = '#normal-pdf-link';
  div.append(text, link);
  container.append(div);
  document.body.append(container, root);
  const view = {
    div,
    viewport: { width: 500, height: 400, convertToViewportRectangle: (box: Box) => box },
  };
  const app = {
    pdfViewer: {
      container,
      currentPageNumber: 1,
      getPageView: () => view,
      _getVisiblePages: () => ({ views: [{ id: 1, view }] }),
    },
    eventBus: { on() {}, off() {} },
  } as unknown as NativeApplication;
  const original = vi.fn();
  const pin = vi.fn();
  const rendered = vi.fn<typeof pdf.render>(async (_page, box, cssScale) => {
    const crop = box!;
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil((crop[2] - crop[0]) * cssScale * 2);
    canvas.height = Math.ceil((crop[3] - crop[1]) * cssScale * 2);
    return canvas;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(140);
  const surface = new NativePage(
    root,
    app,
    [page],
    { ...pdf, render: rendered },
    { pin, original, inspect() {}, pageChanged() {}, painted() {}, error() {} },
    () => true,
    () => {},
  );
  cleanup.push(() => surface.destroy());
  const mention: Mention = {
    pageIndex: 0,
    text: '式 (7) ~ 式 (9)',
    context: '由式 (7) ~ 式 (9) 可见。',
    boxes: [[100, 210, 144, 222]],
  };
  const formula = { ...equation('formula', '式 (7)'), mentions: [mention], caption: '(7)' };
  const last = {
    ...equation('last', '式 (9)'),
    subjectBox: [20, 60, 140, 76] as Box,
    mentions: [mention],
  };
  surface.refresh([formula, last]);
  await vi.advanceTimersByTimeAsync(30);
  const marker = div.querySelector<HTMLElement>('[data-mention="formula"]')!;
  const rect = new DOMRect(100, 210, 44, 12);
  vi.spyOn(marker, 'getBoundingClientRect').mockReturnValue(rect);
  vi.spyOn(marker, 'getClientRects').mockReturnValue([rect] as unknown as DOMRectList);
  const pointer = (type: string) =>
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: 110,
      clientY: 215,
      detail: 1,
    });
  const nativeClick = vi.fn((event: Event) => event.preventDefault());
  link.addEventListener('click', nativeClick);
  link.dispatchEvent(pointer('pointermove'));
  link.dispatchEvent(pointer('pointerdown'));
  link.dispatchEvent(pointer('click'));
  await vi.advanceTimersByTimeAsync(200);
  expect(nativeClick).toHaveBeenCalledTimes(1);
  expect(root.querySelector('[data-preview]')).toBeNull();
  expect(surface.hasReference(0, 110, 215)).toBe(false);
  expect(pin).not.toHaveBeenCalled();

  text.dispatchEvent(pointer('pointermove'));
  await vi.advanceTimersByTimeAsync(200);
  const preview = root.querySelector<HTMLElement>('[aria-label="式 (7) preview"]')!;
  expect(preview.querySelector('.reference-match')?.textContent).toBe(mention.text);
  expect(preview.querySelector('canvas')?.width).toBeGreaterThan(360);
  expect(rendered).toHaveBeenCalledWith(0, subject, expect.any(Number), expect.anything());
  const choice = preview.querySelector<HTMLSelectElement>('select[aria-label="Equation target"]')!;
  choice.value = '式 (9)';
  choice.dispatchEvent(new Event('change'));
  await vi.advanceTimersByTimeAsync(0);
  expect(preview.getAttribute('aria-label')).toBe('式 (9) preview');
  expect(preview.querySelector('.reference-match')?.textContent).toBe(mention.text);
  expect(rendered).toHaveBeenCalledWith(0, last.subjectBox, expect.any(Number), expect.anything());
  Array.from(preview.getElementsByTagName('button'))
    .find(
      (node): node is HTMLButtonElement =>
        node instanceof HTMLButtonElement && node.textContent === 'Jump to page',
    )!
    .click();
  expect(original).toHaveBeenCalledWith(last);
});

it('expands full table footnotes independently in the Reader directory and single gallery', () => {
  const docHash = 'a'.repeat(64);
  const first = `${'Concentración y análisis de parámetros; '.repeat(18)}\nÚltimo renglón VI.`;
  const second = `${'儿童血细胞分布宽度； parâmetros hematológicos; '.repeat(18)}\nÚltimo renglón VII.`;
  const raw = {
    schemaVersion: '1.0',
    engineVersion: '4.3.0',
    docHash,
    pages: [{ page: 1, width: 500, height: 400, rotation: 0 }],
    items: [
      {
        id: 'tab-6',
        label: 'Table 6',
        captionText: 'Table VI Spearman correlation.',
        footnoteText: first,
      },
      {
        id: 'tab-7',
        label: 'Table 7',
        captionText: 'Table VII Healthy children.',
        footnoteText: second,
      },
    ].map((item) => ({
      ...item,
      kind: 'table',
      page: 1,
      subjectBox: subject,
      captionBox: [20, 47, 90, 52],
      footnoteBoxes: [[20, 53, 90, 60]],
      subpanels: [],
      confidence: 0.9,
      mentions: [],
      flags: [],
    })),
  };
  const { index, missingMentions } = adaptDetection(raw, docHash, [page]);
  const services = { read: async () => null, write: async () => {} };
  const root = document.createElement('section');
  document.body.append(root);
  const signal = new AbortController();
  cleanup.push(() => signal.abort());
  startSession(
    root,
    { json: services, preferences: services },
    { id: docHash, title: 'A paper', detection: raw },
    pdf,
    index,
    new Overrides(index, services),
    missingMentions,
    'pin',
    signal.signal,
    () => ({
      element: document.createElement('div'),
      toolbar: document.createElement('div'),
      pageIndex: 0,
      canvas: null,
      clickMode: 'pin',
      show() {},
      refresh() {},
      setEditing() {},
      closePreview() {},
      destroy() {},
    }),
  );

  function expand(scope: string, label: string, fullText: string) {
    const summary = root.querySelector<HTMLElement>(
      `${scope} summary[aria-label="Footnotes for ${label}"]`,
    )!;
    const disclosure = summary.closest<HTMLDetailsElement>('details')!;
    expect(disclosure.open).toBe(false);
    summary.click();
    expect(disclosure.open).toBe(true);
    expect(disclosure.querySelector('p')?.textContent).toBe(fullText);
    summary.click();
    expect(disclosure.open).toBe(false);
  }
  expand('nav[aria-label="Visual directory"]', 'Table VI', first);
  expand('nav[aria-label="Visual directory"]', 'Table VII', second);
  Array.from(root.getElementsByTagName('button'))
    .find(
      (node): node is HTMLButtonElement =>
        node instanceof HTMLButtonElement && node.textContent === 'Gallery',
    )!
    .click();
  buttonIn(root, '[data-gallery-kind="table"]').click();
  expand('[aria-label="Visual gallery"]', 'Table VI', first);
  expand('[aria-label="Visual gallery"]', 'Table VII', second);
  expect(root.querySelector('[role="dialog"][data-lightbox]')).toBeNull();
});

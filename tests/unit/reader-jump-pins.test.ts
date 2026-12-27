// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Overrides, type PageInfo } from '../../packages/reader-ui/model';
import type { PdfSource } from '../../packages/reader-ui/pdf';
import { startSession } from '../../packages/reader-ui/session';
import type { PaperJumpPin, PaperPinRaster } from '../../src/core/paper-port';

const scopes: AbortController[] = [];
const box: PageInfo['box'] = [4, 8, 504, 408];

beforeEach(() => {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  vi.stubGlobal('ResizeObserver', Observer);
});

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.abort();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function unindexedWorkbench() {
  const info = vi.fn<PdfSource['info']>(async (pageIndex) => ({ pageIndex, box, rotation: 0 }));
  const render = vi.fn<PdfSource['render']>(async () => document.createElement('canvas'));
  const pdf: PdfSource = {
    info,
    render,
    numPages: 6,
    async project(_page, region) {
      return region;
    },
    async unproject(_page, region) {
      return region;
    },
    async text() {
      return [];
    },
    async destroy() {},
  };
  const root = document.createElement('section');
  root.tabIndex = -1;
  document.body.append(root);
  const scope = new AbortController();
  scopes.push(scope);
  const json = { read: async () => null, write: vi.fn(async () => {}) };
  const index = { version: 1 as const, docHash: 'a'.repeat(64), pages: [], items: [] };
  const show = vi.fn();
  const jump = vi.fn();
  const session = startSession(
    root,
    { json, preferences: json },
    { id: index.docHash, title: 'Current PDF', detection: index },
    pdf,
    index,
    new Overrides(index, json),
    new Set(),
    'pin',
    scope.signal,
    () => ({
      element: document.createElement('div'),
      toolbar: document.createElement('div'),
      canvas: null,
      pageIndex: 0,
      clickMode: 'pin',
      show,
      refresh() {},
      setEditing() {},
      closePreview() {},
      destroy() {},
    }),
    {
      ready: false,
      needsUpgrade: false,
      reindex: vi.fn(),
      detectionControls: document.createElement('div'),
      jump,
      onIndexed() {},
    },
  );
  return { root, session, index, info, render, show, jump, json };
}

function zoom(card: HTMLElement, scale: number) {
  const port = card.querySelector<HTMLElement>('.figure-port')!;
  Object.defineProperties(port, { clientWidth: { value: 320 }, clientHeight: { value: 240 } });
  port.scrollTo = vi.fn();
  const level = card.querySelector<HTMLSelectElement>('[aria-label="Zoom level"]')!;
  level.value = String(scale);
  level.dispatchEvent(new Event('change'));
}

it('pins real full pages and exact equation regions without requiring a visual index or navigating', async () => {
  const { root, session, index, info, render, show, jump, json } = unindexedWorkbench();
  const active = () => true;
  const page = { id: 'page-3', title: 'Current PDF', pageIndex: 2 };
  const equation: PaperJumpPin = {
    id: 'equation',
    title: 'Current PDF',
    pageIndex: 4,
    label: 'eq-4',
    rect: [20, 30, 140, 60],
  };
  const ownerFocus = document.createElement('button');
  document.body.append(ownerFocus);
  ownerFocus.focus();

  expect(await session.pinLocation(page, active)).toBe(true);
  expect(await session.pinLocation(equation, active)).toBe(true);
  const full = root.querySelector<HTMLElement>('[data-trail-pin="page"]')!;
  const region = root.querySelector<HTMLElement>('[data-trail-pin="region"]')!;
  expect(full.textContent).toContain('p. 3');
  expect(region.textContent).toContain('eq-4');
  expect(root.dataset.tools).toBe('open');
  expect(document.activeElement).toBe(ownerFocus);
  expect(info.mock.calls).toEqual([[2], [4]]);
  zoom(full, 1);
  zoom(region, 2);
  await vi.waitFor(() => {
    expect(full.querySelector('canvas')).not.toBeNull();
    expect(region.querySelector('canvas')).not.toBeNull();
  });
  expect(render).toHaveBeenCalledWith(2, box, 1, expect.anything());
  expect(render).toHaveBeenCalledWith(4, equation.rect, 2, expect.anything());

  session.endDetection({
    index,
    overrides: new Overrides(index, json),
    missingMentions: new Set(),
    mode: 'quick',
    needsUpgrade: false,
  });
  expect(root.querySelector('[data-trail-pin="region"]')).toBe(region);
  expect(show).not.toHaveBeenCalled();
  expect(jump).not.toHaveBeenCalled();
  expect(json.write).not.toHaveBeenCalled();
});

it('does not open the tools on a retired location or a box outside the page, and enforces the dock limit', async () => {
  const { root, session, info } = unindexedWorkbench();
  const pending = Promise.withResolvers<PageInfo>();
  info.mockImplementationOnce(() => pending.promise);
  const pin = { id: 'target', title: 'Current PDF', pageIndex: 1 };
  let active = true;
  const attempt = session.pinLocation(pin, () => active);
  active = false;
  pending.resolve({ pageIndex: 1, box, rotation: 0 });
  expect(await attempt).toBe(false);
  active = true;
  expect(await session.pinLocation({ ...pin, rect: [0, 0, 1, 1] }, () => active)).toBe(false);
  expect(root.dataset.tools).not.toBe('open');
  expect(root.querySelector('.pin-item')).toBeNull();

  for (const pageIndex of [1, 2, 3]) {
    expect(
      await session.pinLocation({ ...pin, id: `page-${pageIndex}`, pageIndex }, () => active),
    ).toBe(true);
  }
  expect(await session.pinLocation({ ...pin, id: 'page-1' }, () => active)).toBe(true);
  expect(await session.pinLocation({ ...pin, id: 'page-4', pageIndex: 4 }, () => active)).toBe(
    false,
  );
  expect(root.querySelectorAll('.pin-item')).toHaveLength(3);
  root.querySelector<HTMLButtonElement>('button[aria-label="Unpin Page 2"]')!.click();
  expect(await session.pinLocation({ ...pin, id: 'page-4', pageIndex: 4 }, () => active)).toBe(
    true,
  );
  expect(root.querySelectorAll('.pin-item')).toHaveLength(3);
});

it('renders detached crops from their own rotated page geometry and cancels superseded zoom renders', async () => {
  const { root, session, info, render } = unindexedWorkbench();
  const raster = vi.fn<PaperPinRaster>();
  const close = vi.fn();
  const bitmap = vi.fn(async () => ({ width: 300, height: 600, close }));
  vi.stubGlobal('createImageBitmap', bitmap);
  const canvas: { getContext(type: '2d'): CanvasRenderingContext2D | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const pin: PaperJumpPin = {
    id: 'closed-paper',
    title: 'Other PDF',
    label: 'Table 1',
    pageIndex: 19,
    rect: [10, 20, 110, 50],
    detachedPage: { box, userUnit: 2, rotation: 90 },
  };
  expect(await session.pinLocation(pin, () => true, raster)).toBe(true);
  const card = root.querySelector<HTMLElement>('[data-trail-pin="region"]')!;
  expect(card.textContent).toContain('Other PDF');
  expect(card.textContent).toContain('p. 20');
  vi.stubGlobal('devicePixelRatio', 1);
  zoom(card, 2);
  await vi.waitFor(() => expect(raster).toHaveBeenLastCalledWith(400, expect.any(Function)));
  const stale = raster.mock.lastCall![1]!;
  zoom(card, 3);
  await vi.waitFor(() => expect(raster).toHaveBeenLastCalledWith(600, expect.any(Function)));
  expect(raster).toHaveBeenCalledWith(0);
  const data = new ArrayBuffer(8);
  stale(data);
  raster.mock.lastCall![1]!(data);
  await vi.waitFor(() => expect(card.querySelector('canvas')?.style.width).toBe('180px'));
  expect(bitmap).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(info).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

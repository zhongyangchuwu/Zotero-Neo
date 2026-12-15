import { expect, it, vi } from 'vitest';
import {
  readerLinkClientFragments,
  readerLinkClientRect,
  readerVisibleLinks,
} from '../../src/toolkit/reader/links';

it('does not confirm a detached native overlay and ignores malformed destination receipts', () => {
  const window = { innerHeight: 500, innerWidth: 500 } as Window;
  const position = { pageIndex: 0, rects: [[10, 20, 30, 40]] };
  const overlay = { type: 'external-link' as const, url: 'https://example.test/', position };
  const malformed = {
    type: 'internal-link',
    position,
    destinationPosition: { ...position, nextPageRects: [[10, 20, NaN, 40]] },
  };
  const page = { overlays: [malformed, overlay] };
  const getClientRectForPopup = vi.fn(() => [10, 20, 30, 40]);
  const view = { _iframeWindow: window, _pdfPages: { 0: page }, getClientRectForPopup };
  expect(readerVisibleLinks(view, window)).toEqual([{ overlay, rect: [10, 20, 30, 40] }]);
  expect(readerLinkClientRect(view, overlay, window)).toEqual([10, 20, 30, 40]);
  page.overlays = [structuredClone(overlay)];
  getClientRectForPopup.mockClear();
  expect(readerLinkClientRect(view, overlay, window)).toBeNull();
  expect(getClientRectForPopup).not.toHaveBeenCalled();
});

it('uses visible fragments from both pages without dropping distinct colocated destinations', () => {
  const window = { innerHeight: 100, innerWidth: 180 } as Window;
  const position = {
    pageIndex: 0,
    rects: [
      [90, -20, 120, -11],
      [10, 5, 50, 14],
    ],
    nextPageRects: [[4, 17, 31, 26]],
  };
  const overlay = { type: 'external-link' as const, url: 'https://example.test/one', position };
  const sameBox = { ...overlay, url: 'https://example.test/two' };
  const page = { overlays: [overlay, structuredClone(overlay), sameBox] };
  const view = {
    _iframeWindow: window,
    _pdfPages: { 0: page },
    getClientRectForPopup: ({ rects }: typeof position) => rects[0]!,
  };
  vi.stubGlobal('Components', { utils: { cloneInto: structuredClone } });
  try {
    const visible = readerVisibleLinks(view, window, true);
    expect(visible.map(({ overlay }) => overlay)).toEqual([overlay, sameBox]);
    expect(visible[0]?.rect).toEqual([10, 5, 50, 14]);
    expect(visible[0]?.fragments).toEqual([
      [10, 5, 50, 14],
      [4, 17, 31, 26],
    ]);
    page.overlays = [sameBox];
    expect(readerLinkClientFragments(view, overlay, window)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

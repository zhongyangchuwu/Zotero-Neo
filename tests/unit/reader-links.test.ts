import { expect, it, vi } from 'vitest';
import { readerLinkClientRect, readerVisibleLinks } from '../../src/toolkit/reader/links';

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

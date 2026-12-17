import type { DocumentRegion } from '../../../packages/pdf-figures/src/contracts.js';
import type { ReaderLocalLayout } from '../../reader/local-layout';
import type { PdfWindow } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';
import { readerReadingMode, readerTextSpans, type ReaderTextSpan } from '../../toolkit/reader';
import { mapDocumentParagraphs } from './paragraph-mapping';
import type { MappedTextIndex } from './token-boundaries';

/** Use only local regions already present in the live PDF view. Never warm a page from a motion. */
export function readerStructuredParagraphs(
  layout: Pick<ReaderLocalLayout, 'visibleRegions'>,
  window: PdfWindow,
  focus: Pointer,
): readonly MappedTextIndex[] | null {
  if (readerReadingMode(window)) return null;
  const regions = layout.visibleRegions(window);
  if (!regions.length) return null;
  const focusPage =
    Number(
      focus.textNode.parentElement?.closest<HTMLElement>('.page[data-page-number]')?.dataset
        .pageNumber,
    ) - 1;
  if (!Number.isInteger(focusPage) || focusPage < 0) return null;

  const byPage = new Map<number, { regions: DocumentRegion[]; spans: ReaderTextSpan[] }>();
  for (const region of regions) {
    if (Math.abs(region.pageIndex - focusPage) > 1) continue;
    const page = byPage.get(region.pageIndex);
    if (page) page.regions.push(region);
    else byPage.set(region.pageIndex, { regions: [region], spans: [] });
  }
  if (!byPage.has(focusPage)) return null;
  const inSourceOrder: { regions: DocumentRegion[]; spans: ReaderTextSpan[] }[] = [];
  for (const span of readerTextSpans(window, new Set(byPage.keys()))) {
    const page = span.sourcePageIndex === undefined ? undefined : byPage.get(span.sourcePageIndex);
    if (!page) continue;
    if (!page.spans.length) inSourceOrder.push(page);
    page.spans.push(span);
  }
  const paragraphs: MappedTextIndex[] = [];
  for (const { regions, spans } of inSourceOrder)
    for (const { index } of mapDocumentParagraphs(regions, spans)) paragraphs.push(index);
  return paragraphs;
}

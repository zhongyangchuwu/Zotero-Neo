import type { DocumentRegion } from '../../../packages/pdf-figures/src/contracts.js';
import { documentTextBlocks, documentText } from '../../../packages/pdf-figures/src/text-blocks.js';
import type { ReaderTextSpan } from '../../toolkit/reader';
import { buildMappedTextIndex, type MappedTextIndex } from './token-boundaries';
import type { Pointer } from '../../toolkit/reader';

interface MappedParagraph {
  readonly id: string;
  readonly index: MappedTextIndex;
}

/**
 * Build a short-lived map from literal layout paragraphs to actual displayed text.
 * Every non-space character must match uniquely; no edit distance, OCR substitution or invented anchor is admitted.
 */
export function mapDocumentParagraphs(
  regions: readonly DocumentRegion[],
  spans: readonly ReaderTextSpan[],
): readonly MappedParagraph[] {
  const raw = buildMappedTextIndex(spans);
  const pages = new Map<Text, number | undefined>();
  const lineHyphens = new Map<Text, number>();
  for (const [i, span] of spans.entries()) {
    pages.set(span.textNode, span.sourcePageIndex);
    const next = spans[i + 1];
    if (
      next &&
      span.text.endsWith('-') &&
      /^\p{Ll}/u.test(next.text) &&
      Math.abs(next.rect.top - span.rect.top) > Math.min(next.rect.height, span.rect.height) * 0.5
    )
      lineHyphens.set(span.textNode, span.text.length - 1);
  }

  const offsets: number[] = [];
  const characters: string[] = [];
  for (let i = 0; i < raw.text.length; i++) {
    const character = raw.text[i]!;
    if (/\s|\u00ad/u.test(character)) continue;
    if (character === '-') {
      const { textNode, offset } = raw.pointers[i]!;
      if (lineHyphens.get(textNode) === offset) continue;
    }
    offsets.push(i);
    characters.push(character);
  }
  const text = characters.join('');
  const matches: { id: string; start: number; end: number; expected: string }[] = [];
  for (const block of documentTextBlocks(regions)) {
    if (
      block.regions.some(
        (r) =>
          r.flow === 'excluded' ||
          (r.format !== 'text' && r.format !== 'markdown') ||
          r.kind === 'image' ||
          r.kind === 'table' ||
          r.kind === 'other',
      )
    )
      continue;
    const expected = documentText(block.text);
    const query = expected.replace(/\s/gu, '');
    if (!query) continue;
    const start = text.indexOf(query);
    if (start < 0 || text.indexOf(query, start + 1) >= 0) continue;
    const end = start + query.length;
    const firstPage = pages.get(raw.pointers[offsets[start]!]!.textNode);
    const lastPage = pages.get(raw.ends[offsets[end - 1]!]!.textNode);
    if (
      (firstPage !== undefined && !block.regions.some((r) => r.pageIndex === firstPage)) ||
      (lastPage !== undefined && !block.regions.some((r) => r.pageIndex === lastPage))
    )
      continue;
    matches.push({ id: block.id, start, end, expected });
  }

  // Once sorted, only the furthest earlier end and the next start can prove overlap.
  matches.sort((a, b) => a.start - b.start);
  const result: MappedParagraph[] = [];
  let earlierEnd = -1;
  for (const [i, { id, start, end, expected }] of matches.entries()) {
    const overlaps = start < earlierEnd || (matches[i + 1]?.start ?? Infinity) < end;
    earlierEnd = Math.max(earlierEnd, end);
    if (overlaps) continue;
    const pointers: Pointer[] = [];
    const ends: Pointer[] = [];
    let at = start;
    for (let unit = 0; unit < expected.length; unit++) {
      const offset = offsets[at]!;
      const pointer = raw.pointers[offset]!;
      pointers.push(pointer);
      if (expected[unit] === ' ') ends.push(pointer);
      else {
        ends.push(raw.ends[offset]!);
        at++;
      }
    }
    result.push({ id, index: { text: expected, pointers, ends } });
  }
  return result;
}

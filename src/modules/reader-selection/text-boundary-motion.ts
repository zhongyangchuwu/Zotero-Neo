import type { Pointer } from '../../toolkit/reader';
import {
  buildMappedTextIndex,
  mappedTextContains,
  textSegmenter,
  type MappedTextIndex,
  type SourceTextSegment,
} from './token-boundaries';

/** Scientific abbreviations can bridge consecutive Intl sentence boundaries. */
function sentenceOffsets(text: string, forward: boolean): number[] {
  const offsets: number[] = [];
  const sentences = textSegmenter('sentence')?.segment(text);
  if (!sentences) return offsets;
  let start = 0;
  let end = 0;
  for (const sentence of sentences) {
    const length = sentence.segment.trimEnd().length;
    if (!length) continue;
    if (
      end &&
      !/\b(?:(?:Fig|Figs|Eq|Eqs|Sec|Secs|Tab|Ref|Refs|Dr|Prof|Mr|Mrs|Ms)\.|e\.g\.|i\.e\.)$/iu.test(
        text.slice(start, end),
      )
    ) {
      offsets.push(forward ? end : start);
      start = sentence.index;
    } else if (!end) start = sentence.index;
    end = sentence.index + length;
  }
  if (end) offsets.push(forward ? end : start);
  return offsets;
}

/** Resolve boundaries only to real source endpoints, including paragraphs matched across spans, columns or pages. */
export function indexedStructuralTextPosition(
  paragraphs: readonly MappedTextIndex[],
  focus: Pointer,
  direction: 'forward' | 'backward',
  granularity: 'sentence' | 'paragraph',
  currentParagraph?: number,
): Pointer | null {
  return move(
    paragraphs.length,
    (block) => paragraphs[block]!,
    focus,
    direction === 'forward',
    granularity,
    currentParagraph ?? paragraphs.findIndex((index) => mappedTextContains(index, focus)),
  );
}

function move(
  count: number,
  paragraph: (block: number) => MappedTextIndex,
  focus: Pointer,
  forward: boolean,
  granularity: 'sentence' | 'paragraph',
  current: number,
): Pointer | null {
  const step = forward ? 1 : -1;
  for (let block = current; block >= 0 && block < count; block += step) {
    const index = paragraph(block);
    if (!index.text.trim()) continue;
    const offsets =
      granularity === 'paragraph'
        ? [forward ? index.text.length : 0]
        : sentenceOffsets(index.text, forward);
    let order: Map<Text, number> | undefined;
    for (
      let candidate = forward ? 0 : offsets.length - 1;
      candidate >= 0 && candidate < offsets.length;
      candidate += step
    ) {
      const at = offsets[candidate]!;
      const target = forward ? index.ends[at - 1] : index.pointers[at];
      if (!target) continue;
      if (block !== current) return target;
      let comparison = target.offset - focus.offset;
      if (target.textNode !== focus.textNode) {
        if (!order) {
          order = new Map();
          for (let unit = 0; unit < index.pointers.length; unit++) {
            const start = index.pointers[unit]!.textNode;
            const end = index.ends[unit]!.textNode;
            if (!order.has(start)) order.set(start, order.size);
            if (!order.has(end)) order.set(end, order.size);
          }
        }
        comparison = (order.get(target.textNode) ?? -1) - (order.get(focus.textNode) ?? -1);
      }
      if (comparison * step > 0) return target;
    }
  }
  return null;
}

/** Native HTML paragraph fallback keeps the same endpoint policy without guessing PDF paragraph layout. */
export function structuralTextPosition(
  paragraphs: readonly (readonly SourceTextSegment[])[],
  focus: Pointer,
  direction: 'forward' | 'backward',
  granularity: 'sentence' | 'paragraph',
): Pointer | null {
  return move(
    paragraphs.length,
    (block) => buildMappedTextIndex(paragraphs[block]!),
    focus,
    direction === 'forward',
    granularity,
    paragraphs.findIndex((parts) => parts.some((part) => part.textNode === focus.textNode)),
  );
}

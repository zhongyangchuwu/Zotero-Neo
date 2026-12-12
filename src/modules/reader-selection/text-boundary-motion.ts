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

type ParagraphSource = MappedTextIndex | readonly SourceTextSegment[];

/** Resolve boundaries only to real source endpoints, including paragraphs matched across spans, columns or pages. */
export function indexedStructuralTextPosition(
  paragraphs: readonly MappedTextIndex[],
  focus: Pointer,
  direction: 'forward' | 'backward',
  granularity: 'sentence' | 'paragraph',
  currentParagraph?: number,
): Pointer | null {
  return (
    resolveStructuralTextPosition(paragraphs, focus, direction, granularity, currentParagraph) ??
    null
  );
}

/** Undefined means the focus has no admitted paragraph; null means an admitted document edge. */
export function resolveStructuralTextPosition(
  paragraphs: readonly ParagraphSource[],
  focus: Pointer,
  direction: 'forward' | 'backward',
  granularity: 'sentence' | 'paragraph',
  currentParagraph?: number,
): Pointer | null | undefined {
  const indexAt = (block: number): MappedTextIndex => {
    const paragraph = paragraphs[block]!;
    return 'pointers' in paragraph ? paragraph : buildMappedTextIndex(paragraph);
  };
  let origin: MappedTextIndex | undefined;
  const current =
    currentParagraph ??
    paragraphs.findIndex((paragraph, block) => {
      // A native paragraph that cannot contain this node never needs normalization.
      if (
        !('pointers' in paragraph) &&
        !paragraph.some(({ textNode }) => textNode === focus.textNode)
      )
        return false;
      const index = indexAt(block);
      if (!mappedTextContains(index, focus)) return false;
      origin = index;
      return true;
    });
  if (current < 0) return undefined;

  const forward = direction === 'forward';
  const step = forward ? 1 : -1;
  for (let block = current; block >= 0 && block < paragraphs.length; block += step) {
    const index = block === current && origin ? origin : indexAt(block);
    if (!index.text.trim()) continue;
    const offsets = granularity === 'sentence' ? sentenceOffsets(index.text, forward) : null;
    const count = offsets?.length ?? 1;
    let focusUnit: number | undefined;
    for (
      let candidate = forward ? 0 : count - 1;
      candidate >= 0 && candidate < count;
      candidate += step
    ) {
      const unit = offsets
        ? offsets[candidate]! - (forward ? 1 : 0)
        : forward
          ? index.text.length - 1
          : 0;
      const target = (forward ? index.ends : index.pointers)[unit];
      if (!target) continue;
      if (block !== current) return target;
      if (target.textNode === focus.textNode) {
        if ((target.offset - focus.offset) * step > 0) return target;
        continue;
      }
      if (focusUnit === undefined) {
        // At a shared unit, the start node precedes the end node of a split grapheme.
        const spansFocus = (start: Pointer, at: number): boolean =>
          start.textNode === focus.textNode || index.ends[at]!.textNode === focus.textNode;
        focusUnit = forward
          ? index.pointers.findIndex(spansFocus)
          : index.pointers.findLastIndex(spansFocus);
      }
      if ((unit - focusUnit) * step >= 0) return target;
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
  const current = paragraphs.findIndex((parts) =>
    parts.some(({ textNode }) => textNode === focus.textNode),
  );
  return resolveStructuralTextPosition(paragraphs, focus, direction, granularity, current) ?? null;
}

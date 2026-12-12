import type { Pointer } from '../../toolkit/reader';

export interface SourceTextSegment {
  readonly textNode: Text;
  readonly text: string;
}

export interface SourceTextRange {
  readonly start: Pointer;
  readonly end: Pointer;
}

interface TokenTextRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
}

export interface TokenTextSegment extends SourceTextSegment {
  readonly rect?: TokenTextRect;
}

/** Source endpoints are kept per normalized UTF-16 unit, not inferred from matched text length. */
export interface MappedTextIndex {
  readonly text: string;
  readonly pointers: readonly Pointer[];
  readonly ends: readonly Pointer[];
}

/** Source half-open boundaries can start and end in different nodes of one grapheme. */
export function mappedTextContains(index: MappedTextIndex, pointer: Pointer): boolean {
  const { textNode, offset } = pointer;
  const start = index.pointers.find((p) => p.textNode === textNode);
  const end = index.ends.findLast((p) => p.textNode === textNode);
  return (
    !!(start || end) && offset >= (start?.offset ?? 0) && offset <= (end?.offset ?? textNode.length)
  );
}

export interface TokenTextIndex extends MappedTextIndex {
  readonly tokenBreaks?: readonly number[];
}

export interface TokenBoundary {
  readonly start: number;
  readonly end: number;
  readonly kind: 'word' | 'symbol';
}

interface Grapheme {
  readonly segment: string;
  readonly index: number;
}

export function textSegmenter(
  granularity: 'grapheme' | 'word' | 'sentence',
): Intl.Segmenter | undefined {
  if (typeof Intl.Segmenter === 'function') return new Intl.Segmenter(undefined, { granularity });
}

function* graphemes(value: string, segmenter?: Intl.Segmenter): Iterable<Grapheme> {
  if (segmenter) {
    yield* segmenter.segment(value);
    return;
  }
  // Zotero supplies Intl.Segmenter; the fallback keeps at least each code point intact.
  let index = 0;
  for (const segment of value) {
    yield { segment, index };
    index += segment.length;
  }
}

/** Preserve exact source edges when complete graphemes normalize across text nodes. */
export function buildMappedTextIndex(segments: readonly SourceTextSegment[]): MappedTextIndex {
  return buildTextIndex(segments);
}

function buildTextIndex(
  segments: readonly SourceTextSegment[],
  breaksBefore?: Set<Text>,
): TokenTextIndex {
  const source = segments.map(({ text }) => text).join('');
  let segmentIndex = 0;
  let segmentStart = 0;
  // Both endpoints advance through the source; do not allocate one Pointer per input unit.
  const sourcePointer = (offset: number, after: number): Pointer => {
    let segment = segments[segmentIndex]!;
    while (offset >= segmentStart + segment.text.length) {
      segmentStart += segment.text.length;
      segment = segments[++segmentIndex]!;
    }
    return { textNode: segment.textNode, offset: offset - segmentStart + after };
  };
  const output: string[] = [];
  const pointers: Pointer[] = [];
  const ends: Pointer[] = [];
  let tokenBreaks: number[] | undefined;
  const emit = (value: string, start: Pointer, end: Pointer): void => {
    if (breaksBefore?.size && breaksBefore.delete(start.textNode) && pointers.length)
      (tokenBreaks ??= []).push(pointers.length);
    output.push(value);
    for (let offset = 0; offset < value.length; offset++) {
      pointers.push(start);
      ends.push(end);
    }
  };
  let pendingWhitespace: { start: Pointer; end: Pointer } | null = null;

  for (const grapheme of graphemes(source, textSegmenter('grapheme'))) {
    const start = sourcePointer(grapheme.index, 0);
    const end = sourcePointer(grapheme.index + grapheme.segment.length - 1, 1);
    for (const character of grapheme.segment.normalize('NFKC')) {
      if (/^\s$/u.test(character)) {
        if (output.length) {
          if (!pendingWhitespace) pendingWhitespace = { start, end };
          else pendingWhitespace.end = end;
        }
        continue;
      }
      if (pendingWhitespace) {
        emit(' ', pendingWhitespace.start, pendingWhitespace.end);
        pendingWhitespace = null;
      }
      emit(character, start, end);
    }
  }
  const index = { text: output.join(''), pointers, ends };
  return tokenBreaks ? { ...index, tokenBreaks } : index;
}

/** Converts a normalized half-open range back to an exact DOM Selection range. */
export function mappedTextRange(
  index: MappedTextIndex,
  start: number,
  end: number,
): SourceTextRange | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return null;
  const first = index.pointers[start];
  const last = index.ends[end - 1];
  return first && last ? { start: first, end: last } : null;
}

/** Local word boundaries; punctuation and symbols remain independently selectable. */
export function tokenBoundaries(text: string): TokenBoundary[] {
  return splitTokens(text);
}

function splitTokens(text: string, breaks?: readonly number[]): TokenBoundary[] {
  const boundaries: TokenBoundary[] = [];
  let nextBreak = 0;
  const append = (start: number, end: number, kind: TokenBoundary['kind']): void => {
    while (breaks && nextBreak < breaks.length && breaks[nextBreak]! < end) {
      const boundary = breaks[nextBreak++]!;
      if (boundary <= start) continue;
      boundaries.push({ start, end: boundary, kind });
      start = boundary;
    }
    boundaries.push({ start, end, kind });
  };
  const words = textSegmenter('word')?.segment(text);
  let characters: Intl.Segmenter | undefined;
  for (const part of words ?? [{ segment: text, index: 0 }]) {
    if ('isWordLike' in part && part.isWordLike) {
      append(part.index, part.index + part.segment.length, 'word');
    } else if (!/^\s+$/u.test(part.segment)) {
      characters ??= textSegmenter('grapheme');
      for (const piece of graphemes(part.segment, characters)) {
        if (/^\s+$/u.test(piece.segment)) continue;
        const start = part.index + piece.index;
        append(start, start + piece.segment.length, 'symbol');
      }
    }
  }
  return boundaries;
}

/** Visual gaps separate PDF words without inserting characters into the literal search index. */
function separatePdfSpans(previous: TokenTextRect, next: TokenTextRect): boolean {
  const overlap = Math.max(
    0,
    Math.min(previous.bottom, next.bottom) - Math.max(previous.top, next.top),
  );
  const height = Math.max(1, Math.min(previous.height, next.height));
  if (overlap < height * 0.35) return true;
  if (next.left - previous.right > Math.max(2, height * 0.25)) return true;
  return next.left < previous.left - Math.max(2, height * 0.3);
}

/** Builds an ephemeral source map shared by Flash and local token motions. */
export function buildTokenTextIndex(segments: readonly TokenTextSegment[]): TokenTextIndex {
  let breaksBefore: Set<Text> | undefined;
  for (let position = 1; position < segments.length; position += 1) {
    const previous = segments[position - 1]!.rect;
    const current = segments[position]!;
    if (previous && current.rect && separatePdfSpans(previous, current.rect))
      (breaksBefore ??= new Set()).add(current.textNode);
  }
  return buildTextIndex(segments, breaksBefore);
}

/** Splits linguistic tokens at genuine visual PDF span boundaries. */
export function indexedTokenBoundaries(index: TokenTextIndex): TokenBoundary[] {
  return splitTokens(index.text, index.tokenBreaks);
}

/** Expands a partial literal match or phrase to every intersecting complete token. */
export function tokenRangeCovering(
  tokens: readonly TokenBoundary[],
  start: number,
  end: number,
): { readonly start: number; readonly end: number } | null {
  if (!(end > start)) return null;
  // Token boundaries are ordered and disjoint, so both intersection limits are monotone.
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tokens[mid]!.end <= start) low = mid + 1;
    else high = mid;
  }
  const first = tokens[low];
  if (!first || first.start >= end) return null;
  high = tokens.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tokens[mid]!.start < end) low = mid + 1;
    else high = mid;
  }
  return { start: first.start, end: tokens[low - 1]!.end };
}

import type { Pointer } from '../../toolkit/reader';

export interface SourceTextSegment {
  readonly textNode: Text;
  readonly text: string;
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

export function mappedTextContains(index: MappedTextIndex, pointer: Pointer): boolean {
  const first = index.pointers.find((p) => p.textNode === pointer.textNode);
  const last = index.ends.findLast((p) => p.textNode === pointer.textNode);
  return !!first && !!last && pointer.offset >= first.offset && pointer.offset <= last.offset;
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

function* graphemes(value: string): Iterable<Grapheme> {
  if (typeof Intl.Segmenter === 'function') {
    for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value))
      yield { segment: part.segment, index: part.index };
    return;
  }
  // Only a conservative fallback. Zotero 10's Gecko should supply Intl.Segmenter.
  let index = 0;
  for (const segment of value) {
    yield { segment, index };
    index += segment.length;
  }
}

/**
 * The PDF text layer splits glyphs across Text nodes. Normalize complete grapheme clusters
 * across nodes before storing the exact source start/end for each resulting UTF-16 unit.
 */
export function buildMappedTextIndex(segments: readonly SourceTextSegment[]): MappedTextIndex {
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
  const emit = (value: string, start: Pointer, end: Pointer): void => {
    for (let offset = 0; offset < value.length; offset += 1) {
      output.push(value[offset]!);
      pointers.push(start);
      ends.push(end);
    }
  };
  let pendingWhitespace: { start: Pointer; end: Pointer } | null = null;

  for (const grapheme of graphemes(source)) {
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
  return { text: output.join(''), pointers, ends };
}

/** Converts a normalized half-open range back to an exact DOM Selection range. */
export function mappedTextRange(
  index: MappedTextIndex,
  start: number,
  end: number,
): { readonly start: Pointer; readonly end: Pointer } | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return null;
  const first = index.pointers[start];
  const last = index.ends[end - 1];
  return first && last ? { start: first, end: last } : null;
}

/** Local word boundaries; punctuation and symbols remain independently selectable. */
export function tokenBoundaries(text: string): TokenBoundary[] {
  const boundaries: TokenBoundary[] = [];
  if (typeof Intl.Segmenter !== 'function') {
    // Without the host segmenter, preserve every grapheme without guessing word boundaries.
    for (const part of graphemes(text)) {
      if (!/^\s+$/u.test(part.segment))
        boundaries.push({
          start: part.index,
          end: part.index + part.segment.length,
          kind: 'symbol',
        });
    }
    return boundaries;
  }

  const words = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text);
  let characters: Intl.Segmenter | undefined;
  for (const part of words) {
    if (part.isWordLike) {
      boundaries.push({ start: part.index, end: part.index + part.segment.length, kind: 'word' });
      continue;
    }
    if (/^\s+$/u.test(part.segment)) continue;
    characters ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    for (const piece of characters.segment(part.segment)) {
      if (/^\s+$/u.test(piece.segment)) continue;
      const start = part.index + piece.index;
      boundaries.push({ start, end: start + piece.segment.length, kind: 'symbol' });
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
  const index = buildMappedTextIndex(segments);
  const breaksBefore = new Set<Text>();
  for (let position = 1; position < segments.length; position += 1) {
    const previous = segments[position - 1]!.rect;
    const current = segments[position]!;
    if (previous && current.rect && separatePdfSpans(previous, current.rect))
      breaksBefore.add(current.textNode);
  }
  const tokenBreaks: number[] = [];
  for (let offset = 0; offset < index.pointers.length && breaksBefore.size; offset += 1) {
    if (breaksBefore.delete(index.pointers[offset]!.textNode) && offset > 0)
      tokenBreaks.push(offset);
  }
  return tokenBreaks.length ? { ...index, tokenBreaks } : index;
}

/** Splits linguistic tokens at genuine visual PDF span boundaries. */
export function indexedTokenBoundaries(index: TokenTextIndex): TokenBoundary[] {
  const tokens = tokenBoundaries(index.text);
  const breaks = index.tokenBreaks;
  if (!breaks?.length) return tokens;

  const parts: TokenBoundary[] = [];
  let nextBreak = 0;
  for (const token of tokens) {
    let start = token.start;
    while (nextBreak < breaks.length && breaks[nextBreak]! < token.end) {
      const boundary = breaks[nextBreak++]!;
      if (boundary <= start) continue;
      parts.push({ start, end: boundary, kind: token.kind });
      start = boundary;
    }
    parts.push(start === token.start ? token : { start, end: token.end, kind: token.kind });
  }
  return parts;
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

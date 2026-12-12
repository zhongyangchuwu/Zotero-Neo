import type { PdfWindow } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';
import { readerTextSpans, type ReaderTextSpan } from '../../toolkit/reader';
import { isDeadObject } from '../../platform/cross-compartment';
import {
  buildTokenTextIndex,
  indexedTokenBoundaries,
  mappedTextRange,
  type SourceTextRange,
  type TokenTextSegment,
} from './token-boundaries';

export type SourceToken = SourceTextRange;

export interface DirectedTokenSelection {
  readonly anchor: Pointer;
  readonly focus: Pointer;
}

export function isTextNode(node: Node | null): node is Text {
  return !!node && !isDeadObject(node) && node.nodeType === 3;
}

export function textPointer(node: Node | null, offset: number): Pointer | null {
  return isTextNode(node) ? { textNode: node, offset } : null;
}

export function liveTextPointer(pointer: Pointer | null, document: Document): pointer is Pointer {
  if (!pointer) return false;
  const { textNode, offset } = pointer;
  return (
    !isDeadObject(textNode) &&
    textNode.isConnected &&
    textNode.ownerDocument === document &&
    offset >= 0 &&
    offset <= textNode.length
  );
}

export function setTextSelection(selection: Selection, anchor: Pointer, focus: Pointer): void {
  selection.setBaseAndExtent(anchor.textNode, anchor.offset, focus.textNode, focus.offset);
}

export function sameTextPointer(left: Pointer, right: Pointer): boolean {
  return left.textNode === right.textNode && left.offset === right.offset;
}

/** Returns NaN for disconnected nodes; no order is invented across replaced documents. */
export function compareTextPointers(left: Pointer, right: Pointer): number {
  if (left.textNode === right.textNode) return left.offset - right.offset;
  const position = left.textNode.compareDocumentPosition(right.textNode);
  if (position & 1) return Number.NaN;
  if (position & 4) return -1;
  if (position & 2) return 1;
  return Number.NaN;
}

/** A target straddling a partial native anchor keeps the current direction. */
export function tokenFocusUsesStart(
  { start, end }: SourceToken,
  anchor: Pointer,
  forward: boolean,
): boolean {
  return (
    compareTextPointers(end, anchor) <= 0 || (!forward && compareTextPointers(start, anchor) < 0)
  );
}

/** Maps complete tokens back to source glyphs, merging units sharing one NFKC source glyph. */
export function sourceTokens(segments: readonly TokenTextSegment[]): SourceToken[] {
  const index = buildTokenTextIndex(segments);
  const tokens: SourceToken[] = [];
  for (const token of indexedTokenBoundaries(index)) {
    const range = mappedTextRange(index, token.start, token.end);
    if (!range) continue;
    const previous = tokens.at(-1);
    if (
      previous &&
      sameTextPointer(previous.start, range.start) &&
      sameTextPointer(previous.end, range.end)
    )
      continue;
    tokens.push(range);
  }
  return tokens;
}

/** Keep both endpoints and their adjacent semantic paragraphs, retaining DOM order across a distant anchor. */
export function tokenTextNeighborhood(
  spans: readonly ReaderTextSpan[],
  relevant: readonly Pointer[],
  radius = 1,
): readonly ReaderTextSpan[] {
  if (!relevant.length) return spans;
  const ordered = new Set<object>();
  for (const span of spans) {
    if (!span.paragraph) return spans;
    if (span.text.trim()) ordered.add(span.paragraph);
  }
  const paragraphs = [...ordered];
  const selected = new Set<object>();
  for (const pointer of relevant) {
    const paragraph = spans.find((span) => span.textNode === pointer.textNode)?.paragraph;
    if (!paragraph) return spans;
    const index = paragraphs.indexOf(paragraph);
    if (index < 0) return spans;
    for (
      let at = Math.max(0, index - radius);
      at <= Math.min(paragraphs.length - 1, index + radius);
      at++
    )
      selected.add(paragraphs[at]!);
  }
  return spans.filter((span) => span.paragraph && selected.has(span.paragraph));
}

/** Snapshot existing source nodes only; Reading Mode never tokenizes the whole document for a local motion. */
export function readerTokens(
  window: PdfWindow,
  relevant: readonly Pointer[] = [],
  source = readerTextSpans(window),
): SourceToken[] {
  const spans = tokenTextNeighborhood(source, relevant);
  if (!spans.length || spans.some((span) => !span.paragraph)) return sourceTokens(spans);
  const tokens: SourceToken[] = [];
  let paragraph: object | undefined;
  let parts: ReaderTextSpan[] = [];
  for (const span of spans) {
    if (parts.length && span.paragraph !== paragraph) {
      tokens.push(...sourceTokens(parts));
      parts = [];
    }
    parts.push(span);
    paragraph = span.paragraph;
  }
  tokens.push(...sourceTokens(parts));
  return tokens;
}

/** Half-open endpoints choose the selected token, and whitespace never becomes its own stop. */
export function tokenAtPointer(
  tokens: readonly SourceToken[],
  pointer: Pointer,
  edge: 'start' | 'end',
): number | null {
  let previous: number | null = null;
  for (const [index, token] of tokens.entries()) {
    const start = compareTextPointers(pointer, token.start);
    const end = compareTextPointers(pointer, token.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (edge === 'start' ? start >= 0 && end < 0 : start > 0 && end <= 0) return index;
    if (start < 0 || (start === 0 && edge === 'end'))
      return edge === 'start' ? index : (previous ?? index);
    previous = index;
  }
  return previous;
}

/**
 * Keeps an intact anchor token included when a motion crosses it, so a one-token selection
 * never collapses. An adopted partial native anchor stays exact for character-level editing.
 */
function tokenSelectionResolver(
  tokens: readonly SourceToken[],
  anchor: Pointer,
  comparison: number,
): ((targetIndex: number) => DirectedTokenSelection | null) | null {
  if (!Number.isFinite(comparison)) return null;
  const forward = comparison <= 0;
  const anchorIndex = tokenAtPointer(tokens, anchor, forward ? 'start' : 'end') ?? -1;
  const candidate = tokens[anchorIndex];
  const intact =
    candidate && sameTextPointer(anchor, forward ? candidate.start : candidate.end)
      ? candidate
      : null;
  return (targetIndex) => {
    const target = tokens[targetIndex];
    if (!target) return null;
    const backward = intact
      ? targetIndex < anchorIndex || (targetIndex === anchorIndex && !forward)
      : tokenFocusUsesStart(target, anchor, forward);
    return {
      anchor: intact ? (backward ? intact.end : intact.start) : anchor,
      focus: backward ? target.start : target.end,
    };
  };
}

export function selectionToToken(
  tokens: readonly SourceToken[],
  anchor: Pointer,
  focus: Pointer,
  targetIndex: number,
): DirectedTokenSelection | null {
  const resolve = tokenSelectionResolver(tokens, anchor, compareTextPointers(anchor, focus));
  return resolve?.(targetIndex) ?? null;
}

/** Projects visual-line stops in linear time, resolving the fixed anchor only once. */
export function tokenSelectionChoices(
  tokens: readonly SourceToken[],
  anchor: Pointer,
  focus: Pointer,
): DirectedTokenSelection[] {
  const resolve = tokenSelectionResolver(tokens, anchor, compareTextPointers(anchor, focus));
  if (!resolve) return [];
  const choices: DirectedTokenSelection[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const choice = resolve(index);
    if (choice) choices.push(choice);
  }
  return choices;
}

/** Resolves one horizontal token step without stopping at inter-token whitespace. */
export function horizontalTokenSelection(
  tokens: readonly SourceToken[],
  anchor: Pointer,
  focus: Pointer,
  direction: -1 | 1,
): DirectedTokenSelection | null {
  const comparison = compareTextPointers(anchor, focus);
  if (comparison === 0) {
    const index = tokenAtPointer(tokens, focus, direction < 0 ? 'end' : 'start');
    const token = index === null ? null : tokens[index];
    return token
      ? {
          anchor: direction < 0 ? token.end : token.start,
          focus: direction < 0 ? token.start : token.end,
        }
      : null;
  }
  if (!Number.isFinite(comparison)) return null;
  const active = tokenAtPointer(tokens, focus, comparison < 0 ? 'end' : 'start');
  return active === null
    ? null
    : (tokenSelectionResolver(tokens, anchor, comparison)?.(active + direction) ?? null);
}

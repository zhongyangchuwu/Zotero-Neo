import { readerReadingMode, readerTextSpans, type ReaderTextSpan } from '../../toolkit/reader';
import type { PdfWindow } from '../../reader/types';
import type { Pointer } from '../../toolkit/reader';
import type { DirectedTokenSelection } from './token-motion';

type TextRect = ReaderTextSpan['rect'];
type VisualLine = { textNode: Text; rect: TextRect }[];
type TextStop = Pointer | DirectedTokenSelection;

interface VerticalTextMotion {
  readonly pointer: Pointer;
  readonly preferredX: number;
  readonly selection?: DirectedTokenSelection;
}

function validRect(rect: TextRect): boolean {
  return (
    rect.height > 0 &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.bottom) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  );
}

/** One scratch range per geometry operation; glyphs may fall back to the PDF.js span box. */
export function textGeometry(document: Document, mode: 'caret' | 'glyph') {
  let range: Range | undefined;
  return (textNode: Text, offset: number): TextRect | null => {
    try {
      range ??= document.createRange();
      const length = textNode.length;
      const start = Math.min(offset, length);
      range.setStart(textNode, start);
      if (mode === 'glyph') range.setEnd(textNode, Math.min(length, start + 1));
      else range.collapse(true);
      const rect = range.getBoundingClientRect();
      if (validRect(rect)) return rect;
      if (mode === 'glyph') {
        const parent = textNode.parentElement?.getBoundingClientRect();
        if (parent && validRect(parent)) return parent;
      }
    } catch {
      // PDF.js can discard the text layer while a range is being measured.
    }
    return null;
  };
}

function sameVisualLine(left: TextRect, right: TextRect): boolean {
  const height = Math.max(1, Math.min(left.height, right.height));
  const overlap = Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top);
  return (
    overlap >= height * 0.3 ||
    Math.abs((left.top + left.bottom) / 2 - (right.top + right.bottom) / 2) <=
      Math.max(2, height * 0.25)
  );
}

function textLines(
  document: Document,
  reflow: boolean,
  spans: readonly ReaderTextSpan[],
): VisualLine[] {
  const lines: VisualLine[] = [];
  const append = (textNode: Text, rect: TextRect): void => {
    const geometry = { textNode, rect };
    const current = lines.at(-1);
    if (current?.some((entry) => sameVisualLine(entry.rect, rect))) current.push(geometry);
    else lines.push([geometry]);
  };
  let range: Range | undefined;
  for (const { textNode, rect } of spans) {
    if (!reflow) {
      append(textNode, rect);
      continue;
    }
    range ??= document.createRange();
    range.selectNodeContents(textNode);
    const rectangles = range.getClientRects();
    if (!rectangles) continue;
    for (let i = 0; i < rectangles.length; i++) {
      const rectangle = rectangles[i]!;
      if (validRect(rectangle)) append(textNode, rectangle);
    }
  }
  return lines;
}

function lineBounds(line: VisualLine): { left: number; right: number } {
  let left = Infinity;
  let right = -Infinity;
  for (const { rect } of line) {
    left = Math.min(left, rect.left);
    right = Math.max(right, rect.right);
  }
  return { left, right };
}

/**
 * Move in DOM reading order through visual lines, keeping the unsnapped preferred X.
 * Only translated columns change that preference. Token motions may skip lines without stops.
 */
export function verticalTextPosition(
  pdfWindow: PdfWindow,
  pointer: Pointer,
  direction: -1 | 1,
  preferredX: number | null,
  allowedStops?: readonly TextStop[],
  spans = readerTextSpans(pdfWindow),
): VerticalTextMotion | null {
  const document = pdfWindow.document;
  const lines = textLines(document, readerReadingMode(pdfWindow), spans);
  const measure = textGeometry(document, 'caret');
  const caret = measure(pointer.textNode, pointer.offset);
  let lineIndex = -1;
  let currentRect = caret;
  for (const [index, line] of lines.entries()) {
    const span = line.find(
      ({ textNode, rect }) =>
        textNode === pointer.textNode && (!caret || sameVisualLine(caret, rect)),
    );
    if (span) {
      lineIndex = index;
      currentRect ??= span.rect;
      break;
    }
  }
  if (lineIndex < 0 || !currentRect) return null;
  const sourceX = preferredX ?? currentRect.left;
  const source = lineBounds(lines[lineIndex]!);
  const stops = allowedStops && new Map<Text, TextStop[]>();
  if (stops && allowedStops) {
    for (const stop of allowedStops) {
      const { textNode } = 'focus' in stop ? stop.focus : stop;
      const list = stops.get(textNode);
      if (list) list.push(stop);
      else stops.set(textNode, [stop]);
    }
  }
  for (let i = lineIndex + direction; i >= 0 && i < lines.length; i += direction) {
    const line = lines[i]!;
    const target = lineBounds(line);
    const disjoint = target.left > source.right || source.left > target.right;
    const x = disjoint
      ? target.left +
        Math.min(
          Math.max(0, sourceX - source.left),
          Math.max(0, source.right - source.left),
          Math.max(0, target.right - target.left),
        )
      : sourceX;
    let best: TextStop | undefined;
    let nearest = Infinity;
    for (const { textNode, rect } of line) {
      const choices = stops?.get(textNode);
      const count = stops ? (choices?.length ?? 0) : textNode.length + 1;
      for (let j = 0; j < count; j++) {
        const choice = choices?.[j];
        const offset = choice ? ('focus' in choice ? choice.focus : choice).offset : j;
        const point = measure(textNode, offset);
        if (!point || !sameVisualLine(point, rect)) continue;
        const distance = Math.abs(point.left - x);
        if (best && !(distance < nearest)) continue;
        nearest = distance;
        best = choice ?? { textNode, offset };
      }
    }
    if (best)
      return 'focus' in best
        ? { pointer: best.focus, preferredX: x, selection: best }
        : { pointer: best, preferredX: x };
    if (!stops) return null;
  }
  return null;
}

import { union } from './model.ts';
import type { Box, Kind, Mention, VisualItem } from './model.ts';
import type { PdfSource, PdfTextRun } from './pdf.ts';

interface PlacedRun {
  run: PdfTextRun;
  axis: number;
  row: number;
  start: number;
  end: number;
}
interface Line {
  axis: number;
  row: number;
  start: number;
  end: number;
  height: number;
  runs: PlacedRun[];
}
interface Piece {
  run: PdfTextRun;
  line: Line;
  start: number;
  end: number;
}
interface Block {
  lines: Line[];
  last: Line;
}

const HAN_START = /^\p{Script=Han}/u;
const HAN_END = /\p{Script=Han}$/u;
const EQUATION_NUMBER = String.raw`(?:[A-ZＡ-Ｚａ-ｚ]\s*)?[0-9０-９]+(?:[.．][0-9０-９]+)*[a-zＡ-Ｚａ-ｚ]?|[IVXLCDM]+|[Ⅰ-ⅿ]+|[〇零一二三四五六七八九十百千两兩]+`;
const EQUATION_PARENS = String.raw`[（(]\s*(?:${EQUATION_NUMBER})(?:[-–—−][0-9０-９]+)?\s*[)）]`;
const PREFIX = new RegExp(
  String.raw`(?<![A-Za-z0-9_])(?:fig(?:ure)?s?|tables?|eq(?:uation)?s?)(?![A-Za-z])(?:\s*[.．])?|${EQUATION_PARENS}\s*式|[图圖表]|公式|方程(?:式)?|式`,
  'giu',
);
const LABEL =
  /\s*((?:[A-Z]\s*)?[0-9０-９]+(?:[.．][0-9０-９]+)*[a-z]?|[IVXLCDM]+|[Ⅰ-ⅿ]+|[〇零一二三四五六七八九十百千两兩]+)(?![A-Za-z0-9０-９])(?:\s*[（(]\s*[a-z]\s*[）)])?/iuy;
const EQUATION_LABEL = new RegExp(
  String.raw`\s*(${EQUATION_PARENS}|(?:${EQUATION_NUMBER})(?![A-Za-zＡ-Ｚａ-ｚ0-9０-９]))`,
  'iuy',
);
const COMPOUND = /[-–]([0-9０-９]+)(?![A-Za-z0-9０-９])/uy;
const SEPARATOR =
  /\s*(?:[,，、]\s*(?:(?:and|or)\b\s*)?|[\u0026/–—−~～-]|(?:and|or|to)\b|[和及与與或至])/iuy;
const ABBREVIATION = /\b(?:figs?|tables?|e\.g|i\.e|et al|cf|vs|eqs?|refs?|no)\.$/i;

function place(run: PdfTextRun): PlacedRun {
  const [x, y, u, v] = run.baseline;
  if (Math.abs(u - x) >= Math.abs(v - y)) {
    return u >= x
      ? { run, axis: 0, row: y, start: x, end: u }
      : { run, axis: 2, row: -y, start: -x, end: -u };
  }
  return v >= y
    ? { run, axis: 1, row: -x, start: y, end: v }
    : { run, axis: 3, row: x, start: -y, end: -v };
}

function linesOf(runs: readonly PdfTextRun[]): Line[] {
  const placed = runs
    .map(place)
    .sort((a, b) => a.axis - b.axis || a.row - b.row || a.start - b.start);
  const lines: Line[] = [];
  for (let i = 0; i < placed.length; ) {
    // Baseline buckets may span both columns; split them on physical gaps before
    // combining lines into reading blocks, independent of PDF paint order.
    let anchor = placed[i];
    let end = i + 1;
    for (; end < placed.length; end++) {
      const next = placed[end];
      if (
        next.axis !== anchor.axis ||
        next.row - anchor.row > Math.max(1, 0.45 * Math.max(next.run.height, anchor.run.height))
      )
        break;
      if (next.run.height > anchor.run.height) anchor = next;
    }
    const row = placed.slice(i, end).sort((a, b) => a.start - b.start);
    i = end;
    let line: Line | undefined;
    let prev: PlacedRun | undefined;
    for (const piece of row) {
      const gap = line ? piece.start - line.end : 0;
      const height = Math.max(prev?.run.height ?? 0, piece.run.height);
      if (
        !line ||
        gap > Math.max(12, 1.8 * height) ||
        (prev?.run.hasEOL && gap > Math.max(6, 0.85 * height))
      ) {
        line = {
          axis: piece.axis,
          row: piece.row,
          start: piece.start,
          end: piece.end,
          height: piece.run.height,
          runs: [],
        };
        lines.push(line);
      }
      line.end = Math.max(line.end, piece.end);
      if (piece.run.height > line.height) {
        line.height = piece.run.height;
        line.row = piece.row;
      }
      line.runs.push(piece);
      prev = piece;
    }
  }
  return lines.sort((a, b) => a.axis - b.axis || a.row - b.row || a.start - b.start);
}

function blocksOf(lines: Line[]): Block[] {
  const blocks: Block[] = [];
  let active: Block[] = [];
  for (const line of lines) {
    active = active.filter(
      ({ last }) =>
        last.axis === line.axis && line.row - last.row <= 2.1 * Math.max(last.height, line.height),
    );
    let closest: Block | undefined;
    let distance = Infinity;
    for (const block of active) {
      const { last } = block;
      const delta = line.row - last.row;
      if (delta < 0.55 * Math.min(line.height, last.height)) continue;
      const overlap = Math.min(line.end, last.end) - Math.max(line.start, last.start);
      const indent = Math.abs(line.start - last.start);
      const fontHeight = Math.max(line.height, last.height);
      if (
        overlap <= 0 ||
        (indent > 2.5 * fontHeight &&
          overlap < 0.5 * Math.min(line.end - line.start, last.end - last.start))
      )
        continue;
      if (
        indent > 0.7 * fontHeight &&
        line.start > last.start &&
        /[.!?。！？]\s*$/.test(last.runs.at(-1)?.run.text ?? '')
      )
        continue;
      const score = delta + indent * 0.5;
      if (score < distance) {
        closest = block;
        distance = score;
      }
    }
    if (closest) {
      closest.lines.push(line);
      closest.last = line;
    } else {
      const block: Block = { lines: [line], last: line };
      blocks.push(block);
      active.push(block);
    }
  }
  return blocks;
}

function needsSpace(left: string, right: string, gap: number, height: number): boolean {
  return (
    left.length > 0 &&
    right.length > 0 &&
    gap > Math.max(0.6, height * 0.115) &&
    !/\s$/.test(left) &&
    !/^\s/u.test(right) &&
    !(HAN_END.test(left) && HAN_START.test(right)) &&
    !/^[,;!?，。；！？、）)]/.test(right)
  );
}

function blockText(block: Block): { text: string; pieces: Piece[] } {
  let text = '';
  const pieces: Piece[] = [];
  for (const line of block.lines) {
    let prev: PlacedRun | undefined;
    for (const part of line.runs) {
      if (needsSpace(text, part.run.text, prev ? part.start - prev.end : Infinity, line.height))
        text += ' ';
      const start = text.length;
      text += part.run.text;
      pieces.push({ run: part.run, line, start, end: text.length });
      prev = part;
    }
  }
  return { text, pieces };
}

function covered(box: Box, area: Box, threshold = 0.5): boolean {
  const w = Math.min(box[2], area[2]) - Math.max(box[0], area[0]);
  const h = Math.min(box[3], area[3]) - Math.max(box[1], area[1]);
  return w > 0 && h > 0 && w * h >= threshold * (box[2] - box[0]) * (box[3] - box[1]);
}

function referenceBoxes(pieces: Piece[], from: number, to: number): Box[] {
  const boxes: Box[] = [];
  let line: Line | undefined;
  for (const piece of pieces) {
    if (piece.end <= from) continue;
    if (piece.start >= to) break;
    const start = Math.max(0, from - piece.start),
      end = Math.min(piece.run.text.length, to - piece.start);
    if (!piece.run.text.slice(start, end).trim()) continue;
    const box = piece.run.range(start, end);
    if (line === piece.line) boxes[boxes.length - 1] = union([boxes[boxes.length - 1], box])!;
    else {
      line = piece.line;
      boxes.push(box);
    }
  }
  return boxes;
}

function normalizeLabel(value: string, kind: Kind): string {
  let label = value.normalize('NFKC').trim();
  if (kind === 'equation')
    label = label
      .replace(/^(?:EQ(?:UATION)?\s*\.?|公式|方程(?:式)?|式)\s*/i, '')
      .replace(/\s*式$/u, '');
  else
    label = label.replace(/^(?:FIG(?:URE)?\.?|TABLE|[图圖表])\s*(?=\(|[A-Z]?\d|[IVXLCDM]+$)/i, '');
  label = label.replace(/^\((.+)\)$/, '$1');
  if (kind !== 'equation') label = label.replace(/[\s(].*?[)]$/, '');
  return label.replace(/\s+/g, '').replace(/[–—−]/g, '-').toUpperCase();
}

function numericLabel(label: string): string {
  if (/^\d+$/.test(label)) return label.replace(/^0+(?=\d)/, '');
  if (label && /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(label)) {
    const units: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    let n = 0;
    for (let i = 0; i < label.length; i++)
      n += units[label[i]] < units[label[i + 1]] ? -units[label[i]] : units[label[i]];
    return `${n}`;
  }
  if (/^[〇零一二三四五六七八九十百千两兩]+$/.test(label)) {
    const digits = '零一二三四五六七八九';
    const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
    let total = 0,
      pending: number | undefined;
    for (const char of label.replace(/〇/g, '零').replace(/[两兩]/g, '二')) {
      if (char in units) {
        total += (pending ?? 1) * units[char];
        pending = undefined;
      } else pending = (pending ?? 0) * 10 + digits.indexOf(char);
    }
    return `${total + (pending ?? 0)}`;
  }
  return label;
}

function catalog(items: VisualItem[]) {
  const exact = new Map<string, VisualItem[]>(),
    numeric = new Map<string, VisualItem[]>();
  for (const item of items) {
    const label = normalizeLabel(item.label, item.kind);
    for (const [map, key] of [
      [exact, `${item.kind}:${label}`],
      [numeric, `${item.kind}:${numericLabel(label)}`],
    ] as const) {
      const group = map.get(key);
      if (group) group.push(item);
      else map.set(key, [item]);
    }
  }
  return (kind: Kind, token: string): VisualItem[] | undefined => {
    const label = normalizeLabel(token, kind);
    const base = kind === 'equation' ? label : label.replace(/(\d)[A-Z]$/, '$1');
    return (
      exact.get(`${kind}:${label}`) ??
      numeric.get(`${kind}:${numericLabel(label)}`) ??
      (base === label
        ? undefined
        : (exact.get(`${kind}:${base}`) ?? numeric.get(`${kind}:${numericLabel(base)}`)))
    );
  };
}

function sentenceBreaks(text: string): number[] {
  const breaks = [0];
  let previous = '';
  for (const { segment, index } of new Intl.Segmenter(undefined, {
    granularity: 'sentence',
  }).segment(text)) {
    if (index && !ABBREVIATION.test(previous.trimEnd())) breaks.push(index);
    previous = segment;
  }
  breaks.push(text.length);
  return breaks;
}

export async function scanMentions(
  pdf: Pick<PdfSource, 'text'>,
  items: VisualItem[],
  pageIndex: number,
): Promise<Map<string, Mention[]>> {
  const mentions = new Map<string, Mention[]>();
  if (!items.length) return mentions;
  const resolve = catalog(items);
  const excluded: Box[] = [];
  for (const item of items)
    if (item.pageIndex === pageIndex) {
      if (item.subjectBox) excluded.push(item.subjectBox);
      else for (const panel of item.subpanels) excluded.push(panel.box);
      if (item.captionBox) excluded.push(item.captionBox);
      excluded.push(...item.footnoteBoxes);
    }
  const runs = await pdf.text(pageIndex);
  const prose = excluded.length
    ? runs.filter((run) => !excluded.some((box) => covered(run.box, box)))
    : runs;
  const prefix = new RegExp(PREFIX);
  const label = new RegExp(LABEL);
  const equationLabel = new RegExp(EQUATION_LABEL);
  const compound = new RegExp(COMPOUND);
  const separator = new RegExp(SEPARATOR);
  for (const block of blocksOf(linesOf(prose))) {
    const { text, pieces } = blockText(block);
    prefix.lastIndex = 0;
    let breaks: number[] | undefined;
    let heading: RegExpExecArray | null;
    while ((heading = prefix.exec(text))) {
      const suffix = /^[（(]/u.test(heading[0]);
      const kind: Kind = /^[f图圖]/i.test(heading[0])
        ? 'figure'
        : suffix || /^(?:eq|公式|方程|式)/i.test(heading[0])
          ? 'equation'
          : 'table';
      let start = heading.index;
      const suffixEnd = suffix ? prefix.lastIndex : 0;
      let cursor = suffix ? start : prefix.lastIndex;
      while (true) {
        equationLabel.lastIndex = label.lastIndex = cursor;
        const part = (kind === 'equation' ? equationLabel : label).exec(text);
        if (!part) break;
        let end = suffixEnd || part.index + part[0].length;
        let targets = resolve(kind, part[1]);
        compound.lastIndex = end;
        const extension = !suffixEnd && compound.exec(text);
        const extendedTargets = extension && resolve(kind, `${part[1]}-${extension[1]}`);
        if (extendedTargets) {
          end = compound.lastIndex;
          targets = extendedTargets;
        }
        if (targets) {
          const boxes = referenceBoxes(pieces, start, end);
          if (boxes.length && !boxes.some((ref) => excluded.some((area) => covered(ref, area)))) {
            breaks ??= sentenceBreaks(text);
            const next = breaks.findIndex((offset) => offset > start);
            let after = next;
            while (breaks[after] < end) after++;
            const mention: Mention = {
              pageIndex,
              boxes,
              text: text.slice(start, end).trim(),
              context: text.trim(),
              sentence: text.slice(breaks[next - 1], breaks[after]).trim(),
            };
            for (const { id } of targets) {
              const group = mentions.get(id);
              if (group) group.push(mention);
              else mentions.set(id, [mention]);
            }
          }
        }
        prefix.lastIndex = end;
        if (suffixEnd) break;
        separator.lastIndex = end;
        if (!separator.exec(text)) break;
        start = separator.lastIndex;
        while (/\s/u.test(text[start] ?? '')) start++;
        cursor = start;
      }
    }
  }
  return mentions;
}

export async function extractBoxText(pdf: PdfSource, pageIndex: number, box: Box): Promise<string> {
  const runs = (await pdf.text(pageIndex)).filter(
    ({ box: run }) => run[0] < box[2] && run[2] > box[0] && run[1] < box[3] && run[3] > box[1],
  );
  const lines = linesOf(runs);
  const results: string[] = [];
  for (const line of lines) {
    let text = '';
    let prev: PlacedRun | undefined;
    for (const part of line.runs) {
      const { run } = part;
      let selected = run.text;
      if (
        !(
          run.box[0] >= box[0] &&
          run.box[1] >= box[1] &&
          run.box[2] <= box[2] &&
          run.box[3] <= box[3]
        )
      ) {
        selected = '';
        let from = 0;
        for (const char of run.text) {
          const to = from + char.length;
          if (covered(run.range(from, to), box, 0.35)) selected += char;
          from = to;
        }
      }
      if (!selected) continue;
      if (needsSpace(text, selected, prev ? part.start - prev.end : Infinity, line.height))
        text += ' ';
      text += selected;
      prev = part;
    }
    if (text.trim()) results.push(text.trim());
  }
  return results.join('\n');
}

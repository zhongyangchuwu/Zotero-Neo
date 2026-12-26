/** @typedef {[number, number, number, number]} Box */
/** @typedef {{ convertToViewportRectangle(box: Box): number[], convertToViewportPoint(x: number, y: number): number[], convertToPdfPoint(x: number, y: number): number[] }} Viewport */
/** @typedef {{ str: string, transform: number[], width: number, fontName: string }} GlyphRun */
/** @typedef {{ items: (GlyphRun | { type: string })[], styles: Record<string, { ascent: number, descent: number, vertical: boolean }> }} TextContent */
/** @typedef {{ text: string, baseline: number, em: number, box: Box }} Run */
/** @typedef {{ baseline: number, em: number, parts: Run[] }} Row */
/** @typedef {{ text: string, baseline: number, em: number, box: Box }} Line */

/** @param {number[]} points @returns {Box} */
function ordered([x1, y1, x2, y2]) {
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

/** Get crop dimensions and a render transform without ever allocating a whole-page canvas.
 * @param {Box} view @param {Viewport} viewport @param {Box} box @param {number} longEdge
 */
export function visualCrop(view, viewport, box, longEdge) {
  /** @type {Box} */
  const clipped = [Math.max(view[0], box[0]), Math.max(view[1], box[1]), Math.min(view[2], box[2]), Math.min(view[3], box[3])];
  if (clipped[2] <= clipped[0] || clipped[3] <= clipped[1]) throw new Error('No renderable PDF region on this page.');
  const [left, top, right, bottom] = ordered(viewport.convertToViewportRectangle(clipped));
  const w = right - left;
  const h = bottom - top;
  const scale = longEdge / Math.max(w, h);
  if (!Number.isFinite(scale) || w <= 0 || h <= 0) throw new Error('Invalid PDF crop transform.');
  return {
    width: w >= h ? longEdge : Math.max(1, Math.ceil(w * scale)),
    height: h >= w ? longEdge : Math.max(1, Math.ceil(h * scale)),
    transform: [scale, 0, 0, scale, -left * scale, -top * scale],
  };
}

/** Project native text and font metrics into upright, y-down reading coordinates.
 * @param {TextContent} content @param {Viewport} viewport @returns {Run[]}
 */
export function visualText(content, viewport) {
  const runs = [];
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim() || item.width <= 0) continue;
    const [a, b, c, d, e, f] = item.transform;
    const style = content.styles[item.fontName];
    const advance = Math.hypot(a, b);
    if (!advance || style?.vertical) continue;
    const [x, y] = viewport.convertToViewportPoint(e, f);
    const [endX, endY] = viewport.convertToViewportPoint(e + a * item.width / advance, f + b * item.width / advance);
    if (Math.abs(endX - x) < 4 * Math.abs(endY - y)) continue;
    const [upX, upY] = viewport.convertToViewportPoint(e + c, f + d);
    const em = y - upY;
    if (em <= 0 || Math.abs(upX - x) > 0.6 * em) continue;
    const ascent = style && style.ascent > 0 ? style.ascent : 0.8;
    const descent = style && style.descent < 0 ? style.descent : -0.2;
    /** @type {Box} */
    const box = [Math.min(x, endX), Math.min(y, endY) - em * ascent, Math.max(x, endX), Math.max(y, endY) - em * descent];
    if (box.every(Number.isFinite) && box[2] > box[0]) runs.push({ text: item.str, box, baseline: y, em });
  }
  return runs;
}

/** @param {Box} a @param {Box} b */
function intersects(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

/** @param {Box} a @param {Box} b */
function include(a, b) {
  a[0] = Math.min(a[0], b[0]);
  a[1] = Math.min(a[1], b[1]);
  a[2] = Math.max(a[2], b[2]);
  a[3] = Math.max(a[3], b[3]);
}

/** @param {Run[]} runs @returns {Line[]} */
function textLines(runs) {
  runs.sort((a, b) => a.baseline - b.baseline || a.box[0] - b.box[0]);
  /** @type {Row[]} */
  const rows = [];
  for (const run of runs) {
    const row = rows.at(-1);
    const em = Math.max(run.em, row?.em ?? 0);
    const gap = run.baseline - (row?.baseline ?? 0);
    // Baseline jitter and a smaller raised run (e.g. the exponent in a unit) share a row.
    if (row && (gap <= 0.22 * em || (row.em < 0.85 * run.em && gap <= 0.5 * em))) {
      row.parts.push(run);
      if (run.em > row.em) {
        row.em = run.em;
        row.baseline = run.baseline;
      }
    } else rows.push({ baseline: run.baseline, em: run.em, parts: [run] });
  }
  /** @type {Line[]} */
  const lines = [];
  for (const { parts, baseline, em } of rows) {
    parts.sort((a, b) => a.box[0] - b.box[0]);
    /** @type {Line | undefined} */
    let line;
    for (const run of parts) {
      const isExponent = run.em < 0.85 * em && baseline - run.baseline > 0.18 * em && /^[0-9]+$/u.test(run.text);
      const text = isExponent ? run.text.replace(/[0-9]/gu, (digit) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(digit)]) : run.text;
      const gap = run.box[0] - (line?.box[2] ?? 0);
      if (!line || gap > 2.5 * em) {
        // A wide blank inside a row usually separates columns, not words of one note.
        line = { baseline, em, text, box: [...run.box] };
        lines.push(line);
      } else {
        if (gap > 0.12 * em && !/^\s/u.test(text) && !/\s$/u.test(line.text)) line.text += ' ';
        line.text += text;
        include(line.box, run.box);
      }
    }
  }
  for (const line of lines) line.text = line.text.replace(/\s+/gu, ' ').trim();
  return lines;
}

const NOTE_MARKER = /^(?:(?:notes?|source|abbreviations?)\s*[:.—–-]|[*†‡§¶]+\s*\S|\([a-z\d]\)\s+\S)/iu;
const DEFINITION = /(?:^|[.;]\s+)[A-Z](?=[A-Za-z0-9-]*[A-Z0-9])[A-Za-z0-9-]{1,11}(?:\s*\([^)]{1,24}\))?\s*[,=:]\s+\p{L}/gu;
const STAT_MARK = /(?:^|\s)p\s*(?:[<=>≤≥]|[–—-])|[*†‡]\s*(?:p\b|significan)/iu;
const METHOD = /\b(?:values?\s+(?:are|represent|shown|reported|given)|(?:tested|calculated|adjusted|expressed|reported|presented|estimated)\s+(?:with|as|using|by))\b/iu;
const SECTION = /^(?:abstract|introduction|discussion|results?|methods?|conclusions?|references|acknowledg(?:e)?ments?)\b.{0,12}$|^(?:fig(?:ure)?\.?|table)\s+(?:\d+\b|[IVXLCDM]+\b)/iu;
const SENTENCE_END = /[.!?][”’)'"]*$/u;

/** @param {Run[]} runs @param {Viewport} viewport @param {Box} subject @param {Box | null} caption */
export function tableNote(runs, viewport, subject, caption) {
  const table = ordered(viewport.convertToViewportRectangle(subject));
  const title = caption && ordered(viewport.convertToViewportRectangle(caption));
  const tableWidth = table[2] - table[0];
  const lines = textLines(runs.filter(({ box, baseline, em }) =>
    baseline > table[3] && box[1] >= table[3] - 0.25 * em && box[1] < table[3] + 190 &&
    box[0] >= table[0] - em && box[2] <= table[2] + 1.5 * em && (!title || !intersects(box, title))));
  const first = lines[0];
  if (!first || !first.text || SECTION.test(first.text) || first.box[0] > table[0] + 1.5 * first.em ||
      first.box[1] - table[3] > 1.05 * first.em) return null;
  // A caption below the table is a boundary, even when it has no usable text layer.
  if (title && title[1] >= table[3] - 0.25 * first.em && first.box[1] >= title[1]) return null;
  /** @type {Box} */
  const box = [...first.box];
  let text = first.text;
  let previous = first;
  let leading = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const gap = line.baseline - previous.baseline;
    const { em } = first;
    if (gap < 0.5 * em || gap > (leading ? Math.min(1.65 * em, 1.32 * leading) : 1.65 * em) ||
        line.em < 0.8 * em || line.em > 1.23 * em || line.box[0] > first.box[0] + 1.5 * em ||
        SECTION.test(line.text) || (title && title[1] >= table[3] && line.box[1] >= title[1])) break;
    // A short last line ending a sentence is a paragraph boundary unless the next line
    // independently looks like another note (e.g. a new abbreviation key).
    if (SENTENCE_END.test(previous.text) && previous.box[2] - previous.box[0] < 0.72 * tableWidth &&
        !NOTE_MARKER.test(line.text) && !STAT_MARK.test(line.text) && !METHOD.test(line.text) &&
        line.text.matchAll(DEFINITION).next().done) break;
    if (!leading) leading = gap;
    text += (/[-\u00ad]$/u.test(previous.text) && /^\p{Ll}/u.test(line.text) ? '' : ' ') + line.text;
    include(box, line.box);
    previous = line;
  }

  // Geometry alone also matches adjacent article prose. Require a printed key, a
  // statistical marker, or methodological wording corroborated by the rest of the block.
  if (!NOTE_MARKER.test(first.text) && !STAT_MARK.test(text)) {
    const definitions = text.matchAll(DEFINITION);
    if (definitions.next().done || (definitions.next().done && !METHOD.test(first.text))) return null;
  }
  const start = viewport.convertToPdfPoint(box[0], box[1]);
  const end = viewport.convertToPdfPoint(box[2], box[3]);
  return { text: text.replace(/\u00ad/gu, ''), box: ordered([start[0], start[1], end[0], end[1]]) };
}

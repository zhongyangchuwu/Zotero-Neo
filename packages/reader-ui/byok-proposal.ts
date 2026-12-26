import { isBox, type Box, type PageInfo, type VisualItem } from './model.ts';
import { ByokError, MAX_RESULT_LENGTH, record } from './byok-provider.ts';

type Units = 'pdf' | 'normalized-1' | 'normalized-1000' | 'pixels';
type Order = 'xyxy' | 'yxyx' | 'xywh';
type Rectangle = Box;
type Proposal = {
  units: Units;
  order: Order;
  clamped: number;
  items: VisualItem[];
};

const unitOptions: Units[] = ['pdf', 'normalized-1', 'normalized-1000', 'pixels'];
const itemFields = ['id', 'subjectBox', 'captionBox', 'footnoteBoxes', 'subpanels'];
const invalid = () =>
  new ByokError(
    'Invalid corrections: expected one JSON proposal, unique IDs, nonempty page boxes, and subpanels inside their parent. Nothing was applied.',
  );

function assertUniqueKeys(text: string) {
  // JSON.parse accepts duplicate keys. Reject them rather than silently choosing the last box or ID.
  const members: (Set<string> | null)[] = [];
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]]/g)) {
    const lexeme = token[0];
    if (lexeme === '{' || lexeme === '[') {
      if (members.length >= 32) throw invalid();
      members.push(lexeme === '{' ? new Set() : null);
    } else if (lexeme === '}' || lexeme === ']') {
      members.pop();
    } else {
      let cursor = token.index + lexeme.length;
      while (/\s/.test(text[cursor] ?? '')) cursor++;
      if (text[cursor] !== ':') continue;
      const keys = members.at(-1)!;
      const key: string = JSON.parse(lexeme);
      if (keys.has(key)) throw invalid();
      keys.add(key);
    }
  }
}

/** Find exactly one JSON object. Fence markers only count at line starts; quotes escape braces. */
function envelope(text: string) {
  if (text.length > MAX_RESULT_LENGTH) throw invalid();
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    // The entire response may be JSON: do not interpret fence-like strings within it.
    try {
      const value: unknown = JSON.parse(trimmed);
      assertUniqueKeys(trimmed);
      return record(value);
    } catch (error) {
      if (error instanceof ByokError) throw error;
      // Extra prose may still precede or follow the object.
    }
  }
  const prose: string[] = [];
  let block: { marker: string; json: boolean; lines: string[] } | undefined;
  let fenced: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (block) {
      if (line.trim() === block.marker) {
        if (block.json) {
          if (fenced !== undefined) throw invalid();
          fenced = block.lines.join('\n');
        }
        block = undefined;
      } else if (block.json) block.lines.push(line);
      continue;
    }
    const marker = /^[\t ]*(`{3,}|~{3,})[\t ]*([\w/-]*)[\t ]*$/.exec(line);
    if (marker) {
      block = {
        marker: marker[1],
        json: /^(?:json|application\/json)?$/i.test(marker[2]),
        lines: [],
      };
    } else {
      prose.push(line);
    }
  }
  if (block) throw invalid();
  if (fenced !== undefined) {
    try {
      const value: unknown = JSON.parse(fenced);
      assertUniqueKeys(fenced);
      return record(value);
    } catch {
      throw invalid();
    }
  }

  const source = prose.join('\n');
  let found: Record<string, unknown> | undefined;
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== '{' && source[i] !== '[') continue;
    const start = i;
    const stack = [source[i] === '{' ? '}' : ']'];
    let quoted = false;
    while (++i < source.length && stack.length) {
      const char = source[i];
      if (quoted) {
        if (char === '\\') i++;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') {
        if (stack.length >= 32) throw invalid();
        stack.push(char === '{' ? '}' : ']');
      } else if (char === '}' || char === ']') {
        if (stack.pop() !== char) throw invalid();
      }
      if (!stack.length) break;
    }
    if (stack.length) throw invalid();
    if (source[start] === '[') continue; // For example, a prose reference to [0, 1000].
    const candidate = source.slice(start, i + 1);
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue; // Braces can occur in prose as well.
    }
    if (found) throw invalid();
    found = record(parsed);
    if (!found) throw invalid();
    assertUniqueKeys(candidate);
  }
  return found;
}

function declaredUnits(value: unknown): Units | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') throw invalid();
  switch (value.toLowerCase().replace(/[\s_]/g, '')) {
    case 'pdf':
    case 'pt':
    case 'points':
    case 'pdfpoints':
    case 'pdf-points':
      return 'pdf';
    case 'normalized':
    case 'normalized-1':
    case '0-1':
    case '[0,1]':
      return 'normalized-1';
    case 'normalized-1000':
    case '0-1000':
    case '[0,1000]':
      return 'normalized-1000';
    case 'pixel':
    case 'pixels':
    case 'px':
      return 'pixels';
    default:
      throw invalid();
  }
}

function declaredOrder(value: unknown): Order | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string') throw invalid();
  switch (value.toLowerCase().replace(/[\s_[\]]/g, '')) {
    case 'xyxy':
    case 'ltrb':
    case 'lbrt':
    case 'x1,y1,x2,y2':
    case 'left,top,right,bottom':
    case 'left,bottom,right,top':
      return 'xyxy';
    case 'yxyx':
    case 'y1,x1,y2,x2':
    case 'ymin,xmin,ymax,xmax':
      return 'yxyx';
    case 'xywh':
    case 'x,y,width,height':
      return 'xywh';
    default:
      throw invalid();
  }
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function rect(value: unknown): Rectangle {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) throw invalid();
  return value as Rectangle;
}

function label(value: unknown, length: number): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    value.length <= length &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function parseItem(
  raw: unknown,
  snapshot: ReadonlyMap<string, VisualItem>,
  page: PageInfo,
  seen: Set<string>,
) {
  const value = record(raw);
  if (!value || typeof value.id !== 'string' || seen.has(value.id)) throw invalid();
  seen.add(value.id);
  const prior = snapshot.get(value.id);
  if (!exactKeys(value, prior ? itemFields : [...itemFields, 'kind', 'label'])) throw invalid();
  const { kind, label: name } = value;
  if (
    !prior &&
    (!/^new:[\w.-]{1,80}$/.test(value.id) ||
      (kind !== 'figure' && kind !== 'table') ||
      !label(name, 80))
  )
    throw invalid();
  const subjectBox = value.subjectBox === null ? null : rect(value.subjectBox);
  const captionBox = value.captionBox === null ? null : rect(value.captionBox);
  if (
    (!subjectBox && (!prior || !captionBox)) ||
    !Array.isArray(value.footnoteBoxes) ||
    value.footnoteBoxes.length > 100 ||
    !Array.isArray(value.subpanels) ||
    value.subpanels.length > 100
  )
    throw invalid();
  const labels = new Set<string>();
  const footnoteBoxes = value.footnoteBoxes.map(rect);
  const subpanels = value.subpanels.map((rawPanel) => {
    const panel = record(rawPanel);
    if (
      !panel ||
      !exactKeys(panel, ['label', 'box']) ||
      !label(panel.label, 40) ||
      panel.label !== panel.label.trim() ||
      !subjectBox
    )
      throw invalid();
    const key = panel.label.toLowerCase().replace(/^\((.*)\)$/, '$1');
    if (labels.has(key)) throw invalid();
    labels.add(key);
    return { label: panel.label, box: rect(panel.box) };
  });
  const base: VisualItem = prior ?? {
    id: crypto.randomUUID(),
    kind: kind as VisualItem['kind'],
    label: (name as string).trim(),
    pageIndex: page.pageIndex,
    caption: '',
    subjectBox: null,
    captionBox: null,
    footnotes: [],
    footnoteBoxes: [],
    subpanels: [],
    flags: ['vlm-added'],
    mentions: [],
  };
  return { base, subjectBox, captionBox, footnoteBoxes, subpanels };
}

function ordered([a, b, c, d]: Rectangle, order: Order): Box | null {
  const box: Box =
    order === 'xyxy' ? [a, b, c, d] : order === 'yxyx' ? [b, a, d, c] : [a, b, a + c, b + d];
  return isBox(box) ? box : null;
}

function contains(outer: Box, inner: Box) {
  return (
    inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3]
  );
}

function same(box: Box, prior: Box | null | undefined) {
  return prior && box.every((coordinate, index) => coordinate === prior[index]);
}

function displayBox([u0, v0, u1, v1]: Box, box: Box, rotation: number): Box {
  const [l, b, r, t] = box;
  const w = r - l;
  const h = t - b;
  switch (rotation) {
    case 90:
      return [l + v0 * w, b + u0 * h, l + v1 * w, b + u1 * h];
    case 180:
      return [r - u1 * w, b + v0 * h, r - u0 * w, b + v1 * h];
    case 270:
      return [r - v1 * w, t - u1 * h, r - v0 * w, t - u0 * h];
    default:
      return [l + u0 * w, t - v1 * h, l + u1 * w, t - v0 * h];
  }
}

export function parseProposal(
  text: string,
  page: PageInfo,
  snapshot: ReadonlyMap<string, VisualItem>,
  width: number,
  height: number,
): { proposals: Proposal[]; inferred: boolean } {
  const root = envelope(text);
  if (
    !root ||
    !Array.isArray(root.items) ||
    root.items.length > snapshot.size + 32 ||
    Object.keys(root).some((key) => key !== 'items' && key !== 'units' && key !== 'order')
  )
    throw invalid();
  const units = declaredUnits(root.units);
  const order = declaredOrder(root.order);
  const inferred = units === undefined || order === undefined;
  const rotation = ((page.rotation % 360) + 360) % 360;
  const [l, b, r, t] = page.box;
  if (
    !isBox(page.box) ||
    !Number.isFinite(r - l) ||
    !Number.isFinite(t - b) ||
    rotation % 90 ||
    !(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))
  )
    throw invalid();
  const seen = new Set<string>();
  const parsed = root.items.map((item) => parseItem(item, snapshot, page, seen));
  const options: (Proposal & { anchors: number; rank: number })[] = [];
  for (const unit of units ? [units] : unitOptions) {
    const bounds: Box =
      unit === 'pdf'
        ? page.box
        : [
            0,
            0,
            unit === 'pixels' ? width : unit === 'normalized-1' ? 1 : 1000,
            unit === 'pixels' ? height : unit === 'normalized-1' ? 1 : 1000,
          ];
    const [x0, y0, x1, y1] = bounds;
    const xRange = x1 - x0;
    const yRange = y1 - y0;
    for (const axisOrder of order ? [order] : (['xyxy', 'yxyx'] as const)) {
      let anchors = 0;
      let clamped = 0;
      const convert = (source: Rectangle, prior?: Box | null) => {
        // Some models copy exact detector frames and use display coordinates only for edits.
        // If units were omitted, retain an exact in-page copy even in a display-space variant.
        if (!units && unit !== 'pdf' && prior && same(source, prior) && contains(page.box, prior))
          return prior;
        const coords = ordered(source, axisOrder);
        if (!coords) throw invalid();
        let [left, low, right, high] = coords;
        if (!contains(bounds, coords)) {
          if (
            !units &&
            (left < x0 - xRange * 0.1 ||
              low < y0 - yRange * 0.1 ||
              right > x1 + xRange * 0.1 ||
              high > y1 + yRange * 0.1)
          )
            throw invalid();
          left = Math.max(left, x0);
          low = Math.max(low, y0);
          right = Math.min(right, x1);
          high = Math.min(high, y1);
          if (!(left < right && low < high)) throw invalid();
          clamped++;
        }
        const pdf: Box =
          unit === 'pdf'
            ? [left, low, right, high]
            : displayBox(
                [left / xRange, low / yRange, right / xRange, high / yRange],
                page.box,
                rotation,
              );
        // Floating-point interpolation may drift a hair outside an offset CropBox.
        if (unit !== 'pdf') {
          pdf[0] = Math.max(pdf[0], l);
          pdf[1] = Math.max(pdf[1], b);
          pdf[2] = Math.min(pdf[2], r);
          pdf[3] = Math.min(pdf[3], t);
        }
        if (!isBox(pdf)) throw invalid();
        if (same(pdf, prior)) anchors++;
        return pdf;
      };
      try {
        const items: VisualItem[] = [];
        for (const { base, subjectBox, captionBox, footnoteBoxes, subpanels } of parsed) {
          const subject = subjectBox && convert(subjectBox, base.subjectBox);
          const caption = captionBox && convert(captionBox, base.captionBox);
          const notes = footnoteBoxes.map((box, index) => convert(box, base.footnoteBoxes[index]));
          const panels = subpanels.map(({ label, box }, index) => {
            const prior = base.subpanels[index];
            const position = convert(box, prior?.label === label ? prior.box : null);
            if (!subject || !contains(subject, position)) throw invalid();
            return { label, box: position };
          });
          if (
            (subject ? !same(subject, base.subjectBox) : base.subjectBox) ||
            (caption ? !same(caption, base.captionBox) : base.captionBox) ||
            notes.length !== base.footnoteBoxes.length ||
            notes.some((box, index) => !same(box, base.footnoteBoxes[index])) ||
            panels.length !== base.subpanels.length ||
            panels.some(
              ({ label, box }, index) =>
                label !== base.subpanels[index].label || !same(box, base.subpanels[index].box),
            )
          ) {
            items.push({
              ...base,
              subjectBox: subject,
              captionBox: caption,
              footnoteBoxes: notes,
              subpanels: panels,
            });
          }
        }
        // Exact existing frames beat guesses. Otherwise tiny normalized coordinates come first;
        // prefer the requested detector convention over equally plausible 1000-space/pixel boxes.
        const rank =
          (unit === 'normalized-1' ? -1 : unitOptions.indexOf(unit)) * 2 +
          Number(axisOrder === 'yxyx');
        options.push({ units: unit, order: axisOrder, items, clamped, anchors, rank });
      } catch (error) {
        if (!(error instanceof ByokError)) throw error;
      }
    }
  }
  if (!options.length) throw invalid();
  options.sort((a, b) => b.anchors - a.anchors || a.clamped - b.clamped || a.rank - b.rank);
  return { proposals: parsed.length ? options : options.slice(0, 1), inferred };
}

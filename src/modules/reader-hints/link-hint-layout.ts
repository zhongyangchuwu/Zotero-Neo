type Rect = readonly number[];
const GAP = 2;
const CELL = 32;

/** Clip a source fragment, not the bounding box of an entire wrapped link. */
export function clipHintRect(rect: Rect, width: number, height: number): Rect | null {
  const [left, top, right, bottom] = rect;
  const x = Math.max(0, left!);
  const y = Math.max(0, top!);
  const r = Math.min(width, right!);
  const b = Math.min(height, bottom!);
  return r > x && b > y ? [x, y, r, b] : null;
}

/** Return the nearest two edges, joining at the middle of overlapping axes. */
export function hintLeader(badge: Rect, target: Rect): readonly [number, number, number, number] {
  const axis = (a: number, b: number, c: number, d: number): [number, number] => {
    if (b < c) return [b, c];
    if (d < a) return [a, d];
    const common = (Math.max(a, c) + Math.min(b, d)) / 2;
    return [common, common];
  };
  const [x1, x2] = axis(badge[0]!, badge[2]!, target[0]!, target[2]!);
  const [y1, y2] = axis(badge[1]!, badge[3]!, target[1]!, target[3]!);
  return [x1, y1, x2, y2];
}

function area(a: Rect, b: Rect, gap = 0): number {
  return (
    Math.max(0, Math.min(a[2]!, b[2]! + gap) - Math.max(a[0]!, b[0]! - gap)) *
    Math.max(0, Math.min(a[3]!, b[3]! + gap) - Math.max(a[1]!, b[1]! - gap))
  );
}

/** Index obstacles once. Checking a candidate only visits cells it can intersect. */
class Obstacles {
  readonly #columns: number;
  readonly #cells = new Map<number, Rect[]>();

  constructor(width: number) {
    this.#columns = Math.ceil(width / CELL) + 1;
  }

  #key(x: number, y: number): number {
    return y * this.#columns + x;
  }

  add(box: Rect): void {
    for (let y = Math.floor(box[1]! / CELL); y <= Math.floor(box[3]! / CELL); y++) {
      for (let x = Math.floor(box[0]! / CELL); x <= Math.floor(box[2]! / CELL); x++) {
        const key = this.#key(x, y);
        const bucket = this.#cells.get(key);
        if (bucket) bucket.push(box);
        else this.#cells.set(key, [box]);
      }
    }
  }

  area(box: Rect, gap = 0, limit = Infinity): number {
    let result = 0;
    const left = Math.max(0, box[0]! - gap);
    const top = Math.max(0, box[1]! - gap);
    for (let y = Math.floor(top / CELL); y <= Math.floor((box[3]! + gap) / CELL); y++) {
      for (let x = Math.floor(left / CELL); x <= Math.floor((box[2]! + gap) / CELL); x++) {
        const bucket = this.#cells.get(this.#key(x, y));
        if (!bucket) continue;
        for (const other of bucket) {
          // Count an obstacle only in the first cell shared by it and the query.
          if (
            Math.floor(Math.max(left, other[0]!) / CELL) !== x ||
            Math.floor(Math.max(top, other[1]!) / CELL) !== y
          )
            continue;
          result += area(box, other, gap);
          if (result >= limit) return result;
        }
      }
    }
    return result;
  }
}

/** Trade a few pixels of travel for blank space, but don't send a local target to the margin. */
export function layoutLinkHints(
  targets: readonly Rect[],
  ink: readonly Rect[],
  width: number,
  height: number,
  badgeWidth: number,
  badgeHeight: number,
  prompt?: Rect,
  additionalTargets?: readonly Rect[],
): Rect[] | null {
  if (!(badgeWidth > 0 && badgeHeight > 0 && badgeWidth <= width && badgeHeight <= height))
    return null;
  const blocked = new Obstacles(width);
  const text = new Obstacles(width);
  const sources = new Obstacles(width);
  if (prompt) blocked.add(prompt);
  for (const rect of ink) text.add(rect);
  for (const rect of targets) sources.add(rect);
  if (additionalTargets) for (const rect of additionalTargets) sources.add(rect);
  const results: Rect[] = [];
  for (const rect of targets) {
    let best: Rect | undefined;
    let bestScore = Infinity;
    const [x, y, right, bottom] = rect;
    const cx = (x! + right!) / 2;
    const cy = (y! + bottom!) / 2;
    const consider = (left: number, top: number) => {
      left = Math.max(0, Math.min(width - badgeWidth, Math.round(left)));
      top = Math.max(0, Math.min(height - badgeHeight, Math.round(top)));
      const box = [left, top, left + badgeWidth, top + badgeHeight];
      if (blocked.area(box, GAP, 1) > 0) return;
      const gapX = Math.max(0, left - right!, x! - box[2]!);
      const gapY = Math.max(0, top - bottom!, y! - box[3]!);
      const centerX = Math.abs(cx - left - badgeWidth / 2);
      const centerY = Math.abs(cy - top - badgeHeight / 2);
      // Stay in the line when there is room; reserve vertical offsets for occupied text.
      const travel =
        gapX + 1.6 * gapY + 0.15 * (gapX > gapY ? centerY : centerX) + (box[2]! <= x! ? 2 : 0);
      if (travel >= bestScore) return;
      const own = sources.area(box);
      const score = travel + 12 * own + text.area(box) * 0.35;
      if (score < bestScore) {
        best = box;
        bestScore = score;
      }
    };
    for (const step of [0, 7, 18, 32, 48]) {
      for (const offset of step === 0 ? [0] : [-step, 0, step]) {
        consider(right! + GAP + step, cy - badgeHeight / 2 + offset);
        consider(x! - badgeWidth - GAP - step, cy - badgeHeight / 2 + offset);
        consider(cx - badgeWidth / 2 + offset, y! - badgeHeight - GAP - step);
        consider(cx - badgeWidth / 2 + offset, bottom! + GAP + step);
      }
    }
    if (!best) return packLinkHints(targets, width, height, badgeWidth, badgeHeight, prompt);
    blocked.add(best);
    results.push(best);
  }
  return results;
}

/** Guaranteed finite repack when the local arrangement fragments the available space. */
function packLinkHints(
  targets: readonly Rect[],
  width: number,
  height: number,
  w: number,
  h: number,
  prompt?: Rect,
): Rect[] | null {
  const slots: Rect[] = [];
  // Collapse the gap before giving up capacity; labels still have disjoint interiors.
  for (let y = 0; y + h <= height; y += h) {
    for (let x = 0; x + w <= width; x += w) {
      const box = [x, y, x + w, y + h];
      if (!prompt || area(box, prompt) === 0) slots.push(box);
    }
  }
  if (slots.length < targets.length) return null;
  const result: Rect[] = [];
  for (const rect of targets) {
    let nearest = 0;
    let best = Infinity;
    for (let index = 0; index < slots.length; index++) {
      const box = slots[index]!;
      const dx = (box[0]! + box[2]! - rect[0]! - rect[2]!) / 2;
      const dy = (box[1]! + box[3]! - rect[1]! - rect[3]!) / 2;
      const score = dx * dx + dy * dy + 12 * area(box, rect);
      if (score < best) {
        nearest = index;
        best = score;
      }
    }
    result.push(slots[nearest]!);
    slots[nearest] = slots.at(-1)!;
    slots.pop();
  }
  return result;
}

export function hintBounds(rects: readonly Rect[]): Rect {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [x, y, r, b] of rects) {
    left = Math.min(left, x!);
    top = Math.min(top, y!);
    right = Math.max(right, r!);
    bottom = Math.max(bottom, b!);
  }
  return [left, top, right, bottom];
}

/** Prefix blocks are spatial partitions; entering a region key is already part of the code. */
export function clusterLinkHints<T extends { readonly rect: Rect }>(
  targets: readonly T[],
  block: number,
): T[][] | null {
  if (block < 2 || targets.length < 52) return null;
  // Use half-overlapping tiles so a dense block cannot escape detection at a tile edge.
  const density = new Map<string, number>();
  let packed = false;
  for (const { rect } of targets) {
    const col = Math.floor((rect[0]! + rect[2]!) / 112);
    const row = Math.floor((rect[1]! + rect[3]!) / 88);
    for (const x of [col, col - 1])
      for (const y of [row, row - 1]) {
        const key = `${x}:${y}`;
        const count = (density.get(key) ?? 0) + 1;
        if (count >= 27) packed = true;
        density.set(key, count);
      }
    if (packed) break;
  }
  if (!packed) return null;
  const result: T[][] = [];
  const partition = (items: readonly T[], count: number) => {
    if (count === 1) {
      result.push([...items]);
      return;
    }
    const leftCount = Math.floor(count / 2);
    const rightCount = count - leftCount;
    const ideal = (items.length * leftCount) / count;
    let bestScore = -Infinity;
    let chosen = items;
    let middle = 0;
    for (const axis of [0, 1]) {
      const sorted = [...items].sort(
        (a, b) => a.rect[axis]! + a.rect[axis + 2]! - b.rect[axis]! - b.rect[axis + 2]!,
      );
      const min = Math.max(leftCount, items.length - rightCount * block);
      const max = Math.min(leftCount * block, items.length - rightCount);
      for (let cut = min; cut <= max; cut++) {
        const gap = sorted[cut]!.rect[axis]! - sorted[cut - 1]!.rect[axis + 2]!;
        const score = gap - Math.abs(cut - ideal) * 0.35;
        if (score > bestScore) {
          bestScore = score;
          middle = cut;
          chosen = sorted;
        }
      }
    }
    partition(chosen.slice(0, middle), leftCount);
    partition(chosen.slice(middle), rightCount);
  };
  partition(targets, Math.ceil(targets.length / block));
  return result;
}

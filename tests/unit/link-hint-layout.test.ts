import { expect, it } from 'vitest';
import {
  clipHintRect,
  clusterLinkHints,
  hintBounds,
  hintLeader,
  layoutLinkHints,
} from '../../src/modules/reader-hints/link-hint-layout';

const overlaps = (a: readonly number[], b: readonly number[]) =>
  a[0]! < b[2]! && b[0]! < a[2]! && a[1]! < b[3]! && b[1]! < a[3]!;

it('finds a nearby clear slot instead of covering ink or another target', () => {
  const target = [80, 40, 90, 50];
  const ink = [
    [30, 22, 160, 39],
    [30, 42, 160, 51],
  ];
  const [badge] = layoutLinkHints([target], ink, 200, 100, 16, 14)!;
  expect(ink.some((row) => overlaps(row, badge!))).toBe(false);
  const [x, y, tx, ty] = hintLeader(badge!, target);
  expect(Math.hypot(x - tx, y - ty)).toBeLessThan(10);
  expect(tx).toBeGreaterThanOrEqual(target[0]!);
  expect(tx).toBeLessThanOrEqual(target[2]!);
  expect(ty).toBe(target[3]);
});

it('admits separate clipped fragments without inventing an anchor between lines', () => {
  const first = clipHintRect([94, -4, 110, 5], 100, 70);
  const second = clipHintRect([-2, 12, 23, 20], 100, 70);
  expect(first).toEqual([94, 0, 100, 5]);
  expect(second).toEqual([0, 12, 23, 20]);
  expect(clipHintRect([100, 0, 125, 15], 100, 70)).toBeNull();
  const [badge] = layoutLinkHints([first!], [second!], 100, 70, 20, 15)!;
  const [, , x, y] = hintLeader(badge!, first!);
  expect(x).toBeGreaterThanOrEqual(first![0]!);
  expect(x).toBeLessThanOrEqual(first![2]!);
  expect(y).toBeGreaterThanOrEqual(first![1]!);
  expect(y).toBeLessThanOrEqual(first![3]!);
});

it('keeps a long link and its label on the same line when the trailing space is clear', () => {
  const target = [20, 40, 145, 52];
  const [badge] = layoutLinkHints([target], [target], 200, 100, 19, 15)!;
  expect(badge![0]).toBeGreaterThanOrEqual(target[2]!);
  expect(badge![1]).toBeLessThan(target[3]!);
  expect(badge![3]).toBeGreaterThan(target[1]!);
});

it('keeps all dense, two-column hints inside the viewport and away from the prompt', () => {
  const width = 240,
    height = 134,
    prompt = [160, 0, 240, 16];
  const targets = Array.from({ length: 88 }, (_, index) => {
    const x = (index % 11) * 6 + (index % 22 >= 11 ? 129 : 18);
    const y = 25 + Math.floor(index / 22) * 13;
    return [x, y, x + 5, y + 8];
  });
  const slots = layoutLinkHints(targets, targets, width, height, 17, 12, prompt)!;
  expect(slots).toHaveLength(targets.length);
  for (const [index, slot] of slots.entries()) {
    expect(slot[0]).toBeGreaterThanOrEqual(0);
    expect(slot[1]).toBeGreaterThanOrEqual(0);
    expect(slot[2]).toBeLessThanOrEqual(width);
    expect(slot[3]).toBeLessThanOrEqual(height);
    expect(overlaps(slot, prompt)).toBe(false);
    expect(slots.slice(0, index).some((other) => overlaps(slot, other))).toBe(false);
  }
});

it('signals capacity exhaustion rather than returning a subset of keys', () => {
  const targets = Array.from({ length: 10 }, () => [3, 3, 5, 5]);
  expect(layoutLinkHints(targets, [], 25, 25, 10, 10)).toBeNull();
});

it('spatially clusters packed two-column targets without losing one or adding a key step', () => {
  const targets = Array.from({ length: 156 }, (_, index) => {
    const x = (index % 2) * 160 + (Math.floor(index / 2) % 6) * 12;
    const y = Math.floor(index / 12) * 9;
    return { rect: [x, y, x + 8, y + 7], index };
  });
  const clustered = clusterLinkHints(targets, 26)!;
  expect(
    clustered
      .flat()
      .map((target) => target.index)
      .sort((a, b) => a - b),
  ).toEqual(targets.map((target) => target.index));
  for (const group of clustered) {
    expect(group.length).toBeLessThanOrEqual(26);
    const [left, , right] = hintBounds(group.map(({ rect }) => rect));
    expect(right! - left!).toBeLessThan(80);
  }
  const spread = targets.map(({ rect }) => ({ rect: rect.map((n) => n * 4) }));
  expect(clusterLinkHints(spread, 26)).toBeNull();
});

import { describe, expect, it } from 'vitest';
import {
  tableNote,
  visualCrop,
  visualText,
  type Viewport,
} from '../../assets/package/content/engine/visual-layout.mjs';
import type { Box } from '../../packages/reader-ui/model';

const upright: Viewport = {
  convertToViewportRectangle: ([l, b, r, t]) => [l, 300 - b, r, 300 - t],
  convertToViewportPoint: (x, y) => [x, 300 - y],
  convertToPdfPoint: (x, y) => [x, 300 - y],
};

const subject: Box = [20, 90, 240, 250];
const styles = { body: { ascent: 0.8, descent: -0.2, vertical: false } };
function glyph(str: string, x: number, y: number, width: number, size = 10) {
  return { str, width, fontName: 'body', transform: [size, 0, 0, size, x, y] };
}

describe('Privileged PDF crop geometry', () => {
  it('clips before applying viewport rotation, CropBox origin and UserUnit', () => {
    const viewport: Viewport = {
      convertToViewportRectangle: ([l, b, r, t]) => [
        2 * (b - 20),
        2 * (l - 10),
        2 * (t - 20),
        2 * (r - 10),
      ],
      convertToViewportPoint: (x, y) => [2 * (y - 20), 2 * (x - 10)],
      convertToPdfPoint: (x, y) => [y / 2 + 10, x / 2 + 20],
    };
    const crop = visualCrop([10, 20, 60, 95], viewport, [20, 35, 45, 115], 2400);
    expect(crop).toEqual({ width: 2400, height: 1000, transform: [20, 0, 0, 20, -600, -400] });
  });

  it('rejects a region that only touches the visible page boundary', () => {
    expect(() => visualCrop([0, 0, 250, 300], upright, [250, 15, 290, 35], 480)).toThrow(/region/);
  });
});

describe('PDF table footnotes', () => {
  it('unites the full statistical key and its raised units without pulling in nearby prose', () => {
    const items = [
      glyph('Last table cell', 20, 92, 75),
      glyph('Values are expressed as means.', 20, 77, 150),
      glyph('SD, standard deviation; WBC (10', 20, 66, 153),
      glyph('12', 173, 69.5, 8, 7),
      glyph('/L),', 181, 66, 19),
      glyph('white blood cells.', 20, 55, 80),
      glyph('These measurements were higher in the urban population.', 20, 44, 210),
    ];
    const note = tableNote(visualText({ items, styles }, upright), upright, subject, null);
    expect(note?.text).toBe(
      'Values are expressed as means. SD, standard deviation; WBC (10¹²/L), white blood cells.',
    );
    expect(note?.box).toEqual([20, 53, 200, 85]);
  });

  it('recognizes a specific printed note but rejects aligned methodological prose', () => {
    const runs = visualText(
      { items: [glyph('Note: Shaded cells were excluded.', 20, 78, 150)], styles },
      upright,
    );
    expect(tableNote(runs, upright, subject, null)?.text).toBe('Note: Shaded cells were excluded.');
    const prose = visualText(
      {
        items: [
          glyph('These measurements were calculated using the annual estimate.', 20, 78, 210),
          glyph('The trend was similar in the second ward.', 20, 67, 175),
        ],
        styles,
      },
      upright,
    );
    expect(tableNote(prose, upright, subject, null)).toBeNull();
  });

  it('does not search across a below-table caption, even if its text is not extractable', () => {
    const runs = visualText(
      { items: [glyph('Note: Shaded cells were excluded.', 20, 75, 150)], styles },
      upright,
    );
    expect(tableNote(runs, upright, subject, [20, 84, 220, 89])).toBeNull();
  });
});

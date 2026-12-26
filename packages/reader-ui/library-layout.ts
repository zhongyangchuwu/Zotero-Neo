import type { LibraryPaper } from '../../src/core/visual-library.ts';
import { excerptCount, type LibraryHit, type LibraryMatch } from './library-search.ts';

export type LibraryLayoutMode = 'waterfall' | 'papers';

export interface LibraryTile {
  paper: LibraryPaper;
  hit: LibraryHit;
  column: number;
  row: number;
  top: number;
  height: number;
  previewHeight: number;
}

interface Lane {
  left: number;
  bottom: number;
  tiles: LibraryTile[];
}

export interface LibraryLayout {
  mode: LibraryLayoutMode;
  lanes: Lane[];
  columnWidth: number;
  width: number;
  height: number;
}

const EDGE = 20;
const GUTTER = 14;
export const PAPER_HEADER = 104;
// Keep these fixed block sizes aligned with the card anatomy in library.css.
const BODY_HEIGHT = { waterfall: 108, papers: 65 };
const FOOTER_HEIGHT = 40;
const EXCERPT_HEIGHT = 36;

export function layoutLibrary(
  matches: readonly LibraryMatch[],
  mode: LibraryLayoutMode,
  viewportWidth: number,
): LibraryLayout {
  const contentWidth = Math.max(1, viewportWidth - EDGE * 2);
  const count =
    mode === 'papers'
      ? matches.length
      : Math.min(6, Math.max(1, Math.floor((contentWidth + GUTTER) / 254)));
  const fitWidth = (contentWidth + GUTTER) / Math.max(1, count) - GUTTER;
  const columnWidth =
    mode === 'papers' ? Math.min(contentWidth, 720, Math.max(304, fitWidth)) : fitWidth;
  const maxPreview = mode === 'papers' ? Math.min(320, columnWidth * 0.6) : 174;
  const lanes: Lane[] = Array.from({ length: count }, (_, i) => ({
    left: EDGE + i * (columnWidth + GUTTER),
    bottom: mode === 'papers' ? PAPER_HEADER : EDGE,
    tiles: [],
  }));
  let height = 0;
  for (let index = 0; index < matches.length; index++) {
    const { paper, hits } = matches[index];
    for (const hit of hits) {
      let column = mode === 'papers' ? index : 0;
      if (mode === 'waterfall') {
        for (let i = 1; i < count; i++) if (lanes[i].bottom < lanes[column].bottom) column = i;
      }
      const lane = lanes[column];
      const box = hit.item.subjectBox ?? hit.item.captionBox;
      const ratio = box && (box[3] - box[1]) / (box[2] - box[0]);
      const minimum = hit.item.kind === 'equation' ? 64 : 100;
      const previewHeight =
        ratio && Number.isFinite(ratio) && ratio > 0
          ? Math.round(Math.max(minimum, Math.min(maxPreview, (columnWidth - 20) * ratio)))
          : minimum;
      const tileHeight =
        2 +
        previewHeight +
        BODY_HEIGHT[mode] -
        (hit.item.kind === 'equation' ? 34 : 0) +
        FOOTER_HEIGHT +
        EXCERPT_HEIGHT * excerptCount(hit.fields);
      lane.tiles.push({
        paper,
        hit,
        column,
        row: lane.tiles.length,
        top: lane.bottom,
        height: tileHeight,
        previewHeight,
      });
      lane.bottom += tileHeight + GUTTER;
      height = Math.max(height, lane.bottom - GUTTER + EDGE);
    }
  }
  return {
    mode,
    lanes,
    columnWidth,
    height,
    width: Math.max(
      viewportWidth,
      EDGE * 2 + (count ? count * (columnWidth + GUTTER) - GUTTER : 0),
    ),
  };
}

/** First tile whose bottom has not passed the top of the requested window. */
function startRow(tiles: readonly LibraryTile[], top: number): number {
  let left = 0;
  let right = tiles.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    const tile = tiles[mid];
    if (tile.top + tile.height < top) left = mid + 1;
    else right = mid;
  }
  return left;
}

export function visibleLibraryTiles(
  layout: LibraryLayout,
  { left, top, width, height }: { left: number; top: number; width: number; height: number },
  overscan: number,
) {
  const step = layout.columnWidth + GUTTER;
  const startColumn = Math.max(0, Math.ceil((left - overscan - EDGE - layout.columnWidth) / step));
  const lastColumn = Math.min(
    layout.lanes.length - 1,
    Math.floor((left + width + overscan - EDGE) / step),
  );
  const tiles: LibraryTile[] = [];
  for (let column = startColumn; column <= lastColumn; column++) {
    const lane = layout.lanes[column].tiles;
    for (let row = startRow(lane, top - overscan); row < lane.length; row++) {
      const tile = lane[row];
      if (tile.top > top + height + overscan) break;
      tiles.push(tile);
    }
  }
  return { tiles, startColumn, lastColumn };
}

export function adjacentLibraryTile(
  layout: LibraryLayout,
  tile: LibraryTile,
  key: string,
): LibraryTile | undefined {
  const tiles = layout.lanes[tile.column].tiles;
  switch (key) {
    case 'ArrowUp':
      return tiles[tile.row - 1];
    case 'ArrowDown':
      return tiles[tile.row + 1];
    case 'Home':
      return tiles[0];
    case 'End':
      return tiles.at(-1);
    case 'ArrowLeft':
    case 'ArrowRight': {
      const next = layout.lanes[tile.column + (key === 'ArrowRight' ? 1 : -1)]?.tiles;
      if (!next?.length) return undefined;
      const center = tile.top + tile.height / 2;
      const row = startRow(next, center);
      const current = next[row];
      const previous = next[row - 1];
      if (!previous || !current) return current ?? previous;
      return center - (previous.top + previous.height / 2) <=
        current.top + current.height / 2 - center
        ? previous
        : current;
    }
    default:
      return undefined;
  }
}

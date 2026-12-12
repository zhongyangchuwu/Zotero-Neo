import type { ReaderLinkPosition } from './contracts';
import type { PdfPageViewRuntime } from './private-types';

export function pdfTextRect(
  rect: DOMRect,
  origin: DOMRect,
  viewport: PdfPageViewRuntime['viewport'],
): number[] | null {
  const a = viewport?.convertToPdfPoint?.(rect.left - origin.left, rect.top - origin.top);
  const b = viewport?.convertToPdfPoint?.(rect.right - origin.left, rect.bottom - origin.top);
  if (
    !a ||
    !b ||
    !Number.isFinite(a[0]) ||
    !Number.isFinite(a[1]) ||
    !Number.isFinite(b[0]) ||
    !Number.isFinite(b[1])
  )
    return null;
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

function validTextRect(rect: unknown): boolean {
  return (
    Array.isArray(rect) &&
    rect.length === 4 &&
    rect.every(Number.isFinite) &&
    rect[2] > rect[0] &&
    rect[3] > rect[1]
  );
}

function validTextRects(rects: unknown): rects is ReaderLinkPosition['rects'] {
  if (!Array.isArray(rects)) return false;
  for (const rect of rects) if (!validTextRect(rect)) return false;
  return true;
}

export function validTextPosition(
  position: ReaderLinkPosition | undefined,
): position is ReaderLinkPosition {
  return (
    !!position &&
    Number.isSafeInteger(position.pageIndex) &&
    position.pageIndex >= 0 &&
    validTextRects(position.rects) &&
    position.rects.length > 0 &&
    (position.nextPageRects === undefined || validTextRects(position.nextPageRects))
  );
}

export interface ReaderSelectionPage {
  readonly pageIndex: number;
  readonly rects: readonly (readonly number[])[];
  readonly text: string;
  readonly sortIndex: string;
  readonly pageLabel: string;
}

export interface ReaderSelectionPart {
  readonly position: {
    readonly pageIndex: number;
    readonly rects: ReaderSelectionPage['rects'];
    readonly nextPageRects?: ReaderSelectionPage['rects'];
  };
  readonly text: string;
  readonly sortIndex: string;
  readonly pageLabel: string;
}

/** Zotero stores rects for one page and, optionally, its immediate successor. */
export function groupReaderSelectionPages(
  pages: readonly ReaderSelectionPage[],
): readonly ReaderSelectionPart[] {
  const ordered = pages
    .filter(({ rects }) => rects.length > 0)
    .sort((left, right) => left.pageIndex - right.pageIndex);
  const parts: ReaderSelectionPart[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const first = ordered[i]!;
    const next = ordered[i + 1];
    const second = next?.pageIndex === first.pageIndex + 1 ? next : undefined;
    parts.push({
      position: {
        pageIndex: first.pageIndex,
        rects: first.rects,
        ...(second ? { nextPageRects: second.rects } : {}),
      },
      text: second?.text ? (first.text ? `${first.text} ${second.text}` : second.text) : first.text,
      sortIndex: first.sortIndex,
      pageLabel: first.pageLabel,
    });
    if (second) i += 1;
  }
  return parts;
}

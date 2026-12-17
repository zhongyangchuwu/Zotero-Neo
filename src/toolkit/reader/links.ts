import { record } from '../../../packages/pdf-figures/src/contracts.js';
import { cloneInto } from '../../platform/cross-compartment';
import type {
  ReaderLinkOverlay,
  ReaderLinkPosition,
  ReaderRuntime,
  ReaderViewRuntime,
} from './contracts';
import type { NativeReaderViewRuntime } from './private-types';
import { readerWindow } from './host';
import { visibleWindow } from './visibility';

function isPosition(value: unknown): value is ReaderLinkPosition {
  const position = record(value);
  const pageIndex = position?.pageIndex;
  if (
    !position ||
    typeof pageIndex !== 'number' ||
    pageIndex < 0 ||
    !Number.isSafeInteger(pageIndex)
  )
    return false;
  const { rects, nextPageRects } = position;
  return (
    finiteRects(rects) &&
    rects.length > 0 &&
    (nextPageRects === undefined || finiteRects(nextPageRects))
  );
}

function finiteRects(value: unknown): value is readonly (readonly number[])[] {
  if (!Array.isArray(value)) return false;
  for (const rect of value) {
    if (!Array.isArray(rect) || rect.length !== 4) return false;
    for (const coordinate of rect) if (!Number.isFinite(coordinate)) return false;
  }
  return true;
}

function isLink(value: unknown): value is ReaderLinkOverlay {
  const overlay = record(value);
  if (!overlay || !isPosition(overlay.position)) return false;
  if (overlay.type === 'internal-link') return isPosition(overlay.destinationPosition);
  if (overlay.type === 'citation')
    return Array.isArray(overlay.references) && isPosition(record(overlay.references[0])?.position);
  return overlay.type === 'external-link' && typeof overlay.url === 'string' && !!overlay.url;
}

export function readerPositionClientRect(
  view: ReaderViewRuntime,
  position: ReaderLinkPosition,
): readonly number[] | null {
  const native = view as NativeReaderViewRuntime;
  if (typeof native.getClientRectForPopup !== 'function')
    throw new Error('PDF client-rectangle conversion unavailable');
  const rect = native.getClientRectForPopup(position);
  return rect?.length === 4 && rect.every(Number.isFinite) ? rect : null;
}
function linkClientRect(
  view: ReaderViewRuntime,
  overlay: ReaderLinkOverlay,
): readonly number[] | null {
  const rect = readerPositionClientRect(view, overlay.position);
  return rect && rect[2]! > rect[0]! && rect[3]! > rect[1]! ? rect : null;
}

function linkFragments(
  view: ReaderViewRuntime,
  overlay: ReaderLinkOverlay,
  window: Window,
): readonly (readonly number[])[] {
  const { pageIndex, rects, nextPageRects } = overlay.position;
  if (rects.length === 1 && !nextPageRects?.length) {
    const rect = linkClientRect(view, overlay);
    return rect ? [rect] : [];
  }
  const result: (readonly number[])[] = [];
  const project = (pageIndex: number, parts: readonly (readonly number[])[]) => {
    for (const part of parts) {
      const rect = readerPositionClientRect(view, cloneInto({ pageIndex, rects: [part] }, window));
      if (rect && rect[2]! > rect[0]! && rect[3]! > rect[1]!) result.push(rect);
    }
  };
  project(pageIndex, rects);
  if (nextPageRects?.length) project(pageIndex + 1, nextPageRects);
  return result;
}

export function readerLinkClientFragments(
  view: ReaderViewRuntime,
  overlay: ReaderLinkOverlay,
  window: Window,
): readonly (readonly number[])[] {
  return linkIsCurrent(view, overlay, window) ? linkFragments(view, overlay, window) : [];
}

function linkIsCurrent(
  view: ReaderViewRuntime,
  overlay: ReaderLinkOverlay,
  window: Window,
): boolean {
  const native = view as NativeReaderViewRuntime;
  if (
    (native._iframeWindow && native._iframeWindow !== window) ||
    !visibleWindow(window) ||
    !isLink(overlay)
  )
    return false;
  const pages = native._pdfPages;
  const contains = (overlays: unknown): boolean =>
    Array.isArray(overlays) && overlays.includes(overlay);
  return (
    !!pages &&
    (contains(pages[overlay.position.pageIndex]?.overlays) ||
      Object.values(pages).some((page) => contains(page?.overlays)))
  );
}

interface VisibleLink {
  readonly overlay: ReaderLinkOverlay;
  readonly rect: readonly number[];
  readonly fragments?: readonly (readonly number[])[];
}

/** Revalidate the containing view as well as native geometry at confirmation. */
export function readerLinkClientRect(
  view: ReaderViewRuntime,
  overlay: ReaderLinkOverlay,
  window: Window,
): readonly number[] | null {
  return linkIsCurrent(view, overlay, window) ? linkClientRect(view, overlay) : null;
}

function linkPositionKey({ pageIndex, rects, nextPageRects }: ReaderLinkPosition): string {
  return `${pageIndex}:${rects.map((rect) => rect.join(',')).join(';')}:${nextPageRects?.map((rect) => rect.join(',')).join(';') ?? ''}`;
}

/** Native overlays retain exact source/destination identity; discovery performs no navigation. */
export function readerVisibleLinks(
  view: ReaderViewRuntime,
  window: Window,
  exact = false,
): readonly VisibleLink[] {
  const native = view as NativeReaderViewRuntime;
  if ((native._iframeWindow && native._iframeWindow !== window) || !visibleWindow(window))
    return [];
  const pages = native._pdfPages;
  if (!pages || typeof pages !== 'object')
    throw new Error(`PDF page map unavailable (${typeof pages})`);
  if (typeof native.getClientRectForPopup !== 'function')
    throw new Error('PDF client-rectangle conversion unavailable');
  const width = window.innerWidth || window.document.documentElement.clientWidth;
  const height = window.innerHeight || window.document.documentElement.clientHeight;
  const seen = new Set<string>();
  const result: VisibleLink[] = [];
  const visible = (rect: readonly number[]) =>
    rect[2]! > 0 && rect[3]! > 0 && rect[0]! < width && rect[1]! < height;
  for (const page of Object.values(pages)) {
    if (!Array.isArray(page?.overlays)) continue;
    for (const overlay of page.overlays) {
      if (!isLink(overlay)) continue;
      let key: string;
      if (exact) {
        const destination =
          overlay.type === 'external-link'
            ? overlay.url
            : linkPositionKey(
                overlay.type === 'internal-link'
                  ? overlay.destinationPosition
                  : overlay.references[0]!.position,
              );
        key = `${linkPositionKey(overlay.position)}|${overlay.type}|${destination}`;
      } else {
        key = `${overlay.position.pageIndex}:`;
        for (const rect of overlay.position.rects) {
          for (const coordinate of rect) key += `${Math.round(coordinate * 10)},`;
          key += ';';
        }
      }
      if (seen.has(key)) continue;
      const fragments = exact ? linkFragments(view, overlay, window).filter(visible) : undefined;
      const rect = fragments ? fragments[0] : linkClientRect(view, overlay);
      if (!rect || !visible(rect)) continue;
      seen.add(key);
      result.push(fragments ? { overlay, rect, fragments } : { overlay, rect });
    }
  }
  return result;
}

export function openReaderExternalLink(view: ReaderViewRuntime, url: string): void | Promise<void> {
  const native = view as NativeReaderViewRuntime;
  if (typeof native._onOpenLink !== 'function') throw new Error('missing external open-link');
  return native._onOpenLink(url);
}
export function prepareReaderLinkLocation(
  reader: ReaderRuntime,
  position: ReaderLinkPosition,
): { readonly position: ReaderLinkPosition } {
  const window = readerWindow(reader);
  if (!window) throw new Error('reader window unavailable');
  return cloneInto({ position }, window);
}
export function navigateReaderLink(
  view: ReaderViewRuntime,
  location: { readonly position: ReaderLinkPosition },
): void | Promise<void> {
  const native = view as NativeReaderViewRuntime;
  if (typeof native.navigate !== 'function') throw new Error('missing internal navigation');
  return native.navigate(location);
}

import { recognizeIdentifiers, type IdentifierMatch } from '../../identifiers';
import {
  readerLinkClientRect,
  readerLinkClientFragments,
  readerVisibleLinks,
  readerVisibleAnnotations,
  visiblePdfTextChunks,
  type ReaderViewRuntime,
  type ReaderRuntime,
} from '../../toolkit/reader';
import type { ReaderHintTarget } from './target-hints';
import type { PdfWindow } from '../../reader/types';
import type { ReaderLinkOverlay } from '../../toolkit/reader';

export type IdentifierTarget =
  | { readonly kind: 'native'; readonly overlay: ReaderLinkOverlay }
  | { readonly kind: 'text'; readonly match: IdentifierMatch };

export interface ReaderCopyTarget {
  readonly kind: IdentifierMatch['kind'] | 'link' | 'annotation-text' | 'annotation-comment';
  readonly text: string;
}

type Rect = readonly number[];
const ANNOTATION_ROLES = ['annotation-text', 'annotation-comment'] as const;

function readingOrder(first: ReaderHintTarget<unknown>, second: ReaderHintTarget<unknown>): number {
  return first.rect[1]! - second.rect[1]! || first.rect[0]! - second.rect[0]!;
}

function overlaps(first: readonly number[], second: readonly number[]): boolean {
  const width = Math.max(0, Math.min(first[2]!, second[2]!) - Math.max(first[0]!, second[0]!));
  const height = Math.max(0, Math.min(first[3]!, second[3]!) - Math.max(first[1]!, second[1]!));
  const area = Math.min(
    (first[2]! - first[0]!) * (first[3]! - first[1]!),
    (second[2]! - second[0]!) * (second[3]! - second[1]!),
  );
  return area > 0 && width * height >= area / 2;
}

/** A projected native target wins over overlapping text only when this action accepts it. */
function collectIdentifiers<Value>(
  view: ReaderViewRuntime,
  window: PdfWindow,
  project: (target: IdentifierTarget) => Value | null,
  caption?: (value: Value) => string,
  exact = false,
): ReaderHintTarget<Value>[] {
  const result: ReaderHintTarget<Value>[] = [];
  const native: Rect[] = [];
  for (const { overlay, rect, fragments } of readerVisibleLinks(view, window, exact)) {
    const value = project({ kind: 'native', overlay });
    if (value === null) continue;
    if (fragments) for (const fragment of fragments) native.push(fragment);
    else native.push(rect);
    result.push({
      value,
      rect,
      caption: caption?.(value),
      currentRect: () => readerLinkClientRect(view, overlay, window),
      geometry: fragments && {
        fragments,
        current: () => readerLinkClientFragments(view, overlay, window),
      },
    });
  }
  const occurrences = new Map<string, Rect[]>();
  for (const chunk of visiblePdfTextChunks(window)) {
    for (const match of recognizeIdentifiers(chunk.text)) {
      const rects = chunk
        .rects(match.start, match.end)
        .map((rect) => [rect.left, rect.top, rect.right, rect.bottom]);
      const rect = rects[0];
      const key = `${match.kind}:${match.value}`;
      const previous = occurrences.get(key);
      if (
        !rect ||
        native.some((prior) => rects.some((source) => overlaps(prior, source))) ||
        previous?.some((prior) => rects.some((source) => overlaps(prior, source)))
      )
        continue;
      const value = project({ kind: 'text', match });
      if (value === null) continue;
      if (previous) for (const occurrence of rects) previous.push(occurrence);
      else occurrences.set(key, rects);
      const currentRect = (): readonly number[] | null => {
        const first = chunk.rects(match.start, match.end)[0];
        return first ? [first.left, first.top, first.right, first.bottom] : null;
      };
      result.push({
        value,
        rect,
        currentRect,
        caption: caption?.(value),
        geometry: exact
          ? {
              fragments: rects,
              current: () =>
                chunk.rects(match.start, match.end).map((r) => [r.left, r.top, r.right, r.bottom]),
            }
          : undefined,
      });
    }
  }
  return result;
}

/** Preserve captured native destinations and each distinct visible occurrence. */
export function identifierHintTargets(
  view: ReaderViewRuntime,
  window: PdfWindow,
): readonly ReaderHintTarget<IdentifierTarget>[] {
  return collectIdentifiers(view, window, (target) => target, undefined, true).sort(readingOrder);
}

/** Keep the exact URL for following, but copy a canonical identifier when it spans the URL. */
function identifierCopyData(target: IdentifierTarget): ReaderCopyTarget | null {
  if (target.kind === 'text') return { kind: target.match.kind, text: target.match.value };
  if (target.overlay.type !== 'external-link') return null;
  const url = target.overlay.url;
  const match = recognizeIdentifiers(url).find(
    (candidate) => candidate.start === 0 && candidate.end === url.length,
  );
  return match ? { kind: match.kind, text: match.value } : { kind: 'link', text: url };
}

/** Annotation roles are independent copy intents, never deduplicated against identifiers. */
export function readerCopyTargets(
  reader: ReaderRuntime,
  view: ReaderViewRuntime,
  window: PdfWindow,
  text: (key: string) => string,
): readonly ReaderHintTarget<ReaderCopyTarget>[] {
  const result = collectIdentifiers(view, window, identifierCopyData, (value) =>
    text(`reader.hints.${value.kind}`),
  );
  for (const annotation of readerVisibleAnnotations(reader, view, window)) {
    const group = `annotation:${annotation.key}`;
    for (const kind of ANNOTATION_ROLES) {
      const value = kind === 'annotation-text' ? annotation.text : annotation.comment;
      if (!value.trim()) continue;
      result.push({
        value: { kind, text: value },
        rect: annotation.rect,
        currentRect: annotation.currentRect,
        group,
        caption: text(`reader.hints.${kind}`),
      });
    }
  }
  return result.sort(readingOrder);
}

/** Resolver URLs belong to the follow action, not to the recognizers or the copy representation. */
export function identifierOpenURL(match: IdentifierMatch): string {
  if (match.kind === 'http' || /^https?:\/\//i.test(match.raw)) return match.raw;
  const path = encodeURIComponent(match.value).replace(/%2F/gi, '/');
  return match.kind === 'doi' ? `https://doi.org/${path}` : `https://arxiv.org/abs/${path}`;
}

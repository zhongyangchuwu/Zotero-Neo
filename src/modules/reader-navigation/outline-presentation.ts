import {
  documentCaptionIdentity,
  type DocumentCaptionIdentity,
} from '../../document-analysis/local-rules';
import type { ReaderNativeOutlineEntry } from '../../toolkit/reader';

const NUMBERED_HEADING = /^\s*(\d+(?:\.\d+)*)(?:[.)、])?\s+\S/;

const MEANINGFUL_TITLE = /\p{L}/u;

export function outlineEntryKind(
  title: string,
  depth: number,
): 'figure' | 'table' | 'section' | 'subsection' | null {
  const caption = documentCaptionIdentity(title);
  if (caption) return caption.kind;

  if (!MEANINGFUL_TITLE.test(title)) return null;
  const numberedHeading = NUMBERED_HEADING.exec(title);
  if (numberedHeading) return numberedHeading[1].includes('.') ? 'subsection' : 'section';
  return depth > 0 ? 'subsection' : 'section';
}

export function captionOutlineKey(identity: DocumentCaptionIdentity, pageIndex: number): string {
  return `${pageIndex}:${identity.kind}:${identity.label.toLowerCase()}`;
}

/** Only authored entries with a destination on the same page can replace a detected caption. */
export function authoredCaptionKeys(
  outline: readonly ReaderNativeOutlineEntry[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  const visit = (entries: readonly ReaderNativeOutlineEntry[]): void => {
    for (const { title, location, items } of entries) {
      if (location) {
        const identity = documentCaptionIdentity(title);
        if (identity) keys.add(captionOutlineKey(identity, location.position.pageIndex));
      }
      if (items?.length) visit(items);
    }
  };
  visit(outline);
  return keys;
}

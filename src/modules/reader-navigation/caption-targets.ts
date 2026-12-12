import { structuredDocumentBlocks } from '../../toolkit/reader';
import { nativeBlocks } from '../../document-analysis/native';
import type { DocumentObjectGroup, DocumentRegion } from '../../document-analysis/contracts';
import {
  documentObjectGroups,
  documentObjectLocation,
} from '../../document-analysis/object-groups';
import type { ReaderLocalLayout } from '../../reader/local-layout';
import type { ReaderLinkPosition, ReaderNativeOutlineEntry } from '../../toolkit/reader';

export interface ReaderCaptionTarget extends ReaderNativeOutlineEntry {
  readonly kind: 'figure' | 'table';
  readonly label: string;
  readonly association?: DocumentObjectGroup['association'];
  readonly location: { readonly position: ReaderLinkPosition };
}

type CaptionState = 'idle' | 'loading' | 'ready' | 'unavailable';
type CaptionEntries = readonly ReaderCaptionTarget[];
type CaptionLoad =
  | { readonly state: 'loading'; readonly promise: Promise<CaptionEntries> }
  | {
      readonly state: 'ready';
      readonly promise: Promise<CaptionEntries>;
      readonly entries: CaptionEntries;
    };
const EMPTY: CaptionEntries = [];
function headingText(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[\s\u00ad\u200b]+/gu, '')
    .toLowerCase();
}

/** The top of a right-hand panel can be slightly higher than its left-hand sibling. */
export function captionOrdinal(label: string): number {
  const number = Number.parseInt(label, 10);
  return Number.isNaN(number) ? Number.MAX_SAFE_INTEGER : number;
}

type Heading = { readonly title: string; readonly position: ReaderLinkPosition };

/** PDF-local caption targets and the independent native heading precision path. */
export class ReaderCaptionTargets {
  readonly #itemID: number | undefined;
  readonly #onChange: () => void;
  readonly #debug: (message: string) => void;
  readonly #isCurrent: () => boolean;
  readonly #layout: Pick<ReaderLocalLayout, 'figures' | 'isCurrent'>;
  #load: CaptionLoad | 'unavailable' | null = null;
  #headings?: Map<number, Heading[]>;
  #headingPromise: Promise<void> | null = null;
  #disposed = false;

  constructor(
    itemID: number | undefined,
    onChange: () => void,
    debug: (message: string) => void,
    isCurrent: () => boolean,
    layout: Pick<ReaderLocalLayout, 'figures' | 'isCurrent'>,
  ) {
    this.#itemID = itemID;
    this.#onChange = onChange;
    this.#debug = debug;
    this.#isCurrent = isCurrent;
    this.#layout = layout;
  }

  get state(): CaptionState {
    if (!this.sourceCurrent() || this.#load === 'unavailable') return 'unavailable';
    return this.#load?.state ?? 'idle';
  }
  get entries(): readonly ReaderCaptionTarget[] {
    if (!this.sourceCurrent() || this.#load === 'unavailable') return EMPTY;
    return this.#load?.state === 'ready' ? this.#load.entries : EMPTY;
  }

  /**
   * After loadHeadings(), corrects authored bookmarks that precede a page-broken heading.
   * Only a unique native heading on the authored page or its next page can replace it.
   * This lookup performs no I/O and never adds headings to the authored hierarchy.
   */
  headingPosition(entry: ReaderNativeOutlineEntry): ReaderLinkPosition | null {
    const authored = entry.location?.position;
    if (
      !authored ||
      !this.sourceCurrent() ||
      !Number.isSafeInteger(authored.pageIndex) ||
      authored.pageIndex < 0
    )
      return null;
    const title = headingText(entry.title);
    if (!title) return null;
    let found: ReaderLinkPosition | null = null;
    for (let offset = 0; offset < 2; offset++) {
      const candidates = this.#headings?.get(authored.pageIndex + offset);
      if (!candidates) continue;
      for (const heading of candidates) {
        if (heading.title !== title) {
          if (!heading.title.endsWith(title)) continue;
          const ordinal = heading.title.slice(0, -title.length);
          if (!/^(?:\d+(?:[.-]\d+)*|[a-z](?:\.\d+)*)[.)]?$/u.test(ordinal)) continue;
        }
        if (found) return null;
        found = heading.position;
      }
    }
    return found;
  }

  load(): Promise<readonly ReaderCaptionTarget[]> {
    if (!this.sourceCurrent()) return Promise.resolve(EMPTY);
    if (this.#load && this.#load !== 'unavailable') return this.#load.promise;
    const loading = Promise.resolve().then(async (): Promise<CaptionEntries> => {
      if (!this.sourceCurrent()) return EMPTY;
      let entries: CaptionEntries;
      try {
        const regions = await this.#layout.figures();
        if (!this.sourceCurrent()) return EMPTY;
        entries = this.targets(regions);
      } catch (error) {
        if (!this.sourceCurrent()) return EMPTY;
        this.#load = 'unavailable';
        this.#debug(`Reader local captions unavailable: ${String(error)}`);
        if (this.#load === 'unavailable' && this.sourceCurrent()) this.#onChange();
        return EMPTY;
      }
      if (!this.sourceCurrent()) return EMPTY;
      this.#load = { state: 'ready', promise: loading, entries };
      this.#onChange();
      return this.entries;
    });
    this.#load = { state: 'loading', promise: loading };
    this.#onChange();
    return loading;
  }

  dispose(): void {
    this.#disposed = true;
    this.#load = null;
    this.#headings = undefined;
    this.#headingPromise = null;
  }

  async loadHeadings(): Promise<void> {
    if (!this.sourceCurrent()) return;
    await (this.#headingPromise ??= this.readHeadings());
  }

  sourceCurrent(target?: ReaderCaptionTarget): boolean {
    return (
      !this.#disposed &&
      this.#isCurrent() &&
      this.#layout.isCurrent() &&
      (!target ||
        (this.#load !== 'unavailable' &&
          this.#load?.state === 'ready' &&
          this.#load.entries.includes(target)))
    );
  }

  private targets(regions: readonly DocumentRegion[]): readonly ReaderCaptionTarget[] {
    const pages = new Map<number, DocumentRegion[]>();
    for (const region of regions) {
      const page = pages.get(region.pageIndex);
      if (page) page.push(region);
      else pages.set(region.pageIndex, [region]);
    }
    const targets: ReaderCaptionTarget[] = [];
    for (const page of pages.values()) {
      for (const group of documentObjectGroups(page)) {
        if (!group.label || !group.captionRegionIds.length) continue;
        targets.push({
          title: group.title,
          kind: group.kind,
          label: group.label,
          association: group.association,
          location: { position: documentObjectLocation(page, group) },
        });
      }
    }
    return targets.sort(
      (a, b) =>
        a.location.position.pageIndex - b.location.position.pageIndex ||
        captionOrdinal(a.label) - captionOrdinal(b.label),
    );
  }

  private async readHeadings(): Promise<void> {
    try {
      const blocks = await structuredDocumentBlocks(this.#itemID, () => this.sourceCurrent());
      if (!blocks || !this.sourceCurrent()) return;
      const headings = new Map<number, Heading[]>();
      for (const { text, parts } of nativeBlocks(blocks, 'heading')) {
        let pageIndex = Infinity;
        const rects: ReaderLinkPosition['rects'][number][] = [];
        for (const part of parts) {
          if (part.pageIndex < pageIndex) {
            pageIndex = part.pageIndex;
            rects.length = 0;
          }
          if (part.pageIndex === pageIndex) rects.push(part.rect);
        }
        const heading = { title: headingText(text), position: { pageIndex, rects } };
        const page = headings.get(pageIndex);
        if (page) page.push(heading);
        else headings.set(pageIndex, [heading]);
      }
      if (this.sourceCurrent()) this.#headings = headings;
    } catch (error) {
      if (this.sourceCurrent())
        this.#debug(`Reader heading precision unavailable: ${String(error)}`);
    }
  }
}

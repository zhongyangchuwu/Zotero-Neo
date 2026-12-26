import { scanMentions } from './mentions.ts';
import { adaptDetectionPage, type PageInfo, type VisualItem } from './model.ts';
import type { PdfSource } from './pdf-source.ts';

/** Page deltas belong only to this run; they never seed the final index or overrides. */
export class DetectionPreview {
  readonly #pages = new Map<number, VisualItem[]>();
  readonly #scanned = new Map<number, number>();
  #visible: readonly number[] = [];
  #revision = 0;
  #scanning = false;
  #closed = false;
  items: VisualItem[] = [];

  constructor(
    readonly pdf: Pick<PdfSource, 'text'>,
    readonly changed: () => void,
  ) {}

  append(page: PageInfo, entries: unknown[]) {
    if (this.#closed || (!entries.length && !this.#pages.has(page.pageIndex))) return false;
    const items = adaptDetectionPage(entries, page);
    const ids = new Set(items.map(({ id }) => id));
    if (
      ids.size !== items.length ||
      this.items.some((item) => item.pageIndex !== page.pageIndex && ids.has(item.id))
    )
      throw new Error('Duplicate item in indexing progress.');
    this.#pages.set(page.pageIndex, items);
    this.items = [...this.#pages.values()].flat();
    this.#revision++;
    this.#schedule();
    return true;
  }

  prioritize(pages: readonly number[]) {
    this.#visible = pages;
    this.#schedule();
  }

  close() {
    this.#closed = true;
    this.#pages.clear();
    this.#scanned.clear();
    this.items = [];
  }

  #schedule() {
    if (this.#closed || this.#scanning || !this.items.length) return;
    const page = this.#visible.find((index) => this.#scanned.get(index) !== this.#revision);
    if (page === undefined) return;
    this.#scanning = true;
    void this.#scan(page).finally(() => {
      this.#scanning = false;
      this.#schedule();
    });
  }

  async #scan(page: number) {
    const revision = this.#revision;
    this.#scanned.set(page, revision);
    // A page without readable text has no provisional hotspots. The final
    // engine result, not this preview, determines its authoritative links.
    const matches = await scanMentions(this.pdf, this.items, page).catch(() => undefined);
    if (!matches || this.#closed || revision !== this.#revision) return;
    let changed = false;
    for (const item of this.items) {
      const found = matches.get(item.id);
      if (!found && !item.mentions.some((mention) => mention.pageIndex === page)) continue;
      item.mentions = item.mentions.filter((mention) => mention.pageIndex !== page);
      if (found) item.mentions.push(...found);
      changed = true;
    }
    if (changed) this.changed();
  }
}

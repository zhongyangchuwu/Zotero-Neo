import { paperCaptionKey } from '../../src/core/paper-caption-key';
import { QUICK_ENGINE_VERSION, type PaperDetectionMode } from '../../src/core/paper-port';
import type { VisualOutput } from '../../src/core/visual-library';

export type Box = [number, number, number, number];
export type Kind = 'figure' | 'table' | 'equation';
export interface Mention {
  pageIndex: number;
  boxes: Box[];
  /** The visible reference, e.g. Fig. 2b. */
  text: string;
  /** Surrounding prose. */
  context: string;
  sentence?: string;
}
export interface VisualItem {
  id: string;
  kind: Kind;
  label: string;
  pageIndex: number;
  subjectBox: Box | null;
  captionBox: Box | null;
  caption: string;
  footnoteBoxes: Box[];
  footnotes: string[];
  subpanels: { label: string; box: Box; caption?: string }[];
  mentions: Mention[];
  flags: string[];
}
export interface PageInfo {
  pageIndex: number;
  box: Box;
  rotation: number;
  /** PDF user-space scale; omitted on old caches and ordinary pages. */
  userUnit?: number;
}
/** UI coordinates are absolute, unrotated PDF user-space units; pages are zero based. */
export interface PaperVisualIndexV1 {
  version: 1;
  docHash: string;
  pages: PageInfo[];
  items: VisualItem[];
}
export interface WorkbenchHost extends WorkbenchServices {
  readPdf(id: string, signal: AbortSignal): Promise<Uint8Array>;
}
export interface WorkbenchServices {
  output?(request: VisualOutput): Promise<void>;
  copyText?(text: string): Promise<void>;
  providerRequest?(endpoint: string, body: string, signal: AbortSignal): Promise<Response>;
  exportFixture?(filename: string, value: unknown): Promise<boolean>;
  json: { read(key: string): Promise<unknown>; write(key: string, value: unknown): Promise<void> };
  preferences: {
    read(key: string): Promise<unknown>;
    write(key: string, value: unknown): Promise<void>;
  };
  jump?(target: { documentId: string; pageIndex: number; boxes: Box[] }): void;
}
export interface PaperInput {
  id: string;
  title: string;
  detail?: string;
  language?: string;
  benchmarkId?: string;
  detection: unknown;
  startPage?: number;
}
export interface Change {
  id: string;
  item: VisualItem | null;
}

export function isBox(value: unknown): value is Box {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(Number.isFinite) &&
    value[0] < value[2] &&
    value[1] < value[3]
  );
}

export function union(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  let [l, b, r, t] = boxes[0];
  for (const box of boxes) {
    l = Math.min(l, box[0]);
    b = Math.min(b, box[1]);
    r = Math.max(r, box[2]);
    t = Math.max(t, box[3]);
  }
  return [l, b, r, t];
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const strings = (value: unknown) =>
  array(value).filter((entry): entry is string => typeof entry === 'string');
const rect = (value: unknown) => (isBox(value) ? value : null);

function normalizeItem(
  entry: unknown,
  index: number,
  pageCount: number,
  canonical: boolean,
): VisualItem {
  const row = object(entry);
  const { kind, pageIndex } = row;
  const label = text(row.label);
  if (
    (kind !== 'figure' && kind !== 'table' && kind !== 'equation') ||
    !label ||
    typeof pageIndex !== 'number' ||
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    pageIndex >= pageCount
  ) {
    throw new Error(`Invalid visual record ${index + 1}.`);
  }
  if (
    canonical &&
    ((row.subjectBox !== null && !isBox(row.subjectBox)) ||
      (row.captionBox !== null && !isBox(row.captionBox)) ||
      !Array.isArray(row.footnoteBoxes) ||
      !row.footnoteBoxes.every(isBox) ||
      !Array.isArray(row.subpanels) ||
      row.subpanels.some((panel) => !isBox(object(panel).box)) ||
      !Array.isArray(row.flags) ||
      row.flags.some((flag) => typeof flag !== 'string'))
  ) {
    throw new Error(`Invalid visual index geometry or flags at record ${index + 1}.`);
  }
  const cap = object(row.caption);
  const notes = array(row.footnotes).map(object);
  const subpanels = array(row.subpanels).flatMap((part, i) => {
    const panel = object(part);
    const box = rect(canonical ? panel.box : panel.rect);
    const label = text(panel.label) || String(i + 1);
    const caption = text(panel.caption);
    return box ? [{ box, label, ...(caption && { caption }) }] : [];
  });
  const mentions = array(row.mentions)
    .map(object)
    .map((m): Mention => {
      if (
        typeof m.pageIndex !== 'number' ||
        !Number.isInteger(m.pageIndex) ||
        m.pageIndex < 0 ||
        m.pageIndex >= pageCount ||
        !Array.isArray(m.boxes) ||
        !m.boxes.length ||
        !m.boxes.every(isBox)
      ) {
        throw new Error(`Invalid citation position in record ${index + 1}.`);
      }
      return {
        pageIndex: m.pageIndex,
        boxes: m.boxes,
        text: text(m.text),
        context: text(m.context),
        ...(typeof m.sentence === 'string' && { sentence: m.sentence }),
      };
    });
  const subjectBox = rect(canonical ? row.subjectBox : object(row.body).rect);
  const captionBox = rect(canonical ? row.captionBox : cap.rect);
  const flags = strings(row.flags);
  if (!canonical) {
    if (!subjectBox) flags.push('missing-subject');
    if (!captionBox && kind !== 'equation') flags.push('missing-caption');
  }
  const footnotes = notes.filter((note) => isBox(note.rect));
  return {
    id: text(row.id) || `${kind}:${pageIndex}:${label}:${index}`,
    kind,
    label,
    pageIndex,
    subjectBox,
    captionBox,
    caption: text(canonical ? row.caption : cap.text),
    footnoteBoxes: canonical
      ? array(row.footnoteBoxes).filter(isBox)
      : footnotes.map((n) => n.rect as Box),
    footnotes: canonical ? strings(row.footnotes) : footnotes.map((n) => text(n.text)),
    subpanels,
    mentions,
    flags: [
      ...new Set(kind === 'equation' ? flags.filter((flag) => flag !== 'missing-caption') : flags),
    ],
  };
}

function engineBox(value: unknown, page: PageInfo): Box {
  if (!isBox(value)) throw new Error('Invalid engine box.');
  const [left, , , top] = page.box;
  const unit = page.userUnit ?? 1;
  // The engine already removed the CropBox origin and applied UserUnit, but
  // not the page rotation. PDF.js applies scale and rotation when projecting.
  return [
    left + value[0] / unit,
    top - value[3] / unit,
    left + value[2] / unit,
    top - value[1] / unit,
  ];
}

function engineItem(
  row: Record<string, unknown>,
  page: PageInfo,
  pages?: PageInfo[],
  quick = false,
): VisualItem {
  const id = text(row.id);
  const { kind } = row;
  if (
    !id ||
    (kind !== 'figure' && kind !== 'table' && kind !== 'equation') ||
    row.page !== page.pageIndex + 1 ||
    (row.label !== null && !text(row.label)) ||
    !Array.isArray(row.footnoteBoxes) ||
    !Array.isArray(row.subpanels) ||
    !Array.isArray(row.flags) ||
    (pages && !Array.isArray(row.mentions) && !(kind === 'equation' && row.mentions === undefined))
  )
    throw new Error('Invalid engine visual.');
  const unitBox = (value: unknown) => engineBox(value, page);
  const footnoteBoxes = row.footnoteBoxes.map(unitBox);
  const footnoteText = text(row.footnoteText);
  const mentions = pages
    ? array(row.mentions).map((entry): Mention => {
        const mention = object(entry);
        const target = typeof mention.page === 'number' && pages[mention.page - 1];
        if (!target) throw new Error('Invalid engine citation page.');
        const sentence = text(mention.contextSentence);
        return {
          pageIndex: target.pageIndex,
          boxes: [engineBox(mention.matchBox, target)],
          text: text(mention.matchText),
          context: sentence,
          sentence,
        };
      })
    : [];
  return {
    id,
    kind,
    label: text(row.label) || 'Unlabeled',
    pageIndex: page.pageIndex,
    subjectBox: quick && row.subjectBox === null ? null : unitBox(row.subjectBox),
    captionBox: row.captionBox === null ? null : unitBox(row.captionBox),
    caption: text(row.captionText),
    footnoteBoxes,
    // The engine joins full notes with newlines, also used within individual notes.
    // Keep the full text while retaining one slot per box for the editor.
    footnotes: footnoteBoxes.length
      ? footnoteBoxes.map((_, i) => (i === 0 ? footnoteText : ''))
      : footnoteText
        ? [footnoteText]
        : [],
    subpanels: row.subpanels.map((entry, i) => {
      const panel = object(entry);
      const caption = text(panel.captionText);
      return {
        label: text(panel.label) || String(i + 1),
        box: unitBox(panel.box),
        ...(caption && { caption }),
      };
    }),
    mentions,
    flags: strings(row.flags).filter((flag) => kind !== 'equation' || flag !== 'missing-caption'),
  };
}

export function adaptDetectionPage(entries: unknown[], page: PageInfo): VisualItem[] {
  return entries.map((entry) => engineItem(object(entry), page));
}

/** Adapt raw engine, cache V1 or legacy detector records without altering their input. */
export function adaptDetection(input: unknown, docHash: string, pages: PageInfo[]) {
  const source = object(input);
  if (source.docHash !== undefined && source.docHash !== docHash) {
    throw new Error('The visual index belongs to a different PDF.');
  }
  if (source.schemaVersion !== undefined && source.schemaVersion !== '1.0')
    throw new Error('Unsupported visual index schema.');
  const format =
    source.schemaVersion === '1.0' ? 'engine' : source.version === 1 ? 'v1' : 'records';
  const engineVersion = format === 'engine' ? text(source.engineVersion) : undefined;
  const mode: PaperDetectionMode | 'legacy' =
    format !== 'engine'
      ? 'legacy'
      : source.mode === 'quick' && engineVersion === QUICK_ENGINE_VERSION
        ? 'quick'
        : 'precise';
  if (
    format === 'engine' &&
    ((source.mode === 'quick') !== (engineVersion === QUICK_ENGINE_VERSION) ||
      (source.mode !== undefined && source.mode !== 'quick' && source.mode !== 'precise'))
  )
    throw new Error('Unsupported visual index detection mode.');
  const entries = Array.isArray(input) ? input : (source.items ?? source.figures ?? source.records);
  if (!Array.isArray(entries))
    throw new Error('Expected a visual index or native detection records.');
  if (
    format === 'engine' &&
    (source.docHash !== docHash ||
      !text(source.engineVersion) ||
      !Array.isArray(source.pages) ||
      source.pages.length !== pages.length ||
      source.pages.some((entry, i) => {
        const { page, width, height, rotation } = object(entry);
        const {
          box: [left, bottom, right, top],
          userUnit = 1,
        } = pages[i];
        return (
          page !== i + 1 ||
          rotation !== ((pages[i].rotation % 360) + 360) % 360 ||
          typeof width !== 'number' ||
          typeof height !== 'number' ||
          !(Math.abs(width - (right - left) * userUnit) <= 0.01) ||
          !(Math.abs(height - (top - bottom) * userUnit) <= 0.01)
        );
      }))
  )
    throw new Error('The engine index page geometry does not match this PDF.');
  if (
    format === 'v1' &&
    (!Array.isArray(source.pages) ||
      source.pages.length !== pages.length ||
      source.pages.some((entry, i) => {
        const candidate = object(entry);
        return (
          candidate.pageIndex !== i ||
          candidate.rotation !== pages[i].rotation ||
          !isBox(candidate.box) ||
          candidate.box.some((value, n) => Math.abs(value - pages[i].box[n]) > 0.01)
        );
      }))
  )
    throw new Error('The visual index page geometry does not match this PDF.');
  const missingMentions = new Set<string>();
  const ids = new Set<string>();
  const items = entries.map((entry, i) => {
    const raw = object(entry);
    const page = typeof raw.page === 'number' && pages[raw.page - 1];
    if (format === 'engine' && !page) throw new Error('Invalid engine visual page.');
    const item =
      format === 'engine' && page
        ? engineItem(raw, page, pages, mode === 'quick')
        : normalizeItem(entry, i, pages.length, format === 'v1' || 'subjectBox' in raw);
    if (ids.has(item.id)) throw new Error(`Duplicate visual item ID: ${item.id}`);
    ids.add(item.id);
    // Quick leaves references to the native text scanner. A precise empty list is authoritative.
    if (mode === 'quick' || !Array.isArray(raw.mentions)) missingMentions.add(item.id);
    return item;
  });
  const index: PaperVisualIndexV1 = { version: 1, docHash, pages, items };
  return {
    index,
    missingMentions,
    format,
    mode,
    engineVersion,
  };
}

interface OverrideFile {
  version: 1;
  docHash: string;
  entries: { id: string; history: (VisualItem | null)[] }[];
}

export class Overrides {
  readonly key: string;
  #history = new Map<string, (VisualItem | null)[]>();
  #legacyIds = new Map<string, string>();
  constructor(
    readonly index: PaperVisualIndexV1,
    readonly json: WorkbenchHost['json'],
  ) {
    this.key = `overrides.${index.docHash}.json`;
  }
  async load() {
    const stored = await this.json.read(this.key);
    if (stored == null) return;
    const data = object(stored);
    if (data.version !== 1 || data.docHash !== this.index.docHash || !Array.isArray(data.entries)) {
      throw new Error('The local override file does not match this PDF.');
    }
    const originals = new Set(this.index.items.map(({ id }) => id));
    const storedIds = new Set(data.entries.map((value) => object(value).id));
    for (const entry of data.entries.map(object)) {
      if (typeof entry.id !== 'string' || !Array.isArray(entry.history) || !entry.history.length) {
        throw new Error('Invalid local override history.');
      }
      const storedId = entry.id;
      let id = storedId;
      // Old native records generated IDs from the caption, page and list ordinal.
      // Resolve only an unambiguous same-page match; leave the override file untouched.
      const legacy = !originals.has(storedId) && /^(figure|table):(\d+):(.+):\d+$/u.exec(storedId);
      if (legacy) {
        const key = paperCaptionKey(legacy[3]);
        const matches = this.index.items.filter(
          (item) =>
            item.kind === legacy[1] &&
            item.pageIndex === Number(legacy[2]) &&
            paperCaptionKey(item.label) === key,
        );
        if (
          matches.length === 1 &&
          !storedIds.has(matches[0].id) &&
          !this.#history.has(matches[0].id)
        ) {
          id = matches[0].id;
          this.#legacyIds.set(id, storedId);
        }
      }
      this.#history.set(
        id,
        entry.history.map((item, i) => {
          if (item === null) return null;
          const visual = normalizeItem(item, i, this.index.pages.length, true);
          if (visual.id !== storedId) throw new Error('Invalid local override item ID.');
          return id === storedId ? visual : { ...visual, id };
        }),
      );
    }
  }
  get items() {
    const rows = new Map(this.index.items.map((item) => [item.id, item]));
    for (const [id, history] of this.#history) {
      const entry = history.at(-1);
      if (entry) rows.set(id, entry);
      else rows.delete(id);
    }
    return [...rows.values()];
  }
  apply(changes: Change[]) {
    const next = new Map(this.#history);
    for (const { id, item } of changes) next.set(id, [...(next.get(id) ?? []), item]);
    return this.#save(next);
  }
  undo(ids: string[]) {
    const next = new Map(this.#history);
    let changed = false;
    for (const id of ids) {
      const history = this.#history.get(id);
      if (!history) continue;
      if (history.length > 1) next.set(id, history.slice(0, -1));
      else next.delete(id);
      changed = true;
    }
    return changed ? this.#save(next) : Promise.resolve();
  }
  reset() {
    return this.#save(new Map());
  }
  changedIds(pageIndex: number) {
    const originals = new Map(this.index.items.map((item) => [item.id, item.pageIndex]));
    return [...this.#history]
      .filter(
        ([id, history]) =>
          (history.at(-1)?.pageIndex ??
            originals.get(id) ??
            history.find((item) => item)?.pageIndex) === pageIndex,
      )
      .map(([id]) => id);
  }
  async #save(next: Map<string, (VisualItem | null)[]>) {
    const file: OverrideFile = {
      version: 1,
      docHash: this.index.docHash,
      entries: [...next].map(([id, history]) => {
        const storedId = this.#legacyIds.get(id);
        return storedId
          ? { id: storedId, history: history.map((item) => item && { ...item, id: storedId }) }
          : { id, history };
      }),
    };
    await this.json.write(this.key, file);
    this.#history = next;
  }
}

/** A one-document reference row consumed by the detector's scorePaper. */
export function regressionFixture(
  paper: PaperInput,
  index: PaperVisualIndexV1,
  items: VisualItem[],
  pageIndex: number,
) {
  const onPage = items.filter((item) => item.pageIndex === pageIndex);
  const key = (item: VisualItem) => JSON.stringify([index.docHash, pageIndex, item.id]);
  const checks = onPage
    .filter((item) => item.subjectBox && item.captionBox)
    .map((item) => ({
      id: item.id,
      key: key(item),
      kind: item.kind,
      pageIndex,
      rect: item.subjectBox!,
      captionRect: item.captionBox!,
      text: item.caption || null,
      contentRect: null,
      complex: item.kind === 'table' && item.flags.includes('complex-table'),
      sideways: item.flags.includes('sideways'),
      bilingual:
        /[\p{Script=Han}]/u.test(item.caption) &&
        /(?:Fig(?:ure)?\.?|Table)\s+[\dIVX]+/i.test(item.caption),
      footnoteBoxes: item.footnoteBoxes,
      subpanels: item.subpanels,
    }));
  return {
    id: paper.benchmarkId ?? paper.id,
    sha256: index.docHash,
    language: paper.language ?? 'und',
    completePages: [pageIndex],
    tags: [],
    page_count: index.pages.length,
    checks,
    unpaired: onPage
      .filter((item) => !item.subjectBox || !item.captionBox)
      .map((item) => ({
        id: item.id,
        kind: item.kind,
        pageIndex,
        rect: item.subjectBox,
        captionRect: item.captionBox,
        text: item.caption || null,
        footnoteBoxes: item.footnoteBoxes,
        subpanels: item.subpanels,
      })),
  };
}

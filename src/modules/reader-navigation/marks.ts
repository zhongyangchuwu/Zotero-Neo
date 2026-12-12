import {
  readerMarkPosition,
  readerMarkTolerance,
  readerPageCount,
  setReaderMarkPage,
  setReaderMarkExtra,
} from '../../toolkit/reader';
import type { PreferenceStore } from '../../core/preference-store';
import { readerMarksPersist } from '../../core/preferences';
import { zoteroItem } from '../../platform/zotero-items';
import type {
  AnnotationRuntime,
  ItemRuntime,
  Mark,
  MarksPayload,
  PdfWindow,
  ReaderRuntime,
} from '../../reader/types';

export interface MarksHost {
  readonly isCurrent: () => boolean;
  readonly capturePresentation: () => () => boolean;
  readonly preferences: PreferenceStore;
  readonly itemForReader: (reader: ReaderRuntime) => ItemRuntime | null;
  readonly schedule: (delay: number, task: () => void) => void;
  readonly showStatus: (message: string, duration?: number) => void;
  readonly log: (message: string) => void;
  readonly onChange?: () => void;
  readonly scrollToPageRatio: (
    pdfWindow: PdfWindow,
    pageIndex: number,
    ratio: number,
    isCurrent: () => boolean,
  ) => Promise<boolean>;
  readonly scrollDocumentToRatio: (
    pdfWindow: PdfWindow,
    ratio: number,
    isCurrent: () => boolean,
  ) => boolean;
  readonly pageNavigationSupported: (reader: ReaderRuntime, pdfWindow: PdfWindow) => boolean;
  readonly annotationPageRatio: (
    pdfWindow: PdfWindow,
    annotation: AnnotationRuntime,
  ) => Promise<{ pageIndex: number; ratio: number }>;
  readonly onJump: (
    pdfWindow: PdfWindow,
    perform: (isCurrent: () => boolean) => Promise<boolean>,
  ) => Promise<boolean>;
}

function isMark(value: unknown): value is Omit<Mark, 'ts'> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('pageIndex' in value) ||
    !('ratio' in value) ||
    !('key' in value)
  )
    return false;
  return (
    (typeof value.pageIndex === 'number' || value.pageIndex === null) &&
    typeof value.ratio === 'number' &&
    (typeof value.key === 'string' || value.key === null)
  );
}

function parseMarks(raw: string): { marks: MarkValues; base?: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('v' in value) ||
    value.v !== 1 ||
    !('marks' in value) ||
    !value.marks ||
    typeof value.marks !== 'object' ||
    Array.isArray(value.marks)
  )
    return null;
  const marks: Record<string, Mark> = Object.create(null);
  for (const [char, mark] of Object.entries(value.marks)) {
    if (!isMark(mark)) return null;
    marks[char] = {
      pageIndex: mark.pageIndex,
      ratio: Math.max(0, Math.min(1, mark.ratio)),
      key: mark.key,
      ts: 0,
    };
  }
  return {
    marks,
    base: 'base' in value && typeof value.base === 'string' ? value.base : undefined,
  };
}
const EMPTY_MARKS: Readonly<Record<string, Mark>> = Object.freeze({});

type MarkTarget = { readonly char: string; readonly mark: Mark };

type MarkValues = Record<string, Mark>;
type MarkEdit = (marks: MarkValues) => void;
type SaveResult = 'extra' | 'local' | '';
type StorageItem = Pick<ItemRuntime, 'deleted' | 'getField' | 'setField' | 'saveTx'> & {
  readonly extra?: string;
  isEditable?(): boolean;
};

interface MarkQueue {
  readonly stores: WeakMap<ItemRuntime, MarkStore>;
  tail?: Promise<SaveResult>;
}

interface MarkStore {
  readonly attachment: ItemRuntime;
  readonly parentID: number | undefined;
  readonly item: StorageItem | null;
  readonly prefix: string;
  readonly preference: string;
  readonly queue: MarkQueue;
  readonly subscribers: Set<ReaderMarks>;
  readonly edits: Set<MarkEdit>;
  pending?: Promise<SaveResult>;
  marks: MarkValues;
}

interface MarkSource {
  readonly extra: string | undefined;
  readonly base: string;
  readonly valid: boolean;
  readonly marks: MarkValues;
}

const queues = new WeakMap<StorageItem, MarkQueue>();

function releaseStore(store: MarkStore): void {
  const { attachment, queue } = store;
  if (!store.pending && !store.subscribers.size && queue.stores.get(attachment) === store)
    queue.stores.delete(attachment);
}

function emptyMarks(): MarkValues {
  return Object.create(null);
}

function encodeMarks(values: MarkValues, base?: string): string {
  const marks: Record<string, Omit<Mark, 'ts'>> = Object.create(null);
  for (const char of Object.keys(values)) {
    const { pageIndex, ratio, key } = values[char];
    marks[char] = { pageIndex, ratio, key };
  }
  return JSON.stringify({ v: 1, marks, base } satisfies MarksPayload & { base?: string });
}

function readExtra(item: StorageItem): string {
  return item.getField?.('extra') ?? item.extra ?? '';
}

/** Reapply only the local fallback's differences to the latest Extra. */
function mergeFallback(base: MarkValues, local: MarkValues, latest: MarkValues): void {
  for (const char of Object.keys(base)) if (!local[char]) delete latest[char];
  for (const char of Object.keys(local)) {
    const mark = local[char];
    const before = base[char];
    if (
      !before ||
      mark.pageIndex !== before.pageIndex ||
      mark.ratio !== before.ratio ||
      mark.key !== before.key
    )
      latest[char] = mark;
  }
}

export class ReaderMarks {
  readonly #host: MarksHost;
  #localMarks?: MarkValues;
  #store?: MarkStore;
  #attachment?: ItemRuntime;
  #reader: ReaderRuntime | null = null;
  #loadGeneration = 0;
  #stopObserving: (() => void) | undefined;
  #interaction = 0;
  #disposed = false;

  constructor(host: MarksHost) {
    this.#host = host;
  }

  private isCurrent(): boolean {
    return !this.#disposed && this.#host.isCurrent();
  }

  private get marks(): MarkValues {
    return this.#store?.marks ?? (this.#localMarks ??= emptyMarks());
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const stop = this.#stopObserving;
    this.#stopObserving = undefined;
    this.#reader = null;
    this.#attachment = undefined;
    this.detach();
    this.#localMarks = undefined;
    stop?.();
  }

  private detach(keepMarks = false): void {
    const store = this.#store;
    if (!store) return;
    this.#store = undefined;
    this.#interaction += 1;
    store.subscribers.delete(this);
    this.#localMarks = keepMarks ? Object.assign(emptyMarks(), store.marks) : undefined;
    releaseStore(store);
  }

  private storageItem(attachment: ItemRuntime): StorageItem | null {
    try {
      const parent = attachment.parentItemID;
      return parent ? (zoteroItem(parent, attachment.libraryID) ?? null) : attachment;
    } catch {
      return null;
    }
  }

  private storeFor(reader: ReaderRuntime, attachment: ItemRuntime): MarkStore {
    const item = this.storageItem(attachment);
    const owner = item ?? attachment;
    let queue = queues.get(owner);
    if (!queue) {
      queue = { stores: new WeakMap() };
      queues.set(owner, queue);
    }
    const existing = queue.stores.get(attachment);
    const parentID = attachment.parentItemID;
    if (existing && existing.item === item && existing.parentID === parentID) return existing;
    const store: MarkStore = {
      attachment,
      parentID,
      item,
      prefix: `zv-marks-${attachment.key}: `,
      preference: `marks.data.${attachment.id ?? reader.itemID ?? `${attachment.libraryID ?? ''}:${attachment.key}`}`,
      queue,
      subscribers: new Set(),
      edits: new Set(),
      marks: emptyMarks(),
    };
    queue.stores.set(attachment, store);
    return store;
  }

  private prepare(reader: ReaderRuntime, attachment = this.#host.itemForReader(reader)): void {
    if (!this.isCurrent()) return;
    const persistent = readerMarksPersist(this.#host.preferences);
    if (!persistent) this.detach(true);
    if (this.#attachment && this.#attachment !== attachment) {
      this.detach();
      this.#localMarks = undefined;
    }
    this.#attachment = attachment ?? undefined;
    if (!attachment || attachment.deleted || !persistent) {
      if (attachment?.deleted) this.detach();
      return;
    }
    const store = this.storeFor(reader, attachment);
    if (!this.isCurrent() || this.#attachment !== attachment || this.#store === store) return;
    this.detach();
    const first = !store.subscribers.size;
    const hydrate = first && !store.edits.size;
    const local = first ? this.#localMarks : undefined;
    this.#localMarks = undefined;
    this.#store = store;
    store.subscribers.add(this);
    if (local && Object.keys(local).length) {
      store.edits.add((marks) => Object.assign(marks, local));
      Object.assign(store.marks, local);
    }
    if (hydrate) {
      const loaded = this.readMarks(store).marks;
      for (const edit of store.edits) edit(loaded);
      store.marks = loaded;
    }
  }

  private changed(store = this.#store): void {
    if (!store) this.refresh();
    else
      for (const subscriber of [...store.subscribers]) {
        if (subscriber.#store === store) subscriber.refresh();
      }
  }

  private refresh(): void {
    if (!this.isCurrent()) return;
    try {
      this.#host.onChange?.();
    } catch (error) {
      this.#host.log(`mark refresh failed: ${String(error)}`);
    }
  }

  values(): Readonly<Record<string, Mark>> {
    if (!this.isCurrent()) return EMPTY_MARKS;
    if (this.#reader) this.prepare(this.#reader);
    else if (!readerMarksPersist(this.#host.preferences)) this.detach(true);
    return this.isCurrent() ? this.marks : EMPTY_MARKS;
  }

  position(pdfWindow: PdfWindow): { pageIndex: number | null; ratio: number } {
    return readerMarkPosition(pdfWindow);
  }

  async set(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    char: string,
    annotationKey: string | null,
  ): Promise<void> {
    if (!this.isCurrent()) return;
    const current = this.#host.capturePresentation();
    const position = this.position(pdfWindow);
    if (!current()) return;
    this.prepare(reader);
    if (!this.isCurrent() || !current()) return;
    const mark = { ...position, key: annotationKey, ts: Date.now() };
    await this.mutate(
      (marks) => {
        marks[char] = mark;
      },
      (persisted) => {
        const page = position.pageIndex === null ? '' : `  p.${position.pageIndex + 1}`;
        return `✓ mark ${char} set${page}${persisted ? ` · saved (${persisted})` : ''}`;
      },
    );
  }

  async jump(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    char: string,
    selectAnnotation: (key: string | null) => void,
  ): Promise<boolean> {
    if (!this.isCurrent()) return false;
    this.prepare(reader);
    const mark = this.marks[char];
    if (!mark) {
      this.#host.showStatus(`✗ mark ${char} not set`, 2000);
      return false;
    }
    return this.navigateMark(reader, pdfWindow, selectAnnotation, { char, mark });
  }

  /** Traverses persisted and legacy marks in document order through the same managed jump. */
  async traverse(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    direction: -1 | 1,
    selectAnnotation: (key: string | null) => void,
  ): Promise<boolean> {
    if (!this.isCurrent()) return false;
    this.prepare(reader);
    const entries = Object.entries(this.marks);
    if (!entries.length) {
      this.#host.showStatus('✗ no bookmarks', 2000);
      return false;
    }
    return this.navigateMark(reader, pdfWindow, selectAnnotation, async (isCurrent) => {
      const pages = readerPageCount(pdfWindow);
      const annotations = this.#host.itemForReader(reader)?.getAnnotations?.() ?? [];
      const ordered: (MarkTarget & { position: number })[] = [];
      for (const [name, mark] of entries) {
        let pageIndex = mark.pageIndex;
        let ratio = mark.ratio;
        if (pageIndex === null && mark.key) {
          const annotation = annotations.find((entry) => entry.key === mark.key);
          if (annotation) {
            const resolved = await this.#host.annotationPageRatio(pdfWindow, annotation);
            if (!isCurrent()) return;
            ({ pageIndex, ratio } = resolved);
          }
        }
        if (!isCurrent()) return;
        ordered.push({
          char: name,
          mark:
            pageIndex === mark.pageIndex && ratio === mark.ratio
              ? mark
              : { ...mark, pageIndex, ratio },
          position: pageIndex === null ? ratio * pages : pageIndex + ratio,
        });
      }
      const current = this.position(pdfWindow);
      const position =
        current.pageIndex === null ? current.ratio * pages : current.pageIndex + current.ratio;
      const tolerance = readerMarkTolerance(pdfWindow, current.pageIndex, pages);
      const boundary = position + direction * tolerance;
      let nearest: (typeof ordered)[number] | undefined;
      let wrap: typeof nearest;
      const earlier = (entry: (typeof ordered)[number], other: typeof nearest): boolean => {
        if (!other) return true;
        const order = entry.position - other.position || entry.char.localeCompare(other.char);
        // Match stable document order and its exact reverse, including equal keys.
        return direction > 0 ? order < 0 : order >= 0;
      };
      for (const entry of ordered) {
        if (earlier(entry, wrap)) wrap = entry;
        if (
          (direction > 0 ? entry.position > boundary : entry.position < boundary) &&
          earlier(entry, nearest)
        )
          nearest = entry;
      }
      return nearest ?? wrap;
    });
  }

  private async navigateMark(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    selectAnnotation: (key: string | null) => void,
    target: MarkTarget | ((current: () => boolean) => Promise<MarkTarget | undefined>),
  ): Promise<boolean> {
    let char = '';
    let annotationExists = true;
    const moved = await this.#host.onJump(pdfWindow, async (invocationCurrent) => {
      const current = () => this.isCurrent() && invocationCurrent();
      if (!current()) return false;
      const destination = typeof target === 'function' ? await target(current) : target;
      if (!destination || !current()) return false;
      char = destination.char;
      const { mark } = destination;
      let { pageIndex, ratio } = mark;
      try {
        if (mark.key) {
          const annotation = this.#host
            .itemForReader(reader)
            ?.getAnnotations?.()
            .find((annotation) => annotation.key === mark.key);
          if (!current()) return false;
          annotationExists = !!annotation;
          selectAnnotation(annotation ? mark.key : null);
          if (annotation && pageIndex === null) {
            const resolved = await this.#host.annotationPageRatio(pdfWindow, annotation);
            if (!current()) return false;
            ({ pageIndex, ratio } = resolved);
          }
        }
        if (!current()) return false;
        if (pageIndex !== null && this.#host.pageNavigationSupported(reader, pdfWindow)) {
          setReaderMarkPage(pdfWindow, pageIndex);
          const scrolled = await this.#host.scrollToPageRatio(pdfWindow, pageIndex, ratio, current);
          return current() && scrolled;
        }
        return this.#host.scrollDocumentToRatio(pdfWindow, ratio, current);
      } catch (error) {
        if (this.isCurrent()) this.#host.log(`mark jump failed: ${String(error)}`);
        return false;
      }
    });
    if (!moved || !this.isCurrent()) return false;
    this.#host.showStatus(`→ mark ${char}${annotationExists ? '' : ' · annotation gone'}`, 1200);
    return true;
  }

  async delete(reader: ReaderRuntime, char: string): Promise<void> {
    if (!this.isCurrent()) return;
    this.prepare(reader);
    const store = this.#store;
    const marks = this.mutationValues();
    if (!this.isCurrent() || this.#store !== store) return;
    if (!marks[char]) {
      this.#host.showStatus(`✗ mark ${char} not set`, 2000);
      return;
    }
    await this.mutate(
      (marks) => {
        delete marks[char];
      },
      () => `✓ mark ${char} deleted`,
    );
  }

  async clear(reader: ReaderRuntime): Promise<void> {
    if (!this.isCurrent()) return;
    this.prepare(reader);
    const store = this.#store;
    const chars = Object.keys(this.mutationValues());
    if (!this.isCurrent() || this.#store !== store) return;
    await this.mutate(
      (marks) => {
        for (const char of chars) delete marks[char];
      },
      () => '✓ all marks deleted',
    );
  }

  private mutationValues(): MarkValues {
    const store = this.#store;
    if (!store) return this.marks;
    const marks = this.readMarks(store).marks;
    for (const edit of store.edits) edit(marks);
    return marks;
  }

  private async mutate(edit: MarkEdit, message: (persisted: SaveResult) => string): Promise<void> {
    const store = this.#store;
    if (store) {
      // Users who disabled persistence retain their own pre-mutation snapshot.
      for (const subscriber of store.subscribers)
        if (!readerMarksPersist(subscriber.#host.preferences)) subscriber.detach(true);
    }
    if (!this.isCurrent() || this.#store !== store) return;
    const marks = this.marks;
    const interaction = ++this.#interaction;
    edit(marks);
    let presentationCurrent = (): boolean => false;
    const current = () =>
      this.isCurrent() &&
      this.#interaction === interaction &&
      this.#store === store &&
      this.marks === marks &&
      presentationCurrent();
    const write = store && this.persist(store, edit, current);
    this.changed(store);
    // Refocusing the changed sidebar is part of this interaction, not a successor.
    if (this.isCurrent() && this.#interaction === interaction) {
      presentationCurrent = this.#host.capturePresentation();
    }
    const persisted = write ? await write : '';
    if (current() && (!write || persisted)) this.#host.showStatus(message(persisted), 1200);
  }

  async save(
    reader: ReaderRuntime,
    presentationCurrent = this.#host.capturePresentation(),
  ): Promise<SaveResult> {
    if (!this.isCurrent()) return '';
    const attachment = this.#host.itemForReader(reader);
    if (!attachment || !this.isCurrent() || (this.#attachment && this.#attachment !== attachment))
      return '';
    const store = this.storeFor(reader, attachment);
    const local = this.#store === store ? undefined : Object.assign(emptyMarks(), this.marks);
    return this.persist(
      store,
      (marks) => {
        if (local) Object.assign(marks, local);
      },
      presentationCurrent,
    );
  }

  private persist(
    store: MarkStore,
    edit: MarkEdit,
    presentationCurrent: () => boolean,
  ): Promise<SaveResult> {
    const { queue } = store;
    store.edits.add(edit);
    // Publish the tail before entering native code, which can call back synchronously.
    const commit = () => this.commit(store, edit, presentationCurrent);
    const result = (queue.tail ?? Promise.resolve()).then(commit, commit);
    queue.tail = result;
    store.pending = result;
    const release = (): void => {
      if (queue.tail === result) queue.tail = undefined;
      if (store.pending === result) store.pending = undefined;
      releaseStore(store);
    };
    void result.then(release, release);
    return result;
  }

  private storageCurrent({ attachment, parentID, item }: MarkStore): boolean {
    try {
      const id = attachment.id;
      const current: StorageItem | undefined =
        id === undefined ? attachment : zoteroItem(id, attachment.libraryID);
      return (
        current === attachment &&
        this.storageItem(attachment) === item &&
        !attachment.deleted &&
        !item?.deleted &&
        attachment.parentItemID === parentID
      );
    } catch {
      return false;
    }
  }

  private async commit(
    store: MarkStore,
    last: MarkEdit,
    presentationCurrent: () => boolean,
  ): Promise<SaveResult> {
    const { preference, edits } = store;
    const consume = (): void => {
      for (const edit of edits) {
        edits.delete(edit);
        if (edit === last) break;
      }
    };
    try {
      if (!this.storageCurrent(store)) {
        consume();
        return '';
      }
      const source = this.readMarks(store);
      const { marks } = source;
      for (const edit of edits) {
        edit(marks);
        if (edit === last) break;
      }
      let written = false;
      try {
        written = await this.writeExtra(store, source);
      } catch (error) {
        if (this.isCurrent()) this.#host.log(`mark extra persistence failed: ${String(error)}`);
      }
      if (!this.storageCurrent(store)) {
        consume();
        return '';
      }
      // A fallback carries its Extra baseline, even when the operation removed every mark.
      this.#host.preferences.set(preference, written ? '' : encodeMarks(marks, source.base));
      consume();
      for (const edit of edits) edit(marks);
      let changed = false;
      for (const char of Object.keys(store.marks)) {
        if (marks[char]) continue;
        delete store.marks[char];
        changed = true;
      }
      for (const char of Object.keys(marks)) {
        const mark = marks[char];
        const prior = store.marks[char];
        if (
          prior &&
          prior.pageIndex === mark.pageIndex &&
          prior.ratio === mark.ratio &&
          prior.key === mark.key
        )
          continue;
        store.marks[char] = mark;
        changed = true;
      }
      if (changed) this.changed(store);
      return written ? 'extra' : 'local';
    } catch (error) {
      if (this.isCurrent()) {
        this.#host.log(`mark preference persistence failed: ${String(error)}`);
        if (presentationCurrent()) this.#host.showStatus('✗ persist failed', 4000);
      }
      return '';
    }
  }

  private async writeExtra(
    store: MarkStore,
    { extra, marks, valid }: MarkSource,
  ): Promise<boolean> {
    const { item, prefix } = store;
    if (!item || extra === undefined || !valid || item.isEditable?.() === false) return false;
    const lines = extra ? extra.split('\n') : [];
    let index = lines.length;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith(prefix)) continue;
      index = i;
      lines.splice(i, 1);
    }
    if (Object.keys(marks).length) lines.splice(index, 0, prefix + encodeMarks(marks));
    const next = lines.join('\n');
    if (readExtra(item) !== extra || !this.storageCurrent(store)) return false;
    if (next === extra) return true;
    let written = false;
    try {
      setReaderMarkExtra(item, next);
      if (item.isEditable?.() === false || readExtra(item) !== next || !this.storageCurrent(store))
        return false;
      written = (await item.saveTx()) === true;
      return written;
    } finally {
      // Restore only a failed stage still owned by this operation.
      if (!written && readExtra(item) === next && this.storageCurrent(store))
        setReaderMarkExtra(item, extra);
    }
  }

  load(reader: ReaderRuntime): void {
    if (!this.isCurrent()) return;
    this.#reader = reader;
    if (!this.#stopObserving) {
      const stop = this.#host.preferences.observe('marks.persist', () => {
        if (!this.isCurrent() || !this.#reader) return;
        if (readerMarksPersist(this.#host.preferences)) this.load(this.#reader);
        else {
          this.#loadGeneration += 1;
          this.detach(true);
          this.changed();
        }
      });
      if (!this.isCurrent()) {
        stop();
        return;
      }
      this.#stopObserving = stop;
    }
    this.loadWhenReady(reader, ++this.#loadGeneration, 0);
  }

  private loadWhenReady(reader: ReaderRuntime, generation: number, retry: number): void {
    if (
      !this.isCurrent() ||
      this.#loadGeneration !== generation ||
      !readerMarksPersist(this.#host.preferences)
    )
      return;
    const attachment = this.#host.itemForReader(reader);
    if (!attachment) {
      if (retry < 20)
        this.#host.schedule(500, () => this.loadWhenReady(reader, generation, retry + 1));
      return;
    }
    const prior = this.#store;
    this.prepare(reader, attachment);
    const store = this.#store;
    if (!store || store === prior || store.subscribers.size > 1) {
      this.refresh();
      return;
    }
    const legacy = emptyMarks();
    for (const annotation of attachment.getAnnotations?.() ?? []) {
      for (const tag of annotation.tags ?? []) {
        const match = /^zv-mark:([a-z0-9])$/.exec(tag.tag);
        if (match?.[1] && !store.marks[match[1]] && !legacy[match[1]]) {
          legacy[match[1]] = { pageIndex: null, ratio: 0, key: annotation.key, ts: 0 };
        }
      }
    }
    if (
      Object.keys(legacy).length &&
      this.isCurrent() &&
      this.#store === store &&
      this.#loadGeneration === generation
    ) {
      const migrate = (marks: MarkValues): void => {
        for (const char of Object.keys(legacy)) marks[char] ??= legacy[char];
      };
      migrate(store.marks);
      void this.persist(store, migrate, this.#host.capturePresentation());
    }
    this.changed();
  }

  private readMarks(store: MarkStore): MarkSource {
    let extra: string | undefined;
    try {
      if (store.item) extra = readExtra(store.item);
    } catch {
      // An unreadable Extra must not be replaced by a partial record.
    }
    const raw = extra
      ?.split('\n')
      .find((line) => line.startsWith(store.prefix))
      ?.slice(store.prefix.length);
    const stored = raw === undefined ? null : parseMarks(raw);
    let local;
    try {
      local = parseMarks(this.#host.preferences.get(store.preference, ''));
    } catch {
      // No readable local copy.
    }
    const valid = raw === undefined || stored !== null;
    if (local?.base !== undefined && extra !== undefined && valid) {
      const latest = stored?.marks ?? emptyMarks();
      mergeFallback(parseMarks(local.base)?.marks ?? emptyMarks(), local.marks, latest);
      return { extra, base: raw ?? '', valid, marks: latest };
    }
    return {
      extra,
      base: (stored ? raw : local?.base) ?? '',
      valid,
      marks: stored?.marks ?? local?.marks ?? emptyMarks(),
    };
  }
}

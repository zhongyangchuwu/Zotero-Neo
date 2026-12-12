import {
  readerMarkPosition,
  readerMarkTolerance,
  readerPageCount,
  setReaderMarkPage,
  readerMarkExtra,
  setReaderMarkExtra,
} from '../../toolkit/reader';
import type { PreferenceStore } from '../../core/preference-store';
import { readerMarksPersist } from '../../core/preferences';
import { zoteroItem } from '../../platform/zotero-items';
import type { ItemRuntime, Mark, MarksPayload, PdfWindow, ReaderRuntime } from '../../reader/types';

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
    annotation: ItemRuntime,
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

function parseMarks(raw: string): Record<string, Mark> | null {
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
  return marks;
}
const EMPTY_MARKS: Readonly<Record<string, Mark>> = Object.freeze({});

interface SharedMarks {
  readonly attachment: string;
  readonly marks: Record<string, Mark>;
  readonly subscribers: Set<ReaderMarks>;
  pending: number;
}

interface MarkStorage {
  readonly key: string;
  readonly item: ItemRuntime | null;
  readonly prefix: string;
  readonly preference: string;
}

const sharedMarks = new Map<string, SharedMarks>();
const storageWrites = new Map<string, Promise<unknown>>();

function releaseShared(shared: SharedMarks): void {
  if (!shared.subscribers.size && !shared.pending) sharedMarks.delete(shared.attachment);
}

function serializeStorage<T>(key: string, write: () => Promise<T>): Promise<T> {
  // Publish the tail before entering native code, which can call back synchronously.
  const result = (storageWrites.get(key) ?? Promise.resolve()).then(write, write);
  storageWrites.set(key, result);
  const release = (): void => {
    if (storageWrites.get(key) === result) storageWrites.delete(key);
  };
  void result.then(release, release);
  return result;
}

function attachmentIdentity(reader: ReaderRuntime, attachment: ItemRuntime): string {
  return `attachment:${attachment.id ?? reader.itemID ?? ''}:${attachment.libraryID ?? ''}:${attachment.key}`;
}

export class ReaderMarks {
  readonly #host: MarksHost;
  #marks: Record<string, Mark> = {};
  #shared: SharedMarks | null = null;
  #attachment: string | undefined;
  #reader: ReaderRuntime | null = null;
  #loadGeneration = 0;
  #stopObserving: (() => void) | undefined;
  #disposed = false;

  constructor(host: MarksHost) {
    this.#host = host;
  }

  private isCurrent(): boolean {
    return !this.#disposed && this.#host.isCurrent();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const stop = this.#stopObserving;
    this.#stopObserving = undefined;
    this.#reader = null;
    this.detach();
    this.#marks = {};
    stop?.();
  }

  private detach(keepMarks = false): void {
    const shared = this.#shared;
    this.#shared = null;
    if (!shared) return;
    this.#marks = keepMarks ? { ...shared.marks } : {};
    shared.subscribers.delete(this);
    releaseShared(shared);
  }

  private bind(reader: ReaderRuntime, attachment: ItemRuntime): boolean {
    const key = attachmentIdentity(reader, attachment);
    if (this.#attachment && this.#attachment !== key) {
      this.detach();
      this.#marks = {};
    }
    this.#attachment = key;
    if (!readerMarksPersist(this.#host.preferences) || this.#shared) return false;
    const existing = sharedMarks.get(key);
    const shared = existing ?? {
      attachment: key,
      marks: Object.assign(this.readMarks(reader, attachment), this.#marks),
      subscribers: new Set<ReaderMarks>(),
      pending: 0,
    };
    if (!existing) sharedMarks.set(key, shared);
    this.#shared = shared;
    this.#marks = shared.marks;
    shared.subscribers.add(this);
    return !existing;
  }

  private prepare(reader: ReaderRuntime, mutation = false): ItemRuntime | null {
    if (!readerMarksPersist(this.#host.preferences)) this.detach(true);
    const attachment = this.#host.itemForReader(reader);
    if (attachment) this.bind(reader, attachment);
    // Detach disabled subscribers before writing, even if their observers have not run.
    if (mutation && this.#shared)
      for (const subscriber of this.#shared.subscribers)
        if (!readerMarksPersist(subscriber.#host.preferences)) subscriber.detach(true);
    return attachment;
  }

  private changed(): void {
    if (!this.#shared) {
      this.#host.onChange?.();
      return;
    }
    for (const subscriber of this.#shared.subscribers) {
      if (subscriber.isCurrent()) subscriber.#host.onChange?.();
    }
  }

  values(): Readonly<Record<string, Mark>> {
    if (!this.isCurrent()) return EMPTY_MARKS;
    if (this.#reader) this.prepare(this.#reader);
    else if (!readerMarksPersist(this.#host.preferences)) this.detach(true);
    return this.#marks;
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
    const attachment = this.prepare(reader, true);
    const marks = this.#marks;
    const position = this.position(pdfWindow);
    if (!this.isCurrent() || this.#marks !== marks) return;
    this.#marks[char] = { ...position, key: annotationKey, ts: Date.now() };
    await this.finishMutation(reader, attachment, (persisted) => {
      const page = position.pageIndex === null ? '' : `  p.${position.pageIndex + 1}`;
      return `✓ mark ${char} set${page}${persisted ? ` · saved (${persisted})` : ''}`;
    });
  }

  async jump(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    char: string,
    selectAnnotation: (key: string | null) => void,
  ): Promise<boolean> {
    if (!this.isCurrent()) return false;
    this.prepare(reader);
    const mark = this.#marks[char];
    if (!mark) {
      this.#host.showStatus(`✗ mark ${char} not set`, 2000);
      return false;
    }
    let annotationExists = true;
    const moved = await this.#host.onJump(pdfWindow, (isCurrent) =>
      this.jumpMark(
        reader,
        pdfWindow,
        mark,
        selectAnnotation,
        () => this.isCurrent() && isCurrent(),
        () => {
          annotationExists = false;
        },
      ),
    );
    if (!moved || !this.isCurrent()) return false;
    this.#host.showStatus(`→ mark ${char}${annotationExists ? '' : ' · annotation gone'}`, 1200);
    return true;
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
    const entries = Object.entries(this.#marks);
    if (!entries.length) {
      this.#host.showStatus('✗ no bookmarks', 2000);
      return false;
    }
    let char = '';
    let annotationExists = true;
    const moved = await this.#host.onJump(pdfWindow, async (invocationCurrent) => {
      const isCurrent = () => this.isCurrent() && invocationCurrent();
      if (!isCurrent()) return false;
      const pages = readerPageCount(pdfWindow);
      const annotations = this.#host.itemForReader(reader)?.getAnnotations?.() ?? [];
      const ordered: { char: string; mark: Mark; position: number }[] = [];
      for (const [name, mark] of entries) {
        let pageIndex = mark.pageIndex;
        let ratio = mark.ratio;
        if (pageIndex === null && mark.key) {
          const annotation = annotations.find((entry) => entry.key === mark.key);
          if (annotation) {
            const resolved = await this.#host.annotationPageRatio(pdfWindow, annotation);
            if (!isCurrent()) return false;
            ({ pageIndex, ratio } = resolved);
          }
        }
        if (!isCurrent()) return false;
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
      const target = nearest ?? wrap;
      if (!target || !isCurrent()) return false;
      char = target.char;
      return this.jumpMark(reader, pdfWindow, target.mark, selectAnnotation, isCurrent, () => {
        annotationExists = false;
      });
    });
    if (!this.isCurrent()) return false;
    if (moved)
      this.#host.showStatus(`→ mark ${char}${annotationExists ? '' : ' · annotation gone'}`, 1200);
    return moved;
  }

  private async jumpMark(
    reader: ReaderRuntime,
    pdfWindow: PdfWindow,
    mark: Mark,
    selectAnnotation: (key: string | null) => void,
    isCurrent: () => boolean,
    onMissingAnnotation?: () => void,
  ): Promise<boolean> {
    let { pageIndex, ratio } = mark;
    try {
      if (!isCurrent()) return false;
      if (mark.key) {
        const target = this.#host
          .itemForReader(reader)
          ?.getAnnotations?.()
          .find((annotation) => annotation.key === mark.key);
        if (!isCurrent()) return false;
        if (target) {
          selectAnnotation(mark.key);
          if (pageIndex === null) {
            const resolved = await this.#host.annotationPageRatio(pdfWindow, target);
            if (!isCurrent()) return false;
            ({ pageIndex, ratio } = resolved);
          }
        } else {
          onMissingAnnotation?.();
          selectAnnotation(null);
        }
      }
      if (!isCurrent()) return false;
      if (pageIndex !== null && this.#host.pageNavigationSupported(reader, pdfWindow)) {
        setReaderMarkPage(pdfWindow, pageIndex);
        const moved = await this.#host.scrollToPageRatio(pdfWindow, pageIndex, ratio, isCurrent);
        return isCurrent() && moved;
      }
      return this.#host.scrollDocumentToRatio(pdfWindow, ratio, isCurrent);
    } catch (error) {
      if (this.isCurrent()) this.#host.log(`mark jump failed: ${String(error)}`);
      return false;
    }
  }

  async delete(reader: ReaderRuntime, char: string): Promise<void> {
    if (!this.isCurrent()) return;
    const attachment = this.prepare(reader, true);
    if (!this.#marks[char]) {
      this.#host.showStatus(`✗ mark ${char} not set`, 2000);
      return;
    }
    delete this.#marks[char];
    await this.finishMutation(reader, attachment, () => `✓ mark ${char} deleted`);
  }

  async clear(reader: ReaderRuntime): Promise<void> {
    if (!this.isCurrent()) return;
    const attachment = this.prepare(reader, true);
    for (const char of Object.keys(this.#marks)) delete this.#marks[char];
    await this.finishMutation(reader, attachment, () => '✓ all marks deleted');
  }

  private async finishMutation(
    reader: ReaderRuntime,
    attachment: ItemRuntime | null,
    message: (persisted: string) => string,
  ): Promise<void> {
    const marks = this.#marks;
    let presentationCurrent = (): boolean => false;
    const write =
      attachment && readerMarksPersist(this.#host.preferences)
        ? this.persist(this.storage(reader, attachment), () => presentationCurrent())
        : null;
    this.changed();
    // Refocusing the changed sidebar is part of this interaction, not a successor.
    if (this.isCurrent() && this.#marks === marks)
      presentationCurrent = this.#host.capturePresentation();
    const persisted = write ? await write : '';
    if (this.isCurrent() && presentationCurrent()) this.#host.showStatus(message(persisted), 1200);
  }

  async save(
    reader: ReaderRuntime,
    presentationCurrent = this.#host.capturePresentation(),
  ): Promise<'extra' | 'local' | ''> {
    if (!this.isCurrent()) return '';
    const attachment = this.#host.itemForReader(reader);
    if (
      !attachment ||
      (this.#attachment && this.#attachment !== attachmentIdentity(reader, attachment))
    )
      return '';
    return this.persist(this.storage(reader, attachment), presentationCurrent);
  }

  private async persist(
    { key: storageKey, item, prefix, preference }: MarkStorage,
    presentationCurrent: () => boolean,
  ): Promise<'extra' | 'local' | ''> {
    const chars = Object.keys(this.#marks);
    const marks: Record<string, Omit<Mark, 'ts'>> = Object.create(null);
    for (const char of chars) {
      const { pageIndex, ratio, key } = this.#marks[char];
      marks[char] = { pageIndex, ratio, key };
    }
    const payload = chars.length ? JSON.stringify({ v: 1, marks } satisfies MarksPayload) : '';
    const shared = this.#shared;
    if (shared) shared.pending += 1;
    try {
      return await serializeStorage(storageKey, async () => {
        try {
          if (!item) throw new Error('no storage item');
          const current = readerMarkExtra(item);
          const lines = current
            .split('\n')
            .filter((line) => line.trim() && !line.startsWith(prefix));
          if (payload) lines.push(prefix + payload);
          const next = lines.join('\n');
          if (payload || next !== current) {
            setReaderMarkExtra(item, next);
            await item.saveTx();
          }
          this.#host.preferences.set(preference, '');
          return 'extra';
        } catch (error) {
          if (this.isCurrent()) this.#host.log(`mark extra persistence failed: ${String(error)}`);
        }
        try {
          this.#host.preferences.set(preference, payload);
          return 'local';
        } catch (error) {
          if (this.isCurrent()) {
            this.#host.log(`mark preference persistence failed: ${String(error)}`);
            if (presentationCurrent()) this.#host.showStatus('✗ persist failed', 4000);
          }
          return '';
        }
      });
    } finally {
      if (shared) {
        shared.pending -= 1;
        releaseShared(shared);
      }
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
    if (!this.bind(reader, attachment)) {
      this.#host.onChange?.();
      return;
    }
    let migrated = false;
    for (const annotation of attachment.getAnnotations?.() ?? []) {
      for (const tag of annotation.tags ?? []) {
        const match = /^zv-mark:([a-z0-9])$/.exec(tag.tag);
        if (match?.[1] && !this.#marks[match[1]]) {
          this.#marks[match[1]] = { pageIndex: null, ratio: 0, key: annotation.key, ts: 0 };
          migrated = true;
        }
      }
    }
    if (migrated)
      void this.persist(this.storage(reader, attachment), this.#host.capturePresentation());
    this.changed();
  }

  /** Capture the actual parent (or standalone attachment) before notifying subscribers. */
  private storage(reader: ReaderRuntime, attachment: ItemRuntime): MarkStorage {
    const parent = attachment.parentItemID;
    let item: ItemRuntime | null = null;
    try {
      item = parent
        ? ((zoteroItem(parent, attachment.libraryID) as ItemRuntime | undefined) ?? null)
        : attachment;
    } catch {
      // The parent may not be readable; use the per-attachment preference fallback.
    }
    return {
      key: parent ? `item:${parent}` : attachmentIdentity(reader, attachment),
      item,
      prefix: `zv-marks-${attachment.key}: `,
      preference: `marks.data.${attachment.id ?? reader.itemID ?? `${attachment.libraryID ?? ''}:${attachment.key}`}`,
    };
  }

  private readMarks(reader: ReaderRuntime, attachment: ItemRuntime): Record<string, Mark> {
    const { item, prefix, preference } = this.storage(reader, attachment);
    const line = readerMarkExtra(item)
      .split('\n')
      .find((candidate) => candidate.startsWith(prefix));
    const stored = line ? parseMarks(line.slice(prefix.length)) : null;
    if (stored) return stored;
    try {
      const raw = this.#host.preferences.get(preference, '');
      if (raw) return parseMarks(raw) ?? Object.create(null);
    } catch {
      // No readable local copy.
    }
    return Object.create(null);
  }
}

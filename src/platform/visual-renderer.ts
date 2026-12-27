import { isBox, type Box, type PageInfo, type VisualItem } from '../../packages/reader-ui/model';
import { forgetPreview, withPdf } from './paper-pdf-lease';

const ENTRY = 'chrome://zotero-neo-ui/content/engine/visual-worker.mjs';
const MAX_PDF_BYTES = 256 * 1024 * 1024;
const MAX_WAITING = 48;
const IDLE_MS = 15_000;
const REQUEST_MS = 60_000;
const CANCEL_MS = 750;

interface TableTarget {
  index: number;
  pageIndex: number;
  box: Box;
  caption: Box | null;
}
interface NoteRegion {
  index: number;
  box: Box;
  text: string;
}
interface Commands {
  open: { type: 'open'; bytes: Uint8Array<ArrayBuffer> };
  pages: { type: 'pages' };
  page: { type: 'page'; pageIndex: number };
  notes: { type: 'notes'; tables: TableTarget[] };
  render: { type: 'render'; pageIndex: number; box: Box; longEdge: number };
}
interface Results {
  open: undefined;
  pages: PageInfo[];
  page: PageInfo;
  notes: NoteRegion[];
  render: Blob;
}
type Reply =
  | { type: 'done'; value: Results[keyof Results] }
  | { type: 'failed' | 'fatal'; message: string };
interface Session {
  attachmentID: number;
  libraryID: number;
  hash: string;
  worker: Worker;
  reply?: { resolve(value: Results[keyof Results]): void; reject(error: Error): void };
}

function missingNote(item: VisualItem): boolean {
  return item.kind === 'table' && !item.footnotes.some((text) => text.trim());
}

/** One verified PDF snapshot and one serialized raster/text job per instance. */
export class VisualRenderer {
  private readonly owner: Window &
    Pick<typeof globalThis, 'AbortController' | 'AbortSignal' | 'Worker'>;
  readonly #lifetime: AbortController;
  readonly #queue = new Set<() => Promise<void>>();
  #session?: Session;
  #idle?: number;
  #busy = false;
  readonly #retire = () => {
    this.owner.clearTimeout(this.#idle);
    this.#release();
    forgetPreview(this.#retire);
  };

  constructor(owner: Window) {
    // Bootstrap globals don't initially have Gecko's DOM constructors.
    this.owner = owner as typeof this.owner;
    this.#lifetime = new this.owner.AbortController();
  }

  get busy(): boolean {
    return this.#busy;
  }

  pages(attachmentID: number, hash: string, signal: AbortSignal): Promise<PageInfo[]> {
    return this.#submit(attachmentID, hash, { type: 'pages' }, signal);
  }

  /** Resolve an unindexed attachment and return geometry for only the selected page. */
  locatePage(
    attachmentID: number,
    libraryID: number,
    pageIndex: number,
    signal: AbortSignal,
  ): Promise<{ hash: string; page: PageInfo }> {
    return this.#enqueue(
      attachmentID,
      null,
      signal,
      async (session, running) => ({
        hash: session.hash,
        page: await this.#request<'page'>(session, { type: 'page', pageIndex }, running),
      }),
      libraryID,
    );
  }

  async footnotes(
    attachmentID: number,
    hash: string,
    items: VisualItem[],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    const tables: TableTarget[] = [];
    for (const [index, item] of items.entries()) {
      if (!missingNote(item) || !isBox(item.subjectBox)) continue;
      tables.push({
        index,
        pageIndex: item.pageIndex,
        box: item.subjectBox,
        caption: item.captionBox,
      });
    }
    if (!tables.length) return;
    const notes = await this.#submit(attachmentID, hash, { type: 'notes', tables }, signal);
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    for (const { index, box, text } of notes) {
      const item = items[index];
      if (!item || !missingNote(item)) continue;
      item.footnoteBoxes = [box];
      item.footnotes = [text];
    }
  }

  async render(
    attachmentID: number,
    hash: string,
    pageIndex: number,
    box: Box,
    longEdge: number,
    signal: AbortSignal,
  ): Promise<Blob> {
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(pageIndex) ||
      pageIndex < 0 ||
      !isBox(box) ||
      !Number.isFinite(longEdge)
    ) {
      throw new Error('Invalid PDF region.');
    }
    longEdge = Math.max(32, Math.min(4096, Math.round(longEdge)));
    return this.#submit(attachmentID, hash, { type: 'render', pageIndex, box, longEdge }, signal);
  }

  destroy(): void {
    this.#lifetime.abort();
    this.#retire();
  }

  #submit<K extends Exclude<keyof Commands, 'open'>>(
    attachmentID: number,
    hash: string,
    command: Commands[K] & { type: K },
    signal: AbortSignal,
  ): Promise<Results[K]> {
    return this.#enqueue(attachmentID, hash, signal, (session, running) =>
      this.#request<K>(session, command, running),
    );
  }

  async #enqueue<T>(
    attachmentID: number,
    hash: string | null,
    requested: AbortSignal,
    perform: (session: Session, signal: AbortSignal) => Promise<T>,
    libraryID?: number,
  ): Promise<T> {
    const signal = this.owner.AbortSignal.any([requested, this.#lifetime.signal]);
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(attachmentID) ||
      attachmentID <= 0 ||
      (hash !== null && !/^[a-f0-9]{64}$/u.test(hash))
    ) {
      throw new Error('Invalid PDF attachment.');
    }
    if (this.#queue.size >= MAX_WAITING) throw new Error('Too many PDF previews are waiting.');
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const cancel = () => {
      this.#queue.delete(run);
      reject(signal.reason);
    };
    const run = async () => {
      try {
        resolve(
          await withPdf(signal, this.#retire, async () => {
            const session = await this.#open(attachmentID, hash, signal, libraryID);
            return perform(session, signal);
          }),
        );
      } catch (error) {
        reject(error);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    this.#queue.add(run);
    this.#next();
    return promise;
  }

  #next(): void {
    if (this.#busy || this.#lifetime.signal.aborted) return;
    const next = this.#queue.values().next().value;
    if (!next) {
      if (this.#session) this.#idle = this.owner.setTimeout(this.#retire, IDLE_MS);
      else forgetPreview(this.#retire);
      return;
    }
    this.owner.clearTimeout(this.#idle);
    this.#queue.delete(next);
    this.#busy = true;
    void next().then(() => {
      this.#busy = false;
      this.#next();
    });
  }

  async #open(
    attachmentID: number,
    hash: string | null,
    signal: AbortSignal,
    libraryID?: number,
  ): Promise<Session> {
    signal.throwIfAborted();
    if (
      this.#session?.attachmentID === attachmentID &&
      this.#session.hash === hash &&
      (libraryID === undefined || this.#session.libraryID === libraryID)
    )
      return this.#session;
    this.#release();
    const attachment = await Zotero.Items.getAsync(attachmentID);
    signal.throwIfAborted();
    if (
      !attachment ||
      attachment.id !== attachmentID ||
      (libraryID !== undefined && attachment.libraryID !== libraryID) ||
      attachment.deleted ||
      attachment.parentItem?.deleted ||
      !attachment.isPDFAttachment()
    ) {
      throw new Error('The source PDF is no longer available.');
    }
    const path = await attachment.getFilePathAsync();
    signal.throwIfAborted();
    if (!path) throw new Error('The source PDF is not available locally.');
    const { size } = await IOUtils.stat(path);
    signal.throwIfAborted();
    if (size !== undefined && size > MAX_PDF_BYTES)
      throw new Error('The source PDF is too large to render.');
    // Hash the exact bytes transferred, not a separate read of the path that could race a replacement.
    const bytes = (await IOUtils.read(path, {
      maxBytes: (size ?? MAX_PDF_BYTES) + 1,
    })) as Uint8Array<ArrayBuffer>;
    signal.throwIfAborted();
    if (bytes.byteLength > MAX_PDF_BYTES) throw new Error('The source PDF is too large to render.');
    if (size !== undefined && bytes.length !== size)
      throw new Error('This attachment has changed. Reopen it before exporting.');
    const digest = await this.owner.crypto.subtle.digest('SHA-256', bytes);
    signal.throwIfAborted();
    const actual = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (hash !== null && actual !== hash)
      throw new Error('This attachment has changed. Reopen it before exporting.');

    const worker = new this.owner.Worker(ENTRY, { type: 'module', name: 'Neo visual PDF' });
    const session: Session = {
      attachmentID,
      libraryID: attachment.libraryID,
      hash: actual,
      worker,
    };
    this.#session = session;
    const fail = (error: Error) => {
      if (this.#session === session) this.#release(error);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(new Error('Could not start or run the packaged visual PDF worker.'));
    };
    worker.onmessageerror = () => fail(new Error('Could not read the visual PDF worker response.'));
    worker.onmessage = (event) => {
      const { data } = event as MessageEvent<Reply>;
      if (data.type === 'done') session.reply?.resolve(data.value);
      else if (data.type === 'failed') session.reply?.reject(new Error(data.message));
      else fail(new Error(data.message));
    };
    try {
      await this.#request<'open'>(session, { type: 'open', bytes }, signal);
      return session;
    } catch (error) {
      if (this.#session === session) this.#release();
      throw error;
    }
  }

  async #request<K extends keyof Commands>(
    session: Session,
    command: Commands[K] & { type: K },
    signal: AbortSignal,
  ): Promise<Results[K]> {
    signal.throwIfAborted();
    if (this.#session !== session) throw new Error('The visual PDF worker has stopped.');
    const result = Promise.withResolvers<Results[keyof Results]>();
    session.reply = result;
    const stop = (error: Error) => {
      if (this.#session === session) this.#release(error);
    };
    let timer = this.owner.setTimeout(
      () => stop(new Error('The visual PDF worker timed out.')),
      REQUEST_MS,
    );
    const { worker } = session;
    const cancel = () => {
      if (this.#session !== session) return;
      if (command.type === 'open') return stop(new Error('Opening the PDF was cancelled.'));
      this.owner.clearTimeout(timer);
      timer = this.owner.setTimeout(
        () => stop(new Error('The visual PDF worker did not cancel.')),
        CANCEL_MS,
      );
      worker.postMessage({ type: 'cancel' });
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (command.type === 'open') {
        const { bytes } = command as Commands['open'];
        worker.postMessage(command, [bytes.buffer]);
      } else worker.postMessage(command);
      const value = await result.promise;
      signal.throwIfAborted();
      return value as Results[K];
    } finally {
      this.owner.clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      session.reply = undefined;
    }
  }

  #release(error = new Error('The visual PDF worker stopped.')): void {
    const session = this.#session;
    if (!session) return;
    this.#session = undefined;
    // Terminating this realm also stops its nested PDF.js worker and releases canvas stores.
    session.worker.terminate();
    session.reply?.reject(error);
  }
}

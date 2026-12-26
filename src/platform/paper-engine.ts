import { isBox, type PageInfo } from '../../packages/reader-ui/model';
import release from '../core/paper-engine-release.json';
import type { PaperProgress } from '../core/paper-port';
import { PaperQueue } from '../core/paper-queue';
import { createAbortController } from './abort-controller';
import { isDeadObject } from './cross-compartment';
import { readPaperAssets } from './paper-model';
import { withIndexPdf } from './paper-pdf-lease';

const ENTRY = 'chrome://zotero-neo-ui/content/engine/worker.mjs';
const SESSION = 'chrome://zotero-neo-ui/content/engine/inference-session.mjs';
const PAGE_TIMEOUT = 120_000;
const CLEANUP_TIMEOUT = 2_000;
const scans = new PaperQueue();
const operations = new Map<AbortController, Promise<unknown>>();
let removingAssets = false;

/** Worker.terminate() requests shutdown; Gecko unregisters the worker later. */
function workerRetirement(url: string): Promise<void> | undefined {
  const { classes, interfaces } = Components;
  const manager = classes['@mozilla.org/dom/workers/workerdebuggermanager;1'].getService(
    interfaces.nsIWorkerDebuggerManager,
  );
  const workers = manager.getWorkerDebuggerEnumerator();
  while (workers.hasMoreElements()) {
    const worker = workers.getNext().QueryInterface(interfaces.nsIWorkerDebugger);
    if (worker.url !== url) continue;
    const { promise, resolve } = Promise.withResolvers<void>();
    const listener = {
      onRegister() {},
      onUnregister(closed: nsIWorkerDebugger) {
        if (closed !== worker) return;
        manager.removeListener(listener);
        resolve();
      },
    };
    manager.addListener(listener);
    return promise;
  }
}

/** Retire queued and active precise scans before the managed asset path can change. */
export async function withPaperIndexingStopped(run: () => Promise<void>): Promise<void> {
  if (removingAssets) throw new Error('Model removal is already running');
  removingAssets = true;
  try {
    for (const controller of operations.keys()) controller.abort();
    await Promise.allSettled(operations.values());
    await run();
  } finally {
    removingAssets = false;
  }
}

interface ScanStats {
  sessionId: string;
  threads: 1 | 2;
  isolated: boolean;
  sharedArrayBuffer: boolean;
  firstItemAt?: number;
  initMs: number;
  runMs: number;
  renderMs: number;
  overlapMs: number;
  prefetchedPages: number;
  inputBuffers: number;
  canvasAllocations: number;
  totalMs: number;
}

type Message =
  | { type: 'opened'; docHash: string; engineVersion: string; pageCount: number }
  | { type: 'checkpoint'; page: number }
  | { type: 'page'; progress: Omit<PaperProgress, 'phase'> }
  | {
      type: 'done';
      index: { docHash: string; engineVersion: string; pages: { page: number }[] };
      pages: PageInfo[];
      stats: ScanStats;
    }
  | { type: 'failed' | 'cancelled'; interruptedRun: boolean };

interface ScanJob {
  hash: string;
  read(): Promise<Uint8Array>;
  signal: AbortSignal;
  progress(update: PaperProgress): void;
  checkpoint?(): Promise<void>;
}

interface Scan extends ScanJob {
  owner: Window;
  pageCount: number;
}

interface BatchJob extends ScanJob {
  read(): Promise<Uint8Array<ArrayBuffer>>;
  checkpoint(): Promise<void>;
}

interface ScanResult {
  index: unknown;
  pages: PageInfo[];
}

type EngineWindow = Window & Pick<typeof globalThis, 'AbortSignal' | 'MessageChannel' | 'Worker'>;

async function untilAbort<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      stopped.promise,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return task();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function indexPaper(job: Scan): Promise<unknown> {
  const { owner, signal, pageCount: totalPages, progress } = job;
  return withEngine(
    owner,
    signal,
    () => progress({ phase: 'queued', page: 0, totalPages, partialItems: [] }),
    async (engine) => (await engine.scan(job, totalPages)).index,
  );
}

export function withPaperBatch(
  owner: Window,
  signal: AbortSignal,
  run: (scan: (job: BatchJob) => Promise<ScanResult>) => Promise<void>,
): Promise<void> {
  return withEngine(
    owner,
    signal,
    () => {},
    (engine) => run((job) => engine.scan(job)),
  );
}

function withEngine<T>(
  owner: Window,
  caller: AbortSignal,
  queued: () => void,
  run: (engine: PaperEngine) => Promise<T>,
): Promise<T> {
  if (removingAssets) return Promise.reject(new Error('Model removal is in progress'));
  const cancellation = createAbortController();
  const signal = (owner as EngineWindow).AbortSignal.any([caller, cancellation.signal]);
  const task = scans.run(signal, queued, async () => {
    const engine = new PaperEngine(owner as EngineWindow);
    try {
      return await untilAbort(signal, () => run(engine));
    } finally {
      // Cancellation interrupts the owner even if its callback is parked.
      // Admission does not move until the actual PDF read and teardown drain.
      try {
        await engine.close(signal.reason);
      } finally {
        signal.throwIfAborted();
      }
    }
  });
  operations.set(cancellation, task);
  const release = () => operations.delete(cancellation);
  void task.then(release, release);
  return task;
}

class PaperEngine {
  readonly #lifetime = createAbortController();
  #session?: Inference;
  #active?: Promise<ScanResult>;
  #closing?: Promise<void>;
  #loggedSession?: string;

  constructor(private readonly win: EngineWindow) {}

  async scan(job: ScanJob, expectedPages?: number): Promise<ScanResult> {
    this.#lifetime.signal.throwIfAborted();
    if (this.#active) throw new Error('Paper batch scans must be awaited serially');
    const signal = this.win.AbortSignal.any([job.signal, this.#lifetime.signal]);
    const active = this.#scan(job, signal, expectedPages);
    this.#active = active;
    try {
      return await active;
    } finally {
      this.#active = undefined;
    }
  }

  async #scan(job: ScanJob, signal: AbortSignal, expectedPages?: number): Promise<ScanResult> {
    signal.throwIfAborted();
    this.#session?.signal.throwIfAborted();
    if (job.checkpoint) await untilAbort(signal, () => job.checkpoint!());
    job.progress({ phase: 'loading', page: 0, totalPages: expectedPages ?? 0, partialItems: [] });
    signal.throwIfAborted();
    const assets = this.#session ? undefined : await readPaperAssets(this.win, signal);
    return withIndexPdf(signal, async () => {
      signal.throwIfAborted();
      if (!this.#session) {
        // A skip can forcibly terminate the previous session before Gecko unregisters it.
        await workerRetirement(SESSION);
        signal.throwIfAborted();
        this.#session = new Inference(this.win, assets!);
      }
      const session = this.#session;
      // A failed WASM bootstrap must not strand a still-loading raster module
      // or open a PDF. A skipped document can leave the shared session warming.
      await session.ready(signal);
      signal.throwIfAborted();
      const pdf = await job.read();
      signal.throwIfAborted();
      session.signal.throwIfAborted();
      return this.#infer(job, pdf, signal, session, expectedPages);
    });
  }

  async #infer(
    job: ScanJob,
    pdf: Uint8Array,
    signal: AbortSignal,
    session: Inference,
    expectedPages?: number,
  ): Promise<ScanResult> {
    const { win } = this;
    const worker = new win.Worker(ENTRY, { type: 'module', name: 'Neo paper raster' });
    Zotero.debug(`Neo: paper worker ${ENTRY}`);
    const result = Promise.withResolvers<ScanResult>();
    const scanner = win.AbortSignal.any([signal, session.signal]);
    let page = 0;
    let pageCount = 0;
    let allowedPage = 0;
    let waiting = false;
    let stopped = false;
    let cancelReason: unknown;
    let timer: number | undefined;
    const clearDeadline = () => {
      if (timer !== undefined && !isDeadObject(win)) win.clearTimeout(timer);
      timer = undefined;
    };
    const retire = () => {
      // The raster realm did not confirm quiescence. Do not hand its ONNX
      // connection to another PDF, even if it appeared to be between Runs.
      session.terminate();
      this.#session = undefined;
    };
    const fail = () => {
      retire();
      result.reject(stopped ? cancelReason : new Error('Paper indexing failed'));
    };
    const deadline = (ms: number) => {
      clearDeadline();
      timer = win.setTimeout(fail, ms);
    };
    const shutdown = () => deadline(CLEANUP_TIMEOUT);
    const cancel = (reason: unknown) => {
      if (stopped) return;
      stopped = true;
      cancelReason = reason;
      if (isDeadObject(win) || isDeadObject(worker)) return fail();
      // A normal Run on a slow CPU can outlast the shutdown grace period.
      // Skip drains that Run for reuse; Cancel All can still interrupt the drain.
      const drain = Boolean(job.checkpoint && job.signal.aborted && !this.#lifetime.signal.aborted);
      if (drain) this.#lifetime.signal.addEventListener('abort', shutdown, { once: true });
      deadline(drain ? PAGE_TIMEOUT : CLEANUP_TIMEOUT);
      try {
        worker.postMessage({ type: 'abort', drain });
      } catch {
        fail();
      }
    };
    const abort = () => cancel(scanner.reason);
    const invalid = () => cancel(new Error('Unexpected paper scan worker reply'));
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessageerror = fail;
    worker.onmessage = (event) => {
      const { data } = event as MessageEvent<Message>;
      if (!data || typeof data !== 'object') return invalid();
      if (data.type === 'cancelled' || data.type === 'failed') {
        if (data.interruptedRun) retire();
        result.reject(stopped ? cancelReason : new Error('Paper indexing failed'));
      } else if (stopped) {
        // The worker may have finished teardown before our abort was received.
        if (data.type === 'done') result.reject(cancelReason);
      } else if (data.type === 'opened') {
        if (
          pageCount ||
          data.docHash !== job.hash ||
          data.engineVersion !== release.engineVersion ||
          !Number.isSafeInteger(data.pageCount) ||
          data.pageCount < 1 ||
          (expectedPages !== undefined && data.pageCount !== expectedPages)
        )
          return invalid();
        pageCount = data.pageCount;
        deadline(PAGE_TIMEOUT);
        if (expectedPages === undefined) {
          try {
            job.progress({ phase: 'loading', page: 0, totalPages: pageCount, partialItems: [] });
          } catch (error) {
            cancel(error);
          }
        }
      } else if (data.type === 'checkpoint') {
        if (
          !job.checkpoint ||
          waiting ||
          data.page !== page + 1 ||
          data.page <= allowedPage ||
          data.page > pageCount
        )
          return invalid();
        waiting = true;
        clearDeadline();
        void untilAbort(scanner, () => job.checkpoint!())
          .then(() => {
            if (stopped) return;
            waiting = false;
            allowedPage = data.page;
            deadline(PAGE_TIMEOUT);
            worker.postMessage({ type: 'continue', page: data.page });
          })
          .catch(cancel);
      } else if (data.type === 'page') {
        const update = data.progress;
        if (
          !update ||
          update.page !== page + 1 ||
          update.totalPages !== pageCount ||
          update.page > pageCount ||
          (job.checkpoint && update.page !== allowedPage) ||
          !Array.isArray(update.partialItems)
        )
          return invalid();
        page = update.page;
        deadline(PAGE_TIMEOUT);
        try {
          job.progress({ phase: 'indexing', ...update });
        } catch (error) {
          cancel(error);
        }
      } else if (data.type === 'done') {
        const { index, pages, stats } = data;
        // A terminal reply is sent only after PDF and raster cleanup, including
        // failures. Reject a malformed index without publishing partial results.
        if (
          !pageCount ||
          page !== pageCount ||
          !index ||
          index.docHash !== job.hash ||
          index.engineVersion !== release.engineVersion ||
          !Array.isArray(index.pages) ||
          index.pages.length !== pageCount ||
          !index.pages.every((entry, i) => entry?.page === i + 1) ||
          !Array.isArray(pages) ||
          pages.length !== pageCount ||
          !pages.every(
            (entry, i) =>
              entry?.pageIndex === i &&
              isBox(entry.box) &&
              [0, 90, 180, 270].includes(entry.rotation) &&
              Number.isFinite(entry.userUnit) &&
              entry.userUnit! > 0,
          ) ||
          !stats?.sessionId ||
          (this.#loggedSession && this.#loggedSession !== stats.sessionId)
        ) {
          result.reject(new Error('Unexpected paper index'));
          return;
        }
        Zotero.debug(
          `Neo: paper scan ${JSON.stringify({
            ...stats,
            initMs: this.#loggedSession ? 0 : stats.initMs,
            docHash: job.hash,
            engineVersion: index.engineVersion,
            pageCount,
            pdfDisposed: true,
          })}`,
        );
        this.#loggedSession = stats.sessionId;
        result.resolve({ index: { ...index, mode: 'precise' }, pages });
      } else invalid();
    };
    scanner.addEventListener('abort', abort, { once: true });
    win.addEventListener('unload', fail, { once: true });
    try {
      scanner.throwIfAborted();
      const channel = new win.MessageChannel();
      session.attach(channel.port1);
      deadline(PAGE_TIMEOUT);
      worker.postMessage(
        { type: 'scan', pdf, hash: job.hash, gated: !!job.checkpoint, port: channel.port2 },
        [pdf.buffer, channel.port2],
      );
      return await result.promise;
    } finally {
      stopped = true;
      scanner.removeEventListener('abort', abort);
      this.#lifetime.signal.removeEventListener('abort', shutdown);
      if (!isDeadObject(win)) win.removeEventListener('unload', fail);
      clearDeadline();
      if (!isDeadObject(worker)) {
        worker.onmessage = worker.onmessageerror = worker.onerror = null;
        worker.terminate();
      }
      await workerRetirement(ENTRY);
      if (!this.#session) this.#loggedSession = undefined;
    }
  }

  close(reason: unknown): Promise<void> {
    if (!this.#closing) {
      this.#lifetime.abort(reason);
      this.#closing = (async () => {
        await this.#active?.catch(() => {});
        try {
          await this.#session?.close();
        } finally {
          await workerRetirement(SESSION);
        }
      })();
    }
    return this.#closing;
  }
}

class Inference {
  readonly #failure = createAbortController();
  readonly #ready = Promise.withResolvers<void>();
  readonly #initTimer: number;
  readonly #released = Promise.withResolvers<void>();
  readonly #worker: Worker;

  constructor(
    private readonly win: EngineWindow,
    { model, wasm }: Awaited<ReturnType<typeof readPaperAssets>>,
  ) {
    const worker = (this.#worker = new win.Worker(SESSION, {
      type: 'module',
      name: 'Neo paper ONNX',
    }));
    const fail = () => {
      this.#failure.abort(new Error('Packaged inference worker failed'));
      this.terminate();
    };
    this.#initTimer = win.setTimeout(fail, PAGE_TIMEOUT);
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessageerror = fail;
    worker.onmessage = (event) => {
      const { data } = event as MessageEvent<{ type: string }>;
      if (data.type === 'ready') {
        win.clearTimeout(this.#initTimer);
        this.#ready.resolve();
      } else if (data.type === 'released') this.#released.resolve();
      else fail();
    };
    try {
      const transfer = model.buffer === wasm.buffer ? [model.buffer] : [model.buffer, wasm.buffer];
      worker.postMessage({ type: 'open', model, wasm }, transfer);
    } catch (error) {
      this.terminate();
      throw error;
    }
  }

  get signal(): AbortSignal {
    return this.#failure.signal;
  }

  async ready(signal: AbortSignal): Promise<void> {
    await untilAbort(signal, () => this.#ready.promise);
    this.signal.throwIfAborted();
  }

  attach(port: MessagePort): void {
    this.#worker.postMessage({ type: 'attach', port }, [port]);
  }

  terminate(): void {
    if (!isDeadObject(this.win)) this.win.clearTimeout(this.#initTimer);
    this.#ready.resolve();
    if (!isDeadObject(this.#worker)) this.#worker.terminate();
    this.#released.resolve();
  }

  async close(): Promise<void> {
    if (isDeadObject(this.win) || this.signal.aborted || isDeadObject(this.#worker)) {
      this.terminate();
      return;
    }
    const stop = () => this.terminate();
    const timer = this.win.setTimeout(stop, CLEANUP_TIMEOUT);
    this.win.addEventListener('unload', stop, { once: true });
    try {
      this.#worker.postMessage({ type: 'release' });
      await this.#released.promise;
    } finally {
      if (!isDeadObject(this.win)) {
        this.win.clearTimeout(timer);
        this.win.removeEventListener('unload', stop);
      }
      this.terminate();
    }
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import release from '../../src/core/paper-engine-release.json';
import type { PaperProgress } from '../../src/core/paper-port';
import {
  indexPaper,
  withPaperBatch,
  withPaperIndexingStopped,
} from '../../src/platform/paper-engine';
import { readPaperAssets } from '../../src/platform/paper-model';

vi.mock('../../src/platform/paper-model', () => ({
  readPaperAssets: vi.fn(async () => ({ model: Uint8Array.of(1), wasm: Uint8Array.of(2) })),
}));

interface DebuggerStub {
  url: string;
  QueryInterface(): DebuggerStub;
}

let debuggers: Set<DebuggerStub>;
let debuggerListeners: Set<{ onUnregister(worker: DebuggerStub): void }>;

beforeEach(() => {
  vi.mocked(readPaperAssets).mockClear();
  vi.stubGlobal('Zotero', { debug: vi.fn() });
  debuggers = new Set();
  debuggerListeners = new Set();
  const manager = {
    getWorkerDebuggerEnumerator() {
      const entries = [...debuggers];
      let i = 0;
      return { hasMoreElements: () => i < entries.length, getNext: () => entries[i++] };
    },
    addListener: debuggerListeners.add.bind(debuggerListeners),
    removeListener: debuggerListeners.delete.bind(debuggerListeners),
  };
  vi.stubGlobal('Components', {
    classes: { '@mozilla.org/dom/workers/workerdebuggermanager;1': { getService: () => manager } },
    interfaces: {},
  });
});
afterEach(() => vi.unstubAllGlobals());

const hash = (n: number) => n.toString(16).padStart(64, '0');

function harness(init: 'ready' | 'failed' = 'ready', deferUnregister = false) {
  const rasters: NativeWorker[] = [];
  const waiters = new Map<number, (worker: NativeWorker) => void>();
  const timers = new Map<number, { callback: () => void; time: number }>();
  let lastTimer = 0;
  let lastSession = 0;
  let now = 0;

  type Port = { session?: NativeWorker };
  class Channel {
    port1: Port = {};
    port2 = this.port1;
  }

  class NativeWorker {
    session?: NativeWorker;
    sessionId?: string;
    hash = '';
    pages = 0;
    terminated = false;
    termination = Promise.withResolvers<void>();
    abortRequested = Promise.withResolvers<void>();
    continued = new Map<number, () => void>();
    onmessage?: (event: { data: object }) => void;

    constructor(readonly url: string) {
      debuggers.add(this);
    }

    QueryInterface() {
      return this;
    }

    postMessage(data: { type: string; port?: Port; hash?: string; page?: number }) {
      switch (data.type) {
        case 'open':
          this.sessionId = `session-${++lastSession}`;
          queueMicrotask(() => this.reply({ type: init }));
          break;
        case 'attach':
          data.port!.session = this;
          break;
        case 'scan': {
          this.session = data.port!.session;
          this.hash = data.hash!;
          const i = rasters.length;
          rasters.push(this);
          waiters.get(i)?.(this);
          waiters.delete(i);
          break;
        }
        case 'continue':
          this.continued.get(data.page!)?.();
          this.continued.delete(data.page!);
          break;
        case 'abort':
          this.abortRequested.resolve();
          break;
        case 'release':
          queueMicrotask(() => this.reply({ type: 'released' }));
          break;
      }
    }

    terminate() {
      this.terminated = true;
      this.termination.resolve();
      if (!deferUnregister) this.unregister();
    }

    unregister() {
      if (debuggers.delete(this))
        for (const listener of debuggerListeners) listener.onUnregister(this);
    }

    reply(data: object) {
      this.onmessage?.({ data });
    }

    open(pages: number) {
      this.pages = pages;
      this.reply({
        type: 'opened',
        docHash: this.hash,
        engineVersion: release.engineVersion,
        pageCount: pages,
      });
    }

    boundary(page: number): Promise<void> {
      const turn = Promise.withResolvers<void>();
      this.continued.set(page, turn.resolve);
      this.reply({ type: 'checkpoint', page });
      return turn.promise;
    }

    page(page: number) {
      this.reply({ type: 'page', progress: { page, totalPages: this.pages, partialItems: [] } });
    }

    done(engineVersion = release.engineVersion) {
      const pages = Array.from({ length: this.pages }, (_, pageIndex) => ({
        pageIndex,
        box: [0, 0, 600, 800],
        rotation: 0,
        userUnit: 1,
      }));
      this.reply({
        type: 'done',
        pages,
        index: {
          docHash: this.hash,
          engineVersion,
          pages: pages.map(({ pageIndex }) => ({ page: pageIndex + 1 })),
        },
        stats: { sessionId: this.session?.sessionId, initMs: 10 },
      });
    }
  }

  const owner = Object.assign(new EventTarget(), {
    Worker: NativeWorker,
    MessageChannel: Channel,
    AbortSignal,
    setTimeout(callback: () => void, delay: number) {
      const id = ++lastTimer;
      timers.set(id, { callback, time: now + delay });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  }) as unknown as Window;

  return {
    owner,
    rasters,
    raster(i: number) {
      const result = Promise.withResolvers<NativeWorker>();
      if (rasters[i]) result.resolve(rasters[i]);
      else waiters.set(i, result.resolve);
      return result.promise;
    },
    elapse(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.time > now) continue;
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

const bytes = async () => Uint8Array.of(1, 2, 3);

function batchJob(n: number, signal: AbortSignal) {
  return { hash: hash(n), signal, read: bytes, progress: vi.fn(), checkpoint: async () => {} };
}

describe('paper engine batch admission', () => {
  it('leaves the PDF unopened on a failed WASM startup and admits the next scan', async () => {
    const failed = harness('failed');
    const next = harness();
    const read = vi.fn(bytes);
    const job = { ...batchJob(1, new AbortController().signal), pageCount: 1 };
    await expect(indexPaper({ ...job, owner: failed.owner, read })).rejects.toThrow(
      'Packaged inference worker failed',
    );
    expect(read).not.toHaveBeenCalled();
    expect(failed.rasters).toHaveLength(0);
    const retry = indexPaper({ ...job, owner: next.owner, checkpoint: undefined });
    const raster = await next.raster(0);
    raster.open(1);
    raster.page(1);
    raster.done();
    await expect(retry).resolves.toMatchObject({ docHash: hash(1) });
  });

  it('holds the slot across a paused page and a bad index, reusing ONNX but retiring each PDF', async () => {
    const fixture = harness();
    const signal = new AbortController().signal;
    const admitted = Promise.withResolvers<void>();
    const start = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const progress: number[] = [];
    const batch = withPaperBatch(fixture.owner, signal, async (scan) => {
      admitted.resolve();
      await start.promise;
      for (let i = 0; i < 6; i++) {
        const result = scan({
          ...batchJob(i, signal),
          async read() {
            if (i) expect(fixture.rasters[i - 1]?.terminated).toBe(true);
            return bytes();
          },
          async checkpoint() {
            if (i === 0 && progress.length === 1) {
              paused.resolve();
              await resume.promise;
            }
          },
          progress(update: PaperProgress) {
            if (i === 0 && update.phase === 'indexing') progress.push(update.page);
          },
        });
        if (i === 1) await expect(result).rejects.toThrow('Unexpected paper index');
        else {
          const { index, pages } = await result;
          expect(index).toMatchObject({ docHash: hash(i), engineVersion: release.engineVersion });
          expect(pages.map(({ pageIndex }) => pageIndex)).toEqual(i === 0 ? [0, 1] : [0]);
        }
      }
    });
    await admitted.promise;
    expect(readPaperAssets).not.toHaveBeenCalled();
    const readerRead = vi.fn(bytes);
    const interactive = indexPaper({
      owner: fixture.owner,
      hash: hash(9),
      pageCount: 1,
      signal,
      read: readerRead,
      progress: vi.fn(),
    });
    start.resolve();
    const first = await fixture.raster(0);
    first.open(2);
    await first.boundary(1);
    first.page(1);
    const nextPage = first.boundary(2);
    await paused.promise;
    fixture.elapse(240_000);
    expect(progress).toEqual([1]);
    expect(first.terminated).toBe(false);
    expect(readerRead).not.toHaveBeenCalled();
    resume.resolve();
    await nextPage;
    first.page(2);
    first.done();
    for (let i = 1; i < 6; i++) {
      const raster = await fixture.raster(i);
      expect(raster.session).toBe(first.session);
      raster.open(1);
      await raster.boundary(1);
      raster.page(1);
      raster.done(i === 1 ? 'v4.1' : undefined);
    }
    await batch;
    const reader = await fixture.raster(6);
    expect(first.session?.terminated).toBe(true);
    expect(reader.session).not.toBe(first.session);
    reader.open(1);
    reader.page(1);
    reader.done();
    await expect(interactive).resolves.toMatchObject({ docHash: hash(9) });
  });

  it('signals abort promptly but admits no scan until the active PDF has torn down', async () => {
    const fixture = harness();
    const controller = new AbortController();
    const cancelled = new Error('batch cancelled');
    const parked = Promise.withResolvers<void>();
    const rejected = Promise.withResolvers<void>();
    const batch = withPaperBatch(fixture.owner, controller.signal, async (scan) => {
      await expect(scan(batchJob(1, new AbortController().signal))).rejects.toBe(cancelled);
      rejected.resolve();
      await parked.promise;
    });
    const raster = await fixture.raster(0);
    raster.open(2);
    await raster.boundary(1);
    const phases: PaperProgress['phase'][] = [];
    const read = vi.fn(bytes);
    const interactive = indexPaper({
      owner: fixture.owner,
      hash: hash(2),
      pageCount: 1,
      signal: new AbortController().signal,
      read,
      progress(update) {
        phases.push(update.phase);
      },
    });
    const aborted = batch.catch((reason) => reason);
    controller.abort(cancelled);
    await raster.abortRequested.promise;
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    expect(phases).toEqual(['queued']);
    expect(read).not.toHaveBeenCalled();
    raster.reply({ type: 'cancelled', interruptedRun: true });
    expect(await aborted).toBe(cancelled);
    await rejected.promise;
    const reader = await fixture.raster(1);
    expect(raster.terminated).toBe(true);
    expect(raster.session?.terminated).toBe(true);
    reader.open(1);
    reader.page(1);
    reader.done();
    await expect(interactive).resolves.toMatchObject({ docHash: hash(2) });
    parked.resolve();
  });

  it('does not remove model files until the live scanner and inference worker have stopped', async () => {
    const fixture = harness('ready', true);
    const job = {
      owner: fixture.owner,
      hash: hash(1),
      pageCount: 1,
      signal: new AbortController().signal,
      read: bytes,
      progress: vi.fn(),
    };
    const active = indexPaper(job).catch((error) => error);
    const raster = await fixture.raster(0);
    const waiting = indexPaper(job).catch((error) => error);
    const remove = vi.fn(async () => {
      expect(debuggers.has(raster)).toBe(false);
      expect(debuggers.has(raster.session!)).toBe(false);
    });
    const deletion = withPaperIndexingStopped(remove);
    await raster.abortRequested.promise;
    expect(remove).not.toHaveBeenCalled();
    await expect(indexPaper(job)).rejects.toThrow('Model removal');
    raster.reply({ type: 'cancelled', interruptedRun: true });
    await raster.termination.promise;
    await raster.session!.termination.promise;
    expect(remove).not.toHaveBeenCalled();
    raster.unregister();
    expect(remove).not.toHaveBeenCalled();
    raster.session!.unregister();
    await deletion;
    expect(await active).toMatchObject({ name: 'AbortError' });
    expect(await waiting).toMatchObject({ name: 'AbortError' });
    expect(remove).toHaveBeenCalledOnce();
    expect(fixture.rasters).toEqual([raster]);
  });

  it('does not replace ONNX on a safe skip but does after an interrupted Run', async () => {
    const fixture = harness();
    const safe = new AbortController();
    const running = new AbortController();
    const skipped = new Error('document skipped');
    const signal = new AbortController().signal;
    const batch = withPaperBatch(fixture.owner, signal, async (scan) => {
      await expect(scan(batchJob(1, safe.signal))).rejects.toBe(skipped);
      await expect(scan(batchJob(2, running.signal))).rejects.toBe(skipped);
      await expect(scan(batchJob(3, signal))).resolves.toMatchObject({
        index: { docHash: hash(3) },
      });
    });
    const first = await fixture.raster(0);
    first.open(2);
    await first.boundary(1);
    safe.abort(skipped);
    await first.abortRequested.promise;
    fixture.elapse(4000);
    first.reply({ type: 'cancelled', interruptedRun: false });
    const second = await fixture.raster(1);
    expect(second.session).toBe(first.session);
    second.open(2);
    await second.boundary(1);
    running.abort(skipped);
    await second.abortRequested.promise;
    second.reply({ type: 'cancelled', interruptedRun: true });
    const third = await fixture.raster(2);
    expect(first.session?.terminated).toBe(true);
    expect(third.session).not.toBe(first.session);
    third.open(1);
    await third.boundary(1);
    third.page(1);
    third.done();
    await batch;
  });
});

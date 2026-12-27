import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import manifest from '../../src/core/paper-model-assets.json';
import {
  checkPaperModel,
  deletePaperModel,
  downloadPaperModel,
  importPaperModel,
  inspectPaperModel,
  paperModelInstalled,
  readPaperAssets,
  readPaperModelSources,
  savePaperModelSources,
} from '../../src/platform/paper-model';

vi.mock('../../src/core/paper-model-assets.json', async (importOriginal) => {
  const { default: assets } = await importOriginal<{ default: typeof manifest }>();
  // Exercise the declared URLs with small, independently hashed response fixtures.
  const { createHash } = await import('node:crypto');
  const pin = (bytes: number[]) => ({
    bytes: bytes.length,
    sha256: createHash('sha256').update(Uint8Array.from(bytes)).digest('hex'),
  });
  return {
    default: {
      ...assets,
      model: { ...assets.model, ...pin([1, 2, 3]) },
      wasm: { ...assets.wasm, ...pin([4, 5]) },
      pack: { ...assets.pack, ...pin([1, 2, 3, 4, 5]) },
    },
  };
});

const MODEL = Uint8Array.of(1, 2, 3);
const WASM = Uint8Array.of(4, 5);
const PACK = Uint8Array.of(1, 2, 3, 4, 5);
const INVALID = Uint8Array.of(1, 2, 3, 4, 6);
const ROOT = '/profile/zotero-neo';
const DIRECTORY = `${ROOT}/models`;
const DESTINATION = `${DIRECTORY}/v4.3.0.bin`;
const STAGE = `${DESTINATION}.part`;
const DEFAULT_PACK =
  'https://github.com/zhongyangchuwu/Zotero-Neo/releases/download/model-v4.3.0/zotero-neo-model-4.3.0.bin';
const DOWNLOAD = 'http://127.0.0.1:12000/model';
const HTTPS_PACK = 'https://release.example/pack';
const LOCAL_PACK = '/downloads/model.bin';
const LOCAL_ONNX = '/downloads/model.onnx';
const LOCAL_WASM = '/other/runtime.wasm';
const LABELS = {
  packTitle: 'Import',
  packFilter: 'Pack or ONNX',
  wasmTitle: 'Companion',
  wasmFilter: 'WASM',
};
const NOT_FOUND = 1;
const ABORTED = 2;
const ANONYMOUS = 4;
const noop = () => {};

type Entry = 'directory' | 'link' | Uint8Array<ArrayBuffer>;
interface Route {
  chunks?: Uint8Array<ArrayBuffer>[];
  redirect?: string;
  status?: number;
  hold?: Promise<void>;
}

function fakeHost() {
  const files = new Map<string, Entry>([['/profile', 'directory']]);
  const prefs = new Map<string, string>();
  const routes = new Map<string, Route>();
  const requests: string[] = [];
  const picks: (string | null)[] = [];
  const observers = new Map<string, Set<() => void>>();
  const read = vi.fn(
    async (path: string, { offset = 0, maxBytes }: { offset?: number; maxBytes: number }) =>
      data(path).slice(offset, offset + maxBytes),
  );
  let corruptStage = false;

  function data(path: string) {
    const entry = files.get(path);
    if (!entry || typeof entry === 'string') throw new DOMException('Not a file', 'NotFoundError');
    return entry;
  }

  class File {
    constructor(readonly path: string) {}
    clone() {
      return new File(this.path);
    }
    append(name: string) {
      Object.assign(this, { path: `${this.path}/${name}` });
    }
    get leafName() {
      return this.path.split('/').at(-1)!;
    }
    get parent() {
      return new File(this.path.slice(0, this.path.lastIndexOf('/')));
    }
    get fileSize() {
      return data(this.path).length;
    }
    isSymlink() {
      if (!this.exists()) throw { result: NOT_FOUND };
      return files.get(this.path) === 'link';
    }
    exists() {
      return files.has(this.path);
    }
    isDirectory() {
      return files.get(this.path) === 'directory';
    }
    isFile() {
      return files.get(this.path) instanceof Uint8Array;
    }
    isSpecial() {
      return false;
    }
    create(type: number) {
      if (this.exists() || !this.parent.isDirectory()) throw new Error('Cannot create file');
      files.set(this.path, type === 1 ? 'directory' : new Uint8Array());
    }
    remove() {
      files.delete(this.path);
    }
  }

  class Channel {
    readonly URI: { spec: string; scheme: string };
    loadFlags = 0;
    status = 0;
    responseStatus = 200;
    notificationCallbacks!: {
      asyncOnChannelRedirect(
        oldChannel: Channel,
        newChannel: Channel,
        flags: number,
        callback: { onRedirectVerifyCallback(code: number): void },
      ): void;
    };
    suspended?: ReturnType<typeof Promise.withResolvers<void>>;
    constructor(url: string) {
      this.URI = { spec: url, scheme: new URL(url).protocol.slice(0, -1) };
    }
    QueryInterface() {
      return this;
    }
    cancel(code: number) {
      this.status = code;
    }
    suspend() {
      this.suspended = Promise.withResolvers<void>();
    }
    resume() {
      this.suspended?.resolve();
    }
    asyncOpen(listener: {
      onStartRequest(request: Channel): void;
      onDataAvailable(request: Channel, source: Uint8Array, offset: number, count: number): void;
      onStopRequest(request: Channel, status: number): void;
    }) {
      void (async () => {
        let channel: Channel = this;
        requests.push(channel.URI.spec);
        try {
          if (!(channel.loadFlags & ANONYMOUS)) throw new Error('Credentialed model request');
          let route = routes.get(channel.URI.spec);
          if (route?.redirect) {
            const redirected = new Channel(route.redirect);
            const decision = Promise.withResolvers<number>();
            channel.notificationCallbacks.asyncOnChannelRedirect(channel, redirected, 0, {
              onRedirectVerifyCallback: decision.resolve,
            });
            channel.status = await decision.promise;
            if (channel.status) return;
            channel = redirected;
            requests.push(channel.URI.spec);
            route = routes.get(channel.URI.spec);
          }
          channel.responseStatus = route?.status ?? (route ? 200 : 404);
          listener.onStartRequest(channel);
          await route?.hold;
          for (const chunk of route?.chunks ?? []) {
            if (channel.status) break;
            listener.onDataAvailable(channel, chunk, 0, chunk.length);
            await channel.suspended?.promise;
          }
        } catch {
          channel.status ||= ABORTED;
        } finally {
          listener.onStopRequest(channel, channel.status);
        }
      })();
    }
  }

  vi.stubGlobal('Components', {
    classes: {
      '@mozilla.org/filepicker;1': {
        createInstance: () => ({
          file: null as File | null,
          init: noop,
          appendFilter: noop,
          open(callback: (result: number) => void) {
            const path = picks.shift();
            this.file = path ? new File(path) : null;
            callback(path ? 0 : 1);
          },
        }),
      },
      '@mozilla.org/binaryinputstream;1': {
        createInstance: () => ({
          input: new Uint8Array(),
          setInputStream(chunk: Uint8Array<ArrayBuffer>) {
            this.input = chunk;
          },
          readArrayBuffer(count: number, output: ArrayBuffer) {
            new Uint8Array(output).set(this.input.subarray(0, count));
            return count;
          },
        }),
      },
    },
    interfaces: {
      nsIFile: {},
      nsIFilePicker: { returnOK: 0, modeOpen: 0 },
      nsIBinaryInputStream: {},
      nsILoadInfo: { SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL: 1, SEC_COOKIES_OMIT: 2 },
      nsIContentPolicy: { TYPE_OTHER: 4 },
      nsIRequest: { LOAD_ANONYMOUS: ANONYMOUS, INHIBIT_CACHING: 8, LOAD_BYPASS_CACHE: 16 },
      nsIHttpChannel: {},
    },
    results: {
      NS_OK: 0,
      NS_ERROR_FILE_NOT_FOUND: NOT_FOUND,
      NS_BINDING_ABORTED: ABORTED,
      NS_ERROR_ABORT: ABORTED,
    },
    isSuccessCode: (code: number) => code === 0,
  });
  vi.stubGlobal('ChromeUtils', { generateQI: () => noop });
  vi.stubGlobal('Services', {
    dirsvc: { get: () => new File('/profile') },
    prefs: {
      getStringPref: (key: string, fallback: string) => prefs.get(key) ?? fallback,
      setStringPref: (key: string, value: string) => prefs.set(key, value),
      prefHasUserValue: (key: string) => prefs.has(key),
      clearUserPref: (key: string) => prefs.delete(key),
    },
    obs: {
      enumerateObservers: (topic: string) => ({
        hasMoreElements: () => !!observers.get(topic)?.size,
      }),
      addObserver(observe: () => void, topic: string) {
        const entries = observers.get(topic) ?? new Set();
        entries.add(observe);
        observers.set(topic, entries);
      },
      removeObserver(observe: () => void, topic: string) {
        observers.get(topic)?.delete(observe);
      },
      notifyObservers(_subject: unknown, topic: string) {
        for (const observe of observers.get(topic) ?? []) observe();
      },
    },
    scriptSecurityManager: { getSystemPrincipal: () => ({}) },
    io: {
      newURI: (url: string) => url,
      newChannelFromURI: (url: string) => new Channel(url),
    },
  });
  vi.stubGlobal('IOUtils', {
    read,
    async stat(path: string) {
      return { size: data(path).length };
    },
    async write(path: string, chunk: Uint8Array, { mode }: { mode?: string }) {
      const current = mode === 'append' ? data(path) : undefined;
      const bytes = new Uint8Array((current?.length ?? 0) + chunk.length);
      if (current) bytes.set(current);
      bytes.set(chunk, current?.length ?? 0);
      if (corruptStage) bytes[0] = 0;
      files.set(path, bytes);
    },
    async move(from: string, to: string) {
      files.set(to, data(from));
      files.delete(from);
    },
    async remove(path: string) {
      files.delete(path);
    },
  });
  const digest = vi.fn(webcrypto.subtle.digest.bind(webcrypto.subtle));
  const owner = { crypto: { subtle: { digest } }, browsingContext: {} } as unknown as Window;
  function putPack(bytes = PACK) {
    files.set(ROOT, 'directory');
    files.set(DIRECTORY, 'directory');
    files.set(DESTINATION, bytes);
  }
  return {
    files,
    owner,
    picks,
    putPack,
    requests,
    routes,
    read,
    digest,
    corruptStage: () => {
      corruptStage = true;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('Paper Workbench precision asset manager', () => {
  it('shows requirements without making requests or hashing on a missing or installed profile', async () => {
    const host = fakeHost();
    await expect(inspectPaperModel()).resolves.toMatchObject({
      state: 'missing',
      path: DESTINATION,
      version: '4.3.0',
      bytes: PACK.length,
      modelSha256: manifest.model.sha256,
      wasmSha256: manifest.wasm.sha256,
    });
    await expect(readPaperAssets(host.owner)).rejects.toMatchObject({ code: 'missing' });
    host.putPack();
    await expect(paperModelInstalled()).resolves.toBe(true);
    expect(host.requests).toEqual([]);
    expect(host.read).not.toHaveBeenCalled();
    expect(host.digest).not.toHaveBeenCalled();
  });

  it('only hands the engine verified model and wasm bytes', async () => {
    const host = fakeHost();
    host.putPack();
    const { model, wasm } = await readPaperAssets(host.owner);
    expect(model).toEqual(MODEL);
    expect(wasm).toEqual(WASM);
    host.putPack(INVALID);
    await expect(checkPaperModel(host.owner)).resolves.toMatchObject({ state: 'invalid' });
    await expect(readPaperAssets(host.owner)).rejects.toMatchObject({ code: 'invalid' });
    host.putPack(PACK.subarray(1));
    await expect(paperModelInstalled()).resolves.toBe(false);
    host.files.set(DESTINATION, 'link');
    await expect(checkPaperModel(host.owner)).resolves.toMatchObject({ state: 'invalid' });
  });

  it('downloads the pinned release pack in one request and installs only after verification', async () => {
    const host = fakeHost();
    host.routes.set(DEFAULT_PACK, { chunks: [PACK.subarray(0, 1), PACK.subarray(1)] });
    const progress: number[][] = [];
    await expect(
      downloadPaperModel(
        host.owner,
        { url: '', proxy: '' },
        (bytes, total) => {
          progress.push([bytes, total]);
          expect(host.files.has(DESTINATION)).toBe(false);
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(progress).toEqual([
      [0, 5],
      [1, 5],
      [5, 5],
    ]);
    expect(host.requests).toEqual([DEFAULT_PACK]);
    expect(host.files.get(DESTINATION)).toEqual(PACK);
    expect(host.files.has(STAGE)).toBe(false);
  });

  it.each([
    ['', 'https://mirror.example/fetch/', `https://mirror.example/fetch/${DEFAULT_PACK}`],
    [HTTPS_PACK, '', HTTPS_PACK],
    [HTTPS_PACK, 'https://mirror.example/fetch/', `https://mirror.example/fetch/${HTTPS_PACK}`],
  ])('uses the saved source %s and mirror %s', async (url, proxy, request) => {
    const host = fakeHost();
    savePaperModelSources({ url, proxy });
    expect(host.requests).toEqual([]);
    host.routes.set(request, { chunks: [PACK] });
    await expect(
      downloadPaperModel(host.owner, readPaperModelSources(), noop, new AbortController().signal),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(host.requests).toEqual([request]);
    expect(host.files.get(DESTINATION)).toEqual(PACK);
  });

  it('preserves a verified install when the downloaded bytes are wrong or oversized', async () => {
    const host = fakeHost();
    host.putPack();
    const install = () =>
      downloadPaperModel(host.owner, { url: '', proxy: '' }, noop, new AbortController().signal);
    for (const chunks of [[INVALID], [PACK, Uint8Array.of(9)], [MODEL]]) {
      host.routes.set(DEFAULT_PACK, { chunks });
      await expect(install()).rejects.toMatchObject({ code: 'invalid' });
      expect(host.files.get(DESTINATION)).toEqual(PACK);
      expect(host.files.has(STAGE)).toBe(false);
    }
    expect(host.requests).toEqual([DEFAULT_PACK, DEFAULT_PACK, DEFAULT_PACK]);
  });

  it('does not send a request to unsafe URLs or redirect destinations', async () => {
    const host = fakeHost();
    for (const url of [
      'http://downloads.example/model',
      'file:///tmp/weights',
      'https://user:secret@example.org/model',
    ]) {
      await expect(
        downloadPaperModel(host.owner, { url, proxy: '' }, noop, new AbortController().signal),
      ).rejects.toThrow();
    }
    expect(host.requests).toEqual([]);
    host.routes.set(HTTPS_PACK, { redirect: DOWNLOAD });
    await expect(
      downloadPaperModel(
        host.owner,
        { url: HTTPS_PACK, proxy: '' },
        noop,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(host.requests).toEqual([HTTPS_PACK]);
    expect(host.files.has(STAGE)).toBe(false);
    const cdn = 'https://cdn.example/model?token=temporary';
    host.routes.set(HTTPS_PACK, { redirect: cdn });
    host.routes.set(cdn, { chunks: [PACK] });
    await expect(
      downloadPaperModel(
        host.owner,
        { url: HTTPS_PACK, proxy: '' },
        noop,
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(host.files.get(DESTINATION)).toEqual(PACK);
  });

  it('rejects competing mutations and removes the staged download when cancelled', async () => {
    const host = fakeHost();
    const controller = new AbortController();
    // The Preferences script is independently evaluated in each window.
    vi.resetModules();
    const otherWindow = await import('../../src/platform/paper-model');
    const release = Promise.withResolvers<void>();
    const browser = host.owner;
    host.routes.set(DOWNLOAD, { chunks: [MODEL, WASM], hold: release.promise });
    const aborted = new DOMException('Cancelled', 'AbortError');
    const pending = downloadPaperModel(
      browser,
      { url: DOWNLOAD, proxy: '' },
      (bytes) => {
        if (bytes === MODEL.length) {
          expect(host.files.get(STAGE)).toEqual(MODEL);
          controller.abort(aborted);
        }
      },
      controller.signal,
    );
    const rejected = expect(pending).rejects.toBe(aborted);
    try {
      await expect(
        otherWindow.deletePaperModel((run) => run(), new AbortController().signal),
      ).rejects.toBeInstanceOf(otherWindow.PaperModelBusyError);
    } finally {
      release.resolve();
    }
    await rejected;
    expect(host.files.has(STAGE)).toBe(false);
    expect(host.files.has(DESTINATION)).toBe(false);
    await expect(
      downloadPaperModel(browser, { url: DOWNLOAD, proxy: '' }, noop, new AbortController().signal),
    ).resolves.toMatchObject({ state: 'ready' });
  });

  it('imports a pack or matching separately selected files without deleting the original', async () => {
    const host = fakeHost();
    host.files.set(LOCAL_PACK, PACK);
    host.picks.push(LOCAL_PACK);
    await expect(
      importPaperModel(host.owner, LABELS, new AbortController().signal),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(host.files.get(LOCAL_PACK)).toEqual(PACK);
    host.files.delete(DESTINATION);
    host.files.set(LOCAL_ONNX, MODEL);
    host.files.set(LOCAL_WASM, WASM);
    host.picks.push(LOCAL_ONNX, LOCAL_WASM);
    await expect(
      importPaperModel(host.owner, LABELS, new AbortController().signal),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(host.files.get(DESTINATION)).toEqual(PACK);
    expect(host.files.get(LOCAL_ONNX)).toEqual(MODEL);
    expect(host.files.get(LOCAL_WASM)).toEqual(WASM);
    expect(host.requests).toEqual([]);
  });

  it('reuses the verified installed WASM for a weight-only import', async () => {
    const host = fakeHost();
    host.putPack();
    host.files.set(LOCAL_ONNX, MODEL);
    host.picks.push(LOCAL_ONNX);
    await expect(
      importPaperModel(host.owner, LABELS, new AbortController().signal),
    ).resolves.toMatchObject({ state: 'ready' });
    expect(host.files.get(DESTINATION)).toEqual(PACK);
    expect(host.requests).toEqual([]);
  });

  it('verifies the bytes written to disk and never promotes a corrupt local import', async () => {
    const host = fakeHost();
    host.putPack();
    host.files.set(LOCAL_PACK, PACK);
    host.picks.push(LOCAL_PACK);
    host.corruptStage();
    await expect(
      importPaperModel(host.owner, LABELS, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(host.files.get(DESTINATION)).toEqual(PACK);
    expect(host.files.has(STAGE)).toBe(false);
  });

  it('keeps the runtime drain locked until deletion, leaving paper data and external originals untouched', async () => {
    const host = fakeHost();
    const index = `${ROOT}/paper-workbench/index.json`;
    host.putPack();
    host.files.set(index, Uint8Array.of(7));
    host.files.set(LOCAL_PACK, PACK);
    const drained = Promise.withResolvers<void>();
    const deleted = deletePaperModel(async (operation) => {
      await drained.promise;
      await operation();
      expect(host.files.has(DESTINATION)).toBe(false);
    }, new AbortController().signal);
    expect(host.files.get(DESTINATION)).toEqual(PACK);
    drained.resolve();
    await expect(deleted).resolves.toMatchObject({ state: 'missing' });
    expect(host.files.get(index)).toEqual(Uint8Array.of(7));
    expect(host.files.get(LOCAL_PACK)).toEqual(PACK);
  });

  it('supports profile-local source configuration without persisting credentials', () => {
    const host = fakeHost();
    const sources = { url: DOWNLOAD, proxy: 'https://mirror.example/' };
    savePaperModelSources(sources);
    expect(readPaperModelSources()).toEqual(sources);
    expect(() =>
      savePaperModelSources({ ...sources, url: 'https://user:secret@example.org/model' }),
    ).toThrow();
    expect(readPaperModelSources()).toEqual(sources);
    expect(host.requests).toEqual([]);
  });
});

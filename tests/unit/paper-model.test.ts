import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkPaperModel,
  choosePaperModel,
  PaperModelError,
  readPaperModel,
  resetPaperModel,
} from '../../src/platform/paper-model';

const HASH = '6c25a56caf796a074e26def15eea9018686836155fd9e15e5e0950e9c08a4cac';
const BYTES = 19_505_323;
const ROOT = '/profile/zotero-neo';
const DIRECTORY = `${ROOT}/paper-workbench`;
const PROFILE_MODEL = `${DIRECTORY}/model.onnx`;
const LOCAL_MODEL = '/downloads/model.onnx';
const PREF = 'extensions.zotero-neo.paper-workbench.modelPath';
const ENGINE = 'chrome://zotero-neo-ui/content/engine';
const CONFIG = `${ENGINE}/config.json`;
const BUNDLED_MODEL = `${ENGINE}/model.onnx`;
const NOT_FOUND = 0x80520012;

type Entry =
  | { kind: 'directory' }
  | { kind: 'link' }
  | { kind: 'file'; size: number; marker: number };

function fakeHost(bundled = false) {
  const files = new Map<string, Entry>([['/profile', { kind: 'directory' }]]);
  const prefs = new Map<string, string>();
  const manifest = { bundled, bytes: BYTES, sha256: HASH };
  const pickerType = { returnOK: 0, returnCancel: 1, modeOpen: 0 };
  const picker = {
    result: pickerType.returnOK,
    file: { path: LOCAL_MODEL },
    init() {},
    appendFilter() {},
    open(callback: (result: number) => void) {
      callback(this.result);
    },
  };
  class File {
    constructor(public path: string) {}
    initWithPath(path: string) {
      if (!path.startsWith('/')) throw new Error('Not a Unix absolute path');
      this.path = path;
    }
    clone() {
      return new File(this.path);
    }
    append(segment: string) {
      this.path += `/${segment}`;
    }
    get parent() {
      return new File(this.path.slice(0, this.path.lastIndexOf('/')));
    }
    get fileSize() {
      const entry = files.get(this.path);
      return entry?.kind === 'file' ? entry.size : 0;
    }
    isSymlink() {
      const entry = files.get(this.path);
      if (!entry) throw { result: NOT_FOUND };
      return entry.kind === 'link';
    }
    exists() {
      const entry = files.get(this.path);
      return !!entry && entry.kind !== 'link';
    }
    isDirectory() {
      return files.get(this.path)?.kind === 'directory';
    }
    isFile() {
      return files.get(this.path)?.kind === 'file';
    }
    isSpecial() {
      return false;
    }
    create() {
      if (files.has(this.path) || !this.parent.isDirectory())
        throw new Error('Cannot create directory');
      files.set(this.path, { kind: 'directory' });
    }
    remove() {
      files.delete(this.path);
    }
  }
  vi.stubGlobal('Components', {
    classes: {
      '@mozilla.org/file/local;1': { createInstance: () => new File('') },
      '@mozilla.org/filepicker;1': { createInstance: () => picker },
    },
    interfaces: { nsIFile: {}, nsIFilePicker: pickerType },
    results: { NS_ERROR_FILE_NOT_FOUND: NOT_FOUND },
  });
  vi.stubGlobal('Services', {
    dirsvc: { get: () => new File('/profile') },
    prefs: {
      getStringPref: (key: string, fallback: string) => prefs.get(key) ?? fallback,
      setStringPref: (key: string, value: string) => prefs.set(key, value),
      prefHasUserValue: (key: string) => prefs.has(key),
      clearUserPref: (key: string) => prefs.delete(key),
    },
  });
  const fileBytes = (size: number, marker: number) => {
    const bytes = new Uint8Array(size);
    if (size) bytes[0] = marker;
    return bytes;
  };
  const read = vi.fn(async (path: string, { maxBytes }: { maxBytes: number }) => {
    const entry = files.get(path);
    if (entry?.kind !== 'file') throw new DOMException('No file', 'NotFoundError');
    return fileBytes(Math.min(maxBytes, entry.size), entry.marker);
  });
  let corruptWrite = false;
  let stages = 0;
  vi.stubGlobal('IOUtils', {
    read,
    async createUniqueFile(directory: string) {
      const path = `${directory}/stage-${++stages}`;
      files.set(path, { kind: 'file', size: 0, marker: 0 });
      return path;
    },
    async write(path: string, bytes: Uint8Array) {
      files.set(path, { kind: 'file', size: bytes.length, marker: corruptWrite ? 0 : bytes[0] });
    },
    async move(from: string, to: string) {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    async remove(path: string) {
      files.delete(path);
    },
  });
  // The fake host supplies the digest at the WebCrypto boundary; real imports never trust metadata.
  const digest = vi.fn(async (_algorithm: string, bytes: Uint8Array) =>
    bytes[0] === 1
      ? Uint8Array.from(HASH.match(/../gu)!, (pair) => Number.parseInt(pair, 16)).buffer
      : new ArrayBuffer(32),
  );
  const fetch = vi.fn(async (url: string) => {
    if (url === CONFIG) return new Response(JSON.stringify(manifest));
    if (url === BUNDLED_MODEL && bundled) return new Response(fileBytes(BYTES, 1));
    throw new Error(`Unexpected resource: ${url}`);
  });
  const owner = { fetch, crypto: { subtle: { digest } }, browsingContext: {} } as unknown as Window;
  const put = (path: string, marker = 1, size = BYTES) => {
    files.set(path, { kind: 'file', size, marker });
  };
  function putProfile(marker = 1) {
    files.set(ROOT, { kind: 'directory' });
    files.set(DIRECTORY, { kind: 'directory' });
    put(PROFILE_MODEL, marker);
  }
  return {
    owner,
    fetch,
    digest,
    read,
    files,
    prefs,
    manifest,
    put,
    putProfile,
    picker,
    pickerType,
    corruptWrite: () => {
      corruptWrite = true;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('Paper Workbench weights', () => {
  it('reports where to import into a slim build without requesting a missing model resource', async () => {
    const host = fakeHost();
    await expect(checkPaperModel(host.owner)).resolves.toEqual({
      state: 'missing',
      path: PROFILE_MODEL,
    });
    expect(host.fetch.mock.calls.map(([url]) => url)).toEqual([CONFIG]);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({ code: 'missing' });
  });

  it('checks the bundle manifest against the engine pin before reading weights', async () => {
    const host = fakeHost(true);
    host.manifest.sha256 = 'a'.repeat(64);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({
      code: 'invalid',
      path: CONFIG,
    });
    expect(host.fetch.mock.calls.map(([url]) => url)).toEqual([CONFIG]);
  });

  it('loads bundled weights only when the manifest advertises the pinned model', async () => {
    const host = fakeHost(true);
    await expect(checkPaperModel(host.owner)).resolves.toEqual({
      state: 'ready',
      path: BUNDLED_MODEL,
    });
  });

  it('rejects a same-size corrupt override instead of using a valid installed or bundled model', async () => {
    const host = fakeHost(true);
    host.putProfile();
    host.put(LOCAL_MODEL, 2);
    host.prefs.set(PREF, LOCAL_MODEL);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({
      code: 'invalid',
      path: LOCAL_MODEL,
    });
    host.files.delete(LOCAL_MODEL);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({
      code: 'missing',
      path: LOCAL_MODEL,
    });
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('rejects a URL override without opening it', async () => {
    const host = fakeHost(true);
    const path = 'https://example.test/model.onnx';
    host.prefs.set(PREF, path);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({ code: 'invalid', path });
    expect(host.fetch).not.toHaveBeenCalled();
    expect(host.read).not.toHaveBeenCalled();
  });

  it('returns independent transfer buffers and rechecks a file that changes on disk', async () => {
    const host = fakeHost();
    host.putProfile();
    const first = await readPaperModel(host.owner);
    const moved = structuredClone(first, { transfer: [first.buffer as ArrayBuffer] });
    expect(moved[0]).toBe(1);
    expect(first.byteLength).toBe(0);
    const next = await readPaperModel(host.owner);
    expect(next.byteLength).toBe(BYTES);
    expect(next[0]).toBe(1);
    host.put(PROFILE_MODEL, 1, BYTES + 1);
    await expect(readPaperModel(host.owner)).rejects.toMatchObject({
      code: 'invalid',
      path: PROFILE_MODEL,
    });
  });

  it('preserves an explicit abort instead of returning a missing or invalid status', async () => {
    const host = fakeHost();
    host.putProfile();
    const controller = new AbortController();
    const reason = new Error('Reader closed');
    host.digest.mockImplementationOnce(async () => {
      controller.abort(reason);
      return new ArrayBuffer(32);
    });
    await expect(readPaperModel(host.owner, controller.signal)).rejects.toBe(reason);
  });

  it('imports into the profile, clears an override, and resets without deleting the selected file', async () => {
    const host = fakeHost(true);
    host.put(LOCAL_MODEL);
    await expect(choosePaperModel(host.owner, 'path', 'Use local file', 'ONNX')).resolves.toEqual({
      state: 'ready',
      path: LOCAL_MODEL,
    });
    expect(host.prefs.get(PREF)).toBe(LOCAL_MODEL);
    await expect(choosePaperModel(host.owner, 'import', 'Import', 'ONNX')).resolves.toEqual({
      state: 'ready',
      path: PROFILE_MODEL,
    });
    expect(host.prefs.has(PREF)).toBe(false);
    await expect(checkPaperModel(host.owner)).resolves.toEqual({
      state: 'ready',
      path: PROFILE_MODEL,
    });
    resetPaperModel();
    expect(host.files.has(PROFILE_MODEL)).toBe(false);
    expect(host.files.has(LOCAL_MODEL)).toBe(true);
    await expect(checkPaperModel(host.owner)).resolves.toEqual({
      state: 'ready',
      path: BUNDLED_MODEL,
    });
  });

  it('does not replace installed weights or clear an override when the staged write is corrupt', async () => {
    const host = fakeHost();
    host.putProfile();
    host.put(LOCAL_MODEL);
    host.prefs.set(PREF, LOCAL_MODEL);
    host.corruptWrite();
    await expect(choosePaperModel(host.owner, 'import', 'Import', 'ONNX')).rejects.toBeInstanceOf(
      PaperModelError,
    );
    expect(host.files.get(PROFILE_MODEL)).toEqual({ kind: 'file', size: BYTES, marker: 1 });
    expect(host.prefs.get(PREF)).toBe(LOCAL_MODEL);
    expect([...host.files.keys()].filter((path) => path.startsWith(`${DIRECTORY}/`))).toEqual([
      PROFILE_MODEL,
    ]);
  });

  it('never replaces a dangling profile link or follows a linked profile directory', async () => {
    const host = fakeHost();
    host.putProfile();
    host.put(LOCAL_MODEL);
    const link = { kind: 'link' } as const;
    host.files.set(PROFILE_MODEL, link);
    await expect(choosePaperModel(host.owner, 'import', 'Import', 'ONNX')).rejects.toMatchObject({
      code: 'invalid',
      path: PROFILE_MODEL,
    });
    expect(host.files.get(PROFILE_MODEL)).toBe(link);
    host.files.set(DIRECTORY, link);
    await expect(checkPaperModel(host.owner)).resolves.toEqual({
      state: 'invalid',
      path: DIRECTORY,
    });
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('leaves the current profile unchanged when the native picker is canceled', async () => {
    const host = fakeHost();
    host.putProfile();
    host.prefs.set(PREF, LOCAL_MODEL);
    host.picker.result = host.pickerType.returnCancel;
    await expect(choosePaperModel(host.owner, 'import', 'Import', 'ONNX')).resolves.toBeNull();
    expect(host.prefs.get(PREF)).toBe(LOCAL_MODEL);
    expect(host.files.has(PROFILE_MODEL)).toBe(true);
    expect(host.read).not.toHaveBeenCalled();
  });
});

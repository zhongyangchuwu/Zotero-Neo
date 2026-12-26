import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPaperStorage } from '../../src/platform/paper-storage';
import release from '../../src/core/paper-engine-release.json';

const DOC_HASH = 'a'.repeat(64);
const OTHER_DOC = 'd'.repeat(64);
const WORKBENCH = '/profile/zotero-neo/paper-workbench';
const DOC = `${WORKBENCH}/${DOC_HASH}`;
const INDEX = `index.${DOC_HASH}.json`;
const OVERRIDES = `overrides.${DOC_HASH}.json`;
const CACHE = `vlm-cache.${DOC_HASH}.json`;
const ANALYSIS = `analysis.${DOC_HASH}.${'b'.repeat(64)}.json`;
const SECOND_ANALYSIS = `analysis.${DOC_HASH}.${'c'.repeat(64)}.json`;
const EXPORT = `regression.${DOC_HASH.slice(0, 12)}.p1.json`;
const PREF = 'extensions.zotero-neo.paper-workbench';
const MASK = '••••••••';
const KEY = 'sk-test-do-not-expose-123';
const BASE = 'http://127.0.0.1:9460/v1';
const ENDPOINT = `${BASE}/chat/completions`;
const SETTINGS = {
  provider: 'openai',
  baseUrl: BASE,
  model: 'workbench-model',
  apiKey: KEY,
  inputRate: null,
  outputRate: 1.5,
};
const INDEX_VALUE = {
  version: 1,
  docHash: DOC_HASH,
  pages: [{ pageIndex: 0, box: [0, 0, 100, 100], rotation: 0 }],
  items: [],
};
const OVERRIDE_VALUE = {
  version: 1,
  docHash: DOC_HASH,
  entries: [{ id: 'figure-1', history: [null] }],
};
const ANALYSIS_VALUE = {
  version: 2,
  text: 'Local cached analysis',
  usage: { input: 7, output: 4 },
};
const FIXTURE_VALUE = {
  id: 'paper-1',
  sha256: DOC_HASH,
  language: 'und',
  completePages: [0],
  tags: [],
  page_count: 1,
  checks: [],
  unpaired: [],
};
const PNG = 'iVBORw0KGgo=';
const OPENAI_BODY = {
  model: SETTINGS.model,
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 1600,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Read this figure.' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}`, detail: 'high' } },
      ],
    },
  ],
};
const BODY = JSON.stringify(OPENAI_BODY);

function gecko() {
  const encoder = new TextEncoder();
  type Entry =
    | { directory: true; symlink?: boolean }
    | { directory: false; data: string; symlink?: boolean };
  const files = new Map<string, Entry>([
    ['/profile', { directory: true }],
    ['/export', { directory: true }],
  ]);
  const prefs = new Map<string, string>();
  const fetch = vi.fn<typeof globalThis.fetch>();
  class LocalFile {
    constructor(public path: string) {}
    initWithPath(path: string) {
      if (!path.startsWith('/')) throw new Error('Path is not absolute');
      this.path = path;
    }
    clone() {
      return new LocalFile(this.path);
    }
    append(name: string) {
      if (!name || name.includes('/') || name.includes('\\')) throw new Error('Not a basename');
      this.path += `/${name}`;
    }
    get parent() {
      return new LocalFile(this.path.slice(0, this.path.lastIndexOf('/')));
    }
    get leafName() {
      return this.path.slice(this.path.lastIndexOf('/') + 1);
    }
    get fileSize() {
      const entry = files.get(this.path);
      return entry && !entry.directory ? encoder.encode(entry.data).byteLength : 0;
    }
    exists() {
      return files.has(this.path);
    }
    isDirectory() {
      return files.get(this.path)?.directory === true;
    }
    isFile() {
      return files.get(this.path)?.directory === false;
    }
    isSpecial() {
      return false;
    }
    isSymlink() {
      return files.get(this.path)?.symlink === true;
    }
    create() {
      if (this.exists() || !this.parent.isDirectory()) throw new Error('Cannot create directory');
      files.set(this.path, { directory: true });
    }
  }
  const pickerType = { returnOK: 0, returnCancel: 1, returnReplace: 2, modeSave: 1 };
  const pick = {
    file: new LocalFile('/export/chosen.json'),
    result: pickerType.returnCancel,
    init() {},
    appendFilter() {},
    open(callback: (result: number) => void) {
      callback(this.result);
    },
  };
  class LoginInfo {
    origin = '';
    httpRealm = '';
    username = '';
    password = '';
    init(origin: string, formAction: null, realm: string, scope: string, key: string) {
      if (formAction !== null) throw new Error('Expected a realm login');
      this.origin = origin;
      this.httpRealm = realm;
      this.username = scope;
      this.password = key;
    }
  }
  let credential: LoginInfo | undefined;
  const modifyLoginAsync = vi.fn(async (previous: LoginInfo, next: LoginInfo) => {
    if (credential !== previous) throw new Error('No login to change');
    credential = next;
  });
  vi.stubGlobal('Components', {
    interfaces: { nsIFile: {}, nsIFilePicker: pickerType, nsILoginInfo: {} },
    classes: {
      '@mozilla.org/file/local;1': { createInstance: () => new LocalFile('') },
      '@mozilla.org/filepicker;1': { createInstance: () => pick },
      '@mozilla.org/login-manager/loginInfo;1': { createInstance: () => new LoginInfo() },
    },
  });
  const promptPassword = vi.fn(
    (_win: Window, _title: string, _text: string, out: { value: string }) => {
      out.value = KEY;
      return true;
    },
  );
  vi.stubGlobal('Services', {
    prompt: { promptPassword },
    dirsvc: { get: () => new LocalFile('/profile') },
    prefs: {
      getStringPref: (name: string, fallback: string) => prefs.get(name) ?? fallback,
      setStringPref: (name: string, value: string) => prefs.set(name, value),
      clearUserPref: (name: string) => prefs.delete(name),
    },
    logins: {
      searchLoginsAsync: async ({ origin, httpRealm }: Pick<LoginInfo, 'origin' | 'httpRealm'>) =>
        credential?.origin === origin && credential.httpRealm === httpRealm ? [credential] : [],
      addLoginAsync: async (value: LoginInfo) => {
        credential = value;
      },
      modifyLoginAsync,
      removeLoginAsync: async (value: LoginInfo) => {
        if (value !== credential) throw new Error('No login to delete');
        credential = undefined;
      },
    },
  });
  let stage = 0;
  const move = vi.fn(
    async (from: string, to: string, { noOverwrite }: { noOverwrite: boolean }) => {
      const entry = files.get(from);
      if (!entry || (noOverwrite && files.has(to))) throw new Error('Cannot replace file');
      files.set(to, entry);
      files.delete(from);
    },
  );
  vi.stubGlobal('IOUtils', {
    async read(path: string, { maxBytes }: { maxBytes: number }) {
      const entry = files.get(path);
      if (!entry || entry.directory) throw new Error('No file');
      return encoder.encode(entry.data).subarray(0, maxBytes);
    },
    async write(path: string, bytes: Uint8Array) {
      files.set(path, { directory: false, data: new TextDecoder().decode(bytes) });
    },
    async createUniqueFile(parent: string, prefix: string) {
      const path = `${parent}/${prefix}-${++stage}`;
      if (!files.get(parent)?.directory) throw new Error('No destination directory');
      files.set(path, { directory: false, data: '' });
      return path;
    },
    move,
    async remove(path: string) {
      files.delete(path);
    },
  });
  const owner = {
    fetch,
    TextDecoder,
    TextEncoder,
    URL,
    DOMException,
    browsingContext: {},
  } as unknown as Window;
  return {
    owner,
    files,
    prefs,
    pick,
    pickerType,
    fetch,
    promptPassword,
    move,
    modifyLoginAsync,
    login: () => credential,
  };
}

function sse(text: string, ending = '\n'): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}${ending}${ending}`;
}

function response(url: string, chunks: Uint8Array[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const value = new Response(body, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
  Object.defineProperty(value, 'url', { value: url });
  return value;
}

afterEach(() => vi.unstubAllGlobals());

describe('Paper Workbench profile storage', () => {
  it('isolates document keys and preserves both concurrent analysis entries across instances', async () => {
    const host = gecko();
    const first = createPaperStorage(host.owner, DOC_HASH);
    const second = createPaperStorage(host.owner, DOC_HASH);
    await expect(first.read(INDEX)).resolves.toBeNull();
    await Promise.all([
      first.write(INDEX, INDEX_VALUE),
      second.write(OVERRIDES, OVERRIDE_VALUE),
      first.write(ANALYSIS, ANALYSIS_VALUE),
      second.write(SECOND_ANALYSIS, { ...ANALYSIS_VALUE, text: 'Second page' }),
    ]);
    expect([...host.files.keys()].filter((path) => path.endsWith('.json')).sort()).toEqual(
      [`${DOC}/${INDEX}`, `${DOC}/${OVERRIDES}`, `${DOC}/${CACHE}`].sort(),
    );
    const reopened = createPaperStorage(host.owner, DOC_HASH);
    await expect(reopened.read(INDEX)).resolves.toEqual(INDEX_VALUE);
    await expect(reopened.read(OVERRIDES)).resolves.toEqual(OVERRIDE_VALUE);
    await expect(reopened.read(ANALYSIS)).resolves.toEqual(ANALYSIS_VALUE);
    await expect(reopened.read(SECOND_ANALYSIS)).resolves.toMatchObject({ text: 'Second page' });
    await expect(createPaperStorage(host.owner, OTHER_DOC).read(ANALYSIS)).rejects.toThrow(
      'storage key',
    );
  });

  it('skips only a valid, current engine result and distinguishes bad data from denied I/O', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    expect(await storage.hasCurrentIndex()).toBe(false);
    await storage.write(INDEX, INDEX_VALUE);
    expect(await storage.hasCurrentIndex()).toBe(false);
    const raw = {
      schemaVersion: '1.0',
      engineVersion: release.engineVersion,
      docHash: DOC_HASH,
      pages: [{ page: 1, width: 180, height: 200, rotation: 0 }],
      items: [],
    };
    const seed = (data: string) => host.files.set(`${DOC}/${INDEX}`, { directory: false, data });
    for (const engineVersion of ['v4.1', 'v4.2', '4.2.0']) {
      const previous = { ...raw, engineVersion };
      seed(JSON.stringify(previous));
      await expect(storage.read(INDEX)).resolves.toEqual(previous);
      expect(await storage.hasCurrentIndex()).toBe(false);
    }
    for (const data of [
      '{',
      JSON.stringify({ ...raw, docHash: OTHER_DOC }),
      JSON.stringify({ ...raw, pages: [] }),
    ]) {
      seed(data);
      expect(await storage.hasCurrentIndex()).toBe(false);
    }
    const quick = { ...raw, engineVersion: 'quick-1', mode: 'quick' };
    await storage.write(INDEX, quick);
    await expect(storage.read(INDEX)).resolves.toEqual(quick);
    expect(await storage.hasCurrentIndex('quick')).toBe(true);
    expect(await storage.hasCurrentIndex('precise')).toBe(false);
    await storage.write(INDEX, raw);
    expect(await storage.hasCurrentIndex()).toBe(true);
    expect(await storage.hasCurrentIndex('quick')).toBe(true);
    vi.spyOn(IOUtils, 'read').mockRejectedValueOnce(new Error('permission denied'));
    await expect(storage.hasCurrentIndex()).rejects.toThrow('permission denied');
  });

  it('cancels or upgrades an older engine cache without replacing override history', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    const box = [10, 30, 40, 80];
    const item = {
      id: 'fig-1',
      page: 1,
      kind: 'figure',
      label: null,
      subjectBox: box,
      captionBox: null,
      captionText: '',
      footnoteBoxes: [],
      footnoteText: '',
      subpanels: [{ label: '(a)', box, captionText: 'A' }],
      confidence: 0.9,
      flags: [],
      mentions: [{ page: 1, matchBox: box, matchText: '图 1', contextSentence: '见图 1。' }],
    };
    const equation = { ...item, id: 'eq-1', kind: 'equation', label: '式 (1)', mentions: [] };
    const raw = {
      schemaVersion: '1.0',
      engineVersion: release.engineVersion,
      docHash: DOC_HASH,
      pages: [{ page: 1, width: 200, height: 300, rotation: 90 }],
      items: [item, equation],
    };
    const previous = { ...raw, engineVersion: 'v4.2' };
    host.files.set(`${DOC}/${INDEX}`, { directory: false, data: JSON.stringify(previous) });
    await storage.write(OVERRIDES, OVERRIDE_VALUE);
    for (const wrong of [
      { engineVersion: 'v4.2' },
      { docHash: OTHER_DOC },
      { pages: [] },
      { items: [item, item] },
      { items: [{ ...item, page: 0 }] },
      { items: [{ ...item, mentions: [{ ...item.mentions[0], page: 2 }] }] },
      { items: [{ ...equation, mentions: undefined }] },
    ])
      await expect(storage.write(INDEX, { ...raw, ...wrong })).rejects.toThrow('document file');
    const controller = new AbortController();
    const write = IOUtils.write;
    vi.spyOn(IOUtils, 'write').mockImplementationOnce(async (...args) => {
      const saved = await write(...args);
      controller.abort();
      return saved;
    });
    await expect(
      storage.write(INDEX, { ...raw, items: [] }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(controller.signal.aborted).toBe(true);
    expect([...host.files.keys()].some((path) => path.includes('neo-paper-stage'))).toBe(false);
    await expect(storage.read(INDEX)).resolves.toEqual(previous);
    await expect(storage.read(OVERRIDES)).resolves.toEqual(OVERRIDE_VALUE);
    await storage.write(INDEX, raw);
    await expect(storage.read(INDEX)).resolves.toEqual(raw);
    await expect(storage.read(OVERRIDES)).resolves.toEqual(OVERRIDE_VALUE);
  });

  it('rejects traversal, unexpected shapes and symlinked storage before touching data', async () => {
    const host = gecko();
    expect(() => createPaperStorage(host.owner, `${DOC_HASH}\n`)).toThrow('document hash');
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await expect(storage.write(`../${INDEX}`, INDEX_VALUE)).rejects.toThrow('storage key');
    await expect(storage.write(INDEX, { ...INDEX_VALUE, docHash: OTHER_DOC })).rejects.toThrow(
      'document file',
    );
    await expect(
      storage.write(OVERRIDES, { ...OVERRIDE_VALUE, entries: [{ id: 'x', history: [] }] }),
    ).rejects.toThrow('document file');
    await expect(
      storage.write(ANALYSIS, { ...ANALYSIS_VALUE, extra: 'untrusted' }),
    ).rejects.toThrow('analysis');
    host.files.set('/profile/zotero-neo', { directory: true, symlink: true });
    await expect(storage.read(INDEX)).rejects.toThrow('Unsafe');
    await expect(storage.write(INDEX, INDEX_VALUE)).rejects.toThrow('Unsafe');
    expect(host.files.has(`${DOC}/${INDEX}`)).toBe(false);
  });

  it('leaves the old override intact on replacement failure and allows later saves', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await storage.write(OVERRIDES, OVERRIDE_VALUE);
    const reset = { ...OVERRIDE_VALUE, entries: [] };
    host.move.mockRejectedValueOnce(new Error('Access denied'));
    await expect(storage.write(OVERRIDES, reset)).rejects.toThrow('Access denied');
    await expect(storage.read(OVERRIDES)).resolves.toEqual(OVERRIDE_VALUE);
    expect([...host.files.keys()].some((path) => path.includes('neo-paper-stage'))).toBe(false);
    await storage.write(OVERRIDES, reset);
    await expect(storage.read(OVERRIDES)).resolves.toEqual(reset);
  });

  it('exports only a matching fixture to the picked or configured destination', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await expect(storage.exportFixture(EXPORT, FIXTURE_VALUE)).resolves.toBe(false);
    expect(host.files.has('/export/chosen.json')).toBe(false);
    host.pick.result = host.pickerType.returnOK;
    await expect(storage.exportFixture(EXPORT, FIXTURE_VALUE)).resolves.toBe(true);
    expect(host.files.get('/export/chosen.json')).toMatchObject({
      data: `${JSON.stringify(FIXTURE_VALUE, null, 2)}\n`,
    });
    host.prefs.set(`${PREF}.exportDirectory`, '/export');
    await expect(storage.exportFixture(EXPORT, FIXTURE_VALUE)).resolves.toBe(true);
    expect(host.files.get(`/export/${EXPORT}`)).toEqual(host.files.get('/export/chosen.json'));
    await expect(storage.exportFixture(`../${EXPORT}`, FIXTURE_VALUE)).rejects.toThrow('filename');
    await expect(
      storage.exportFixture(EXPORT, { ...FIXTURE_VALUE, sha256: OTHER_DOC }),
    ).rejects.toThrow('fixture');
    await expect(storage.writePreference('exportDirectory', '/untrusted')).rejects.toThrow(
      'preference',
    );
    await expect(storage.writePreference('citation-mode', 'invalid')).rejects.toThrow('preference');
    await storage.writePreference('citation-mode', 'jump');
    await expect(
      createPaperStorage(host.owner, OTHER_DOC).readPreference('citation-mode'),
    ).resolves.toBe('jump');
  });
});

describe('Paper Workbench credentials and streaming', () => {
  it('keeps the key in the native prompt and leaves credentials untouched when cancelled', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    const config = { ...SETTINGS, apiKey: null };
    await storage.writePreference('byok.v1', config);
    expect(host.promptPassword.mock.calls[0][2]).toContain(`${BASE}/chat/completions`);
    expect(host.login()?.password).toBe(KEY);
    host.promptPassword.mockReturnValueOnce(false);
    await expect(storage.writePreference('byok.v1', { ...config, model: 'other' })).rejects.toThrow(
      'cancelled',
    );
    expect(await storage.readPreference('byok.v1')).toEqual({ ...SETTINGS, apiKey: MASK });
    expect(host.login()?.password).toBe(KEY);
    expect(host.fetch).not.toHaveBeenCalled();
  });

  it('keeps the key in the realm login, preserves the mask only at the same endpoint, and removes it on clear', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await storage.writePreference('byok.v1', SETTINGS);
    expect(host.login()).toMatchObject({ password: KEY });
    expect(host.prefs.get(`${PREF}.byok.v1`)).not.toContain(KEY);
    expect(host.prefs.get(`${PREF}.byok.v1`)).not.toContain('apiKey');
    await expect(storage.readPreference('byok.v1')).resolves.toEqual({ ...SETTINGS, apiKey: MASK });
    await storage.writePreference('byok.v1', { ...SETTINGS, baseUrl: `${BASE}/`, apiKey: MASK });
    await expect(
      storage.writePreference('byok.v1', {
        ...SETTINGS,
        baseUrl: 'https://different.example/v1',
        apiKey: MASK,
      }),
    ).rejects.toThrow('new provider or endpoint');
    await expect(
      storage.writePreference('byok.v1', {
        ...SETTINGS,
        baseUrl: 'http://different.example/v1',
      }),
    ).rejects.toThrow('HTTPS');
    host.modifyLoginAsync.mockRejectedValueOnce(new Error(KEY));
    await expect(
      storage.writePreference('byok.v1', { ...SETTINGS, model: 'replacement' }),
    ).rejects.toThrow('Could not save');
    await expect(storage.readPreference('byok.v1')).resolves.toMatchObject({
      apiKey: MASK,
      model: SETTINGS.model,
    });
    await expect(
      storage.write(ANALYSIS, { ...ANALYSIS_VALUE, text: `Echo of ${KEY}` }),
    ).rejects.toThrow('cannot contain');
    await storage.writePreference('byok.v1', { ...SETTINGS, apiKey: '' });
    await expect(storage.readPreference('byok.v1')).resolves.toMatchObject({ apiKey: '' });
    expect(host.login()).toBeUndefined();
  });

  it('accepts only the saved canonical destination and relays decoded UTF-8 events with no browser credentials or redirects', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await storage.writePreference('byok.v1', SETTINGS);
    const controller = new AbortController();
    const received = vi.fn<(text: string) => void>();
    for (const url of [
      'https://different.example/v1/chat/completions',
      `${ENDPOINT}?other=1`,
      `${BASE}/other`,
    ]) {
      await expect(storage.request(url, BODY, controller.signal, received)).rejects.toThrow(
        'endpoint',
      );
    }
    await expect(
      storage.request(
        ENDPOINT,
        JSON.stringify({ ...OPENAI_BODY, model: 'different' }),
        controller.signal,
        received,
      ),
    ).rejects.toThrow('Invalid');
    expect(host.fetch).not.toHaveBeenCalled();
    const bytes = new TextEncoder().encode(`${sse('Text with 中文', '\r\n')}data: [DONE]\r\n\r\n`);
    const split = bytes.indexOf(0xe4) + 1;
    host.fetch.mockResolvedValue(
      response(ENDPOINT, [
        bytes.subarray(0, split),
        bytes.subarray(split, bytes.length - 1),
        bytes.subarray(bytes.length - 1),
      ]),
    );
    await storage.request(ENDPOINT, BODY, controller.signal, received);
    expect(host.fetch).toHaveBeenCalledWith(
      ENDPOINT,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${KEY}` }),
        signal: controller.signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      }),
    );
    expect(received.mock.calls.flat().join('')).toBe(`${sse('Text with 中文')}data: [DONE]\n\n`);
  });

  it.each(['wire-chunks', 'unicode-escaped', 'model-deltas'])(
    'rejects an echoed key before it can be reconstructed from %s',
    async (mode) => {
      const host = gecko();
      const storage = createPaperStorage(host.owner, DOC_HASH);
      await storage.writePreference('byok.v1', SETTINGS);
      const start = KEY.slice(0, 10);
      const wire =
        mode === 'model-deltas'
          ? sse(start) + sse(KEY.slice(10))
          : mode === 'unicode-escaped'
            ? sse(KEY).replace(KEY, `\\u0073${KEY.slice(1)}`)
            : sse(KEY);
      const split = mode === 'wire-chunks' ? wire.indexOf(KEY) + 10 : wire.length;
      const encoder = new TextEncoder();
      host.fetch.mockResolvedValue(
        response(ENDPOINT, [
          encoder.encode(wire.slice(0, split)),
          encoder.encode(wire.slice(split)),
        ]),
      );
      const received = vi.fn<(text: string) => void>();
      await expect(
        storage.request(ENDPOINT, BODY, new AbortController().signal, received),
      ).rejects.toThrow('unsafe');
      if (mode === 'model-deltas') expect(received.mock.calls.flat()).toEqual([sse(start)]);
      else expect(received).not.toHaveBeenCalled();
    },
  );

  it('does not forward a redirected response, an HTTP error body, or a fetch exception', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    await storage.writePreference('byok.v1', SETTINGS);
    const received = vi.fn<(text: string) => void>();
    const signal = new AbortController().signal;
    const redirected = response('https://different.example/relay', [
      new TextEncoder().encode(sse(KEY)),
    ]);
    Object.defineProperty(redirected, 'redirected', { value: true });
    host.fetch.mockResolvedValueOnce(redirected);
    await expect(storage.request(ENDPOINT, BODY, signal, received)).rejects.toThrow(
      'direct event stream',
    );
    host.fetch.mockResolvedValueOnce(new Response(KEY, { status: 401 }));
    await expect(storage.request(ENDPOINT, BODY, signal, received)).rejects.toThrow('HTTP 401');
    host.fetch.mockRejectedValueOnce(new Error(KEY));
    await expect(storage.request(ENDPOINT, BODY, signal, received)).rejects.toThrow(
      'Could not reach',
    );
    expect(received).not.toHaveBeenCalled();
  });

  it('uses only Gemini’s non-URL key header and aborts without exposing the cancellation reason', async () => {
    const host = gecko();
    const storage = createPaperStorage(host.owner, DOC_HASH);
    const baseUrl = 'https://gemini.example/v1beta';
    const model = 'gemini-model';
    await storage.writePreference('byok.v1', { ...SETTINGS, provider: 'gemini', baseUrl, model });
    const url = `${baseUrl}/models/${model}:streamGenerateContent?alt=sse`;
    const body = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Read this figure' },
            { inlineData: { mimeType: 'image/png', data: PNG } },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 1600 },
    });
    host.fetch.mockImplementation(async (_url, init) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"candidates":[{"content":{"parts":[{"text":"Safe"}]}}]}\n\n',
            ),
          );
          signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      const value = new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      Object.defineProperty(value, 'url', { value: url });
      return value;
    });
    const controller = new AbortController();
    const received = vi.fn(() => controller.abort(new Error(KEY)));
    await expect(storage.request(url, body, controller.signal, received)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Provider request aborted.',
    });
    expect(host.fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'x-goog-api-key': KEY,
        },
      }),
    );
    expect(received).toHaveBeenCalledTimes(1);
  });
});

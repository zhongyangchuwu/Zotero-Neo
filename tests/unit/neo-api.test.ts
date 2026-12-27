import { afterEach, expect, it, vi } from 'vitest';
import { createAddon, type ZoteroNeoController, type ZoteroNeoPublicApi } from '../../src/addon';
import type { FiguresIndexApi, NeoApiNamespace } from '../../src/core/neo-api';
import { NEO_HOST_CHANGED } from '../../src/core/ecosystem-capabilities';
import release from '../../src/core/paper-engine-release.json';
import { withPaperBatch } from '../../src/platform/paper-engine';
import { paperProfileFiles } from '../../src/platform/paper-profile-files';
import { VisualLibrary } from '../../src/platform/visual-library';

vi.mock('../../src/platform/native-ui', () => ({
  registerNativeUIResources: () => () => {},
  mountNativeReactView: vi.fn(),
}));
vi.mock('../../src/platform/paper-engine', () => ({
  withPaperBatch: vi.fn(),
  indexPaper: vi.fn(),
  withPaperIndexingStopped: vi.fn(),
}));
vi.mock('../../src/platform/paper-model', () => ({ paperModelInstalled: async () => true }));
vi.mock('../../src/platform/paper-profile-files', () => ({
  paperProfileFiles: vi.fn(),
  indexedPaperHashes: vi.fn(),
  InvalidPaperJSON: class extends Error {},
}));

const CURRENT = release.engineVersion;
const PREVIOUS = '4.2.0';
const ARTICLE = 'ARTICLE1';
const FIRST = 'ATTACH01';
const SECOND = 'ATTACH02';
const BAD = 'ATTACH03';
const TRASH = 'ATTACH04';
const UNKNOWN = 'UNKNOWN1';
const hash = (id: number) => id.toString(16).padStart(64, '0');
const noIndex = {
  indexed: false,
  engineVersion: null,
  figureCount: 0,
  tableCount: 0,
  equationCount: 0,
};

function rawIndex(docHash: string, engineVersion: string, ...kinds: string[]) {
  return {
    schemaVersion: '1.0',
    docHash,
    engineVersion,
    pages: [{ page: 1, width: 100, height: 100, rotation: 0 }],
    items: kinds.map((kind, i) => ({
      id: `${kind}-${i + 1}`,
      kind,
      page: 1,
      label: String(i + 1),
      subjectBox: [10, 10, 30, 30],
      captionBox: null,
      captionText: '',
      footnoteBoxes: [],
      footnoteText: '',
      subpanels: [],
      mentions: [],
      confidence: 1,
      flags: [],
    })),
  };
}

function libraryWindow(...libraries: number[]) {
  return Object.assign(new EventTarget(), {
    closed: false,
    ZoteroPane: { getSelectedLibraryIDs: () => libraries },
  }) as unknown as Window;
}

interface Item {
  id: number;
  key: string;
  libraryID: number;
  deleted: boolean;
  parentItemID?: number;
  parentItem?: Item;
  isRegularItem(): boolean;
  isPDFAttachment(): boolean;
  getAttachments(): number[];
  getDisplayTitle(): string;
  getFilePathAsync(): Promise<string>;
}

function item(id: number, key: string, libraryID: number, attachmentIDs?: number[]): Item {
  return {
    id,
    key,
    libraryID,
    deleted: false,
    isRegularItem: () => !!attachmentIDs,
    isPDFAttachment: () => !attachmentIDs,
    getAttachments: () => attachmentIDs ?? [],
    getDisplayTitle: () => '论文',
    getFilePathAsync: async () => `/论文/${id}.pdf`,
  };
}

const controllers = new Set<ZoteroNeoController>();
afterEach(() => {
  try {
    for (const controller of controllers) controller.shutdown();
  } finally {
    controllers.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

async function setup(gate?: Promise<void>) {
  const main = libraryWindow(1);
  const other = libraryWindow(2);
  const article = item(1, ARTICLE, 1, [2, 3, 4, 5, 2]);
  const papers = [item(2, FIRST, 1), item(3, SECOND, 1), item(4, BAD, 1), item(5, TRASH, 1)];
  for (const paper of papers) {
    paper.parentItemID = article.id;
    paper.parentItem = article;
  }
  papers[3].deleted = true;
  const sharedKey = item(8, FIRST, 2);
  const empty = item(6, 'ARTICLE2', 1, []);
  const items = new Map([article, ...papers, sharedKey, empty].map((item) => [item.id, item]));
  const digests = new Map([...items.values()].map(({ id }) => [`/论文/${id}.pdf`, hash(id)]));
  const files = new Map<string, unknown>();
  const indexFile = (docHash: string) => `${docHash}/index.${docHash}.json`;
  const lookup = vi.fn(async (libraryID: number, key: string) => {
    for (const item of items.values()) {
      if (item.libraryID === libraryID && item.key === key) return item;
    }
    return false as const;
  });
  const host = Object.assign({} as { ZoteroNeo?: NeoApiNamespace; Neo?: ZoteroNeoPublicApi }, {
    getMainWindow: () => main,
    Reader: { registerEventListener() {}, unregisterEventListener() {} },
    Items: {
      getByLibraryAndKeyAsync: lookup,
      loadDataTypes: async () => {},
      getAsync: async (id: number | number[]) =>
        Array.isArray(id)
          ? id.flatMap((entry) => items.get(entry) ?? [])
          : (items.get(id) ?? false),
    },
  });
  const notify = vi.fn();
  const readPDF = vi.fn(async () => Uint8Array.of(1));
  const computeDigest = async (path: string) => {
    const digest = digests.get(path);
    if (!digest) throw new Error('The PDF is missing');
    return digest;
  };
  vi.stubGlobal('Zotero', host);
  vi.stubGlobal('Components', { utils: { waiveXrays: (value: object) => value } });
  vi.stubGlobal('Services', {
    uuid: { generateUUID: () => crypto.randomUUID() },
    prefs: {
      getIntPref: () => 100,
      getPrefType: () => 0,
      addObserver: vi.fn(),
      removeObserver: vi.fn(),
    },
    obs: { notifyObservers: notify },
  });
  vi.stubGlobal('IOUtils', {
    stat: async () => ({ type: 'regular', size: 1, lastModified: 1 }),
    computeHexDigest: computeDigest,
    read: readPDF,
  });
  vi.mocked(paperProfileFiles).mockImplementation((_owner, docHash) => ({
    path: docHash,
    read: async (filename) => files.get(`${docHash}/${filename}`),
    write: async (filename, value, signal) => {
      signal?.throwIfAborted();
      files.set(`${docHash}/${filename}`, value);
    },
    exportFixture: async () => false,
  }));
  const scanned: { owner: Window; docHash: string }[] = [];
  const scanning = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  let batches = 0;
  let running = 0;
  const engine = { peakConcurrency: 0 };
  vi.mocked(withPaperBatch).mockReset();
  vi.mocked(withPaperBatch).mockImplementation(async (owner, _signal, run) => {
    const first = batches++ === 0;
    running += 1;
    engine.peakConcurrency = Math.max(engine.peakConcurrency, running);
    try {
      await run(async (job) => {
        scanned.push({ owner, docHash: job.hash });
        scanning.resolve();
        if (first) await gate;
        await job.read();
        return {
          index: rawIndex(job.hash, CURRENT, 'figure'),
          pages: [{ pageIndex: 0, box: [0, 0, 100, 100], rotation: 0 }],
        };
      });
    } finally {
      running -= 1;
      if (first) drained.resolve();
    }
  });
  async function start() {
    const controller = await createAddon();
    controllers.add(controller);
    await controller.init({
      id: 'neo-test@zotero.org',
      rootURI: 'file:///Neo/',
      version: '1',
      mayClaimInitialLibraryFocus: false,
    });
    return controller;
  }
  const addon = await start();
  return {
    article,
    addon,
    start,
    host,
    notify,
    lookup,
    main,
    other,
    files,
    indexFile,
    digests,
    readPDF,
    scanned,
    scanning,
    drained,
    engine,
    api: host.ZoteroNeo!.api,
  };
}

it('summarizes distinct local PDFs in the active library using validated content hashes and versions', async () => {
  const { api, article, files, indexFile, digests, readPDF } = await setup();
  files.set(indexFile(hash(2)), rawIndex(hash(2), CURRENT, 'figure', 'equation'));
  files.set(indexFile(hash(3)), rawIndex(hash(3), PREVIOUS, 'figure', 'table'));
  files.set(indexFile(hash(4)), rawIndex(hash(3), CURRENT, 'equation'));
  files.set(indexFile(hash(5)), rawIndex(hash(5), CURRENT, 'equation'));
  files.set(indexFile(hash(8)), rawIndex(hash(8), CURRENT, 'table', 'table'));

  expect(api.version).toBe(1);
  expect(
    await api.getIndexSummary([ARTICLE, FIRST, SECOND, BAD, TRASH, UNKNOWN, FIRST, 'ARTICLE2']),
  ).toEqual({
    [ARTICLE]: {
      indexed: true,
      engineVersion: null,
      figureCount: 2,
      tableCount: 1,
      equationCount: 1,
    },
    [FIRST]: {
      ...noIndex,
      indexed: true,
      engineVersion: CURRENT,
      figureCount: 1,
      equationCount: 1,
    },
    [SECOND]: { ...noIndex, indexed: true, engineVersion: PREVIOUS, figureCount: 1, tableCount: 1 },
    [BAD]: noIndex,
    ARTICLE2: noIndex,
  });
  digests.set('/论文/2.pdf', hash(9));
  expect(await api.getIndexSummary([FIRST])).toEqual({ [FIRST]: noIndex });
  article.deleted = true;
  expect(await api.getIndexSummary([ARTICLE, FIRST, SECOND])).toEqual({});
  expect(readPDF).not.toHaveBeenCalled();
  expect(withPaperBatch).not.toHaveBeenCalled();
});

it('admits only eligible PDFs without confirmation, upgrades old indexes and keeps overrides on force', async () => {
  const releaseFirst = Promise.withResolvers<void>();
  const { api, files, indexFile, digests, main, other, scanned, scanning, engine } = await setup(
    releaseFirst.promise,
  );
  const overrideFile = `${hash(2)}/overrides.${hash(2)}.json`;
  const overrides = {
    version: 1,
    docHash: hash(2),
    entries: [{ id: 'figure-1', history: [null] }],
  };
  files.set(overrideFile, overrides);
  files.set(indexFile(hash(2)), rawIndex(hash(2), CURRENT, 'figure', 'table'));
  files.set(indexFile(hash(3)), rawIndex(hash(3), PREVIOUS));
  digests.delete('/论文/4.pdf');

  try {
    await expect(api.indexFigures([FIRST])).resolves.toEqual({ queued: 0, skipped: 1 });
    expect(withPaperBatch).not.toHaveBeenCalled();
    await expect(
      api.enqueueBatchIndex({ keys: [ARTICLE, SECOND, UNKNOWN, 'invalid'] }),
    ).resolves.toEqual({ queued: 1, skipped: 5 });
    await scanning.promise;
    await expect(api.enqueueBatchIndex({ keys: [SECOND], force: true })).resolves.toEqual({
      queued: 0,
      skipped: 1,
    });
    await expect(api.enqueueBatchIndex({ keys: [FIRST], force: true })).resolves.toEqual({
      queued: 1,
      skipped: 0,
    });
    await expect(api.enqueueBatchIndex({ keys: [FIRST], window: other })).resolves.toEqual({
      queued: 1,
      skipped: 0,
    });
    expect(scanned).toEqual([{ owner: main, docHash: hash(3) }]);
  } finally {
    releaseFirst.resolve();
  }
  await vi.waitFor(() =>
    expect(files.get(indexFile(hash(8)))).toMatchObject({ engineVersion: CURRENT }),
  );
  expect(scanned).toEqual([
    { owner: main, docHash: hash(3) },
    { owner: main, docHash: hash(2) },
    { owner: other, docHash: hash(8) },
  ]);
  expect(engine.peakConcurrency).toBe(1);
  expect(await api.getIndexSummary([FIRST, SECOND])).toEqual({
    [FIRST]: { ...noIndex, indexed: true, engineVersion: CURRENT, figureCount: 1 },
    [SECOND]: { ...noIndex, indexed: true, engineVersion: CURRENT, figureCount: 1 },
  });
  expect(files.get(overrideFile)).toEqual(overrides);
});

it('resolves equal keys in nonfocused libraries without falling back to the active library', async () => {
  const { host, lookup, api, scanned, drained } = await setup();
  const capability = host.ZoteroNeo!.host.getCapability('figures.index', 1)!;
  const figures = capability.api as FiguresIndexApi;
  const owner = libraryWindow(1, 2);
  const group = { libraryID: 2, key: FIRST };
  const personal = { libraryID: 1, key: FIRST };
  const items = [group, personal, group, { libraryID: 2, key: SECOND }];
  const compare = vi.spyOn(VisualLibrary.prototype, 'openComparison').mockResolvedValue(undefined);
  await figures.openComparison({ items, groupName: 'A', window: owner });
  expect(compare).toHaveBeenCalledWith(owner, [8, 2], 'A');
  expect(lookup.mock.calls).toEqual([
    [2, FIRST],
    [1, FIRST],
    [2, SECOND],
  ]);
  await expect(figures.enqueueBatchIndex({ items, window: owner })).resolves.toEqual({
    queued: 2,
    skipped: 2,
  });
  await drained.promise;
  expect(scanned.map(({ docHash }) => docHash)).toEqual([hash(8), hash(2)]);
  await api.openComparison({ items: [group] });
  expect(compare).toHaveBeenLastCalledWith(host.getMainWindow(), [8], undefined);
  await expect(figures.openComparison({ items: [{ libraryID: 0, key: FIRST }] })).rejects.toThrow(
    'Invalid Zotero item reference',
  );
  await expect(Reflect.apply(figures.openComparison, null, [{ keys: [FIRST] }])).rejects.toThrow(
    'either items or keys',
  );
  expect(compare).toHaveBeenCalledTimes(2);
});

it('publishes both shells once per generation and retires every capability before notifying', async () => {
  const { addon, host, notify, start } = await setup();
  const ecosystem = host.ZoteroNeo!.host;
  const figures = ecosystem.getCapability('figures.index', 1)!;
  expect(ecosystem.version).toBe(1);
  expect(figures.providerId).toBe('neo-test@zotero.org');
  expect(ecosystem.getCapability('figures.index', 2)).toBeUndefined();
  expect(host.Neo!.reader).toBe(ecosystem.reader);
  await addon.init({
    id: figures.providerId,
    rootURI: 'file:///Neo/',
    version: '1',
    mayClaimInitialLibraryFocus: false,
  });
  expect(host.ZoteroNeo!.host).toBe(ecosystem);
  expect(notify.mock.calls.filter(([, topic]) => topic === NEO_HOST_CHANGED)).toEqual([
    [Services.obs, NEO_HOST_CHANGED, 'ready'],
  ]);
  const observations: unknown[] = [];
  for (const id of ['reader.selection', 'figures.index', 'external.slot']) {
    ecosystem.onCapabilityChange(id, ({ kind, capability }) =>
      observations.push([
        kind,
        capability.id,
        !!ecosystem.getCapability(id, 1),
        !!host.ZoteroNeo,
        !!host.Neo,
      ]),
    );
  }
  ecosystem.registerCapability({
    id: 'external.slot',
    version: 1,
    providerId: 'external',
    instanceId: 'instance',
    api: {},
  });
  addon.shutdown();
  controllers.delete(addon);
  expect(observations).toEqual([
    ['ready', 'external.slot', true, true, true],
    ['retired', 'figures.index', false, false, false],
    ['retired', 'reader.selection', false, false, false],
    ['retired', 'external.slot', false, false, false],
  ]);
  expect(notify).toHaveBeenCalledWith(Services.obs, NEO_HOST_CHANGED, 'retired');
  expect(() =>
    ecosystem.reader.registerOverlayOwner({
      id: 'external.test',
      priority: 10,
      owns: () => true,
    }),
  ).toThrow('inactive');
  expect(() => ecosystem.onCapabilityChange('figures.index', () => {})).toThrow('inactive');
  await expect((figures.api as FiguresIndexApi).openComparison({ items: [] })).rejects.toThrow(
    'inactive',
  );
  await start();
  expect(host.ZoteroNeo!.host.getCapability('figures.index', 1)?.instanceId).not.toBe(
    figures.instanceId,
  );
});

it('opens comparison in the exact requested window, binds copied PDFs, and awaits the workbench', async () => {
  const { api, files, digests, indexFile, main, other } = await setup();
  const ready = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>();
  const compare = vi
    .spyOn(VisualLibrary.prototype, 'openComparison')
    .mockImplementationOnce(() => {
      opening.resolve();
      return ready.promise;
    })
    .mockResolvedValue(undefined);
  files.set(indexFile(hash(2)), rawIndex(hash(2), CURRENT, 'figure'));
  digests.set('/论文/8.pdf', hash(2));

  const shown = vi.fn();
  const result = api
    .openComparison({ keys: [FIRST, FIRST, UNKNOWN], groupName: '比较：结果 β', window: other })
    .then(shown);
  try {
    await opening.promise;
    expect(shown).not.toHaveBeenCalled();
    expect(compare).toHaveBeenCalledWith(other, [8], '比较：结果 β');
    expect(files.get(`${hash(2)}/sources.json`)).toEqual([
      { libraryID: 2, key: FIRST, size: 1, lastModified: 1 },
    ]);
  } finally {
    ready.resolve();
  }
  await result;
  await api.compareFigures([FIRST]);
  expect(compare).toHaveBeenLastCalledWith(main, [2], undefined);
  await api.openComparison({ keys: [UNKNOWN], window: other });
  await expect(api.openComparison({ keys: [FIRST], window: libraryWindow(1, 2) })).rejects.toThrow(
    'exactly one',
  );
  const closedWindow = Object.assign(libraryWindow(2), { closed: true });
  await expect(api.enqueueBatchIndex({ keys: [FIRST], window: closedWindow })).rejects.toThrow(
    'closed',
  );
  expect(compare).toHaveBeenCalledTimes(2);
});

it('unpublishes the namespace and rejects saved and in-flight calls even if legacy cleanup throws', async () => {
  const { addon, api, lookup, host, notify, start } = await setup();
  const deviceLookup = Promise.withResolvers<false>();
  lookup.mockImplementationOnce(() => deviceLookup.promise);
  const compare = vi.spyOn(VisualLibrary.prototype, 'openComparison').mockResolvedValue(undefined);
  const pending = api.compareFigures([FIRST]);
  const observerFailure = new Error('observer unavailable');
  notify.mockImplementationOnce(() => {
    throw observerFailure;
  });
  expect(host.Neo?.reader).toBeDefined();
  expect(() => addon.shutdown()).toThrow(observerFailure);
  controllers.delete(addon);
  expect(Object.hasOwn(host, 'ZoteroNeo')).toBe(false);
  deviceLookup.resolve(false);
  await expect(pending).rejects.toThrow('inactive');
  await expect(api.indexFigures([FIRST])).rejects.toThrow('inactive');
  await expect(api.getIndexSummary([])).rejects.toThrow('inactive');
  expect(compare).not.toHaveBeenCalled();

  await start();
  await expect(api.openComparison({ keys: [FIRST] })).rejects.toThrow('inactive');
  await expect(host.ZoteroNeo!.api.getIndexSummary([])).resolves.toEqual({});
});

it('does not publish in-progress or waiting background indexes after shutdown', async () => {
  const gate = Promise.withResolvers<void>();
  const { addon, api, files, indexFile, scanned, scanning, drained } = await setup(gate.promise);
  try {
    await expect(api.enqueueBatchIndex({ keys: [FIRST] })).resolves.toMatchObject({ queued: 1 });
    await scanning.promise;
    await expect(api.enqueueBatchIndex({ keys: [SECOND] })).resolves.toMatchObject({ queued: 1 });
    addon.shutdown();
    controllers.delete(addon);
  } finally {
    gate.resolve();
  }
  await drained.promise;
  // Observe the queue after the engine's completion microtasks have drained.
  const idle = Promise.withResolvers<void>();
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    channel.port2.close();
    idle.resolve();
  };
  channel.port2.postMessage(null);
  await idle.promise;
  expect(scanned.map((entry) => entry.docHash)).toEqual([hash(2)]);
  expect(files.has(indexFile(hash(2)))).toBe(false);
  expect(files.has(indexFile(hash(3)))).toBe(false);
});

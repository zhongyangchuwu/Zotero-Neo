// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { LibraryHost, LibraryWindow } from '../../src/core/visual-library';
import type { IndexedPaper } from '../../src/core/visual-target';
import { loadCatalog, watchVisualIndex } from '../../src/platform/visual-catalog';
import { VisualLibrary } from '../../src/platform/visual-library';

type GalleryJumpPort = NonNullable<ConstructorParameters<typeof VisualLibrary>[1]>;

vi.mock('../../src/platform/paper-profile-files', () => ({
  paperProfileFiles: () => ({ read: async () => undefined }),
}));
vi.mock('../../src/platform/visual-catalog', () => ({
  loadCatalog: vi.fn(),
  watchVisualIndex: vi.fn(() => () => {}),
}));

const CONTENT = 'chrome://zotero-neo-ui/content/visual-library.html';

interface TestCatalog {
  papers: Map<string, IndexedPaper>;
  unavailable: number;
}

function catalog(...attachmentIDs: number[]): TestCatalog {
  const papers = new Map<string, IndexedPaper>();
  for (const attachmentID of attachmentIDs) {
    const id = `paper-${attachmentID}`;
    papers.set(id, {
      attachmentID,
      paper: {
        id,
        hash: id,
        title: id,
        author: '',
        year: '',
        venue: '',
        collections: [],
        tags: [],
        items: [],
      },
    });
  }
  return { papers, unavailable: 0 };
}

function nativeTabs(
  jumpPort?: GalleryJumpPort,
  onHistoryKey?: (window: Window, event: KeyboardEvent) => void,
) {
  const browserViews: { browser: HTMLElement; frame: EventTarget }[] = [];
  const containers = new Map<string, { container: HTMLElement; onClose(): void }>();
  const view = { update: vi.fn(), openComparison: vi.fn(), destroy: vi.fn() };
  let selectedID: string | null = null;
  const select = vi.fn((id: string) => {
    selectedID = id;
  });
  const mounted = Promise.withResolvers<LibraryHost>();
  const close = (id: string) => {
    const tab = containers.get(id);
    if (!tab) return;
    tab.onClose();
    tab.container.remove();
    containers.delete(id);
  };
  const owner = Object.assign(new EventTarget(), {
    document: Object.assign(new EventTarget(), {
      createXULElement() {
        const frame = Object.assign(new EventTarget(), { document: { documentURI: CONTENT } });
        const browser = Object.assign(document.createElement('div'), { contentWindow: frame });
        browserViews.push({ browser, frame });
        return browser;
      },
    }),
    Zotero_Tabs: {
      get selectedID() {
        return selectedID;
      },
      add({ onClose }: { onClose(): void }) {
        const container = document.createElement('main');
        const id = `comparison-${browserViews.length + 1}`;
        document.body.append(container);
        containers.set(id, { container, onClose });
        return { id, container };
      },
      select,
      close,
    },
    closed: false,
    focus: vi.fn(),
    AbortController: window.AbortController,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
  }) as unknown as Window;
  vi.stubGlobal('Components', { utils: { waiveXrays: (value: object) => value } });
  vi.stubGlobal('Services', {
    scriptloader: {
      loadSubScript(_url: string, frame: LibraryWindow) {
        frame.NeoVisualLibrary = (host) => {
          mounted.resolve(host);
          return view;
        };
      },
    },
  });
  vi.stubGlobal('Zotero', {
    Notifier: { registerObserver: vi.fn(), unregisterObserver: vi.fn() },
    Items: {
      getAsync: vi.fn(async () => ({
        libraryID: 9,
        getFilePathAsync: async () => '/papers/paper-20.pdf',
      })),
    },
    logError: vi.fn(),
  });
  const digest = vi.fn(async () => 'paper-20');
  vi.stubGlobal('IOUtils', { computeHexDigest: digest });
  const library = new VisualLibrary(() => 'Visual Library', jumpPort, onHistoryKey);
  return {
    browserViews,
    digest,
    host: mounted.promise,
    library,
    owner,
    select,
    view,
    destroy() {
      library.destroy();
      for (const id of containers.keys()) close(id);
      vi.unstubAllGlobals();
      vi.mocked(loadCatalog).mockReset();
      vi.mocked(watchVisualIndex).mockClear();
    },
  };
}

it('awaits cold startup and the latest catalog, matching only ordered requested attachments', async () => {
  const { library, owner, browserViews, view, select, destroy } = nativeTabs();
  const first = Promise.withResolvers<TestCatalog>();
  const current = Promise.withResolvers<TestCatalog>();
  const loading = Promise.withResolvers<void>();
  const refreshing = Promise.withResolvers<void>();
  vi.mocked(loadCatalog)
    .mockImplementationOnce(() => {
      loading.resolve();
      return first.promise;
    })
    .mockImplementationOnce(() => {
      refreshing.resolve();
      return current.promise;
    })
    .mockResolvedValue(catalog(10, 20, 30));
  try {
    const open = library.openComparison(owner, [20, 10, 20, 99], 'Clinical tables · 2026');
    expect(select).not.toHaveBeenCalled();
    browserViews[0]!.browser.dispatchEvent(new Event('load'));
    await loading.promise;
    vi.mocked(watchVisualIndex).mock.calls[0]![0]();
    first.resolve(catalog(20, 30));
    await refreshing.promise;
    expect(view.openComparison).not.toHaveBeenCalled();

    current.resolve(catalog(10, 20, 30));
    await open;
    expect(view.openComparison).toHaveBeenLastCalledWith(
      ['paper-20', 'paper-10'],
      'Clinical tables · 2026',
    );
    expect(select).toHaveBeenLastCalledWith('comparison-1');

    await library.openComparison(owner, [10]);
    expect(view.openComparison).toHaveBeenLastCalledWith(['paper-10'], undefined);
    expect(select).toHaveBeenLastCalledWith('comparison-1');
  } finally {
    first.resolve(catalog());
    current.resolve(catalog());
    destroy();
  }
});

it('rejects an open when its document is destroyed and can open a fresh native tab', async () => {
  const { library, owner, browserViews, view, select, destroy } = nativeTabs();
  const loading = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<TestCatalog>();
  vi.mocked(loadCatalog)
    .mockImplementationOnce(() => {
      loading.resolve();
      return retired.promise;
    })
    .mockResolvedValue(catalog(20));
  try {
    const open = library.openComparison(owner, [10]);
    browserViews[0]!.browser.dispatchEvent(new Event('load'));
    await loading.promise;
    browserViews[0]!.frame.dispatchEvent(new Event('pagehide'));
    await expect(open).rejects.toThrow('tab was closed');
    expect(select).not.toHaveBeenCalled();

    const replacement = library.openComparison(owner, [20]);
    browserViews[1]!.browser.dispatchEvent(new Event('load'));
    await replacement;
    retired.resolve(catalog(10));
    await retired.promise;
    expect(view.openComparison).toHaveBeenCalledTimes(1);
    expect(view.openComparison).toHaveBeenLastCalledWith(['paper-20'], undefined);
    expect(select).toHaveBeenLastCalledWith('comparison-2');
  } finally {
    retired.resolve(catalog());
    destroy();
  }
});

it('routes the real Gallery action through the bus with its owner, library, crop and lifetime', async () => {
  const navigate = vi.fn<GalleryJumpPort['navigate']>(async () => ({
    kind: 'completed',
    evidence: 'settled-change',
    recorded: true,
  }));
  const { library, owner, browserViews, host, digest, select, destroy } = nativeTabs({ navigate });
  const data = catalog(20);
  data.papers.get('paper-20')!.paper.items.push({
    id: 'fig-1',
    kind: 'figure',
    label: 'Figure 1',
    pageIndex: 3,
    subjectBox: [10, 20, 60, 90],
    captionBox: null,
    caption: '',
    footnoteBoxes: [],
    footnotes: [],
    mentions: [],
    subpanels: [],
    flags: [],
  });
  vi.mocked(loadCatalog).mockResolvedValue(data);
  try {
    const opened = library.openComparison(owner, [20]);
    browserViews[0]!.browser.dispatchEvent(new Event('load'));
    await opened;
    const gallery = await host;
    const ref = { paper: 'paper-20', item: 'fig-1' };
    await gallery.jump(ref);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(
      {
        sourceWindow: owner,
        source: 'neo.gallery',
        target: { libraryID: 9, itemID: 20, pageIndex: 3, rect: [10, 20, 60, 90] },
        signal: expect.any(AbortSignal),
      },
      'Figure 1',
    );
    const signal = navigate.mock.calls[0]![0].signal;

    digest.mockResolvedValueOnce('changed');
    await expect(gallery.jump(ref)).rejects.toThrow('attachment changed');
    select('other-tab');
    await expect(gallery.jump(ref)).rejects.toThrow('figure library is inactive');
    expect(navigate).toHaveBeenCalledTimes(1);
    library.close(owner);
    expect(signal?.aborted).toBe(true);
  } finally {
    destroy();
  }
});

it('forwards uncancelled history keys only while the owning Gallery tab is active', async () => {
  const historyKey = vi.fn();
  const { library, owner, browserViews, select, destroy } = nativeTabs(undefined, historyKey);
  vi.mocked(loadCatalog).mockResolvedValue(catalog(20));
  try {
    const opened = library.openComparison(owner, [20]);
    const { browser, frame } = browserViews[0]!;
    browser.dispatchEvent(new Event('load'));
    await opened;
    const event = new KeyboardEvent('keydown', { key: 'i', ctrlKey: true, cancelable: true });
    frame.dispatchEvent(event);
    expect(historyKey).toHaveBeenCalledExactlyOnceWith(owner, event);
    const consumed = new KeyboardEvent('keydown', { key: 'i', ctrlKey: true, cancelable: true });
    consumed.preventDefault();
    frame.dispatchEvent(consumed);
    select('other-tab');
    frame.dispatchEvent(event);
    expect(historyKey).toHaveBeenCalledTimes(1);
  } finally {
    destroy();
  }
});

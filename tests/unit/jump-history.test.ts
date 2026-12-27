import { afterEach, describe, expect, it, vi } from 'vitest';
import { libraryPane, nativeTabs } from '../fixtures/library-view';

import { CleanupScope } from '../../src/core/cleanup';
import type { MainWindow } from '../../src/core/contracts';
import type { ReaderJumpLocation } from '../../src/core/navigation';
import * as mainHost from '../../src/toolkit/main';
import { MainNavigationExecutor, type LibrarySelectionOptions } from '../../src/main/jump-history';
import { MainNavigation } from '../../src/main/navigation';
import { LibraryNavigation } from '../../src/modules/library/navigation';
import type { ShowInLibraryHost } from '../../src/operations/show-in-library';
import { NavigationHistoryState } from '../../src/navigation/history';
import type {
  NavigationCompletion,
  NavigationExecution,
  NavigationIntent,
  NavigationOutcome,
} from '../../src/core/navigation';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import type { MainWindowSession } from '../../src/main/session';
import type { MainViewOperations } from '../../src/main/jump-history';

interface HistoryHarness {
  readonly window: MainWindow;
  readonly session: MainWindowSession;
  readonly history: MainNavigationExecutor;
  readonly tabs: { selectedID: string };
}

type TestNavigate = (isCurrent: () => boolean) => boolean | void | Promise<boolean | void>;

function completionFor(navigate: TestNavigate, isCurrent: () => boolean): NavigationCompletion {
  const result = navigate(isCurrent);
  const finish = (value: boolean | void): NavigationOutcome =>
    value === false ? { kind: 'unavailable' } : { kind: 'completed', evidence: 'settled-change' };
  return result instanceof Promise ? result.then(finish) : finish(result);
}

function navigate(
  h: HistoryHarness,
  callback: TestNavigate,
  dispatch: 'inline' | 'serial-navigation',
  window = h.window,
  session = h.session,
): NavigationExecution {
  const intent: NavigationIntent = {
    kind: 'action',
    action: 'previousTab',
    surface: 'main',
  };
  return h.history.execute(window, session, intent, {
    dispatch,
    start: (attempt) => completionFor(callback, attempt.isCurrent),
  });
}

function jumpNow(h: HistoryHarness, callback: () => boolean | void): NavigationExecution {
  return navigate(h, () => callback(), 'inline');
}

function queuedJump(
  h: HistoryHarness,
  callback: TestNavigate,
  window = h.window,
  session = h.session,
) {
  const execution = navigate(h, callback, 'serial-navigation', window, session);
  const result = Promise.resolve(execution.result).then((outcome) => outcome.kind === 'completed');
  return { result, isCurrent: execution.isCurrent };
}

function traversal(
  h: HistoryHarness,
  direction: -1 | 1,
  count = 1,
  window = h.window,
  session = h.session,
): Promise<boolean> {
  const execution = h.history.traverse(
    window,
    session,
    direction < 0 ? 'navigateBack' : 'navigateForward',
    count,
  );
  return Promise.resolve(execution.result).then((outcome) => outcome.kind === 'completed');
}

function selectLibrary(
  h: HistoryHarness,
  itemID: number,
  host: ShowInLibraryHost | undefined,
  options?: LibrarySelectionOptions,
) {
  const intent: NavigationIntent = {
    kind: 'event',
    event: 'main-selection-panel.reveal',
    surface: 'main',
  };
  const execution = h.history.execute(
    h.window,
    h.session,
    intent,
    h.history.librarySelection(itemID, host, options),
  );
  const result = Promise.resolve(execution.result).then((outcome) => outcome.kind === 'completed');
  return { result, isCurrent: execution.isCurrent };
}

function selectCollection(h: HistoryHarness, collectionID: number): NavigationExecution {
  return h.history.execute(
    h.window,
    h.session,
    { kind: 'action', action: 'findCollections', surface: 'main' },
    h.history.collectionSelection(h.window, h.session, collectionID),
  );
}

function moveTreeCursor(h: HistoryHarness, direction: -1 | 1): NavigationExecution {
  const navigation = new MainNavigation({ debug: vi.fn() } as never, () => {});
  vi.spyOn(navigation, 'panel').mockReturnValue('collections');
  return h.history.execute(
    h.window,
    h.session,
    {
      kind: 'action',
      action: direction > 0 ? 'mainNavDown' : 'mainNavUp',
      surface: 'main',
      mainPanel: 'collections',
    },
    {
      dispatch: 'inline',
      admission: 'motion',
      start: () =>
        completionFor(
          () =>
            new LibraryNavigation({
              window: h.window,
              logger: { debug: vi.fn(), diagnostic: vi.fn() },
              panel: () => navigation.panel(h.window, h.session),
              focusPanel: (panel) => navigation.focusPanel(h.window, h.session, panel),
              status: (message) => navigation.status(h.session, message),
              isCurrent: () => true,
            }).navigate(direction, 1),
          () => true,
        ),
    },
  );
}

function activateScope(h: HistoryHarness): NavigationExecution {
  return h.history.execute(
    h.window,
    h.session,
    { kind: 'action', action: 'mainActivate', surface: 'main' },
    h.history.scopeActivation(h.window, h.session),
  );
}

function recordManagedJump(
  h: HistoryHarness,
  source: ReaderJumpLocation,
  destination: ReaderJumpLocation,
): NavigationExecution {
  return h.history.execute(
    h.window,
    h.session,
    {
      kind: 'event',
      event: 'reader-mark.jump',
      surface: 'reader',
      isCurrent: () => h.tabs.selectedID === destination.tabID,
    },
    {
      dispatch: 'inline',
      capture: () => source,
      start: () => ({ kind: 'completed', evidence: 'managed-final', destination }),
    },
  );
}

function observeNative(
  h: HistoryHarness,
  source: ReaderJumpLocation,
  destination: ReaderJumpLocation,
): void {
  h.history.port(h.window, h.session).observeNativeHard({
    source,
    destination,
    isCurrent: () => h.tabs.selectedID === destination.tabID,
  });
}

const originalZotero = Reflect.get(globalThis, 'Zotero');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
  vi.restoreAllMocks();
});

function item(id: number): Zotero.Item {
  return { id, libraryID: 1, isAttachment: () => false } as Zotero.Item;
}

function harness(isSessionCurrent: () => boolean = () => true) {
  const firstItem = item(10);
  const secondItem = item(20);
  const items = new Map([
    [firstItem.id, firstItem],
    [secondItem.id, secondItem],
  ]);
  vi.stubGlobal('Zotero', {
    Items: {
      get: (id: number) => items.get(id) ?? false,
      getAsync: async (id: number) => items.get(id) ?? false,
    },
    Reader: {
      getByTabID: (tabID: string) => (tabID.startsWith('reader-') ? { itemID: 10 } : null),
    },
  });

  const scopeRows = [{ id: 'C1' }, { id: 'C2' }, { id: 'C3' }, { id: 'L1' }, { id: 'S1' }];
  const selectedScopes = new Set([0, 1]);
  let scopeFocused = 1;
  let scopeGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const selectScope = vi.fn((index: number) => {
    selectedScopes.clear();
    selectedScopes.add(index);
    scopeFocused = index;
  });
  const toggleScope = vi.fn((index: number) => {
    if (selectedScopes.has(index)) selectedScopes.delete(index);
    else selectedScopes.add(index);
  });
  let renderedScopeIDs = ['C1', 'C2'];
  const onCollectionSelected = vi.fn(async () => {
    if (scopeGate) await scopeGate.promise;
    renderedScopeIDs = [...selectedScopes].map((index) => scopeRows[index]!.id);
  });

  const itemRows = [firstItem, secondItem].map((ref) => ({ isObjectRow: true, ref }));
  let itemFocused = 0;
  const selectItemCursor = vi.fn((index: number) => {
    itemFocused = index;
  });
  const moveItemCursor = vi.fn((index: number) => {
    itemFocused = index;
  });
  const quickSearch = { value: 'alpha', searchTextbox: { value: 'alpha', select: vi.fn() } };
  const tabs = nativeTabs({
    selectedID: 'zotero-pane',
    _tabs: [
      { id: 'zotero-pane', type: 'library' },
      { id: 'reader-A' },
      { id: 'reader-B' },
      { id: 'reader-C' },
      { id: 'reader-D' },
      { id: 'note-A' },
    ],
    getTabInfo(id?: string) {
      if (id === 'zotero-pane') return { id, type: 'library' };
      if (id?.startsWith('note-')) return { id, type: 'note' };
      if (id?.startsWith('reader-')) return { id, type: 'reader' };
      return undefined;
    },
    select(id: string) {
      if (this._tabs.some((tab) => tab.id === id)) this.selectedID = id;
    },
  });
  const document = {
    activeElement: null,
    getElementById: (id: string) => (id === 'zotero-tb-search' ? quickSearch : null),
    querySelector: () => null,
  };
  const noteEditorFocus = {} as unknown as Element;
  const setTimeout = vi.fn().mockReturnValue(1);
  const window = {
    document,
    setTimeout,
    clearTimeout: vi.fn(),
    Zotero_Tabs: tabs,
    ZoteroPane: libraryPane(
      {
        onCollectionSelected,
        collectionsView: {
          rowCount: scopeRows.length,
          tree: {
            _onSelection: (index: number) => {
              scopeFocused = index;
            },
          },
          selection: {
            get focused() {
              return scopeFocused;
            },
            get count() {
              return selectedScopes.size;
            },
            selected: selectedScopes,
            select: selectScope,
            toggleSelect: toggleScope,
            clearSelection: () => selectedScopes.clear(),
          },
          getRow: (index: number) => scopeRows[index],
          getRowIndexByID: (id: string) => {
            const index = scopeRows.findIndex((row) => row.id === id);
            return index < 0 ? false : index;
          },
        },
        itemsView: {
          get collectionTreeRows() {
            return renderedScopeIDs.map((id) => ({ id }));
          },
          rowCount: itemRows.length,
          waitForLoad: vi.fn(async () => {}),
          selection: {
            get focused() {
              return itemFocused;
            },
            select: selectItemCursor,
          },
          tree: { _onSelection: moveItemCursor },
          getRow: (index: number) => itemRows[index],
          getRowIndexByID: (id: number) => {
            const index = itemRows.findIndex((row) => row.ref.id === id);
            return index < 0 ? false : index;
          },
          ensureRowIsVisible: vi.fn(),
        },
        getSelectedItems: () => [],
      },
      document.getElementById,
      'zotero-pane',
    ),
  } as unknown as MainWindow;

  let quickText = 'alpha';
  let tags = ['one', 'two'];
  let advancedSearch = false;
  let canApplyQuickSearch = true;
  const viewActions = {
    state: vi.fn(() => ({
      quickSearchText: quickText,
      tags: [...tags],
      advancedSearch,
    })),
    applyQuickSearch: vi.fn(async (_window: MainWindow, text: string) => {
      if (!canApplyQuickSearch) return false;
      quickText = text;
      quickSearch.value = text;
      quickSearch.searchTextbox.value = text;
      return true;
    }),
    applyTagFilter: vi.fn(async (_window: MainWindow, next: readonly string[]) => {
      tags = [...next];
      return 1;
    }),
    closeAdvancedSearch: vi.fn(async () => {
      advancedSearch = false;
      return true;
    }),
  } satisfies MainViewOperations;

  let panel: 'collections' | 'items' = 'items';
  let localOverlay = false;
  let focusEpoch = 0;
  const logger = { debug: vi.fn(), diagnostic: vi.fn() };
  const navigation = new MainNavigation(logger, () => {});
  const status = vi.spyOn(navigation, 'status');
  vi.spyOn(navigation, 'panel').mockImplementation(() => panel);
  vi.spyOn(navigation, 'focusEpoch').mockImplementation(() => focusEpoch);
  vi.spyOn(navigation, 'focusPanel').mockImplementation((_window, _session, next) => {
    panel = next;
    focusEpoch += 1;
    return true;
  });
  vi.spyOn(navigation, 'afterTabSwitch').mockImplementation(() => {});
  const selection = new SelectionStore();
  selection.add({ libraryID: 1, itemID: 99 });
  const session = {
    window,
    cleanup: new CleanupScope(),
    statusView: { update: vi.fn() },
    activePanel: 'items',
    jumpHistory: new NavigationHistoryState(),
    navigationCoordinator: null,
  } as unknown as MainWindowSession;
  const readerHost = {
    captureJumpLocation: vi.fn<(tabID: string, itemID?: number) => ReaderJumpLocation | null>(
      () => null,
    ),
    restoreJumpLocation: vi.fn<
      (
        window: MainWindow,
        location: ReaderJumpLocation,
        isCurrent: () => boolean,
      ) => Promise<string | null>
    >(async () => null),
  };
  const history = new MainNavigationExecutor(
    logger,
    navigation,
    viewActions,
    readerHost,
    () => isSessionCurrent(),
    () => localOverlay,
  );

  return {
    window,
    session,
    history,
    readerHost,
    viewActions,
    tabs,
    selectedScopes,
    selection,
    secondItem,
    status,
    logger,
    setTimeout,
    onCollectionSelected,
    toggleScope,
    applyQuickSearch: viewActions.applyQuickSearch,
    quickText: () => quickText,
    tags: () => tags,
    advancedSearch: () => advancedSearch,
    panel: () => panel,
    setLocalOverlay: (open: boolean) => {
      localOverlay = open;
    },
    cursor: () => itemFocused,
    setTab: (id: string) => {
      tabs.selectedID = id;
    },
    setScopes: (ids: readonly string[]) => {
      selectedScopes.clear();
      for (const id of ids) {
        const index = scopeRows.findIndex((row) => row.id === id);
        if (index >= 0) selectedScopes.add(index);
      }
    },
    setScopeCursor: (index: number) => {
      scopeFocused = index;
    },
    setQuickText: (text: string) => {
      quickText = text;
      quickSearch.value = text;
      quickSearch.searchTextbox.value = text;
    },
    focusQuickSearch: () => {
      Reflect.set(document, 'activeElement', quickSearch);
    },
    setCursor: (index: number) => {
      itemFocused = index;
    },
    setTags: (next: readonly string[]) => {
      tags = [...next];
    },
    setAdvancedSearch: (value: boolean) => {
      advancedSearch = value;
    },
    setQuickSearchAvailable: (value: boolean) => {
      canApplyQuickSearch = value;
    },
    setPanel: (next: typeof panel) => {
      panel = next;
      focusEpoch += 1;
    },
    focusContextNote: () => {
      Reflect.set(document, 'activeElement', noteEditorFocus);
      Reflect.set(window, 'ZoteroContextPane', {
        context: {
          activeEditor: {
            item: secondItem,
            contains: (node: Node | null) => node === noteEditorFocus,
          },
        },
      });
    },
    deferScopeSelection: () => {
      scopeGate = Promise.withResolvers<void>();
    },
    resolveScopeSelection: () => {
      scopeGate?.resolve();
      scopeGate = undefined;
    },
  };
}

describe('Main jump history', () => {
  it('records only settled collection confirmation and restores both scopes with filters, Cursor and panel', async () => {
    const h = harness();
    h.setPanel('collections');
    h.setScopeCursor(2);
    const selectionBefore = h.selection.values();
    const source = h.history.capture(h.window, h.session);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const select = vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      await promise;
      h.setScopes(['C3']);
      h.setQuickText('destination');
      h.setTags(['destination-tag']);
      h.setCursor(1);
      return true;
    });

    const jump = selectCollection(h, 3);
    await vi.waitFor(() => expect(select).toHaveBeenCalledOnce());
    expect(h.session.jumpHistory.locations).toEqual([]);
    resolve(true);
    await expect(jump.result).resolves.toMatchObject({ kind: 'completed', recorded: true });
    const destination = h.history.capture(h.window, h.session);
    expect(h.session.jumpHistory.locations).toEqual([source, destination]);
    expect(source).toMatchObject({ scopeIDs: ['C1', 'C2'], panel: 'collections' });
    expect(destination).toMatchObject({ scopeIDs: ['C3'], panel: 'items' });

    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(source);
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(destination);
    expect(h.selection.values()).toEqual(selectionBefore);
    expect(h.session.jumpHistory.locations).toHaveLength(2);
  });

  it('waits for restored native items before restoring filters and Cursor', async () => {
    const h = harness();
    const source = h.history.capture(h.window, h.session);
    vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      h.setScopes(['C3']);
      h.setQuickText('destination');
      h.setCursor(1);
      return true;
    });
    await selectCollection(h, 3).result;
    const { promise, resolve } = Promise.withResolvers<void>();
    const waitForLoad = vi.fn(() => promise);
    Reflect.set(h.window.ZoteroPane!.itemsView!, 'waitForLoad', waitForLoad);

    const back = traversal(h, -1);
    await vi.waitFor(() => expect(waitForLoad).toHaveBeenCalledOnce());
    expect(h.quickText()).toBe('destination');
    expect(h.cursor()).toBe(1);
    expect(h.session.jumpHistory.index).toBe(1);
    resolve();
    await expect(back).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(source);
  });

  it('restores filters, Cursor and tree focus only after the native scope handler finishes', async () => {
    const h = harness();
    h.setPanel('collections');
    const source = h.history.capture(h.window, h.session);
    vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      h.setScopes(['C3']);
      h.setQuickText('destination');
      h.setCursor(1);
      return true;
    });
    await selectCollection(h, 3).result;
    const release = Promise.withResolvers<void>();
    const settleScope = h.onCollectionSelected.getMockImplementation()!;
    h.onCollectionSelected.mockImplementationOnce(async () => {
      await release.promise;
      // Native scope rendering may move focus before its serial handler completes.
      h.setPanel('items');
      await settleScope();
    });

    const back = traversal(h, -1);
    await vi.waitFor(() => expect(h.onCollectionSelected).toHaveBeenCalledOnce());
    expect(h.applyQuickSearch).not.toHaveBeenCalled();
    expect(h.quickText()).toBe('destination');
    expect(h.cursor()).toBe(1);
    expect(h.panel()).toBe('items');
    expect(h.session.jumpHistory.index).toBe(1);
    release.resolve();
    await expect(back).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(source);
    expect(h.panel()).toBe('collections');
  });

  it('keeps the history position when restored native items cannot settle', async () => {
    const h = harness();
    vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      h.setScopes(['C3']);
      return true;
    });
    await selectCollection(h, 3).result;
    const error = new Error('native items failed to load');
    Reflect.set(h.window.ZoteroPane!.itemsView!, 'waitForLoad', vi.fn().mockRejectedValue(error));

    await expect(traversal(h, -1)).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(1);
    expect(h.status).toHaveBeenLastCalledWith(h.session, expect.stringContaining('scope'), 3200);
  });

  it('does not apply historical filters after native scope changes during item loading', async () => {
    const h = harness();
    vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      h.setScopes(['C3']);
      return true;
    });
    await selectCollection(h, 3).result;
    const { promise, resolve } = Promise.withResolvers<void>();
    const waitForLoad = vi.fn(() => promise);
    Reflect.set(h.window.ZoteroPane!.itemsView!, 'waitForLoad', waitForLoad);
    const back = traversal(h, -1);
    await vi.waitFor(() => expect(waitForLoad).toHaveBeenCalledOnce());
    h.setScopes(['C3']);
    h.setQuickText('native scope query');
    resolve();

    await expect(back).resolves.toBe(false);
    expect(h.applyQuickSearch).not.toHaveBeenCalled();
    expect(h.quickText()).toBe('native scope query');
    expect(h.session.jumpHistory.index).toBe(1);
  });

  it('stops before writing filters when rendered rows change at the end of item loading', async () => {
    const h = harness();
    vi.spyOn(mainHost, 'selectMainCollection').mockImplementation(async () => {
      h.setScopes(['C3']);
      h.setQuickText('other library');
      return true;
    });
    await selectCollection(h, 3).result;
    const items = h.window.ZoteroPane!.itemsView!;
    Reflect.set(items, 'waitForLoad', async () => {
      Object.defineProperty(items, 'collectionTreeRows', { value: [{ id: 'C3' }, { id: 'C2' }] });
    });
    await expect(traversal(h, -1)).resolves.toBe(false);
    expect(h.selectedScopes).toEqual(new Set([0, 1]));
    expect(h.applyQuickSearch).not.toHaveBeenCalled();
    expect(h.quickText()).toBe('other library');
    expect(h.session.jumpHistory.index).toBe(1);
  });

  it('does not append a location when confirming the already active collection', async () => {
    const h = harness();
    h.setScopes(['C3']);
    vi.spyOn(mainHost, 'selectMainCollection').mockResolvedValue(true);
    await expect(selectCollection(h, 3).result).resolves.toMatchObject({
      kind: 'completed',
      recorded: false,
    });
    expect(h.session.jumpHistory.locations).toEqual([]);
  });

  it('returns to the pre-motion collection after live single-tree j/j/Enter without recording either motion', async () => {
    const h = harness();
    h.setScopes(['C1']);
    h.setScopeCursor(0);
    h.setPanel('collections');
    const source = h.history.capture(h.window, h.session);
    expect(moveTreeCursor(h, 1).result).toMatchObject({ kind: 'completed', recorded: false });
    expect([...h.selectedScopes]).toEqual([1]);
    expect(moveTreeCursor(h, 1).result).toMatchObject({ kind: 'completed', recorded: false });
    expect([...h.selectedScopes]).toEqual([2]);
    expect(h.session.jumpHistory.locations).toEqual([]);
    h.setCursor(1);
    h.setQuickText('browsed scope');

    await expect(activateScope(h).result).resolves.toMatchObject({
      kind: 'completed',
      recorded: true,
    });
    const destination = h.history.capture(h.window, h.session);
    expect(h.session.jumpHistory.locations).toEqual([source, destination]);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(source);
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.history.capture(h.window, h.session)).toEqual(destination);
  });

  it('keeps A/C history across j, branch expansion, j and Enter with filters, Cursor, focus and Selection intact', async () => {
    const h = harness();
    const navigation = new MainNavigation({ debug: vi.fn() } as never, () => {});
    vi.spyOn(navigation, 'status').mockImplementation(() => {});
    const history = new MainNavigationExecutor(
      { debug: vi.fn() } as never,
      navigation,
      h.viewActions,
      h.readerHost,
      () => true,
      () => false,
    );
    const tree = {
      id: 'collection-tree',
      focus: () => Reflect.set(h.window.document, 'activeElement', tree),
    };
    const items = {
      id: 'item-tree-main-default',
      focus: () => Reflect.set(h.window.document, 'activeElement', items),
    };
    const view = h.window.ZoteroPane!.collectionsView!;
    Reflect.set(view.tree!, '_topDiv', tree);
    Reflect.set(h.window.ZoteroPane!.itemsView!.tree!, '_topDiv', items);
    let open = false;
    Reflect.set(view, 'isContainer', (row: number) => row === 1);
    Reflect.set(view, 'isContainerOpen', () => open);
    Reflect.set(view, 'isContainerEmpty', () => false);
    const toggle = vi.fn(() => {
      open = !open;
    });
    Reflect.set(view, 'toggleOpenState', toggle);
    const native = { ...h, history };
    h.setScopes(['C1']);
    h.setScopeCursor(0);
    navigation.focusPanel(h.window, h.session, 'collections');
    const source = history.capture(h.window, h.session);
    const selectionBefore = h.selection.values();

    expect(moveTreeCursor(native, 1).result).toMatchObject({ kind: 'completed', recorded: false });
    new LibraryNavigation({
      window: h.window,
      logger: { debug: vi.fn(), diagnostic: vi.fn() },
      panel: () => navigation.panel(h.window, h.session),
      focusPanel: (panel) => navigation.focusPanel(h.window, h.session, panel),
      status: (message) => navigation.status(h.session, message),
      isCurrent: () => true,
    }).expandTree();
    expect(toggle).toHaveBeenCalledWith(1);
    expect(h.window.document.activeElement).toBe(tree);
    expect(moveTreeCursor(native, 1).result).toMatchObject({ kind: 'completed', recorded: false });
    h.setQuickText('child query');
    h.setTags(['child tag']);
    h.setCursor(1);
    expect(h.session.jumpHistory.locations).toEqual([]);

    // The click enqueued a native refocus before Enter. Drain that work first.
    const handoff = Promise.withResolvers<() => void>();
    h.setTimeout.mockImplementationOnce((next: () => void) => {
      handoff.resolve(next);
      return 1;
    });
    const enter = activateScope(native);
    const resume = await handoff.promise;
    tree.focus();
    resume();
    await expect(enter.result).resolves.toMatchObject({
      kind: 'completed',
      recorded: true,
    });
    expect(h.window.document.activeElement).toBe(items);
    const destination = history.capture(h.window, h.session);
    expect(destination).toMatchObject({ scopeIDs: ['C3'], panel: 'items', cursor: { itemID: 20 } });
    expect(h.session.jumpHistory.locations).toEqual([source, destination]);
    await expect(traversal(native, -1)).resolves.toBe(true);
    expect(history.capture(h.window, h.session)).toEqual(source);
    expect(h.window.document.activeElement).toBe(tree);
    expect(h.selection.values()).toEqual(selectionBefore);
    await expect(traversal(native, 1)).resolves.toBe(true);
    expect(history.capture(h.window, h.session)).toEqual(destination);
    expect(h.window.document.activeElement).toBe(items);
    expect(h.selection.values()).toEqual(selectionBefore);
  });

  it.each([
    ['collection', 2, 'C3'],
    ['library root', 3, 'L1'],
    ['saved search', 4, 'S1'],
  ] as const)(
    'keeps the admitted %s Enter target while earlier serial work drains and the cursor moves',
    async (_kind, row, id) => {
      const h = harness();
      h.setPanel('collections');
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const earlier = queuedJump(h, async () => {
        started.resolve();
        await release.promise;
      });
      await started.promise;
      h.setScopeCursor(row);
      const selectionBefore = h.selection.values();
      const enter = activateScope(h);
      // Enter must not select anything until its serial turn.
      expect([...h.selectedScopes]).toEqual([0, 1]);
      expect(h.onCollectionSelected).not.toHaveBeenCalled();
      moveTreeCursor(h, -1);
      h.setQuickText('departure at queue turn');
      const source = h.history.capture(h.window, h.session);
      release.resolve();

      await expect(earlier.result).resolves.toBe(false);
      await expect(enter.result).resolves.toMatchObject({ kind: 'completed', recorded: true });
      expect([...h.selectedScopes]).toEqual([row]);
      expect(h.history.capture(h.window, h.session)).toMatchObject({
        scopeIDs: [id],
        panel: 'items',
      });
      expect(h.session.jumpHistory.locations).toEqual([
        source,
        h.history.capture(h.window, h.session),
      ]);
      expect(h.onCollectionSelected).toHaveBeenCalledOnce();
      expect(h.selection.values()).toEqual(selectionBefore);
    },
  );

  it('does not consume a stale motion origin after an external native scope selection', async () => {
    const h = harness();
    h.setScopes(['C1']);
    h.setScopeCursor(0);
    h.setPanel('collections');
    moveTreeCursor(h, 1);
    h.setScopes(['C3']);
    h.setScopeCursor(2);

    await activateScope(h).result;
    expect(h.session.jumpHistory.locations).toMatchObject([
      { scopeIDs: ['C3'], panel: 'collections' },
      { scopeIDs: ['C3'], panel: 'items' },
    ]);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect([...h.selectedScopes]).toEqual([2]);
  });

  it('replaces the motion origin when tree movement follows an external native scope selection', async () => {
    const h = harness();
    h.setScopes(['C1']);
    h.setScopeCursor(0);
    h.setPanel('collections');
    moveTreeCursor(h, 1);
    h.setScopes(['C3']);
    h.setScopeCursor(2);
    moveTreeCursor(h, -1);

    await activateScope(h).result;
    expect(h.session.jumpHistory.locations).toMatchObject([
      { scopeIDs: ['C3'], panel: 'collections' },
      { scopeIDs: ['C2'], panel: 'items' },
    ]);
  });

  it('records native tree Enter from the selected scope, not the detached tree Cursor', async () => {
    const h = harness();
    h.setPanel('collections');
    h.setScopes(['L1']);
    h.setScopeCursor(4);
    vi.spyOn(mainHost, 'selectMainScope').mockImplementationOnce(async () => {
      h.setScopes(['S1']);
      h.setCursor(1);
      return true;
    });
    const enter = h.history.execute(
      h.window,
      h.session,
      { kind: 'action', action: 'mainActivate', surface: 'main' },
      h.history.scopeActivation(h.window, h.session),
    );

    await expect(enter.result).resolves.toMatchObject({ kind: 'completed', recorded: true });
    expect(h.session.jumpHistory.locations).toMatchObject([
      { scopeIDs: ['L1'], panel: 'collections', cursor: { itemID: 10 } },
      { scopeIDs: ['S1'], panel: 'items', cursor: { itemID: 20 } },
    ]);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect([...h.selectedScopes]).toEqual([3]);
    expect(h.panel()).toBe('collections');
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect([...h.selectedScopes]).toEqual([4]);
    expect(h.panel()).toBe('items');
    expect(h.cursor()).toBe(1);
  });

  it('does not record or change focus when a confirmed collection is unavailable', async () => {
    const h = harness();
    h.setPanel('collections');
    vi.spyOn(mainHost, 'selectMainCollection').mockResolvedValue(false);
    const jump = selectCollection(h, 3);
    await expect(jump.result).resolves.toMatchObject({ kind: 'unavailable', recorded: false });
    expect(h.panel()).toBe('collections');
    expect(h.session.jumpHistory.locations).toEqual([]);
  });

  it('leaves history and focus untouched when native tab navigation retires pending collection selection', async () => {
    const h = harness();
    h.setPanel('collections');
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const select = vi.spyOn(mainHost, 'selectMainCollection').mockReturnValue(promise);
    const jump = selectCollection(h, 3);
    await vi.waitFor(() => expect(select).toHaveBeenCalledOnce());
    h.setTab('reader-A');
    resolve(true);
    await expect(jump.result).resolves.toMatchObject({ kind: 'stale', recorded: false });
    expect(h.panel()).toBe('collections');
    expect(h.session.jumpHistory.locations).toEqual([]);
  });

  it('does not record or focus items when native collection selection fails', async () => {
    const h = harness();
    h.setPanel('collections');
    const error = new Error('native selection failed');
    vi.spyOn(mainHost, 'selectMainCollection').mockRejectedValue(error);
    const jump = selectCollection(h, 3);
    await expect(jump.result).resolves.toMatchObject({ kind: 'failed', error, recorded: false });
    expect(h.panel()).toBe('collections');
    expect(h.session.jumpHistory.locations).toEqual([]);
  });

  it('records genuine Reader jumps after tab navigation supersedes a pending restore', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    h.deferScopeSelection();
    const staleBack = traversal(h, -1);
    await vi.waitFor(() => expect(h.onCollectionSelected).toHaveBeenCalledOnce());
    jumpNow(h, () => h.setTab('reader-B'));
    const source: ReaderJumpLocation = {
      kind: 'reader',
      tabID: 'reader-B',
      libraryID: 1,
      itemID: 20,
      position: { primary: true, pageIndex: 0, top: 0, left: 0 },
    };
    const destination: ReaderJumpLocation = {
      ...source,
      position: { primary: true, pageIndex: 6, top: 50, left: 0 },
    };
    recordManagedJump(h, source, destination);
    h.resolveScopeSelection();
    await expect(staleBack).resolves.toBe(false);
    let page = 6;
    h.readerHost.captureJumpLocation.mockImplementation(() => ({
      ...source,
      position: { primary: true, pageIndex: page, top: page === 6 ? 50 : 0, left: 0 },
    }));
    h.readerHost.restoreJumpLocation.mockImplementation(async (_window, location) => {
      h.setTab(location.tabID);
      page = location.position!.pageIndex;
      return location.tabID;
    });
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-B');
    expect(page).toBe(0);
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(page).toBe(6);
  });

  it('visits a lazily loaded Reader only once after its departure position becomes available', async () => {
    const h = harness();
    let initialized = false;
    h.readerHost.captureJumpLocation.mockImplementation((tabID) => {
      if (tabID !== 'reader-A') return null;
      return {
        kind: 'reader',
        tabID,
        libraryID: 1,
        itemID: 10,
        position: initialized ? { primary: true, pageIndex: 3, top: 75, left: 0 } : undefined,
      };
    });
    let restoredPage: number | undefined;
    h.readerHost.restoreJumpLocation.mockImplementation(async (_window, location) => {
      h.setTab(location.tabID);
      restoredPage = location.position?.pageIndex;
      return location.tabID;
    });
    jumpNow(h, () => h.setTab('reader-A'));
    initialized = true;
    jumpNow(h, () => h.setTab('reader-B'));
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
    expect(restoredPage).toBe(3);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    await expect(traversal(h, -1)).resolves.toBe(false);
  });

  it('records every synchronous tab jump and traverses counted locations without self-recording', async () => {
    const h = harness();
    for (const tab of ['reader-A', 'reader-B', 'reader-C']) jumpNow(h, () => h.setTab(tab));

    await expect(traversal(h, -1, 2)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
    await expect(traversal(h, 1, 2)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-C');
    await expect(traversal(h, -1, 100)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    await expect(traversal(h, -1)).resolves.toBe(false);
  });

  it('shows an empty-history live stop without inserting it or making it a traversal target', async () => {
    const h = harness();
    const preview = h.history.trail(h.window, h.session);
    expect(preview).toMatchObject({
      index: 0,
      locations: [{ kind: 'library', tabID: 'zotero-pane', trail: { source: 'Library' } }],
    });
    expect(h.session.jumpHistory.locations).toEqual([]);
    expect(h.session.jumpHistory.index).toBe(-1);
    await expect(h.history.jumpTo(h.window, h.session, preview, 0).result).resolves.toMatchObject({
      kind: 'unchanged',
    });
    await expect(h.history.jumpTo(h.window, h.session, preview, 1).result).resolves.toMatchObject({
      kind: 'unavailable',
    });
    expect(h.session.jumpHistory.index).toBe(-1);
  });

  it('visits an exact stop and preserves the forward branch and the live departure point', async () => {
    const h = harness();
    for (const tab of ['reader-A', 'reader-B', 'reader-C']) jumpNow(h, () => h.setTab(tab));
    const last = h.history.trail(h.window, h.session);
    await expect(h.history.jumpTo(h.window, h.session, last, 0).result).resolves.toMatchObject({
      kind: 'completed',
      targetIndex: 0,
      recorded: false,
    });
    h.setCursor(1);
    h.setQuickText('manual edit');
    const first = h.history.trail(h.window, h.session);
    expect(first.locations.map(({ tabID }) => tabID)).toEqual([
      'zotero-pane',
      'reader-A',
      'reader-B',
      'reader-C',
    ]);
    expect(first.locations[0]).toMatchObject({ quickSearchText: 'manual edit' });
    expect(h.session.jumpHistory.locations[0]).not.toMatchObject({
      quickSearchText: 'manual edit',
    });
    expect(h.history.trail(h.window, h.session).revision).toBe(first.revision);
    await expect(h.history.jumpTo(h.window, h.session, first, 2).result).resolves.toMatchObject({
      kind: 'completed',
      targetIndex: 2,
    });
    expect(h.tabs.selectedID).toBe('reader-B');
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-C');
    await expect(h.history.jumpTo(h.window, h.session, last, 1).result).resolves.toMatchObject({
      kind: 'stale',
    });
    expect(h.session.jumpHistory.index).toBe(3);
    await expect(traversal(h, -1, 3)).resolves.toBe(true);
    expect(h.quickText()).toBe('manual edit');
    expect(h.cursor()).toBe(1);
  });

  it('shows a manually selected tab without displacing either branch or writing an extra stop', async () => {
    const h = harness();
    for (const tab of ['reader-A', 'reader-B']) jumpNow(h, () => h.setTab(tab));
    await traversal(h, -1);
    h.setTab('reader-C');
    const preview = h.history.trail(h.window, h.session);
    expect(preview.index).toBe(2);
    expect(preview.locations.map((entry) => entry.tabID)).toEqual([
      'zotero-pane',
      'reader-A',
      'reader-C',
      'reader-B',
    ]);
    expect(h.session.jumpHistory.locations).toHaveLength(3);
    await h.history.jumpTo(h.window, h.session, preview, 3).result;
    expect(h.tabs.selectedID).toBe('reader-B');
    expect(h.session.jumpHistory.index).toBe(2);
    h.setTab('reader-C');
    await h.history.jumpTo(h.window, h.session, h.history.trail(h.window, h.session), 2).result;
    expect(h.tabs.selectedID).toBe('reader-B');
    expect(await traversal(h, -1)).toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
  });

  it('rejects a queued stale selection, a foreign snapshot and an unavailable exact stop', async () => {
    const h = harness();
    const other = harness();
    for (const tab of ['reader-A', 'reader-B']) {
      jumpNow(h, () => h.setTab(tab));
      jumpNow(other, () => other.setTab(tab));
    }
    const snapshot = h.history.trail(h.window, h.session);
    await expect(
      h.history.jumpTo(h.window, h.session, other.history.trail(other.window, other.session), 1)
        .result,
    ).resolves.toMatchObject({ kind: 'stale' });
    const back = traversal(h, -1);
    const retired = h.history.jumpTo(h.window, h.session, snapshot, 0);
    await expect(back).resolves.toBe(true);
    await expect(retired.result).resolves.toMatchObject({ kind: 'stale' });
    expect(h.tabs.selectedID).toBe('reader-A');
    expect(h.session.jumpHistory.index).toBe(1);

    h.tabs._tabs = h.tabs._tabs.filter((tab) => tab.id !== 'reader-B');
    const refreshed = h.history.trail(h.window, h.session);
    await expect(h.history.jumpTo(h.window, h.session, refreshed, 2).result).resolves.toMatchObject(
      { kind: 'unavailable' },
    );
    expect(h.tabs.selectedID).toBe('reader-A');
    expect(h.session.jumpHistory.index).toBe(1);
    expect(h.history.trail(h.window, h.session).revision).toBe(refreshed.revision);
  });

  it('keeps a successful Back committed when the status timer throws', async () => {
    const h = harness();
    jumpNow(h, () => h.setTab('reader-A'));
    jumpNow(h, () => h.setTab('reader-B'));
    h.setTimeout.mockImplementationOnce(() => {
      throw new Error('Gecko status timer unavailable');
    });

    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
    expect(h.session.jumpHistory.index).toBe(1);
    expect(h.logger.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining('Main status view failed: Error: Gecko status timer unavailable'),
    );
  });

  it('returns to the actual Cursor and filters after unrecorded motion at a visited location', async () => {
    const h = harness();
    const selection = h.selection.values();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    await traversal(h, -1);
    h.setCursor(1);
    h.setQuickText('revised');
    h.setTags(['three']);
    await traversal(h, 1);
    h.setCursor(0);
    h.setQuickText('other');
    h.setTags([]);
    await traversal(h, -1);

    expect(h.cursor()).toBe(1);
    expect(h.quickText()).toBe('revised');
    expect(h.tags()).toEqual(['three']);
    expect(h.selection.values()).toEqual(selection);
    await expect(traversal(h, -1)).resolves.toBe(false);
  });

  it('keeps only the most recent 100 locations without breaking traversal at either end', async () => {
    const h = harness();
    for (let index = 1; index <= 105; index += 1) {
      const id = `reader-${index}`;
      h.tabs._tabs.push({ id });
      jumpNow(h, () => h.setTab(id));
    }
    await expect(traversal(h, -1, 999)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-6');
    await expect(traversal(h, -1)).resolves.toBe(false);
    await expect(traversal(h, 1, 999)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-105');
    await expect(traversal(h, 1)).resolves.toBe(false);
  });

  it('retains Reader positions after a closed tab receives a new tab ID', async () => {
    const h = harness();
    let page = 0;
    h.readerHost.captureJumpLocation.mockImplementation((tabID) => {
      if (tabID === 'zotero-pane') return null;
      return {
        kind: 'reader',
        tabID,
        libraryID: 1,
        itemID: tabID === 'reader-B' ? 20 : 10,
        position: { primary: true, pageIndex: page, top: 42, left: 0 },
      };
    });
    let reopenCount = 0;
    h.readerHost.restoreJumpLocation.mockImplementation(async (_window, location) => {
      let tabID = location.tabID;
      if (!h.tabs._tabs.some((tab) => tab.id === tabID)) {
        tabID = 'reader-reopened';
        h.tabs._tabs.push({ id: tabID });
        reopenCount += 1;
      }
      h.setTab(tabID);
      page = location.position!.pageIndex;
      return tabID;
    });
    jumpNow(h, () => {
      h.setTab('reader-A');
      page = 2;
    });
    const source = h.history.capture(h.window, h.session) as ReaderJumpLocation;
    page = 6;
    const trail = { source: 'Refs', label: '[4]' } as const;
    const destination: ReaderJumpLocation = {
      ...(h.history.capture(h.window, h.session) as ReaderJumpLocation),
      trail,
    };
    recordManagedJump(h, source, destination);
    jumpNow(h, () => {
      h.setTab('reader-B');
      page = 1;
    });
    h.tabs._tabs = h.tabs._tabs.filter((tab) => tab.id !== 'reader-A');

    const snapshot = h.history.trail(h.window, h.session);
    await expect(h.history.jumpTo(h.window, h.session, snapshot, 2).result).resolves.toMatchObject({
      kind: 'completed',
      targetIndex: 2,
    });
    expect(h.tabs.selectedID).toBe('reader-reopened');
    expect(page).toBe(6);
    expect(h.history.trail(h.window, h.session).locations[2]).toMatchObject({
      tabID: 'reader-reopened',
      trail,
    });
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-reopened');
    expect(page).toBe(2);
    await expect(traversal(h, 1, 2)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-B');
    expect(page).toBe(1);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(page).toBe(6);
    expect(reopenCount).toBe(1);
  });

  it('ignores inactive Reader saves and never records a traversal as a new Reader jump', async () => {
    const h = harness();
    const source: ReaderJumpLocation = {
      kind: 'reader',
      tabID: 'reader-A',
      libraryID: 1,
      itemID: 10,
      position: { primary: true, pageIndex: 0, left: 0, top: 0 },
    };
    const destination: ReaderJumpLocation = {
      ...source,
      position: { primary: true, pageIndex: 5, left: 0, top: 100 },
    };
    observeNative(h, source, destination);
    await expect(traversal(h, -1)).resolves.toBe(false);
    h.setTab('reader-A');
    observeNative(h, source, destination);
    h.readerHost.restoreJumpLocation.mockImplementation(async () => 'reader-A');
    await expect(traversal(h, -1)).resolves.toBe(true);
    await expect(traversal(h, -1)).resolves.toBe(false);
    await expect(traversal(h, 1)).resolves.toBe(true);
    await expect(traversal(h, 1)).resolves.toBe(false);
  });

  it('truncates Forward after returning to B and explicitly jumping to D', async () => {
    const h = harness();

    await queuedJump(h, () => h.setTab('reader-B')).result;
    await queuedJump(h, () => h.setTab('reader-C')).result;
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-B');

    await queuedJump(h, () => h.setTab('reader-D')).result;
    expect(h.tabs.selectedID).toBe('reader-D');
    await expect(traversal(h, 1)).resolves.toBe(false);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-B');
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-D');
  });

  it('enforces Back and Forward bounds and ignores successful no-op opens', async () => {
    const h = harness();
    await expect(traversal(h, -1)).resolves.toBe(false);
    await expect(traversal(h, 1)).resolves.toBe(false);

    await queuedJump(h, () => true).result;
    await expect(traversal(h, -1)).resolves.toBe(false);

    await queuedJump(h, () => h.setTab('reader-A')).result;
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    await expect(traversal(h, -1)).resolves.toBe(false);
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
    await expect(traversal(h, 1)).resolves.toBe(false);
  });

  it('processes rapid Back and Forward presses sequentially', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    await queuedJump(h, () => h.setTab('reader-B')).result;
    await queuedJump(h, () => h.setTab('reader-C')).result;

    const firstBack = traversal(h, -1);
    const secondBack = traversal(h, -1);
    await expect(firstBack).resolves.toBe(true);
    await expect(secondBack).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');

    const firstForward = traversal(h, 1);
    const secondForward = traversal(h, 1);
    await expect(firstForward).resolves.toBe(true);
    await expect(secondForward).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-C');
  });

  it('runs Back after a pending explicit jump commits its destination', async () => {
    const h = harness();
    let finishJump!: () => void;
    const jump = queuedJump(h, () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finishJump = () => {
        h.setTab('reader-A');
        resolve();
      };
      return promise;
    });
    await vi.waitFor(() => expect(finishJump).toBeTypeOf('function'));
    const back = traversal(h, -1);
    finishJump();

    await expect(jump.result).resolves.toBe(true);
    await expect(back).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    expect(h.session.jumpHistory.index).toBe(0);
  });

  it('keeps independent stacks for two windows using one controller history service', async () => {
    const first = harness();
    const second = harness();
    await queuedJump(first, () => first.setTab('reader-A')).result;
    await queuedJump(first, () => second.setTab('reader-B'), second.window, second.session).result;

    await expect(traversal(first, -1)).resolves.toBe(true);
    expect(first.tabs.selectedID).toBe('zotero-pane');
    expect(second.tabs.selectedID).toBe('reader-B');
    await expect(traversal(first, -1, 1, second.window, second.session)).resolves.toBe(true);
    expect(second.tabs.selectedID).toBe('zotero-pane');
    expect(first.session.jumpHistory.locations).toHaveLength(2);
    expect(second.session.jumpHistory.locations).toHaveLength(2);
  });

  it('restores Main scope, filters, Cursor and focus across a Reader tab without changing Selection', async () => {
    const h = harness();
    h.setPanel('collections');
    const selectionBefore = h.selection.values();
    await queuedJump(h, () => h.setTab('reader-A')).result;

    h.setScopes(['C3']);
    h.setQuickText('changed');
    h.setTags(['new']);
    h.setAdvancedSearch(true);
    h.setPanel('items');
    h.setCursor(1);

    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    expect([...h.selectedScopes]).toEqual([0, 1]);
    expect(h.quickText()).toBe('alpha');
    expect(h.tags()).toEqual(['one', 'two']);
    expect(h.cursor()).toBe(0);
    expect(h.panel()).toBe('collections');
    expect(h.selection.values()).toEqual(selectionBefore);
  });

  it('focuses the rendered Main items tree after Back from Reader', async () => {
    const h = harness();
    const doc = h.window.document;
    const getElementById = doc.getElementById.bind(doc);
    const itemTree = {
      id: 'item-tree-main-default',
      isConnected: true,
      focus: () => Reflect.set(doc, 'activeElement', itemTree),
    } as unknown as HTMLElement;
    Reflect.set(doc, 'getElementById', (id: string) =>
      id === itemTree.id ? itemTree : getElementById(id),
    );
    Reflect.set(doc, 'activeElement', itemTree);
    Reflect.set(
      h.window,
      'setTimeout',
      vi.fn(() => 0),
    );
    Object.assign(h.session, {
      status: { style: {}, textContent: '' },
      statusView: { update: vi.fn() },
      cleanup: { add: vi.fn() },
    });
    const items = h.window.ZoteroPane?.itemsView as object;
    Reflect.set(items, 'tree', { _topDiv: itemTree, focus: () => {} });
    Reflect.set(items, 'focus', () => {});
    const logger = { debug: vi.fn() } as never;
    const navigation = new MainNavigation(logger, () => {});
    const history = new MainNavigationExecutor(
      logger,
      navigation,
      h.viewActions,
      h.readerHost,
      () => true,
      () => false,
    );
    const focusedHarness: HistoryHarness = {
      window: h.window,
      session: h.session,
      history,
      tabs: h.tabs,
    };

    await queuedJump(focusedHarness, () => {
      h.setTab('reader-A');
      Reflect.set(doc, 'activeElement', { id: 'reader-browser', localName: 'browser' });
    }).result;
    await expect(traversal(focusedHarness, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
    expect(doc.activeElement).toBe(itemTree);
  });

  it.each([true, false])(
    'records a library reveal only if the Cursor lands (lands=%s)',
    async (lands) => {
      const h = harness();
      Reflect.set(h.window.ZoteroPane!, 'selectItems', ([id]: number[]) => {
        if (lands && id === h.secondItem.id) h.setCursor(1);
        return true;
      });
      h.setTab('note-A');

      const result = await h.history.navigate(h.window, h.session, {
        sourceWindow: h.window,
        source: 'external.catalog',
        target: { libraryID: 1, itemID: h.secondItem.id },
      });
      if (!lands) {
        expect(result).toEqual({ kind: 'unavailable', recorded: false });
        expect(h.session.jumpHistory.locations).toEqual([]);
        return;
      }
      expect(result).toMatchObject({ kind: 'completed', recorded: true });
      expect(h.session.jumpHistory.locations).toMatchObject([
        { kind: 'tab', tabID: 'note-A' },
        { kind: 'library', cursor: { libraryID: 1, itemID: h.secondItem.id }, panel: 'items' },
      ]);
      await expect(traversal(h, -1)).resolves.toBe(true);
      expect(h.tabs.selectedID).toBe('note-A');
    },
  );

  it('captures and restores the Main library behind a focused context-pane Note', async () => {
    const h = harness();
    h.setPanel('collections');
    h.focusContextNote();
    expect(mainHost.mainContextNoteFocused(h.window)).toBe(true);
    const selectionBefore = h.selection.values();
    expect(h.history.capture(h.window, h.session)).toMatchObject({
      kind: 'library',
      tabID: 'zotero-pane',
      scopeIDs: ['C1', 'C2'],
      quickSearchText: 'alpha',
      tags: ['one', 'two'],
      cursor: { libraryID: 1, itemID: 10 },
      panel: 'collections',
    });

    const reveal = selectLibrary(h, h.secondItem.id, {
      selectItem: (itemID) => {
        expect(itemID).toBe(h.secondItem.id);
        h.setCursor(1);
        return true;
      },
    });
    await expect(reveal.result).resolves.toBe(true);
    await expect(traversal(h, -1)).resolves.toBe(true);

    expect(h.cursor()).toBe(0);
    expect(h.panel()).toBe('collections');
    expect(h.selection.values()).toEqual(selectionBefore);
  });

  it('restores the Items pane after a reveal despite local overlay focus', async () => {
    const h = harness();
    h.setPanel('collections');
    h.session.activePanel = 'items';
    h.setLocalOverlay(true);
    const selectionBefore = h.selection.values();

    await selectLibrary(h, h.secondItem.id, {
      selectItem: () => {
        h.setCursor(1);
        return true;
      },
    }).result;

    expect(h.session.jumpHistory.locations[0]).toMatchObject({ panel: 'items' });
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.panel()).toBe('items');
    expect(h.cursor()).toBe(0);
    expect(h.selection.values()).toEqual(selectionBefore);
  });

  it('leaves the history position unchanged for missing tabs and partial restores', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    const index = h.session.jumpHistory.index;
    h.tabs._tabs = h.tabs._tabs.filter((tab) => tab.id !== 'zotero-pane');

    await expect(traversal(h, -1)).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(index);
    expect(h.status).toHaveBeenLastCalledWith(h.session, '→ Back partial · missing tab', 3200);

    h.tabs._tabs.push({ id: 'zotero-pane', type: 'library' });
    h.setQuickSearchAvailable(false);
    await expect(traversal(h, -1)).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(index);
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Back partial · missing Quick Search',
      3200,
    );
  });

  it('reports partial when the recorded Advanced Search condition is no longer active', async () => {
    const h = harness();
    h.setAdvancedSearch(true);
    await queuedJump(h, () => h.setTab('reader-A')).result;
    h.setAdvancedSearch(false);
    const index = h.session.jumpHistory.index;

    await expect(traversal(h, -1)).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(index);
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Back partial · missing Advanced Search',
      3200,
    );
  });

  it('restores when Advanced Search remains active at the recorded location', async () => {
    const h = harness();
    h.setAdvancedSearch(true);
    await queuedJump(h, () => h.setTab('reader-A')).result;

    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.advancedSearch()).toBe(true);
    expect(h.session.jumpHistory.index).toBe(0);
    expect(h.status).toHaveBeenLastCalledWith(h.session, '✓ Back');
  });

  it('lets a queued jump record the post-restore state after Back is superseded', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    h.deferScopeSelection();
    const staleBack = traversal(h, -1);
    await vi.waitFor(() => expect(h.onCollectionSelected).toHaveBeenCalledOnce());
    const newerJump = queuedJump(h, () => h.setTab('reader-D'));
    h.resolveScopeSelection();

    await expect(staleBack).resolves.toBe(false);
    await expect(newerJump.result).resolves.toBe(true);
    expect(h.session.jumpHistory.index).toBe(3);
    expect(h.session.jumpHistory.locations).toHaveLength(4);
    expect(h.session.jumpHistory.locations[2]).toMatchObject({
      kind: 'library',
      scopeIDs: ['C1'],
      quickSearchText: 'alpha',
    });
    expect(h.tabs.selectedID).toBe('reader-D');
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('zotero-pane');
  });

  it('does not overwrite a native tab change while a restore is awaiting scope selection', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    h.deferScopeSelection();
    const index = h.session.jumpHistory.index;
    const back = traversal(h, -1);
    await vi.waitFor(() => expect(h.onCollectionSelected).toHaveBeenCalledOnce());
    h.setTab('reader-B');
    h.resolveScopeSelection();

    await expect(back).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(index);
    expect(h.tabs.selectedID).toBe('reader-B');
    expect(h.status).not.toHaveBeenCalled();
    expect(h.toggleScope).not.toHaveBeenCalled();
  });

  it('does not replace a newer Quick Search edit while Back awaits scope selection', async () => {
    const h = harness();
    await queuedJump(h, () => h.setTab('reader-A')).result;
    h.deferScopeSelection();
    const index = h.session.jumpHistory.index;
    const back = traversal(h, -1);
    await vi.waitFor(() => expect(h.onCollectionSelected).toHaveBeenCalledOnce());
    h.focusQuickSearch();
    h.setQuickText('new query');
    h.resolveScopeSelection();

    await expect(back).resolves.toBe(false);
    expect(h.session.jumpHistory.index).toBe(index);
    expect(h.quickText()).toBe('new query');
    expect(h.applyQuickSearch).not.toHaveBeenCalled();
    expect(h.toggleScope).not.toHaveBeenCalled();
  });

  it('records only the newest completed location after overlapping host jumps', async () => {
    const h = harness();
    let finish!: () => void;
    const stale = queuedJump(h, () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = () => {
        h.setTab('reader-A');
        resolve();
      };
      return promise;
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const latest = queuedJump(h, () => h.setTab('reader-B'));
    finish();

    await expect(stale.result).resolves.toBe(false);
    await expect(latest.result).resolves.toBe(true);
    await expect(traversal(h, -1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-A');
  });

  it('does not record failed navigation requests', async () => {
    const h = harness();
    await expect(queuedJump(h, () => false).result).resolves.toBe(false);
    await selectLibrary(h, 10, { selectItem: () => false }).result.catch(() => undefined);
    await expect(traversal(h, -1)).resolves.toBe(false);
  });

  it('clears and invalidates history when a window session is disposed', async () => {
    const h = harness();
    let finish!: () => void;
    const request = queuedJump(h, () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = resolve;
      return promise;
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.session.jumpHistory.dispose();
    finish();

    await expect(request.result).resolves.toBe(false);
    expect(h.session.jumpHistory.locations).toEqual([]);
    expect(h.session.jumpHistory.index).toBe(-1);
  });

  it('retains Forward after a no-op tab confirmation', async () => {
    const h = harness();
    jumpNow(h, () => h.setTab('reader-A'));
    jumpNow(h, () => h.setTab('reader-B'));
    await traversal(h, -1);

    const confirmation = h.history.execute(
      h.window,
      h.session,
      { kind: 'action', action: 'switchTab', surface: 'main' },
      {
        dispatch: 'inline',
        start: () => ({ kind: 'completed', evidence: 'settled-change' }),
      },
    );
    expect(confirmation.result).toMatchObject({ kind: 'completed', recorded: false });
    await expect(traversal(h, 1)).resolves.toBe(true);
    expect(h.tabs.selectedID).toBe('reader-B');
  });
});

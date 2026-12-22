import { afterEach, expect, it, vi } from 'vitest';
import type { MainWindow } from '../../src/core/contracts';
import { nativeTabs } from '../fixtures/library-view';
import {
  applyMainQuickSearch,
  applyMainTagFilter,
  focusMainQuickSearch,
  mainItemOpening,
  mainLibrarySelection,
  mainTreeFocused,
  mainViewFilterState,
  openMainAdvancedSearch,
  openMainNote,
  waitForMainLibrary,
} from '../../src/toolkit/main';

function view(tabID: string) {
  const searchTextbox = { value: 'query', select: vi.fn() };
  const search = {
    get value() {
      return searchTextbox.value;
    },
    set value(value: string) {
      searchTextbox.value = value;
    },
    searchTextbox,
  };
  const tree = { id: `item-tree-main-${tabID}` };
  const rows = [{ advancedSearch: null as object | null, tags: new Set<string>() }];
  const tagSelector = {
    selectedTags: new Set(['original']),
    setTagSelection(tags: readonly string[]) {
      this.selectedTags = new Set(tags);
    },
  };
  return {
    tabID,
    isConnected: true,
    loaded: true,
    searchBox: search,
    tree,
    _getActiveAdvancedSearch: () => null,
    itemsView: {
      tree: { _topDiv: tree },
      collectionTreeRows: rows,
      setFilter: vi.fn(async (_kind: string, _value: unknown) => {}),
      objectRowCount: 7,
    },
    tagSelector,
    getElement: (id: string) => (id === 'zotero-tb-search' ? search : null),
    search: vi.fn<(force?: boolean) => Promise<void> | void>(),
    openAdvancedSearchFromQuickSearch: vi.fn(),
    selectItems: vi.fn(async (_ids: number[]) => true),
  };
}

function host() {
  const first = view('primary');
  const second = view('second');
  const registered = new Map([
    [first.tabID, first],
    [second.tabID, second],
  ]);
  const pane = {
    libraryView: second as ReturnType<typeof view> | null,
    getLibraryView: (id: string) => registered.get(id) ?? null,
    waitForLibraryView: vi.fn(async (id: string) => registered.get(id) ?? null),
    get itemsView() {
      return this.libraryView?.itemsView;
    },
    get tagSelector() {
      return this.libraryView?.tagSelector;
    },
    openNote: vi.fn(),
    loadURI: vi.fn(),
    viewAttachment: vi.fn(),
  };
  const tabs = nativeTabs({
    selectedID: second.tabID,
    _tabs: [
      { id: first.tabID, type: 'library' },
      { id: second.tabID, type: 'library' },
      { id: 'note', type: 'note' },
    ],
  });
  const document = { activeElement: first.tree, getElementById: first.getElement };
  const window = { ZoteroPane: pane, Zotero_Tabs: tabs, document } as unknown as MainWindow;
  function replace(next: ReturnType<typeof view>) {
    pane.libraryView = next;
    registered.set(next.tabID, next);
    tabs.selectedID = next.tabID;
    if (!tabs.isLibraryTab(next.tabID)) tabs._tabs.push({ id: next.tabID, type: 'library' });
  }
  return { window, pane, first, second, document, tabs, registered, replace };
}

afterEach(() => vi.unstubAllGlobals());

it('uses only active controls, tree and per-window search mode', async () => {
  const { window, first, second, document } = host();
  vi.stubGlobal('Zotero', {
    Prefs: { getForWindow: (owner: unknown) => (owner === window ? 'window' : 'wrong') },
  });
  expect(mainTreeFocused(window, 'items')).toBe(false);
  document.activeElement = second.tree;
  expect(mainTreeFocused(window, 'items')).toBe(true);
  expect(focusMainQuickSearch(window)).toBe(true);
  expect(second.searchBox.searchTextbox.select).toHaveBeenCalledOnce();
  expect(first.searchBox.searchTextbox.select).not.toHaveBeenCalled();
  await openMainAdvancedSearch(window);
  expect(second.openAdvancedSearchFromQuickSearch).toHaveBeenCalledWith('query', 'window');
  expect(first.openAdvancedSearchFromQuickSearch).not.toHaveBeenCalled();
});

it('applies structured Quick Search through the native command, without treating it as Advanced Search', async () => {
  const { window, first, second } = host();
  const query = 'by:smith title:"cell cycle"';
  const release = Promise.withResolvers<void>();
  second.search.mockImplementationOnce(async () => {
    await release.promise;
    if (second.searchBox.searchTextbox.value === query) {
      second.itemsView.collectionTreeRows[0]!.advancedSearch = {};
    }
  });
  const searching = applyMainQuickSearch(window, query);
  expect(second.itemsView.collectionTreeRows[0]!.advancedSearch).toBeNull();
  release.resolve();
  await expect(searching).resolves.toBe(true);
  expect(second.itemsView.collectionTreeRows[0]!.advancedSearch).not.toBeNull();
  expect(mainViewFilterState(window)).toMatchObject({
    quickSearchText: query,
    advancedSearch: false,
  });
  expect(first.searchBox.value).toBe('query');
});

it('uses native window commands but no implicit library in a Note-only window', async () => {
  const { window, pane, first, tabs } = host();
  tabs.selectedID = 'note';
  pane.libraryView = null;
  expect(focusMainQuickSearch(window)).toBe(false);
  expect(await applyMainQuickSearch(window, 'foreign')).toBe(false);
  expect(first.searchBox.value).toBe('query');
  expect(mainLibrarySelection(window)).toBeUndefined();
  const opening = mainItemOpening(window);
  expect(opening.viewAttachment).toBeUndefined();
  opening.loadURI?.('zotero://select/library/items/ABC');
  expect(pane.loadURI).toHaveBeenCalledOnce();
  await openMainNote(window, 42, false);
  expect(pane.openNote).toHaveBeenCalledExactlyOnceWith(42, { openInWindow: false });
});

it('waits for a selected unloaded library instead of acting on the previous tab', async () => {
  const { window, pane, first, second, tabs, replace } = host();
  pane.libraryView = first;
  tabs._tabs[1]!.type = 'library-unloaded';
  const loading = Promise.withResolvers<ReturnType<typeof view>>();
  pane.waitForLibraryView.mockReturnValueOnce(loading.promise);
  const ready = waitForMainLibrary(window, second.tabID);
  expect(focusMainQuickSearch(window)).toBe(false);
  expect(mainLibrarySelection(window)).toBeUndefined();
  replace(second);
  loading.resolve(second);
  await expect(ready).resolves.toBe(true);
  expect(focusMainQuickSearch(window)).toBe(true);
  expect(first.searchBox.searchTextbox.select).not.toHaveBeenCalled();
});

it('does not project a delayed native filter into another selector or a recreated tab', async () => {
  for (const replacement of ['second', 'third']) {
    const { window, second, replace } = host();
    const pending = Promise.withResolvers<void>();
    second.itemsView.setFilter.mockReturnValueOnce(pending.promise);
    const receipt = applyMainTagFilter(window, ['mine']);
    const next = view(replacement);
    replace(next);
    pending.resolve();
    await expect(receipt).rejects.toThrow(/replaced/);
    expect(next.tagSelector.selectedTags).toEqual(new Set(['original']));
    expect(next.itemsView.setFilter).not.toHaveBeenCalled();
    expect(await applyMainTagFilter(window, ['next'])).toBe(7);
    expect(next.tagSelector.selectedTags).toEqual(new Set(['next']));
  }
});

it('does not reveal items in a replacement view, including while the old DOM is still connected', async () => {
  const { window, second, replace, registered } = host();
  const select = mainLibrarySelection(window)!.selectItem!;
  const pending = Promise.withResolvers<boolean>();
  second.selectItems.mockReturnValueOnce(pending.promise);
  const inFlight = select(9);
  expect(second.selectItems).toHaveBeenCalledWith([9]);
  registered.delete(second.tabID);
  expect(mainLibrarySelection(window)).toBeUndefined();
  const replacement = view(second.tabID);
  replace(replacement);
  pending.resolve(true);
  await expect(inFlight).resolves.toBe(false);
  expect(await select(10)).toBe(false);
  expect(replacement.selectItems).not.toHaveBeenCalled();
});

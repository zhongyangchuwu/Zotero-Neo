import { afterEach, expect, it, vi } from 'vitest';
import type { MainWindow } from '../../src/core/contracts';
import {
  applyMainQuickSearch,
  applyMainTagFilter,
  focusMainQuickSearch,
  mainLibrarySelection,
  mainTreeFocused,
  openMainAdvancedSearch,
} from '../../src/toolkit/main';

function view(tabID: string) {
  const search = { value: 'query', searchTextbox: { select: vi.fn() } };
  const tree = { id: `item-tree-main-default-${tabID}` };
  return {
    tabID,
    search,
    tree,
    itemsView: {
      tree: { _topDiv: tree },
      setFilter: vi.fn(async (_kind: string, _value: unknown) => {}),
      objectRowCount: 7,
    },
    tagSelector: { selectedTags: new Set(['original']) },
    getElement: (id: string) => (id === 'zotero-tb-search' ? search : null),
  };
}

function host() {
  const first = view('zotero-pane');
  const second = view('second');
  const pane = {
    libraryView: second as ReturnType<typeof view> | null,
    get itemsView() {
      return this.libraryView?.itemsView;
    },
    get tagSelector() {
      return this.libraryView?.tagSelector;
    },
    openAdvancedSearchFromQuickSearch: vi.fn(),
    selectItem: vi.fn(async (_id: number, _options?: unknown) => true),
  };
  const tabs = { selectedIsLibrary: true, selectedID: second.tabID };
  const document = { activeElement: first.tree, getElementById: first.getElement };
  const window = { ZoteroPane: pane, Zotero_Tabs: tabs, document } as unknown as MainWindow;
  return { window, pane, first, second, document, tabs };
}

afterEach(() => vi.unstubAllGlobals());

it('uses only active controls, tree and per-window search mode; an empty window owns no implicit library', async () => {
  const { window, pane, first, second, document } = host();
  vi.stubGlobal('Zotero', {
    Prefs: {
      get: () => 'global',
      getForWindow: (owner: unknown) => (owner === window ? 'window' : 'wrong'),
    },
  });
  expect(mainTreeFocused(window, 'items')).toBe(false);
  document.activeElement = second.tree;
  expect(mainTreeFocused(window, 'items')).toBe(true);
  expect(focusMainQuickSearch(window)).toBe(true);
  expect(second.search.searchTextbox.select).toHaveBeenCalledOnce();
  expect(first.search.searchTextbox.select).not.toHaveBeenCalled();
  await openMainAdvancedSearch(window);
  expect(pane.openAdvancedSearchFromQuickSearch).toHaveBeenCalledWith('query', 'window');
  await applyMainQuickSearch(window, 'narrow');
  expect(first.search.value).toBe('query');
  expect(second.itemsView.setFilter).toHaveBeenCalledWith('search', 'narrow');
  pane.libraryView = null;
  expect(focusMainQuickSearch(window)).toBe(false);
  expect(await applyMainQuickSearch(window, 'foreign')).toBe(false);
  expect(first.search.value).toBe('query');
});

it('does not project a delayed native filter into another selector or a recreated tab', async () => {
  for (const replacement of ['second', 'third']) {
    const { window, pane, second, tabs } = host();
    const pending = Promise.withResolvers<void>();
    second.itemsView.setFilter.mockReturnValueOnce(pending.promise);
    const receipt = applyMainTagFilter(window, ['mine']);
    const next = view(replacement);
    pane.libraryView = next;
    tabs.selectedID = replacement;
    pending.resolve();
    await expect(receipt).rejects.toThrow(/replaced/);
    expect(next.tagSelector.selectedTags).toEqual(new Set(['original']));
    expect(next.itemsView.setFilter).not.toHaveBeenCalled();
    expect(await applyMainTagFilter(window, ['next'])).toBe(7);
    expect(next.tagSelector.selectedTags).toEqual(new Set(['next']));
  }
});

it('pins item revelation before queueing, and refuses a misleading success from the replaced view', async () => {
  const { window, pane, second } = host();
  const select = mainLibrarySelection(window)!.selectItem!;
  const inFlight = select(9);
  expect(pane.selectItem).toHaveBeenCalledWith(9, { libraryView: second });
  pane.libraryView = view('second');
  expect(await inFlight).toBe(false);
  expect(await select(10)).toBe(false);
  expect(pane.selectItem).toHaveBeenCalledTimes(1);
});

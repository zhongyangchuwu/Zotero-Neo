import { afterEach, describe, expect, it, vi } from 'vitest';
import { libraryPane, nativeTabs } from '../fixtures/library-view';

import type { MainWindow } from '../../src/core/contracts';
import {
  applyMainTagFilter,
  currentTagSelection,
  closeSelectedMainTab,
  currentMainItem,
  cycleMainTab,
  mainNoteEditorWindows,
  mainTabList,
  selectMainTab,
  selectedMainTabID,
  selectedMainTabSnapshot,
} from '../../src/toolkit/main';

const originalZotero = Reflect.get(globalThis, 'Zotero');

afterEach(() => {
  if (originalZotero === undefined) Reflect.deleteProperty(globalThis, 'Zotero');
  else Reflect.set(globalThis, 'Zotero', originalZotero);
});

describe('main host adapter', () => {
  it('reads the native inventory and only projects metadata for the selected tab', () => {
    const primary = nativeTabs({
      selectedID: 'a',
      _tabs: [
        { id: 'a', type: 'note' },
        { id: 'b', type: 'library-unloaded' },
      ],
      selectNext() {
        this.selectedID = 'a';
      },
      selectPrev() {
        this.selectedID = 'b';
      },
    });
    const window = { Zotero_Tabs: primary } as unknown as MainWindow;

    expect(mainTabList(window).map((tab) => tab.id)).toEqual(['a', 'b']);
    Object.defineProperty(primary._tabs[1]!, 'title', {
      get() {
        throw new Error('Inactive tab metadata should not be read');
      },
    });
    const snapshot = selectedMainTabSnapshot(window);
    expect(snapshot?.id).toBe('a');
    expect(selectedMainTabSnapshot(window)).toBe(snapshot);
    Reflect.set(primary._tabs[0]!, 'title', 'note A');
    const refreshed = selectedMainTabSnapshot(window);
    expect(refreshed).not.toBe(snapshot);
    expect(refreshed?.title).toBe('note A');
    expect(selectMainTab(window, 'missing')).toBe(false);
    expect(selectMainTab(window, 'b')).toBe(true);
    expect(selectedMainTabID(window)).toBe('b');
    cycleMainTab(window, 1);
    expect(selectedMainTabID(window)).toBe('a');
    cycleMainTab(window, -1);
    expect(selectedMainTabID(window)).toBe('b');
  });

  it('lets the native tab manager decide whether the current tab may close', () => {
    const close = vi.fn();
    const tabs = nativeTabs({
      selectedID: 'pinned-reader',
      _tabs: [
        { id: 'pinned-reader', type: 'reader' },
        { id: 'note', type: 'note' },
      ],
      canClose: (id: string) => id === 'note',
      close,
    });
    const window = { Zotero_Tabs: tabs } as unknown as MainWindow;
    closeSelectedMainTab(window);
    expect(close).not.toHaveBeenCalled();
    tabs.select('note');
    closeSelectedMainTab(window);
    expect(close).toHaveBeenCalledExactlyOnceWith('note');
  });

  it('resolves a Reader or Note in its own window without borrowing library selection', () => {
    const readerItem = { id: 7 } as Zotero.Item;
    const noteItem = { id: 9 } as Zotero.Item;
    const tabs = nativeTabs({
      selectedID: 'reader',
      _tabs: [
        { id: 'reader', type: 'reader', data: { itemID: 7 } },
        { id: 'note', type: 'note', data: { itemID: 9 } },
      ],
    });
    const window = {
      Zotero_Tabs: tabs,
      ZoteroPane: { libraryView: null },
    } as unknown as MainWindow;

    Reflect.set(globalThis, 'Zotero', {
      Reader: { getByTabID: () => ({ itemID: 7 }) },
      Items: { get: (id: number) => (id === 7 ? readerItem : false) },
    });
    expect(currentMainItem(window)).toBe(readerItem);

    Reflect.set(globalThis, 'Zotero', {
      Reader: { getByTabID: () => null },
      Items: { get: (id: number) => (id === 9 ? noteItem : false) },
    });
    expect(currentMainItem(window)).toBeUndefined();
    tabs.selectedID = 'note';
    expect(currentMainItem(window)).toBe(noteItem);
  });

  it('finds the visible Main and Reader notes without claiming unrelated editable frames', () => {
    const document = {
      querySelectorAll: () => [mainFrame, unrelated, hidden],
    } as unknown as Document;
    const makeFrame = (isNote: boolean, width = 200) => ({
      ownerDocument: document,
      isConnected: true,
      getBoundingClientRect: () => ({ width, height: 300 }),
      contentWindow: {
        document: { querySelector: () => (isNote ? {} : null), body: { isContentEditable: true } },
      },
    });
    const mainFrame = makeFrame(true);
    const readerFrame = makeFrame(false);
    const hidden = makeFrame(true, 0);
    const unrelated = makeFrame(false);
    const window = {
      document,
      getComputedStyle: () => ({ visibility: 'visible' }),
      ZoteroContextPane: { context: { activeEditor: { _iframe: readerFrame } } },
    } as unknown as MainWindow;

    expect(mainNoteEditorWindows(window)).toEqual([
      mainFrame.contentWindow,
      readerFrame.contentWindow,
    ]);
  });

  it('snapshots and applies tag filters through the current items view', async () => {
    const activeRow = { tags: new Set<string>() };
    const setFilter = vi.fn(async (_type: 'tags', tags: ReadonlySet<string>) => {
      activeRow.tags = new Set(tags);
    });
    const tagSelector = {
      selectedTags: new Set<string>(),
      setTagSelection(tags: readonly string[]) {
        this.selectedTags = new Set(tags);
      },
    };
    const window = {
      ZoteroPane: libraryPane({
        itemsView: { rowCount: 4, objectRowCount: 4, collectionTreeRows: [activeRow], setFilter },
        tagSelector,
      }),
    } as unknown as MainWindow;

    await applyMainTagFilter(window, ['blue', 'green']);
    expect(currentTagSelection(window)).toEqual(['blue', 'green']);
    expect(tagSelector.selectedTags).toEqual(new Set(['blue', 'green']));

    await applyMainTagFilter(window, []);
    expect(currentTagSelection(window)).toEqual([]);
    expect(tagSelector.selectedTags).toEqual(new Set());
  });

  it('prefers active item-view filter rows over stale collection/tag-selector presentation state', () => {
    const window = {
      ZoteroPane: libraryPane({
        itemsView: { collectionTreeRows: [{ tags: new Set<string>() }] },
        getCollectionTreeRow: () => ({ tags: new Set(['stale-row']) }),
        tagSelector: { getTagSelection: () => new Set(['stale-selector']) },
      }),
    } as unknown as MainWindow;

    expect(currentTagSelection(window)).toEqual([]);
  });

  it('reads plural collection filters without reviving stale selector tags', () => {
    const rows = [{ tags: new Set(['row-active']) }, { tags: new Set(['row-active']) }];
    const window = {
      ZoteroPane: libraryPane({
        getCollectionTreeRows: () => rows,
        getCollectionTreeRow: () => {
          throw new Error('A single collection tree row is unavailable for multiple selection');
        },
        tagSelector: { getTagSelection: () => new Set(['native-selected']) },
      }),
    } as unknown as MainWindow;

    expect(currentTagSelection(window)).toEqual(['row-active']);
    for (const row of rows) row.tags.clear();
    expect(currentTagSelection(window)).toEqual([]);
  });

  it('does not resurrect stale tags when the rendered view has no active rows', () => {
    const window = {
      ZoteroPane: libraryPane({
        itemsView: { collectionTreeRows: [] },
        getCollectionTreeRows: () => [{ tags: new Set(['stale-row']) }],
        tagSelector: { getTagSelection: () => new Set(['stale-selector']) },
      }),
    } as unknown as MainWindow;

    expect(currentTagSelection(window)).toEqual([]);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCollectionTransactionDB } from '../fixtures/collection-transactions';
import { libraryPane } from '../fixtures/library-view';
import type { ItemTargetSet } from '../../src/core/item-target';
import type { AppLanguage } from '../../src/i18n';
import { MAIN_ITEM_TARGET } from '../../src/main/main-item-target';
import { ModuleHost } from '../../src/core/module-host';
import { createCollectionsModule } from '../../src/modules/collections';
import type { MainNavigation } from '../../src/main/navigation';
import { FuzzyPicker } from '../../src/main/picker';
import { SelectionStore } from '../../src/modules/worksets/selection-store';
import { captureMainLibrary } from '../../src/toolkit/main';
import { createPickerHarness, pickerKey } from './feature-panel-harness';
import { pickerModel } from './native-picker-host';

vi.mock('../../src/platform/native-ui', async () => import('./native-picker-host'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function workflowHarness(language: AppLanguage = 'en') {
  vi.useFakeTimers();
  const { window, session, cleanups } = createPickerHarness();
  session.activePanel = 'items';
  const selection = new SelectionStore();
  const library = {
    libraryID: 1,
    name: 'My library',
    editable: true,
    archived: false,
    libraryType: 'user',
    updateCollections: vi.fn(async () => undefined),
  };
  const libraries = new Map([[1, library]]);
  const collections = new Map<number, NativeCollection>();
  let nextID = 30;
  class NativeCollection {
    id = 0;
    libraryID = 1;
    name = '';
    parentID: number | false = false;
    deleted = false;
    constructor(values?: { libraryID: number; name: string }) {
      Object.assign(this, values);
    }
    getDescendents() {
      return [...collections.values()].filter((collection) => collection.parentID === this.id);
    }
    save = vi.fn(async (_options?: unknown) => {
      if (this.id) return true;
      this.id = nextID++;
      collections.set(this.id, this);
      return this.id;
    });
    reload = vi.fn(async () => undefined);
  }
  for (const [id, name, parentID] of [
    [10, 'Source', false],
    [11, 'Nested', 10],
    [20, 'Destination', false],
  ] as const) {
    const collection = new NativeCollection();
    Object.assign(collection, { id, name, parentID });
    collections.set(id, collection);
  }
  const replaceCollection = (id: number) => {
    const collection = collections.get(id)!;
    collections.set(
      id,
      Object.assign(Object.create(Object.getPrototypeOf(collection)), collection),
    );
  };
  const makeItem = (id: number, memberships: number[]) => {
    const direct = new Set(memberships);
    return {
      id,
      libraryID: 1,
      deleted: false,
      isTopLevelItem: () => true,
      isEditable: () => true,
      isRegularItem: () => true,
      getCollections: () => [...direct],
      getCreators: () => [],
      getField: (field: string) => (field === 'title' ? `Paper ${id}` : ''),
      addToCollection: vi.fn((collectionID: number) => direct.add(collectionID)),
      removeFromCollection: vi.fn((collectionID: number) => direct.delete(collectionID)),
      hasChanged: () => false,
      save: vi.fn(async () => true),
      loadAllData: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
    } as unknown as Zotero.Item;
  };
  const first = makeItem(1, [10]);
  const second = makeItem(2, [11]);
  const cursor = makeItem(3, []);
  const items = new Map([
    [first.id, first],
    [second.id, second],
  ]);
  const scopeSelection = { count: 1, focused: 0, selected: new Set([0]) };
  const scopeRows = [
    { id: 'C10', ref: { libraryID: 1 } },
    { id: 'C20', ref: { libraryID: 1 } },
  ];
  const selectItem = vi.fn();
  Object.assign(window, {
    ZoteroPane: libraryPane({
      collectionsView: {
        selection: scopeSelection,
        getRow: (index: number) => scopeRows[index],
        getRowIndexByID: (id: string) => scopeRows.findIndex((row) => row.id === id),
      },
      getSelectedItems: () => [cursor],
      itemsView: {
        rowCount: 2,
        selection: { focused: 0 },
        getRow: (index: number) =>
          [
            { isObjectRow: true, ref: cursor },
            { isObjectRow: true, ref: first },
          ][index],
        getRowIndexByID: (id: number) => {
          const index = [cursor, first].findIndex((item) => item.id === id);
          return index < 0 ? false : index;
        },
      },
      selectItem,
    }),
  });
  class NativeSearch {
    text = '';
    addCondition(field: string, _operator: string, value?: unknown) {
      if (field === 'quicksearch-titleCreatorYear') this.text = String(value);
    }
    async getSQL() {
      return 'SELECT itemID FROM items';
    }
    async getSQLParams() {
      return [this.text];
    }
  }
  const columnQueryAsync = vi.fn(async (_sql: string, params: unknown[]) =>
    [...items.values()]
      .filter((item) => String(item.getField('title')).includes(String(params[0])))
      .slice(0, Number(params.at(-1)))
      .map((item) => item.id),
  );
  const getAll = vi.fn(() => {
    throw new Error('Must not load the entire library');
  });
  const database = createCollectionTransactionDB();
  const transaction = database.executeTransaction;
  vi.stubGlobal('Zotero', {
    Collection: NativeCollection,
    Collections: {
      get: (id: number) => collections.get(id) ?? false,
      getByLibrary: (id: number) =>
        [...collections.values()].filter((collection) => collection.libraryID === id),
      getByParent: (id: number) =>
        [...collections.values()].filter((collection) => collection.parentID === id),
    },
    Items: {
      get: (id: number) => items.get(id) ?? (id === cursor.id ? cursor : false),
      getAsync: async (ids: number[]) => ids.flatMap((id) => items.get(id) ?? []),
      getAll,
      loadDataTypes: vi.fn(async () => undefined),
    },
    Libraries: { userLibraryID: 1, get: (id: number) => libraries.get(id) ?? false },
    Search: NativeSearch,
    DB: Object.assign(database, { columnQueryAsync }),
    getString: () => 'Name',
  });
  const prompt = vi.fn((_window, _title, _label, value: { value: string }) => {
    value.value = 'Created collection';
    return true;
  });
  const nativeConfirm = vi.fn(() => true);
  vi.stubGlobal('Services', {
    focus: { focusedWindow: null },
    prompt: { prompt, confirm: nativeConfirm },
  });
  const status = vi.fn();
  const navigation = { status, panel: () => session.activePanel } as unknown as MainNavigation;
  const logger = { debug: vi.fn(), diagnostic: vi.fn() };
  const picker = new FuzzyPicker(
    logger,
    navigation,
    undefined,
    undefined,
    (candidate) => candidate === session && !candidate.cleanup.disposed,
  );
  const opened = vi.spyOn(picker, 'open');
  const navigate = vi.fn(async () => undefined);
  const host = new ModuleHost(logger, () => session.window === window);
  const captureCurrent = () => {
    const owner = session.picker;
    const { open } = owner;
    const ownsView = captureMainLibrary(window);
    return () =>
      ownsView() && session.window === window && session.picker === owner && owner.open === open;
  };
  const actions = host.activate('collections', (scope) =>
    createCollectionsModule(scope, {
      window,
      logger,
      language: () => language,
      status: (message) => status(session, message),
      navigate,
      captureCurrent,
      choose: (source, confirm, options) => {
        if (session.picker.open) return null;
        const confirmMany = options?.confirmMany;
        const opening = picker.open(window, session, 'collections', {
          source,
          layout: options?.layout,
          multiSelect: options?.multiSelect,
          confirmMany: confirmMany
            ? (candidates) => confirmMany(candidates, isCurrent, session.picker.committedQuery)
            : undefined,
          confirm: (candidate) => confirm(candidate, isCurrent, session.picker.committedQuery),
        });
        const owner = session.picker;
        const isCurrent = () =>
          session.window === window &&
          session.picker.open &&
          session.picker === owner &&
          owner.ownsView?.() === true &&
          session.picker.scope === 'collections';
        void opening;
        return () => {
          if (
            session.picker.open &&
            session.picker === owner &&
            session.picker.scope === 'collections'
          )
            picker.close(session);
        };
      },
    }),
  );
  let resolved: ItemTargetSet = {
    source: 'main',
    items: [first],
    total: 1,
    missing: 0,
    presentation: { origin: 'selection', outsideCurrentList: 0 },
  };
  const resolveTargets = () => resolved;
  const request = { source: 'main' as const, label: 'context item' as const, resolveTargets };
  const start = async (action: () => void) => {
    action();
    await opened.mock.results.at(-1)?.value;
  };
  const input = (text: string) => {
    const field = session.picker.input as HTMLInputElement & { emit(type: string): void };
    field.value = text;
    field.emit('input');
  };
  const highlight = async (id: string | number) => {
    await vi.waitFor(() =>
      expect(session.picker.filtered.some((candidate) => candidate.id === id)).toBe(true),
    );
    session.picker.selected = session.picker.filtered.findIndex((candidate) => candidate.id === id);
  };
  const mark = async (id: number) => {
    await highlight(id);
    picker.onKeyDown(pickerKey('Tab', session.picker.input), window, session);
  };
  const confirm = async (id: string | number) => {
    await highlight(id);
    picker.onKeyDown(pickerKey('Enter', session.picker.input), window, session);
    await session.picker.queue;
  };
  return {
    window,
    session,
    selection,
    cleanups,
    host,
    request,
    actions,
    picker,
    start,
    input,
    mark,
    confirm,
    navigate,
    status,
    first,
    second,
    items,
    collections,
    replaceCollection,
    library,
    libraries,
    scopeSelection,
    scopeRows,
    prompt,
    nativeConfirm,
    columnQueryAsync,
    getAll,
    selectItem,
    transaction,
    opened,
    resolveTargets,
    targets: (value: ItemTargetSet) => {
      resolved = value;
    },
  };
}

describe('collection workflows', () => {
  it('adds the Reader context item through the Reader contribution', async () => {
    const h = workflowHarness();
    h.targets({ source: 'reader', items: [h.second], total: 1, missing: 0 });
    await h.start(() =>
      h.actions.add({
        source: 'reader',
        label: 'context item',
        resolveTargets: h.resolveTargets,
      }),
    );
    expect(h.session.picker.provider?.title).toBe('Add to collection · 1 item');
    expect(pickerModel(h.session).target).toMatchObject({
      summary: expect.stringContaining('Current Reader item'),
      names: 'Paper 2',
      workset: false,
    });
    expect(pickerModel(h.session).worksetHint).toBeUndefined();
    await h.confirm(20);
    expect(h.second.getCollections()).toEqual([11, 20]);
    expect(h.first.getCollections()).toEqual([10]);
  });

  it('shows only key hints when organizing the current item in the personal library', async () => {
    const h = workflowHarness();
    h.targets({
      source: 'main',
      items: [h.first],
      total: 1,
      missing: 0,
      presentation: { origin: 'cursor', outsideCurrentList: 0 },
    });
    await h.start(() => h.actions.add(h.request));
    expect(pickerModel(h.session).shortcutHelp).toBe(
      '↑↓ Move · Tab Mark · Enter Activate · Esc Close',
    );
  });
  it('shows normalized Main selection context and writes it instead of the different cursor target', async () => {
    const h = workflowHarness();
    h.selection.add({ libraryID: 1, itemID: h.first.id });
    h.selection.add({ libraryID: 1, itemID: h.second.id });
    const targets = MAIN_ITEM_TARGET.resolve(h.window, h.selection);
    expect(targets.presentation).toEqual({
      origin: 'selection',
      outsideCurrentList: 1,
    });
    h.targets(targets);

    await h.start(() => h.actions.add(h.request));
    expect(h.session.picker.provider?.title).toBe('Add to collection · 2 items selected');
    expect(pickerModel(h.session).target).toEqual({
      summary: 'Neo work set · Items: 2 · Outside current list: 1',
      names: 'Paper 1 · Paper 2',
      workset: true,
    });
    await h.confirm(20);

    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.second.getCollections()).toEqual([11, 20]);
    expect(h.status).toHaveBeenLastCalledWith(h.session, '✓ Items added to collection: 2');
    const cursor = Zotero.Items.get(3);
    expect(cursor && cursor.getCollections()).toEqual([]);
  });

  it('uses normalized top-level count and mutation targets for collections', async () => {
    const h = workflowHarness();
    Reflect.set(h.second, 'isAttachment', () => true);
    Reflect.set(h.second, 'parentItemID', h.first.id);
    h.selection.add({ libraryID: 1, itemID: h.first.id });
    h.selection.add({ libraryID: 1, itemID: h.second.id });
    const targets = MAIN_ITEM_TARGET.resolve(h.window, h.selection);

    expect(targets.total).toBe(2);
    expect(targets.items).toEqual([h.first]);
    expect(targets.presentation).toEqual({
      origin: 'selection',
      outsideCurrentList: 0,
    });
    h.targets(targets);
    await h.start(() => h.actions.add(h.request));
    expect(h.session.picker.provider?.title).toBe('Add to collection · 1 item');
    expect(pickerModel(h.session).target).toMatchObject({
      summary: 'Neo work set · Items: 1 · Outside current list: 0',
      names: 'Paper 1',
    });
    await h.confirm(20);

    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.second.getCollections()).toEqual([11]);
  });

  it('shows the Main target on collection removal and removes only the workset membership', async () => {
    const h = workflowHarness();
    h.first.addToCollection(20);
    h.second.addToCollection(20);
    h.selection.add({ libraryID: 1, itemID: h.first.id });
    h.selection.add({ libraryID: 1, itemID: h.second.id });
    h.targets(MAIN_ITEM_TARGET.resolve(h.window, h.selection));

    await h.start(() => h.actions.remove(h.request));
    expect(h.session.picker.provider?.title).toBe('Remove from collection · 2 items selected');
    expect(pickerModel(h.session).target).toMatchObject({
      summary: 'Neo work set · Items: 2 · Outside current list: 1',
      names: 'Paper 1 · Paper 2',
    });
    await h.confirm(20);

    expect(h.first.getCollections()).toEqual([10]);
    expect(h.second.getCollections()).toEqual([11]);
    const cursor = Zotero.Items.get(3);
    expect(cursor && cursor.getCollections()).toEqual([]);
  });

  it.each(['add', 'remove'] as const)(
    'applies %s to all marked collections and keeps the Neo selection',
    async (action) => {
      const h = workflowHarness();
      if (action === 'remove') {
        h.first.addToCollection(11);
        h.first.addToCollection(20);
        h.second.addToCollection(20);
      }
      h.selection.add({ libraryID: 1, itemID: h.first.id });
      h.selection.add({ libraryID: 1, itemID: h.second.id });
      h.targets(MAIN_ITEM_TARGET.resolve(h.window, h.selection));
      const selection = h.selection.values();

      await h.start(() => h.actions[action](h.request));
      expect(pickerModel(h.session)).toMatchObject({ panes: 1, multiSelect: true });
      const root = h.session.picker.overlay?.children[0] as HTMLElement | undefined;
      expect(root?.dataset.pickerCompact).toBe('true');
      await h.mark(11);
      await h.mark(20);
      await h.confirm(10);

      const add = action === 'add';
      expect(h.first.getCollections()).toEqual(add ? [10, 11, 20] : [10]);
      expect(h.second.getCollections()).toEqual(add ? [11, 20] : []);
      expect(h.first.save).toHaveBeenCalledTimes(2);
      expect(h.second.save).toHaveBeenCalledTimes(add ? 1 : 2);
      expect(h.nativeConfirm).not.toHaveBeenCalled();
      expect(h.status).toHaveBeenCalledTimes(1);
      expect(h.status).toHaveBeenLastCalledWith(
        h.session,
        `✓ Collections: 2 · Memberships updated: ${add ? 3 : 4} · Skipped: ${add ? 1 : 0} · Failed: 0`,
      );
      expect(h.session.picker.open).toBe(false);
      expect(h.selection.values()).toEqual(selection);
    },
  );

  it('reports one partial summary and continues after an item save and destination fail', async () => {
    const h = workflowHarness();
    h.first.removeFromCollection(10);
    h.selection.add({ libraryID: 1, itemID: h.first.id });
    h.selection.add({ libraryID: 1, itemID: h.second.id });
    h.targets(MAIN_ITEM_TARGET.resolve(h.window, h.selection));
    const selection = h.selection.values();

    await h.start(() => h.actions.add(h.request));
    await h.mark(10);
    await h.mark(11);
    await h.mark(20);
    vi.mocked(h.second.save).mockRejectedValueOnce(new Error('write failed'));
    h.collections.delete(11);
    await h.confirm(20);

    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.second.getCollections()).toEqual([11, 20]);
    expect(h.status).not.toHaveBeenCalled();
    expect(pickerModel(h.session).status).toBe(
      'Collections: 3 · Memberships updated: 3 · Skipped: 2 · Failed: 1',
    );
    expect(h.session.picker.open).toBe(true);
    await vi.waitFor(() =>
      expect(h.session.picker.filtered.map(({ id }) => id)).toEqual([10, 20, 'create']),
    );
    const model = pickerModel(h.session);
    expect(model.marked).toEqual([0, 1]);
    expect(model.rows[0]?.columns?.[2]?.text).toBe('1/2');
    expect(model.rows[1]?.columns?.[2]?.text).toBe('2/2 ✓');
    expect(h.selection.values()).toEqual(selection);
  });

  it('cancels collection target choice without writing to the Main selection', async () => {
    const h = workflowHarness();
    h.selection.add({ libraryID: 1, itemID: h.first.id });
    h.selection.add({ libraryID: 1, itemID: h.second.id });
    h.targets(MAIN_ITEM_TARGET.resolve(h.window, h.selection));

    await h.start(() => h.actions.add(h.request));
    h.picker.onKeyDown(pickerKey('Escape', h.session.picker.input), h.window, h.session);

    expect(h.first.getCollections()).toEqual([10]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('continuously adds to the frozen active collection without selecting items, clearing Selection, or loading the library', async () => {
    const h = workflowHarness();
    h.selection.add({ libraryID: 1, itemID: 1 });
    await h.start(() => h.actions.addItems());
    expect(h.session.picker.filtered.find((candidate) => candidate.id === 1)?.meta).toContain(
      'Already',
    );
    await h.confirm(1);
    expect(h.first.save).not.toHaveBeenCalled();
    h.scopeSelection.selected = new Set([1]);
    h.scopeSelection.focused = 1;
    await h.confirm(2);
    expect(h.second.getCollections()).toEqual([11, 10]);
    expect(h.session.picker.open).toBe(true);
    expect(pickerModel(h.session).status).toContain('Current filters remain unchanged');
    expect(h.selection.values()).toEqual([{ libraryID: 1, itemID: 1 }]);
    expect(h.selectItem).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.getAll).not.toHaveBeenCalled();
    expect(h.columnQueryAsync.mock.calls[0]?.[1].at(-1)).toBe(100);
    h.picker.onKeyDown(pickerKey('Escape', h.session.picker.input), h.window, h.session);
    expect(h.session.picker.open).toBe(false);
    expect(h.second.getCollections()).toEqual([11, 10]);
  });

  it('refuses an item that disappears while native rendering data is loading', async () => {
    const h = workflowHarness();
    const entered = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    vi.mocked(h.second.loadAllData).mockImplementationOnce(() => {
      entered.resolve();
      return loading.promise;
    });
    await h.start(() => h.actions.addItems());
    h.input('Paper 2');
    await vi.waitFor(() => {
      expect(pickerModel(h.session).loading).toBe(false);
      expect(h.session.picker.filtered.map((candidate) => candidate.id)).toEqual([2]);
    });
    const confirmation = h.confirm(2);
    await entered.promise;
    h.items.delete(h.second.id);
    loading.resolve();
    await confirmation;

    expect(h.second.getCollections()).toEqual([11]);
    expect(h.session.picker.open).toBe(true);
    expect(h.session.picker.input?.value).toBe('Paper 2');
    expect(pickerModel(h.session).status).toContain('Could not complete the action for “Paper 2”');
  });

  it('does not write to a same-ID item that replaces the displayed candidate', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.addItems());
    const addToCollection = vi.fn();
    h.items.set(
      2,
      Object.assign(Object.create(Object.getPrototypeOf(h.second)), h.second, {
        addToCollection,
      }),
    );

    await h.confirm(2);

    expect(addToCollection).not.toHaveBeenCalled();
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.session.picker.open).toBe(true);
  });

  it('does not add a different native item returned for the selected item ID', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.addItems());
    const cursor = Zotero.Items.get(3);
    if (!cursor) throw new Error('Missing test item');
    h.items.set(2, cursor);

    await h.confirm(2);

    expect(cursor.getCollections()).toEqual([]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('rejects a coerced collection ID and never accepts create in the removal workflow', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.remove(h.request));
    const confirm = h.session.picker.options!.confirm!;

    await confirm({ id: '0xa', title: 'Source', search: 'Source' }, false);
    await confirm({ id: 'create', title: 'New', search: '', collectionCandidate: 'create' }, false);
    await confirm(
      { id: 'root', title: 'Root', search: 'root', collectionCandidate: 'root' },
      false,
    );

    expect(h.first.getCollections()).toEqual([10]);
    expect(h.collections.size).toBe(3);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('does not write to a same-ID collection that replaces the displayed destination', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    h.replaceCollection(20);

    await h.confirm(20);

    expect(h.first.getCollections()).toEqual([10]);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(pickerModel(h.session).status).toContain('This collection is no longer available');
  });

  it('does not transfer a marked destination to a replacement on partial-batch refresh', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    vi.mocked(h.first.save).mockImplementationOnce(async () => {
      h.replaceCollection(20);
      return true;
    });
    await h.mark(11);
    await h.mark(20);

    await h.confirm(11);
    expect(h.session.picker.open).toBe(true);
    await vi.waitFor(() => expect(pickerModel(h.session).loading).toBe(false));
    await h.confirm(11);

    expect(h.first.getCollections()).toEqual([10, 11]);
    expect(h.transaction).toHaveBeenCalledTimes(2);
  });

  it('does not add an item when its window closes while native item data is loading', async () => {
    const h = workflowHarness();
    const entered = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    vi.mocked(h.second.loadAllData).mockImplementationOnce(() => {
      entered.resolve();
      return loading.promise;
    });
    await h.start(() => h.actions.addItems());
    const confirmation = h.confirm(2);
    await entered.promise;
    Reflect.set(h.window, 'closed', true);
    loading.resolve();
    await confirmation;

    expect(h.second.getCollections()).toEqual([11]);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.status).not.toHaveBeenCalled();
  });

  it('retains query and candidate on a failed addition and rejects changed permissions before save', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.addItems());
    h.input('Paper 2');
    await vi.waitFor(() =>
      expect(h.session.picker.filtered.map((candidate) => candidate.id)).toEqual([2]),
    );
    vi.mocked(h.second.save).mockRejectedValueOnce(new Error('disk unavailable'));
    await h.confirm(2);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.session.picker.open).toBe(true);
    expect(h.session.picker.input?.value).toBe('Paper 2');
    expect(pickerModel(h.session).status).toBe(
      '✗ No items added to the collection · Skipped 1 (1 failed)',
    );
    h.library.editable = false;
    await h.confirm(2);
    expect(h.second.save).toHaveBeenCalledTimes(1);
    expect(pickerModel(h.session).status).toContain('read-only');
  });

  it('moves only direct source members and refuses a changed active source at confirmation', async () => {
    const h = workflowHarness();
    h.targets({
      source: 'main',
      items: [h.first, h.second],
      total: 2,
      missing: 0,
      presentation: { origin: 'selection', outsideCurrentList: 0 },
    });
    await h.start(() => h.actions.moveItems(h.request));
    h.scopeSelection.selected = new Set([1]);
    h.scopeSelection.focused = 1;
    await h.confirm(20);
    expect(h.first.getCollections()).toEqual([10]);
    expect(h.session.picker.open).toBe(true);
    expect(pickerModel(h.session).status).toContain('The source collection changed');
    h.scopeSelection.selected = new Set([0]);
    h.scopeSelection.focused = 0;
    await h.confirm(20);
    expect(h.first.getCollections()).toEqual([20]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Items moved: 1 · Skipped 1 (1 not directly assigned to the source)',
    );
  });

  it('scopes a mixed-library add to the writable active library and reports the skipped items', async () => {
    const h = workflowHarness();
    h.libraries.set(2, { ...h.library, libraryID: 2, name: 'Group Library', libraryType: 'group' });
    Reflect.set(h.second, 'libraryID', 2);
    h.targets({
      source: 'main',
      items: [h.second, h.first],
      total: 3,
      missing: 1,
      presentation: { origin: 'selection', outsideCurrentList: 1 },
    });
    await h.start(() => h.actions.add(h.request));
    expect(pickerModel(h.session).shortcutHelp).toContain('Library: My library');
    expect(pickerModel(h.session).target).toMatchObject({
      summary: expect.stringContaining('Eligible: 1'),
      names: 'Paper 1',
    });
    await h.confirm(20);
    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.second.save).not.toHaveBeenCalled();
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Items added to collection: 1 · Skipped 2 (2 unavailable or read-only)',
    );
  });

  it('reports a localized all-skipped result without opening a picker or saving', () => {
    const h = workflowHarness('zh-CN');
    h.library.editable = false;
    h.actions.add(h.request);
    expect(h.opened).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '✗ 未将条目加入分类，跳过 1 项（1 项不可用或只读）',
    );
  });

  it('keeps healthy items actionable when another item’s membership inventory throws', async () => {
    const h = workflowHarness();
    Reflect.set(h.second, 'getCollections', () => {
      throw new Error('private diagnostic detail');
    });
    h.targets({
      source: 'main',
      items: [h.first, h.second],
      total: 2,
      missing: 0,
      presentation: { origin: 'selection', outsideCurrentList: 0 },
    });
    await h.start(() => h.actions.add(h.request));
    await h.confirm(20);
    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.second.save).not.toHaveBeenCalled();
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Items added to collection: 1 · Skipped 1 (1 failed)',
    );
  });

  it('keeps explicit creation mutation-free on cancel and restores the original membership query', async () => {
    const h = workflowHarness();
    h.prompt.mockReturnValueOnce(false);
    await h.start(() => h.actions.add(h.request));
    h.input('Destination');
    await h.confirm('create');
    expect(h.session.picker.provider?.title).toContain('choose parent');
    expect(pickerModel(h.session)).toMatchObject({ panes: 1, multiSelect: false });
    await h.confirm('root');
    expect(h.collections.size).toBe(3);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.session.picker.input?.value).toBe('Destination');
    expect(pickerModel(h.session)).toMatchObject({ panes: 1, multiSelect: true });
    expect(h.session.picker.filtered.map((candidate) => candidate.id)).toEqual([20, 'create']);
    expect(h.first.getCollections()).toEqual([10]);
  });

  it('never treats retained membership and parent rows as choices for each other', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    const { confirm } = h.session.picker.options!;
    const destination = h.session.picker.filtered.find((row) => row.id === 20)!;
    await h.confirm('create');
    const parent = h.session.picker.filtered.find((row) => row.id === 20)!;

    await confirm!(destination, false);
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.collections.size).toBe(3);

    h.prompt.mockReturnValueOnce(false);
    await h.confirm(20);
    await confirm!(parent, false);
    expect(h.first.getCollections()).toEqual([10]);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.session.picker.open).toBe(true);
  });

  it.each(['create', 'create-and-add'] as const)(
    'does not open a confirmation after %s retires inside the name prompt',
    async (workflow) => {
      const h = workflowHarness();
      await h.start(() => (workflow === 'create' ? h.actions.create() : h.actions.add(h.request)));
      if (workflow === 'create-and-add') await h.confirm('create');
      h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
        value.value = 'Retired name';
        h.host.dispose();
        return true;
      });
      const feedback = h.status.mock.calls.length;

      await h.confirm('root');

      expect(h.nativeConfirm).not.toHaveBeenCalled();
      expect(h.transaction).not.toHaveBeenCalled();
      expect([...h.collections.values()].map((collection) => collection.name)).toEqual([
        'Source',
        'Nested',
        'Destination',
      ]);
      expect(h.first.getCollections()).toEqual([10]);
      expect(h.session.picker.open).toBe(false);
      expect(h.status.mock.calls.slice(feedback)).toEqual([]);
    },
  );

  it('creates under the chosen parent and adds the frozen targets only after explicit final confirmation', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    await h.confirm('create');
    expect(pickerModel(h.session).target?.names).toBe('Paper 1');
    await h.confirm(20);
    expect(h.nativeConfirm).toHaveBeenCalledWith(
      h.window,
      expect.any(String),
      expect.stringContaining('Neo work set · Items: 1 · Outside current list: 0 — Paper 1'),
    );
    const created = [...h.collections.values()].find(
      (collection) => collection.name === 'Created collection',
    );
    expect(created?.parentID).toBe(20);
    expect(h.first.getCollections()).toEqual([10, created!.id]);
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.session.picker.open).toBe(false);
  });

  it('does not ask to create and add after the target selection changes inside the name prompt', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    await h.confirm('create');
    h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
      value.value = 'Wrong selection';
      h.targets({ ...h.resolveTargets(), items: [h.second] });
      return true;
    });

    await h.confirm('root');

    expect(h.nativeConfirm).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.first.getCollections()).toEqual([10]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(pickerModel(h.session).status).toContain('The selection changed');
  });

  it('creates and adds the live subset when an original target disappears during confirmation', async () => {
    const h = workflowHarness();
    h.targets({
      source: 'main',
      items: [h.first, h.second],
      total: 2,
      missing: 0,
      presentation: { origin: 'selection', outsideCurrentList: 0 },
    });
    h.nativeConfirm.mockImplementationOnce(() => {
      expect(h.collections.size).toBe(3);
      h.items.delete(h.second.id);
      return true;
    });
    await h.start(() => h.actions.add(h.request));
    await h.confirm('create');
    await h.confirm(20);
    const created = [...h.collections.values()].find(
      (collection) => collection.name === 'Created collection',
    );
    expect(created?.parentID).toBe(20);
    expect(h.first.getCollections()).toEqual([10, created!.id]);
    expect(h.second.save).not.toHaveBeenCalled();
    expect(h.status).toHaveBeenLastCalledWith(
      h.session,
      '→ Items added to collection: 1 · Skipped 1 (1 unavailable or read-only)',
    );
  });

  it('rejects a source-surface change even when item IDs are unchanged', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    h.targets({ source: 'reader', items: [h.first], total: 1, missing: 0 });
    await h.confirm(20);
    expect(h.first.save).not.toHaveBeenCalled();
    expect(h.session.picker.open).toBe(true);
    expect(pickerModel(h.session).status).toContain('The selection changed');
  });

  it('finds read-only collections without navigating on preview or cancel, and navigates only on confirmation', async () => {
    const h = workflowHarness();
    h.library.editable = false;
    const tree = h.window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'div',
    ) as HTMLElement;
    tree.id = 'collection-tree';
    tree.focus();
    const items = h.window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'div',
    ) as HTMLElement;
    items.id = 'item-tree-main-default';
    const recordedPanels: string[] = [];
    h.navigate.mockImplementationOnce(async () => {
      items.focus();
      h.session.activePanel = 'items';
      recordedPanels.push(h.session.activePanel);
    });
    await h.start(() => h.actions.find());
    expect(pickerModel(h.session)).toMatchObject({ panes: 2, multiSelect: false });
    h.input('Destination');
    expect(h.navigate).not.toHaveBeenCalled();
    h.picker.onKeyDown(pickerKey('Escape', h.session.picker.input), h.window, h.session);
    expect(h.navigate).not.toHaveBeenCalled();
    await h.start(() => h.actions.find());
    await h.confirm(20);
    expect(h.navigate).toHaveBeenCalledWith(20);
    expect(h.window.document.activeElement).toBe(items);
    expect(h.session.activePanel).toBe('items');
    expect(recordedPanels).toEqual(['items']);
  });

  it('does not navigate when the native collection lookup returns a different identity', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.find());
    h.collections.set(20, h.collections.get(11)!);

    await h.confirm(20);

    expect(h.navigate).not.toHaveBeenCalled();
    expect(pickerModel(h.session).status).toContain('This collection is no longer available');
  });

  it('chooses a source and then a destination without including the source or its descendants', async () => {
    const h = workflowHarness();
    const tree = h.window.document.createElementNS(
      'http://www.w3.org/1999/xhtml',
      'div',
    ) as HTMLElement;
    tree.id = 'collection-tree';
    Reflect.set(Reflect.get(h.window, 'ZoteroPane').libraryView.collectionsView, 'tree', {
      _topDiv: tree,
    });
    tree.focus();
    h.scopeSelection.selected = new Set([1]);
    await h.start(() => h.actions.move());
    expect(pickerModel(h.session)).toMatchObject({
      panes: 1,
      multiSelect: false,
      title: 'Move collection · choose source',
    });
    expect(pickerModel(h.session).rows[0]?.text).toBe('Source');
    await h.confirm(10);
    expect(pickerModel(h.session)).toMatchObject({ panes: 1, multiSelect: false });
    expect(h.collections.get(10)?.parentID).toBeFalsy();
    expect(h.session.picker.filtered.map((candidate) => candidate.id)).toEqual(['root', 20]);
    await h.confirm(20);
    expect(h.collections.get(10)?.parentID).toBe(20);
    expect(h.first.getCollections()).toEqual([10]);
  });

  it('does not start mutations on ambiguous active scopes or after module retirement', async () => {
    const h = workflowHarness();
    h.scopeSelection.count = 2;
    h.scopeSelection.selected = new Set([0, 1]);
    h.actions.addItems();
    h.actions.rename();
    h.actions.removeCollection();
    expect(h.opened).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.nativeConfirm).not.toHaveBeenCalled();
    h.scopeSelection.count = 1;
    h.scopeSelection.selected = new Set([0]);
    await h.start(() => h.actions.addItems());
    const oldInput = h.session.picker.input;
    h.host.dispose();
    h.picker.onKeyDown(pickerKey('Enter', oldInput), h.window, h.session);
    await h.session.picker.queue;
    expect(h.first.save).not.toHaveBeenCalled();
    expect(h.second.save).not.toHaveBeenCalled();
  });

  it.each(['direct', 'batch'] as const)(
    'rejects a retained %s confirmation after retirement without writing',
    async (mode) => {
      const h = workflowHarness();
      await h.start(() => h.actions.add(h.request));
      const { options, filtered } = h.session.picker;
      const { confirm, confirmMany } = options!;
      const candidate = filtered.find((item) => item.id === 20)!;
      const other = filtered.find((item) => item.id === 11)!;
      h.host.dispose();
      await expect(
        Promise.resolve().then(() =>
          mode === 'batch' ? confirmMany!([candidate, other], false) : confirm!(candidate, false),
        ),
      ).rejects.toThrow();
      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.first.getCollections()).toEqual([10]);
      expect(h.actions.add(h.request)).toBe(false);
    },
  );

  it.each(['direct', 'batch'] as const)(
    'rolls back a %s membership save on retirement without starting another',
    async (mode) => {
      const h = workflowHarness();
      const entered = Promise.withResolvers<void>();
      const saving = Promise.withResolvers<void>();
      const save = vi.mocked(h.first.save).getMockImplementation()!;
      vi.mocked(h.first.save).mockImplementationOnce(async () => {
        entered.resolve();
        await saving.promise;
        return save();
      });
      await h.start(() => h.actions.add(h.request));
      if (mode === 'batch') {
        await h.mark(20);
        await h.mark(11);
      }
      const confirmation = h.confirm(20);
      await entered.promise;
      h.host.dispose();
      saving.resolve();
      await confirmation;
      expect(h.first.getCollections()).toEqual([10]);
      expect(h.first.reload).toHaveBeenCalled();
      expect(h.transaction).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['picker closes', 'collection view is replaced'] as const)(
    'settles an admitted membership on the exact host when the %s',
    async (change) => {
      const h = workflowHarness();
      const entered = Promise.withResolvers<void>();
      const saving = Promise.withResolvers<void>();
      vi.mocked(h.first.save).mockImplementationOnce(async () => {
        entered.resolve();
        await saving.promise;
        return true;
      });
      await h.start(() => h.actions.add(h.request));
      const confirmation = h.confirm(20);
      await entered.promise;

      if (change === 'picker closes') {
        h.picker.close(h.session);
      } else {
        const pane = Reflect.get(h.window, 'ZoteroPane');
        Reflect.set(pane, 'collectionsView', { ...pane.collectionsView });
      }
      saving.resolve();
      await confirmation;

      expect(h.first.getCollections()).toEqual(change === 'picker closes' ? [10, 20] : [10]);
      expect(h.status).not.toHaveBeenCalled();
    },
  );

  it('does not admit a retained marked submission while a single membership save is pending', async () => {
    const h = workflowHarness();
    const entered = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    vi.mocked(h.first.save).mockImplementationOnce(async () => {
      entered.resolve();
      await saving.promise;
      return true;
    });
    await h.start(() => h.actions.add(h.request));
    const { confirmMany } = h.session.picker.options!;
    const retained = h.session.picker.filtered.find(({ id }) => id === 11)!;
    const confirmation = h.confirm(20);
    await entered.promise;
    const rejected = expect(confirmMany!([retained], false)).rejects.toThrow();
    saving.resolve();

    await confirmation;
    await rejected;

    expect(h.first.getCollections()).toEqual([10, 20]);
    expect(h.transaction).toHaveBeenCalledTimes(1);
  });

  it('retains ownership of an open picker when another request finds it busy', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    h.actions.add(h.request);
    h.host.dispose();
    expect(h.session.picker.open).toBe(false);
  });

  it('does not close a replacement picker when the old module retires', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.add(h.request));
    const source = h.session.picker.provider!;
    h.picker.close(h.session);
    await h.picker.open(h.window, h.session, 'all', { source });
    const owner = h.session.picker;
    h.host.dispose();
    expect(h.session.picker.open).toBe(true);
    expect(h.session.picker).toBe(owner);
    expect(h.session.picker.provider).toBe(source);
  });

  it('creates only under an explicitly chosen parent and leaves existing memberships alone', async () => {
    const h = workflowHarness();
    await h.start(() => h.actions.create());
    await h.confirm(20);
    const created = [...h.collections.values()].find(
      (collection) => collection.name === 'Created collection',
    );
    expect(created?.parentID).toBe(20);
    expect(h.first.getCollections()).toEqual([10]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('does not create at the old root after the library changes inside native confirmation', async () => {
    const h = workflowHarness();
    h.libraries.set(2, { ...h.library, libraryID: 2, name: 'Another library' });
    h.nativeConfirm.mockImplementationOnce(() => {
      h.scopeRows[1]!.ref.libraryID = 2;
      h.scopeSelection.selected = new Set([1]);
      h.scopeSelection.focused = 1;
      return true;
    });
    await h.start(() => h.actions.create());

    await h.confirm('root');

    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.collections.size).toBe(3);
  });

  it('does not create at an accepted root after the library changes before the queued write', async () => {
    const h = workflowHarness();
    h.libraries.set(2, { ...h.library, libraryID: 2, name: 'Another library' });
    const transaction = h.transaction.getMockImplementation()!;
    h.transaction.mockImplementationOnce((callback, options) => {
      h.scopeRows[1]!.ref.libraryID = 2;
      h.scopeSelection.selected = new Set([1]);
      h.scopeSelection.focused = 1;
      return transaction(callback, options);
    });

    await h.start(() => h.actions.create());
    await h.confirm('root');

    expect(h.collections.size).toBe(3);
    expect(pickerModel(h.session).status).toContain('The source collection changed');
  });

  it('does not admit a competing collection mutation from inside a native prompt', async () => {
    const h = workflowHarness();
    h.nativeConfirm.mockImplementationOnce(() => {
      h.actions.removeCollection();
      return true;
    });
    await h.start(() => h.actions.create());

    await h.confirm('root');

    expect(h.collections.get(10)?.deleted).toBe(false);
    expect(h.collections.size).toBe(4);
    expect(h.transaction).toHaveBeenCalledTimes(1);
  });

  it.each(['prompt', 'confirmation'] as const)(
    'does not create under a replacement parent installed by the native %s',
    async (stage) => {
      const h = workflowHarness();
      if (stage === 'prompt') {
        h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
          value.value = 'Wrong parent';
          h.replaceCollection(20);
          return true;
        });
      } else {
        h.nativeConfirm.mockImplementationOnce(() => {
          h.replaceCollection(20);
          return true;
        });
      }
      await h.start(() => h.actions.create());

      await h.confirm(20);

      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.collections.size).toBe(3);
      expect(h.nativeConfirm).toHaveBeenCalledTimes(stage === 'confirmation' ? 1 : 0);
      expect(pickerModel(h.session).status).toContain('This collection is no longer available');
    },
  );

  it.each(['acceptance', 'name', 'confirmation'] as const)(
    'does not create from a malformed native %s',
    async (stage) => {
      const h = workflowHarness();
      if (stage === 'confirmation') {
        h.nativeConfirm.mockReturnValueOnce('yes' as unknown as boolean);
      } else {
        h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
          Reflect.set(value, 'value', stage === 'name' ? Object('Invalid name') : 'Invalid name');
          return (stage === 'acceptance' ? 1 : true) as unknown as boolean;
        });
      }
      await h.start(() => h.actions.create());

      await h.confirm('root');

      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.collections.size).toBe(3);
      expect(h.nativeConfirm).toHaveBeenCalledTimes(stage === 'confirmation' ? 1 : 0);
      expect(h.session.picker.open).toBe(true);
    },
  );

  it.each(['rename', 'removeCollection'] as const)(
    'does not %s after the collection selection changes inside its native dialog',
    (action) => {
      const h = workflowHarness();
      const changeScope = () => {
        h.scopeSelection.selected = new Set([1]);
        h.scopeSelection.focused = 1;
        return true;
      };
      h.nativeConfirm.mockImplementationOnce(changeScope);
      h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
        value.value = 'Wrong collection';
        return changeScope();
      });

      h.actions[action]();

      expect(h.transaction).not.toHaveBeenCalled();
      expect([...h.collections.values()].map(({ name, deleted }) => [name, deleted])).toEqual([
        ['Source', false],
        ['Nested', false],
        ['Destination', false],
      ]);
      expect(h.status).toHaveBeenLastCalledWith(
        h.session,
        expect.stringContaining('source collection changed'),
      );
    },
  );

  it('cancels native rename and deletion without saving, then renames by stable identity and deletes with items kept', async () => {
    const h = workflowHarness();
    h.prompt.mockReturnValueOnce(false);
    h.actions.rename();
    await Promise.resolve();
    expect(h.collections.get(10)?.name).toBe('Source');
    expect(h.collections.get(10)?.save).not.toHaveBeenCalled();
    h.nativeConfirm.mockReturnValueOnce(false);
    h.actions.removeCollection();
    await Promise.resolve();
    expect(h.collections.get(10)?.deleted).toBe(false);
    expect(h.collections.get(10)?.save).not.toHaveBeenCalled();
    h.actions.rename();
    await vi.waitFor(() =>
      expect(h.status).toHaveBeenCalledWith(h.session, expect.stringContaining('Renamed')),
    );
    expect(h.collections.get(10)?.name).toBe('Created collection');
    h.actions.removeCollection();
    await vi.waitFor(() =>
      expect(h.status).toHaveBeenCalledWith(h.session, expect.stringContaining('all items kept')),
    );
    expect(h.collections.get(10)?.save).toHaveBeenLastCalledWith({ deleteItems: false });
    expect(h.first.getCollections()).toEqual([10]);
    expect(h.first.deleted).toBe(false);
    expect(h.second.deleted).toBe(false);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('preserves a failed rename draft for the next explicit native-dialog retry', async () => {
    const h = workflowHarness();
    vi.mocked(h.collections.get(10)!.save).mockRejectedValueOnce(new Error('disk unavailable'));
    h.actions.rename();
    await vi.waitFor(() =>
      expect(h.status).toHaveBeenCalledWith(
        h.session,
        '✗ The collection action could not be completed.',
      ),
    );
    expect(h.collections.get(10)?.name).toBe('Source');
    h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
      expect(value.value).toBe('Created collection');
      return false;
    });
    h.actions.rename();
    await Promise.resolve();
    expect(h.collections.get(10)?.save).toHaveBeenCalledTimes(1);
  });

  it('moves direct members from the explicit source while retaining all other memberships', async () => {
    const h = workflowHarness();
    h.first.addToCollection(11);
    await h.start(() => h.actions.moveItems(h.request));
    expect(h.session.picker.provider?.title).toContain('Move to collection · from Source');
    expect(pickerModel(h.session).target).toMatchObject({
      summary: 'Neo work set · Items: 1 · Outside current list: 0',
      names: 'Paper 1',
    });
    await h.confirm(20);
    expect(h.first.getCollections()).toEqual([11, 20]);
    expect(h.second.getCollections()).toEqual([11]);
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.session.picker.open).toBe(false);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('retains the parent candidate and typed creation name after a failed transaction', async () => {
    const h = workflowHarness();
    h.transaction.mockRejectedValueOnce(new Error('transaction unavailable'));
    await h.start(() => h.actions.add(h.request));
    await h.confirm('create');
    await h.confirm(20);
    expect(h.session.picker.open).toBe(true);
    expect(h.session.picker.filtered[h.session.picker.selected]?.id).toBe(20);
    expect(pickerModel(h.session).status).toBe(
      '✗ No items added to the collection · Skipped 1 (1 failed)',
    );
    expect(h.collections.size).toBe(3);
    expect(h.first.getCollections()).toEqual([10]);
    h.prompt.mockImplementationOnce((_window, _title, _label, value) => {
      expect(value.value).toBe('Created collection');
      return false;
    });
    await h.confirm(20);
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.session.picker.provider?.title).toContain('Add');
  });
});

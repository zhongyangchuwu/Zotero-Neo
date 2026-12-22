import type { MainWindow } from '../../core/contracts';
import { mainLibraryElement, mainLibraryView, mainPane, mainScopeSelectedIDs } from './host';
import { zoteroItem } from '../../platform/zotero-items';
import { mainTreeFocused } from './tree';
import type { CollectionView, ScopeRow } from './private-types';

export interface MainCollectionRef {
  readonly id: number;
  readonly libraryID: number;
  readonly name: string;
  readonly parentID: number | false;
  readonly path: string;
}

export interface MainCollectionLibrary {
  readonly libraryID: number;
  readonly name: string;
  readonly editable: boolean;
}

type NativeSearch = Zotero.Search & {
  getSQL(): Promise<string>;
  getSQLParams(): Promise<Array<string | number> | false>;
};

function focusedScopeRow(view: CollectionView | undefined): ScopeRow | undefined {
  const row = view?.selection?.focused;
  return row !== undefined && row >= 0 ? view?.getRow?.(row) : undefined;
}

function selectedScopeID(window: MainWindow, view: CollectionView | undefined): string | undefined {
  if (view?.selection?.count !== 1) return;
  const ids = mainScopeSelectedIDs(window);
  if (ids.length === 1) return ids[0];
}

export function mainLibraryWritable(libraryID: number): boolean {
  if (!Number.isInteger(libraryID) || libraryID <= 0) return false;
  const library = Zotero.Libraries.get(libraryID);
  return (
    !!library && library.editable === true && !library.archived && library.libraryType !== 'feed'
  );
}

function nativeCollection(id: number): Zotero.Collection | undefined {
  const collection = Zotero.Collections.get(id);
  return collection && collection.id === id ? collection : undefined;
}

/** Native instance identity for confirmation revalidation, not a collection snapshot. */
export function mainCollectionIdentity(collectionID: number): object | undefined {
  return nativeCollection(collectionID);
}

export function mainCollectionRef(collectionID: number): MainCollectionRef | undefined {
  const collection = nativeCollection(collectionID);
  if (!collection || collection.deleted) return undefined;
  const names = [collection.name];
  const seen = new Set<number>([collection.id]);
  let parentID = collection.parentID;
  while (parentID) {
    if (seen.has(parentID)) return undefined;
    seen.add(parentID);
    const parent = nativeCollection(parentID);
    if (!parent || parent.deleted || parent.libraryID !== collection.libraryID) return undefined;
    names.unshift(parent.name);
    parentID = parent.parentID;
  }
  return {
    id: collection.id,
    libraryID: collection.libraryID,
    name: collection.name,
    parentID: collection.parentID || false,
    path: names.join(' / '),
  };
}

export function mainCollectionRefs(libraryID: number): readonly MainCollectionRef[] {
  return Zotero.Collections.getByLibrary(libraryID, true)
    .filter((collection) => collection.libraryID === libraryID)
    .map((collection) => mainCollectionRef(collection.id))
    .filter((collection): collection is MainCollectionRef => !!collection);
}

function collectionForScope(id: string | undefined): MainCollectionRef | undefined {
  if (!id || !/^C\d+$/.test(id)) return undefined;
  return mainCollectionRef(Number(id.slice(1)));
}

export function mainActiveCollection(window: MainWindow): MainCollectionRef | undefined {
  return collectionForScope(selectedScopeID(window, mainPane(window)?.collectionsView));
}

export function mainCursorCollection(window: MainWindow): MainCollectionRef | undefined {
  return collectionForScope(mainScopeCursorID(window));
}

export function mainCollectionLibrary(window: MainWindow): MainCollectionLibrary | undefined {
  const view = mainPane(window)?.collectionsView;
  let row: ScopeRow | undefined;
  if (mainTreeFocused(window, 'collections')) {
    row = focusedScopeRow(view);
  } else {
    const id = selectedScopeID(window, view);
    const index = id && view?.getRowIndexByID?.(id);
    if (typeof index === 'number' && index >= 0) row = view?.getRow?.(index);
  }
  const libraryID = row?.ref?.libraryID;
  if (!libraryID) return undefined;
  const library = Zotero.Libraries.get(libraryID);
  if (!library || library.libraryType === 'feed') return undefined;
  return { libraryID, name: library.name, editable: mainLibraryWritable(libraryID) };
}

export function mainCollectionLibraryName(libraryID: number): string | undefined {
  const library = Zotero.Libraries.get(libraryID);
  return library ? library.name : undefined;
}

/** Native modal prompt; cancellation does not mutate or navigate. */
export function promptMainCollectionName(
  window: MainWindow,
  title: string,
  initial: string,
): string | undefined {
  const value = { value: initial };
  const accepted = Services.prompt.prompt(
    window as unknown as Parameters<typeof Services.prompt.prompt>[0],
    title,
    Zotero.getString('new-collection-name'),
    value,
    '',
    { value: false },
  );
  if (accepted !== true) return;
  const name = value.value;
  return typeof name === 'string' ? name.trim() : undefined;
}

export function confirmMainCollectionAction(
  window: MainWindow,
  title: string,
  message: string,
): boolean {
  return (
    Services.prompt.confirm(
      window as unknown as Parameters<typeof Services.prompt.confirm>[0],
      title,
      message,
    ) === true
  );
}

/** Compile native title/creator/year matching, but bound IDs before loading any item objects. */
export async function queryMainCollectionItems(
  libraryID: number,
  query: string,
  limit: number,
): Promise<readonly Zotero.Item[]> {
  if (!Number.isInteger(limit) || limit < 1 || !Zotero.Libraries.get(libraryID)) return [];
  const search = new Zotero.Search() as NativeSearch;
  search.addCondition('libraryID', 'is', libraryID);
  search.addCondition('deleted', 'false');
  search.addCondition('noChildren', 'true');
  for (const type of ['attachment', 'note', 'annotation'])
    search.addCondition('itemType', 'isNot', type);
  if (query.trim()) search.addCondition('quicksearch-titleCreatorYear', 'contains', query.trim());
  const sql = await search.getSQL();
  const params = await search.getSQLParams();
  const ids = await Zotero.DB.columnQueryAsync<number>(
    `SELECT itemID FROM (${sql}) ORDER BY itemID LIMIT ?`,
    [...(params || []), Math.min(limit, 200)],
  );
  if (!ids.length) return [];
  const items = await Zotero.Items.getAsync(ids);
  const candidates = items.filter(
    (item) => item.libraryID === libraryID && collectionCandidate(item),
  );
  // getAsync() loads primary data only on cold items. Load just the bounded
  // candidates' fields, creators and memberships before Picker projection.
  if (candidates.length)
    await Zotero.Items.loadDataTypes(candidates, ['creators', 'itemData', 'collections']);
  return candidates;
}

function collectionCandidate(item: Zotero.Item | undefined): item is Zotero.Item {
  return !!item && !item.deleted && item.isRegularItem() && item.isTopLevelItem();
}

/** Load only the confirmed item: native Main rendering also requires child-item data for numNotes. */
export async function prepareMainCollectionItem(
  itemID: number,
  libraryID: number,
): Promise<Zotero.Item> {
  const item = zoteroItem(itemID, libraryID);
  if (!collectionCandidate(item)) throw new Error('Item is no longer available in this library');
  await item.loadAllData();
  if (zoteroItem(itemID, libraryID) !== item || !collectionCandidate(item))
    throw new Error('Item is no longer available in this library');
  return item;
}

/** Confirmation alone may clear a native filter and expand ancestors. */
export async function selectMainCollection(
  window: MainWindow,
  collectionID: number,
  isCurrent: () => boolean,
): Promise<boolean> {
  const view = mainPane(window)?.collectionsView;
  if (!view?.expandToCollection) return false;
  const current = () => isCurrent() && mainPane(window)?.collectionsView === view;
  const available = () => current() && !!mainCollectionRef(collectionID);
  if (!available()) return false;
  if (view._filter) {
    if (!view.setFilter) return false;
    const field = mainLibraryElement(
      window,
      'zotero-collections-search',
    ) as HTMLInputElement | null;
    if (field) field.value = '';
    await view.setFilter('');
    if (!available()) return false;
  }
  await view.expandToCollection(collectionID);
  return available() && selectMainScope(window, `C${collectionID}`, current);
}

/** Enter activates a row; history restores a set. Both need the same native receipt. */
export async function selectMainScope(
  window: MainWindow,
  target: string | readonly string[],
  isCurrent: () => boolean,
): Promise<boolean> {
  const library = mainLibraryView(window);
  const view = library?.collectionsView;
  const selection = view?.selection;
  const items = library?.itemsView;
  if (!library || !view || !selection || !items?.waitForLoad) return false;
  const current = () =>
    isCurrent() &&
    mainLibraryView(window) === library &&
    library.collectionsView === view &&
    view.selection === selection &&
    library.itemsView === items;
  if (!current() || selection.selectEventsSuppressed) return false;
  const restore = typeof target !== 'string';
  const tree = !restore && view.tree?._topDiv;
  const fromTree = tree && window.document.activeElement === tree;
  const ids = restore ? target : [target];
  const matches = () => {
    const selected = mainScopeSelectedIDs(window);
    return selected.length === ids.length && ids.every((id) => selected.includes(id));
  };
  if (!ids.length) {
    if (mainScopeSelectedIDs(window).length) selection.clearSelection?.();
    if (!current() || !matches()) return false;
    await items.waitForLoad();
    return current() && matches();
  }
  if (ids.length > 1 && (!selection.toggleSelect || new Set(ids).size !== ids.length)) return false;
  const rowFor = (id: string) => {
    const row = view.getRowIndexByID?.(id);
    if (
      typeof row === 'number' &&
      Number.isInteger(row) &&
      row >= 0 &&
      view.getRow?.(row)?.id === id
    )
      return row;
  };
  const first = ids[0]!;
  const row = rowFor(first);
  if (row === undefined) return false;
  for (let i = 1; i < ids.length; i++) if (rowFor(ids[i]!) === undefined) return false;
  if (!current()) return false;
  // selectByID treats membership as success, even in a larger selection.
  // Select the exact singleton, then reconcile any remaining rows by ID.
  if (selectedScopeID(window, view) !== first) {
    if (!selection.select) return false;
    selection.select(row, false);
  }
  if (!current() || selectedScopeID(window, view) !== first) return false;
  if (ids.length > 1) {
    await library.onCollectionSelected();
    if (!current() || selectedScopeID(window, view) !== first) return false;
  }
  for (let i = 1; i < ids.length; i++) {
    if (!current()) return false;
    const next = rowFor(ids[i]!);
    if (next === undefined) return false;
    if (!selection.selected?.has(next)) selection.toggleSelect?.(next, false);
  }
  if (!current() || !matches()) return false;
  // A select event can precede rendering. Wait behind the native serial handler,
  // then check the rendered scopes after the item load, not before it.
  await library.onCollectionSelected();
  if (!current()) return false;
  await items.waitForLoad();
  // VirtualizedTable.focus() queues a timer on click. Hand off once behind it,
  // never re-focus over an editor or a replacement tree that won the turn.
  if (fromTree && current()) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    if (!current() || view.tree?._topDiv !== tree || window.document.activeElement !== tree)
      return false;
  }
  if (!current() || !matches()) return false;
  const rendered = items.collectionTreeRows;
  if (
    rendered?.length !== ids.length ||
    !ids.every((id) => rendered.some((entry) => entry.id === id))
  )
    return false;
  const finalRow = rowFor(first);
  if (finalRow === undefined) return false;
  view.ensureRowIsVisible?.(finalRow);
  return current();
}

/** Capture a native scope identity synchronously; rows may move before queued selection starts. */
export function mainScopeCursorID(window: MainWindow): string | undefined {
  return focusedScopeRow(mainPane(window)?.collectionsView)?.id;
}

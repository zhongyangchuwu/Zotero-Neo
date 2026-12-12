import type { MainWindow } from '../../core/contracts';
import { mainLibraryElement, mainPane, mainScopeSelectedIDs } from './host';
import { zoteroItem } from '../../platform/zotero-items';
import { mainTreeFocused } from './tree';
import type { TreeView } from './private-types';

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

type ScopeRow = {
  readonly id?: string;
  readonly ref?: { readonly libraryID?: number };
};

type CollectionView = Omit<TreeView, 'getRow' | 'getRowIndexByID'> & {
  readonly _filter?: string;
  readonly selection?: TreeView['selection'] & { readonly selectEventsSuppressed?: boolean };
  getRow?(row: number): ScopeRow | undefined;
  getRowIndexByID?(id: string): number | false;
  expandToCollection?(id: number): Promise<unknown>;
  setFilter?(text: string): Promise<void>;
};

type NativeSearch = Zotero.Search & {
  getSQL(): Promise<string>;
  getSQLParams(): Promise<Array<string | number> | false>;
};

function collectionView(pane: { readonly collectionsView?: TreeView } | undefined) {
  return pane?.collectionsView as CollectionView | undefined;
}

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
  return collectionForScope(selectedScopeID(window, collectionView(mainPane(window))));
}

export function mainCursorCollection(window: MainWindow): MainCollectionRef | undefined {
  return collectionForScope(mainScopeCursorID(window));
}

export function mainCollectionLibrary(window: MainWindow): MainCollectionLibrary | undefined {
  const view = collectionView(mainPane(window));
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

export async function waitForMainItemView(
  window: MainWindow,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const view = mainPane(window)?.itemsView as
    | (TreeView & { waitForLoad?(): Promise<void> })
    | undefined;
  if (!view?.waitForLoad) return false;
  await view.waitForLoad();
  return isCurrent() && mainPane(window)?.itemsView === view;
}

export async function selectMainScope(
  window: MainWindow,
  id: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  return selectScope(window, id, isCurrent);
}

/** Confirmation-only navigation: reveal ancestors and retire the native collection filter. */
export async function selectMainCollection(
  window: MainWindow,
  collectionID: number,
  isCurrent: () => boolean,
): Promise<boolean> {
  return selectScope(window, collectionID, isCurrent);
}

async function selectScope(
  window: MainWindow,
  target: string | number,
  isCurrent: () => boolean,
): Promise<boolean> {
  const pane = mainPane(window);
  const view = collectionView(pane);
  if (!view || !pane) return false;
  const current = () => isCurrent() && mainPane(window) === pane && pane.collectionsView === view;
  if (typeof target === 'number') {
    const available = () => current() && !!mainCollectionRef(target);
    if (!available()) return false;
    if (view._filter) {
      if (!view.setFilter) return false;
      const field = mainLibraryElement(window, 'zotero-collections-search') as
        | (HTMLElement & { value?: string })
        | null;
      if (field) field.value = '';
      await view.setFilter('');
      if (!available()) return false;
    }
    if (!view.expandToCollection) return false;
    await view.expandToCollection(target);
    if (!available()) return false;
  }
  if (!pane.onCollectionSelected || !current() || view.selection?.selectEventsSuppressed)
    return false;
  const id = typeof target === 'number' ? `C${target}` : target;
  const row = view.getRowIndexByID?.(id);
  if (typeof row !== 'number' || !Number.isInteger(row) || row < 0) return false;
  if (selectedScopeID(window, view) !== id) {
    if (!view.selection?.select) return false;
    view.selection.select(row, false);
  }
  if (!current()) return false;
  // Selection may already name the target while its native handler is still
  // debounced or queued. Await the pane's serial handler, not an unrelated
  // collection-tree select event or the previously loaded item view.
  await pane.onCollectionSelected();
  if (!(await waitForMainItemView(window, current))) return false;
  const selected = selectedScopeID(window, view);
  const itemScopes = pane.itemsView?.collectionTreeRows;
  if (!current() || selected !== id || itemScopes?.length !== 1 || itemScopes[0]?.id !== id)
    return false;
  const currentRow = view.getRowIndexByID?.(id);
  if (typeof currentRow === 'number' && currentRow >= 0) view.ensureRowIsVisible?.(currentRow);
  return true;
}

/** Capture a native scope identity synchronously; rows may move before queued selection starts. */
export function mainScopeCursorID(window: MainWindow): string | undefined {
  return focusedScopeRow(collectionView(mainPane(window)))?.id;
}

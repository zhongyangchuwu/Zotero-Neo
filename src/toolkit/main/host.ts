import type { ShowInLibraryHost } from '../../operations/show-in-library';
import type { ItemOpenHost } from '../../operations/open-item';
import type { MainWindow } from '../../core/contracts';
import type { CollectionView, TreeView } from './private-types';
import type { ItemRef } from '../../core/item-ref';
import { CleanupFailure, CleanupScope } from '../../core/cleanup';
import { isDeadObject } from '../../platform/cross-compartment';

export type TagJson = _ZoteroTypes.Tags.TagJson;

type MainTab = {
  readonly id: string;
  readonly title?: string;
  readonly type: string;
};

type MainTabInfo = {
  readonly id?: string;
  readonly type?: string;
  readonly subType?: string;
  readonly data?: { readonly itemID?: number };
};

export interface MainTabSnapshot {
  readonly id?: string;
  readonly title?: string;
  readonly label?: string;
  readonly type?: string;
  readonly displayTitle?: string;
  readonly kind: string;
}

type TagScopeRow = {
  readonly id?: string;
  readonly ref?: { readonly libraryID?: number };
  readonly tags?: Iterable<string>;
  readonly searchText?: string;
  readonly advancedSearch?: unknown;
  getTags(): Promise<readonly TagJson[]>;
};

type MainTabs = {
  readonly selectedID: string | null;
  readonly selectedType: string | undefined;
  readonly selectedIsLibrary: boolean;
  readonly _tabs: readonly MainTab[];
  close(id: string): void;
  canClose(id: string): boolean;
  selectNext(): void;
  selectPrev(): void;
  select(
    id: string,
    reopening?: boolean,
    options?: { keepTabFocused?: boolean; focusElementID?: string },
  ): void;
  isLibraryTab(id: string): boolean;
  getTabInfo(id: string): MainTabInfo;
};

type LibraryView = {
  readonly tabID: string;
  readonly isConnected: boolean;
  readonly loaded: boolean;
  _getActiveAdvancedSearch(): unknown;
  readonly collectionsView?: CollectionView;
  readonly itemsView?: MainItemsView;
  readonly tagSelector?: MainTagSelector | null;
  getElement(id: string): HTMLElement | null;
  onCollectionSelected(): Promise<void>;
  search(runAdvanced?: boolean): Promise<void>;
  selectItems(ids: readonly number[]): Promise<boolean>;
  setAdvancedSearchState(state: 'closed'): Promise<void>;
  toggleAdvancedSearchState(state: 'open'): Promise<void>;
  openAdvancedSearchFromQuickSearch(text: string, mode: string): Promise<void>;
};

type MainItemsView = TreeView<ItemTreeRow, number> & {
  waitForLoad?(): Promise<void>;
  readonly onSelect?: MainEventBinding;
  readonly onRefresh?: MainEventBinding;
  readonly rowProvider?: {
    readonly onUpdate?: MainEventBinding<[unknown, MainRowUpdateOptions?]>;
  };
  readonly _itemTreeLoadingDeferred?: unknown;
  readonly _loadingDeferredResolved?: boolean;
  readonly objectRowCount: number;
  readonly collectionTreeRows?: readonly TagScopeRow[];
  setFilter?(type: 'tags', value: ReadonlySet<string>): Promise<void> | void;
};

type MainTagSelector = {
  getTagSelection?(): ReadonlySet<string>;
  setTagSelection(tags: readonly string[]): void;
};

type MainPane = {
  readonly libraryView: LibraryView | null;
  getLibraryView(tabID: string): LibraryView | null;
  waitForLibraryView(tabID: string): Promise<LibraryView | null>;
  getSelectedLibraryIDs?(): readonly number[];
  readonly collectionsView?: CollectionView;
  readonly itemsView?: MainItemsView;
  readonly tagSelector?: MainTagSelector | null;
  getSelectedItems?(asIDs: undefined, options: { libraryTabOnly: true }): Zotero.Item[];
  getSelectedCollections?(): Zotero.Collection[];
  viewAttachment?(id: number): void;
  openNote?(id: number, options?: { openInWindow: boolean }): Promise<void> | void;
  loadURI?(uri: string): void;
  getCollectionTreeRows?(): readonly TagScopeRow[];
};
type MainQuickSearch = HTMLElement & {
  searchTextbox?: (HTMLElement & { value: string; select(): void }) | null;
  value: string;
};

export interface MainViewFilterState {
  readonly quickSearchText: string;
  readonly tags: readonly string[];
  readonly advancedSearch: boolean;
}

type ItemTreeRow = {
  readonly isObjectRow?: boolean;
  readonly ref?: Zotero.Item;
};

type MainEventBinding<Args extends unknown[] = []> = {
  addListener(listener: (...args: Args) => void | Promise<void>): void;
  removeListener(listener: (...args: Args) => void | Promise<void>): void;
};

type MainRowUpdateOptions = {
  readonly selection?: unknown;
  readonly selectInActiveWindow?: boolean;
  readonly restoreSelection?: boolean;
};
type ContextNoteEditor = {
  readonly _iframe?: HTMLIFrameElement;
  contains?(node: Node | null): boolean;
};

/** Minimal registry entry exposed by Zotero's main-window tab lookup; not a Reader runtime. */
type MainReaderRegistryEntry = { readonly itemID?: number; focus?(): void | Promise<void> };

type MainHostWindow = MainWindow & {
  readonly windowState?: number;
  readonly STATE_MINIMIZED?: number;
  restore?(): void;
  readonly ZoteroPane?: MainPane;
  readonly Zotero_Tabs?: MainTabs;
  readonly ZoteroContextPane?: {
    focus?(): boolean | void;
    readonly context?: { readonly activeEditor?: ContextNoteEditor };
  };
};

/** Narrows Zotero's private main-window APIs without conflating them with Reader/PDF hosts. */
function mainHost(window: MainWindow): MainHostWindow {
  return window as MainHostWindow;
}

function mainTabs(window: MainWindow): MainTabs | undefined {
  return mainHost(window).Zotero_Tabs;
}

export function selectedMainTabID(window: MainWindow): string | undefined {
  return mainTabs(window)?.selectedID ?? undefined;
}

export function selectedMainTabType(window: MainWindow): string | undefined {
  return mainTabs(window)?.selectedType;
}

export function mainLibrarySelected(window: MainWindow): boolean {
  return mainTabs(window)?.selectedIsLibrary === true;
}

export function mainLibraryView(
  window: MainWindow,
  pane = mainHost(window).ZoteroPane,
): LibraryView | undefined {
  if (!pane) return;
  const view = pane.libraryView;
  if (
    !view?.tabID ||
    !view.isConnected ||
    !view.loaded ||
    pane.getLibraryView(view.tabID) !== view ||
    (mainLibrarySelected(window) && selectedMainTabID(window) !== view.tabID)
  )
    return;
  return view;
}

export function mainLibraryElement(window: MainWindow, id: string): HTMLElement | null {
  return mainLibraryView(window)?.getElement(id) ?? null;
}

/** Wait for the exact newly selected library tab, not its previously active neighbor. */
export async function waitForMainLibrary(window: MainWindow, tabID: string): Promise<boolean> {
  const pane = mainHost(window).ZoteroPane;
  if (!pane || !mainTabs(window)?.isLibraryTab(tabID)) return false;
  const view = await pane.waitForLibraryView(tabID);
  return (
    !window.closed &&
    selectedMainTabID(window) === tabID &&
    !!view &&
    mainLibraryView(window) === view
  );
}

/** Capture native identity, never a tab label or a row generation. Invalidating the
 * view also fences work when a load, unload or selection event never arrives. */
export function captureMainLibrary(window: MainWindow): () => boolean {
  const pane = mainHost(window).ZoteroPane;
  const view = mainLibraryView(window, pane);
  const items = view?.itemsView;
  const collections = view?.collectionsView;
  return () =>
    !window.closed &&
    mainHost(window).ZoteroPane === pane &&
    mainLibraryView(window, pane) === view &&
    view?.itemsView === items &&
    view?.collectionsView === collections;
}

export function activateLibraryTab(window: MainWindow): boolean {
  const view = mainLibraryView(window);
  const id = view?.tabID;
  if (!id) return false;
  if (selectedMainTabID(window) !== id) {
    const tabs = mainTabs(window);
    if (!tabs?.isLibraryTab(id)) return false;
    // Otherwise native select queues a refocus that steals the identifier popup.
    tabs.select(id, false, { keepTabFocused: true });
  }
  return selectedMainTabID(window) === id && mainLibraryView(window) === view;
}

export function selectedMainTabInfo(window: MainWindow): MainTabInfo | undefined {
  const id = selectedMainTabID(window);
  if (!id) return undefined;
  const info = mainTabs(window)?.getTabInfo(id);
  if (!info?.id) return undefined;
  return {
    id: info.id,
    type: info.type,
    subType: info.subType,
    data: info.data ? { itemID: info.data.itemID } : undefined,
  };
}

const mainTabSnapshots = new WeakMap<MainTab, MainTabSnapshot>();

function mainTabSnapshot(tab: MainTab): MainTabSnapshot {
  const { id, title, type } = tab;
  const displayTitle = title ?? id;
  const kind = type;
  const previous = mainTabSnapshots.get(tab);
  if (
    previous &&
    previous.id === id &&
    previous.title === title &&
    previous.type === type &&
    previous.displayTitle === displayTitle &&
    previous.kind === kind
  )
    return previous;
  const snapshot = Object.freeze({ id, title, type, displayTitle, kind });
  mainTabSnapshots.set(tab, snapshot);
  return snapshot;
}

/** Projects only the selected inventory member. */
export function selectedMainTabSnapshot(window: MainWindow): MainTabSnapshot | undefined {
  const tabs = mainTabs(window);
  const selected = tabs?._tabs.find((tab) => tab.id === tabs.selectedID);
  return selected && mainTabSnapshot(selected);
}

/** Full inventory projection is reserved for explicit inventory consumers such as Picker. */
export function mainTabList(window: MainWindow): readonly MainTabSnapshot[] {
  return mainTabs(window)?._tabs.map(mainTabSnapshot) ?? [];
}

/** Native item revelation also restores a minimized owner before focusing its tree. */
function restoreMinimizedMainWindow(window: MainWindow): void {
  const host = mainHost(window);
  if (typeof host.STATE_MINIMIZED === 'number' && host.windowState === host.STATE_MINIMIZED)
    host.restore?.();
}

/** Restores a minimized Library window before handing keyboard focus to its UI. */
export function activateMainWindow(window: MainWindow): void {
  restoreMinimizedMainWindow(window);
  window.focus();
}

export function selectMainTab(window: MainWindow, id: string): boolean {
  const tabs = mainTabs(window);
  if (!tabs?._tabs.some((tab) => tab.id === id)) return false;
  if (tabs.selectedID !== id) tabs.select(id);
  return selectedMainTabID(window) === id;
}

export function cycleMainTab(window: MainWindow, direction: 1 | -1): void {
  const tabs = mainTabs(window);
  if (!tabs?.selectedID) return;
  if (direction < 0) tabs.selectPrev();
  else tabs.selectNext();
}

export function closeSelectedMainTab(window: MainWindow): void {
  const tabs = mainTabs(window);
  if (tabs?.selectedID && tabs.canClose(tabs.selectedID)) tabs.close(tabs.selectedID);
}

export function mainPane(window: MainWindow): MainPane | undefined {
  const pane = mainHost(window).ZoteroPane;
  return mainLibraryView(window, pane) ? pane : undefined;
}

function mainQuickSearch(window: MainWindow): MainQuickSearch | undefined {
  return (mainLibraryElement(window, 'zotero-tb-search') as MainQuickSearch | null) ?? undefined;
}

/** Leave query completion, its Escape handling and the search menu to Zotero. */
export function mainQuickSearchOwnsInput(window: MainWindow): boolean {
  const search = mainQuickSearch(window);
  const active = window.document.activeElement;
  return !!(active && search && (active === search || search.contains(active)));
}

/** The native search input currently owns focus and contains no intentional query. */
export function mainEmptyQuickSearchFocused(window: MainWindow): boolean {
  const search = mainQuickSearch(window);
  const textbox = search?.searchTextbox;
  const active = window.document.activeElement;
  if (!search || !textbox || !active || (active !== search && !search.contains(active)))
    return false;
  try {
    // Gecko can retain the document's search owner without :focus-within while
    // the startup window is still in the background.
    return (
      (active === textbox ||
        !!(textbox.matches?.(':focus-within') || textbox.hasAttribute?.('focused'))) &&
      !String(textbox.value ?? '').length
    );
  } catch {
    return false;
  }
}

/** Recognizes a new focus transition into the native Quick Search control. */
export function mainQuickSearchFocusEvent(window: MainWindow, event: Event): boolean {
  const search = mainQuickSearch(window);
  const target = event.target;
  return (
    !!search &&
    !!target &&
    (target === search || search.contains(target as Node)) &&
    mainEmptyQuickSearchFocused(window)
  );
}

/** Focuses the rendered Items table directly, never view.focus()'s deferred callback. */
export function focusMainItemsImmediately(window: MainWindow): boolean {
  const doc = window.document;
  const view = mainPane(window)?.itemsView;
  const topDiv = view?.tree?._topDiv;
  const candidates = [
    topDiv,
    view?.domEl?.querySelector<HTMLElement>('.virtualized-table'),
    view?.id ? mainLibraryElement(window, view.id) : null,
    view?.domEl,
  ];
  for (const target of candidates) {
    if (!target?.focus || target.isConnected === false) continue;
    try {
      target.focus();
      const active = doc.activeElement;
      if (active === target || (active && target.contains?.(active))) return true;
    } catch {
      // A detached view can be replaced during startup; try the next rendered target.
    }
  }
  return false;
}

/** The rendered view owns filter rows, which can differ from the collection tree's objects. */
function mainViewScopeRows(window: MainWindow): readonly TagScopeRow[] | undefined {
  const view = mainLibraryView(window);
  return view?.itemsView?.collectionTreeRows ?? mainPane(window)?.getCollectionTreeRows?.();
}

export function mainViewFilterState(window: MainWindow): MainViewFilterState {
  const view = mainLibraryView(window);
  const rows = mainViewScopeRows(window) ?? [];
  const quickSearchText = mainQuickSearch(window)?.value ?? '';
  return {
    quickSearchText,
    tags: currentTagSelection(window),
    // Zotero also stores structured Quick Search in each row's advanced filter.
    advancedSearch: rows.some((row) => !!row.advancedSearch) && !!view?._getActiveAdvancedSearch(),
  };
}

export function focusMainQuickSearch(window: MainWindow): boolean {
  const textbox = mainQuickSearch(window)?.searchTextbox;
  if (!textbox?.select) return false;
  textbox.select();
  return true;
}

export async function applyMainQuickSearch(window: MainWindow, text: string): Promise<boolean> {
  const view = mainLibraryView(window);
  const quick = mainQuickSearch(window);
  if (!view?.itemsView || !quick?.searchTextbox) return false;
  const current = captureMainLibrary(window);

  // The native value setter cancels pending typed search and updates the query UI.
  // This is a committed history restore, like Enter, not a synthetic input event.
  quick.value = text;
  if (!current()) return false;
  await view.search(true);
  return current();
}

export async function openMainAdvancedSearch(window: MainWindow): Promise<boolean> {
  const view = mainLibraryView(window);
  if (!view) return false;
  const text = mainQuickSearch(window)?.value.trim();
  if (text) {
    const prefs = Zotero.Prefs as typeof Zotero.Prefs & {
      getForWindow(owner: MainWindow, key: 'search.quicksearch-mode'): string;
    };
    await view.openAdvancedSearchFromQuickSearch(
      text,
      prefs.getForWindow(window, 'search.quicksearch-mode'),
    );
  } else {
    await view.toggleAdvancedSearchState('open');
  }
  return true;
}

export async function closeMainAdvancedSearch(window: MainWindow): Promise<boolean> {
  const view = mainLibraryView(window);
  if (!view) return false;
  await view.setAdvancedSearchState('closed');
  return true;
}

export function mainScopeCursorRow(window: MainWindow): number | undefined {
  return mainPane(window)?.collectionsView?.selection?.focused;
}

export function mainScopeSelectedRows(window: MainWindow): number[] {
  const selection = mainPane(window)?.collectionsView?.selection;
  if (!selection) return [];
  if (selection.selected) return [...selection.selected].filter((row) => Number.isInteger(row));
  const focused = selection.focused;
  return selection.count && focused !== undefined ? [focused] : [];
}

export function mainScopeSelectedIDs(window: MainWindow): string[] {
  const view = mainPane(window)?.collectionsView;
  if (!view) return [];
  return mainScopeSelectedRows(window)
    .map((row) => view.getRow?.(row)?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function mainScopeCursorDetached(window: MainWindow): boolean {
  const focused = mainScopeCursorRow(window);
  return focused !== undefined && !mainScopeSelectedRows(window).includes(focused);
}

export function moveMainScopeCursor(
  window: MainWindow,
  index: number,
  shouldDebounce = false,
): boolean {
  const view = mainPane(window)?.collectionsView;
  const last = Math.max(0, (view?.rowCount ?? 1) - 1);
  if (!view?.tree?._onSelection || index < 0 || index > last) return false;
  view.tree._onSelection(index, false, false, true, shouldDebounce);
  view.ensureRowIsVisible?.(index);
  return true;
}

function itemAtRow(view: MainPane['itemsView'], index: number): Zotero.Item | undefined {
  const row = view?.getRow?.(index);
  const item = row?.ref;
  if (!item || row?.isObjectRow === false) return;
  if (!Number.isInteger(item.id) || item.id <= 0) return;
  if (!Number.isInteger(item.libraryID) || item.libraryID <= 0) return;
  return item;
}

/** Maps one rendered item-tree row to its stable item identity. */
export function mainItemRefAtRow(window: MainWindow, index: number): ItemRef | undefined {
  const item = itemAtRow(mainPane(window)?.itemsView, index);
  return item && { libraryID: item.libraryID, itemID: item.id };
}

export function currentMainItemCursorRef(window: MainWindow): ItemRef | undefined {
  const focused = mainItemCursorRow(window);
  return focused === undefined ? undefined : mainItemRefAtRow(window, focused);
}

function rowForRef(view: MainPane['itemsView'], ref: ItemRef): number | undefined {
  const index = view?.getRowIndexByID?.(ref.itemID);
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
  const item = itemAtRow(view, index);
  if (item?.id === ref.itemID && item.libraryID === ref.libraryID) return index;
}

export function mainItemRowForRef(window: MainWindow, ref: ItemRef): number | undefined {
  const view = mainPane(window)?.itemsView;
  const row = rowForRef(view, ref);
  if (view === mainPane(window)?.itemsView) return row;
}

export function visibleMainSelectionCount(window: MainWindow, refs: readonly ItemRef[]): number {
  const view = mainPane(window)?.itemsView;
  if (!view) return 0;
  let count = 0;
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.libraryID}:${ref.itemID}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (rowForRef(view, ref) !== undefined) count += 1;
  }
  return mainPane(window)?.itemsView === view ? count : 0;
}

export function mainItemCursorRow(window: MainWindow): number | undefined {
  return mainPane(window)?.itemsView?.selection?.focused;
}

export function mainItemViewSettled(window: MainWindow): boolean {
  return mainPane(window)?.itemsView?._loadingDeferredResolved !== false;
}

export type MainItemViewGeneration = string | number | boolean | bigint | symbol | null | undefined;
const itemViewGenerations = new WeakMap<object, symbol>();

/** Equality follows native identity, but the private deferred never leaves Toolkit. */
export function mainItemViewGenerationToken(window: MainWindow): MainItemViewGeneration {
  const native = mainPane(window)?.itemsView?._itemTreeLoadingDeferred;
  if ((typeof native !== 'object' || native === null) && typeof native !== 'function')
    return native as MainItemViewGeneration;
  const previous = itemViewGenerations.get(native);
  if (previous) return previous;
  const generation = Symbol('main-item-view-generation');
  itemViewGenerations.set(native, generation);
  return generation;
}

export type MainItemViewSelectionIntent = 'preserve' | 'explicit';

export function observeMainItemView(
  window: MainWindow,
  handlers: {
    readonly onSelect?: () => void | Promise<void>;
    readonly onRefresh?: () => void | Promise<void>;
    readonly onRowsSettled?: (intent: MainItemViewSelectionIntent) => void | Promise<void>;
  },
): () => void {
  const view = mainPane(window)?.itemsView;
  const ownsView = captureMainLibrary(window);
  const scope = new CleanupScope();
  const current = () => !scope.disposed && ownsView();
  function observe<Args extends unknown[]>(
    source: () => MainEventBinding<Args> | undefined,
    handler: ((...args: Args) => void | Promise<void>) | undefined,
  ): void {
    if (!handler || !current()) return;
    const events = source();
    if (!events) return;
    const listener = (...args: Args) =>
      current() && source() === events ? handler(...args) : undefined;
    // A native source can attach and then throw, or be replaced before removal.
    scope.add(() => events.removeListener(listener));
    events.addListener(listener);
  }
  try {
    observe(() => view?.onSelect, handlers.onSelect);
    observe(() => view?.onRefresh, handlers.onRefresh);
    const { onRowsSettled } = handlers;
    if (onRowsSettled)
      observe(
        () => view?.rowProvider?.onUpdate,
        (_rows, options) => {
          if (view?._loadingDeferredResolved === false) return;
          const explicit =
            options?.selection &&
            (!options.restoreSelection ||
              (options.selectInActiveWindow &&
                (Zotero.getActiveZoteroPane() as unknown as MainPane | undefined)?.itemsView ===
                  view));
          if (current()) return onRowsSettled(explicit ? 'explicit' : 'preserve');
        },
      );
  } catch (error) {
    scope.dispose();
    throw error;
  }
  return () => {
    const failure = new CleanupFailure();
    scope.dispose(failure);
    failure.rethrow();
  };
}

export function mainItemRowCount(window: MainWindow): number {
  return Math.max(0, mainPane(window)?.itemsView?.rowCount ?? 0);
}

/**
 * Selects exactly one native item-tree row as Neo's Cursor host anchor.
 *
 * Zotero's item pane and current-item commands follow native TreeSelection, so
 * Cursor movement keeps one selected row while Neo Selection and Visual remain
 * independent semantic state.
 */
export function selectMainItemCursorAnchor(
  window: MainWindow,
  index: number,
  shouldDebounce = false,
): boolean {
  const view = mainPane(window)?.itemsView;
  const select = view?.selection?.select;
  const rowCount = view?.rowCount ?? 0;
  if (!select || rowCount <= 0) return false;

  const next = Math.max(0, Math.min(rowCount - 1, index));
  const result = select.call(view.selection, next, shouldDebounce);
  if (mainPane(window)?.itemsView !== view || (result !== undefined && typeof result !== 'boolean'))
    return false;
  // Zotero returns false for an unchanged singleton and void for an
  // unselectable row. Where available the tree, not that flag, is authoritative.
  const { selected, focused } = view.selection!;
  if (selected ? selected.size !== 1 || !selected.has(next) || focused !== next : result === false)
    return false;
  view.ensureRowIsVisible?.(next);
  return true;
}

export function moveMainItemCursor(
  window: MainWindow,
  index: number,
  shouldDebounce = false,
): boolean {
  const view = mainPane(window)?.itemsView;
  const rowCount = view?.rowCount ?? 0;
  if (rowCount <= 0) return false;
  const next = Math.max(0, Math.min(rowCount - 1, index));

  if (mainSelectedItems(window).length > 1 && view?.tree?._onSelection) {
    view.tree._onSelection(next, false, false, true, shouldDebounce);
    view.ensureRowIsVisible?.(next);
    return true;
  }
  return selectMainItemCursorAnchor(window, next, shouldDebounce);
}

export function restoreMainItemCursorAnchor(
  window: MainWindow,
  ref: ItemRef,
  shouldDebounce = false,
): boolean {
  const row = mainItemRowForRef(window, ref);
  return row === undefined ? false : moveMainItemCursor(window, row, shouldDebounce);
}

/** The host supplies the icon used in its own item tree for this item type. */
export function mainItemTypeIcon(item: Zotero.Item): string | undefined {
  const type = item.getItemTypeIconName?.();
  return type ? Zotero.ItemTypes?.getImageSrc(type) : undefined;
}

export function mainSelectedItems(window: MainWindow): Zotero.Item[] {
  return mainPane(window)?.getSelectedItems?.(undefined, { libraryTabOnly: true }) ?? [];
}

export function mainSelectedItemRefs(window: MainWindow): ItemRef[] {
  const refs = new Map<string, ItemRef>();
  for (const item of mainSelectedItems(window)) {
    if (!Number.isInteger(item.id) || item.id <= 0) continue;
    if (!Number.isInteger(item.libraryID) || item.libraryID <= 0) continue;
    const ref = { libraryID: item.libraryID, itemID: item.id };
    refs.set(`${ref.libraryID}:${ref.itemID}`, ref);
  }
  return [...refs.values()];
}

/**
 * Looks up only the active tab's lightweight registry entry for main-window item context,
 * tab detection, and focus handoff. Reader lifecycle and PDF content remain in reader/.
 */
export function mainReaderForTab(tabID: string): MainReaderRegistryEntry | null {
  try {
    return (
      (
        Zotero.Reader as unknown as {
          getByTabID?(id: string): MainReaderRegistryEntry | null;
        }
      ).getByTabID?.(tabID) ?? null
    );
  } catch {
    return null;
  }
}

/** Reads a Reader/Note tab's item without borrowing another tab's selection. */
export function currentMainItem(window: MainWindow): Zotero.Item | undefined {
  if (mainLibrarySelected(window)) return mainSelectedItems(window)[0];
  const tabID = selectedMainTabID(window);
  if (!tabID) return;
  const itemID = mainReaderForTab(tabID)?.itemID ?? selectedMainTabInfo(window)?.data?.itemID;
  if (itemID) return Zotero.Items.get(itemID) || undefined;
}

/** Zotero publishes context during init; its wrapper editor getter dereferences unready native state. */
function activeContextNoteEditor(window: MainWindow): ContextNoteEditor | undefined {
  return mainHost(window).ZoteroContextPane?.context?.activeEditor;
}

/** Mirrors Zotero's own focused-context-note test instead of treating any open note as active. */
export function mainContextNoteFocused(window: MainWindow): boolean {
  const editor = activeContextNoteEditor(window);
  const active = window.document?.activeElement ?? null;
  return !!(editor && active && (active === editor._iframe || editor.contains?.(active)));
}

export function currentTagSelection(window: MainWindow): string[] {
  // Native setFilter applies the same predicate to every current view row.
  // An explicitly empty predicate (or empty view) wins over stale selector state.
  const rows = mainViewScopeRows(window);
  if (rows) {
    return [
      ...new Set(
        rows.flatMap((row) => [...(row.tags ?? [])]).filter((tag) => typeof tag === 'string'),
      ),
    ];
  }
  const selected = mainPane(window)?.tagSelector?.getTagSelection?.() ?? [];
  return [...new Set([...selected].filter((tag): tag is string => typeof tag === 'string'))];
}

export async function applyMainTagFilter(
  window: MainWindow,
  tags: readonly string[],
): Promise<number> {
  const view = mainPane(window)?.itemsView;
  if (!view?.setFilter) throw new Error('Zotero item tag filtering is unavailable');
  const current = captureMainLibrary(window);
  await view.setFilter('tags', new Set(tags));
  if (!current()) throw new Error('Zotero library view was replaced');
  mainLibraryView(window)?.tagSelector?.setTagSelection(tags);
  return view.objectRowCount;
}

/** Preserve first-selected semantics, not the detached Scope Cursor. */
export function mainSelectedCollection(window: MainWindow): Zotero.Collection | undefined {
  const pane = mainPane(window);
  // The singular pane getter throws for Zotero 11's multi-scope selection.
  if (!pane) throw new Error('Zotero library view is unavailable');
  const selected = pane.getSelectedCollections?.();
  if (!Array.isArray(selected) || (selected.length && !selected[0]))
    throw new Error('Invalid Zotero collection selection');
  return selected[0];
}

export function mainTagScope(window: MainWindow): {
  readonly getTags: () => Promise<readonly TagJson[]>;
} {
  const rows = mainViewScopeRows(window) ?? [];
  return {
    // Match the native tag selector: search the current view, including Quick/Advanced/tag
    // predicates, rather than broadening each selected row to its entire library.
    getTags: async () => {
      if (!rows.length) return [];
      if (rows.length === 1) return rows[0]!.getTags();
      const native = Zotero as unknown as {
        CollectionTreeRow: {
          getTagsAcrossRows(rows: readonly TagScopeRow[]): Promise<readonly TagJson[]>;
        };
      };
      return native.CollectionTreeRow.getTagsAcrossRows(rows);
    },
  };
}

export function mainLibraryTreesAvailable(window: MainWindow): boolean {
  const pane = mainPane(window);
  return !!(pane?.collectionsView?.selection && pane.itemsView?.selection);
}

/** Operation capabilities capture the owning pane, never expose it to callers. */
export function mainLibrarySelection(
  window: MainWindow,
  isCurrent: () => boolean = () => true,
): ShowInLibraryHost | undefined {
  const view = mainLibraryView(window);
  if (!view) return undefined;
  const tabID = view.tabID;
  const sourceTabID = selectedMainTabID(window);
  const ownsView = captureMainLibrary(window);
  const current = () => isCurrent() && ownsView();
  return {
    selectItem: async (itemID) => {
      if (!current() || selectedMainTabID(window) !== sourceTabID) return false;
      restoreMinimizedMainWindow(window);
      if (!current() || selectedMainTabID(window) !== sourceTabID) return false;
      // Pane.selectItem may redirect if its view disconnects before the native
      // item lookup, and does not report whether the view found the item.
      if (!(await view.selectItems([itemID]))) return false;
      if (!current() || selectedMainTabID(window) !== sourceTabID) return false;
      const tabs = mainTabs(window);
      if (!tabs?.isLibraryTab(tabID)) return false;
      if (tabs.selectedID !== tabID)
        tabs.select(tabID, false, { focusElementID: view.itemsView?.id });
      return tabs.selectedID === tabID && current();
    },
  };
}

export function mainItemOpening(window: MainWindow): ItemOpenHost {
  const pane = mainHost(window).ZoteroPane;
  return {
    viewAttachment:
      mainLibraryView(window)?.collectionsView && pane?.viewAttachment
        ? (itemID) => pane.viewAttachment!(itemID)
        : undefined,
    openNote: pane?.openNote ? (itemID) => pane.openNote!(itemID) : undefined,
    loadURI: pane?.loadURI ? (uri) => pane.loadURI!(uri) : undefined,
  };
}

export async function openMainNote(
  window: MainWindow,
  itemID: number,
  openInWindow: boolean,
): Promise<void> {
  await mainHost(window).ZoteroPane?.openNote?.(itemID, { openInWindow });
}

export function focusMainContextPane(window: MainWindow): boolean {
  const context = mainHost(window).ZoteroContextPane;
  if (!context?.focus) return false;
  context.focus();
  return true;
}

/** Visible editor frames in the Main window, including Zotero's active context editor. */
export function mainNoteEditorWindows(main: MainWindow): Window[] {
  const frames = Array.from(
    main.document.querySelectorAll?.('browser,iframe') ?? [],
  ) as HTMLIFrameElement[];
  const contextFrame = activeContextNoteEditor(main)?._iframe;
  if (contextFrame && !frames.includes(contextFrame)) frames.push(contextFrame);
  const editors: Window[] = [];
  for (const frame of frames) {
    if (!frame.isConnected) continue;
    const style = (frame.ownerDocument.defaultView ?? main).getComputedStyle?.(frame);
    if (!style) continue;
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    )
      continue;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const candidate = frame.contentWindow;
    if (!candidate || candidate === main || isDeadObject(candidate)) continue;
    if (
      frame === contextFrame ||
      candidate.document?.querySelector?.('.primary-editor.ProseMirror')
    )
      editors.push(candidate);
  }
  return editors;
}

/** Captures an invocation's focus baseline without leaking the native Quick Search node. */
export function captureMainQuickSearchFocusClaim(window: MainWindow): () => boolean {
  const before = window.document.activeElement;
  const search = mainQuickSearch(window);
  return () => {
    const focused = window.document.activeElement;
    return !!(
      search &&
      focused &&
      focused !== before &&
      (focused === search || search.contains?.(focused))
    );
  };
}

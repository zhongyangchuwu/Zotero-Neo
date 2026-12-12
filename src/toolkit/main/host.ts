import type { SelectLibraryItemResult, ShowInLibraryHost } from '../../operations/show-in-library';
import type { ItemOpenHost } from '../../operations/open-item';
import type { MainWindow } from '../../core/contracts';
import type { TreeView } from './private-types';
import type { ItemRef } from '../../core/item-ref';
import { CleanupFailure } from '../../core/cleanup';
import { isDeadObject } from '../../platform/cross-compartment';

export type TagJson = _ZoteroTypes.Tags.TagJson;

type MainTab = {
  readonly id?: string;
  readonly tabID?: string;
  readonly title?: string;
  readonly label?: string;
  readonly type?: string;
  readonly dataset?: DOMStringMap;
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
  readonly selectedID?: string;
  readonly selectedIsLibrary?: boolean;
  readonly _selectedID?: string;
  readonly _tabs?: readonly MainTab[];
  readonly tabs?: readonly MainTab[];
  close?(id?: string): void;
  selectNext?(): void;
  selectPrev?(): void;
  select?(id: string, reopening?: boolean, options?: { keepTabFocused: boolean }): void;
  selectTab?(id: string): void;
  showTab?(id: string): void;
  getTabInfo?(id?: string): MainTabInfo;
};

type LibraryView = {
  readonly tabID: string;
  readonly isConnected?: boolean;
  readonly loaded?: boolean;
  getElement(id: string): HTMLElement | null;
};

type MainPane = {
  readonly libraryView?: LibraryView | null;
  getLibraryView?(tabID: string): LibraryView | null;
  getSelectedLibraryIDs?(): readonly number[];
  readonly collectionsView?: TreeView;
  readonly itemsView?: TreeView & {
    readonly rowCount?: number;
    readonly objectRowCount: number;
    readonly collectionTreeRows?: readonly TagScopeRow[];
    setFilter?(type: 'tags' | 'search', value: ReadonlySet<string> | string): Promise<void> | void;
  };
  onCollectionSelected?(): Promise<void>;
  getSelectedItems?(): Zotero.Item[];
  getSelectedCollection?(): Zotero.Collection | false | undefined;
  getSelectedCollections?(): Zotero.Collection[];
  selectItem?(id: number, options?: { libraryView: LibraryView }): SelectLibraryItemResult;
  toggleAdvancedSearchState?(state: 'open' | 'collapsed' | 'closed'): Promise<void> | void;
  openAdvancedSearchFromQuickSearch?(text: string, mode?: string): Promise<void> | void;
  viewAttachment?(id: number): void;
  openNote?(id: number, options?: { openInWindow: boolean }): Promise<void> | void;
  loadURI?(uri: string): void;
  getCollectionTreeRows?(): readonly TagScopeRow[];
  tagSelector?: {
    getTagSelection?(): ReadonlySet<string>;
    selectedTags?: Set<string>;
  } | null;
};
type MainQuickSearch = HTMLElement & {
  searchTextbox?: {
    value?: string;
    select?(): void;
    focus?(): void;
    matches?(selector: string): boolean;
    hasAttribute?(name: string): boolean;
  };
  value?: string;
};

export interface MainViewFilterState {
  readonly quickSearchText: string;
  readonly tags: readonly string[];
  readonly advancedSearch: boolean;
}

type ScopeCursorTree = {
  _onSelection?(
    index: number,
    shiftSelect: boolean,
    toggleSelection: boolean,
    moveFocused: boolean,
    shouldDebounce?: boolean,
  ): void;
};

type ScopeRow = { readonly id?: string };

type ScopeCursorView = {
  readonly rowCount?: number;
  readonly tree?: ScopeCursorTree;
  readonly selection?: {
    readonly focused?: number;
    readonly selected?: Iterable<number>;
    readonly count?: number;
    select?(index: number, shouldDebounce?: boolean): boolean | void;
    toggleSelect?(index: number, shouldDebounce?: boolean): void;
    clearSelection?(): void;
  };
  getRow?(index: number): ScopeRow | undefined;
  getRowIndexByID?(id: string): number | false;
  selectByID?(id: string, ensureRowVisible?: boolean): Promise<void> | void;
  ensureRowIsVisible?(index: number): void;
};

type ItemTreeRow = {
  readonly isObjectRow?: boolean;
  readonly ref?: Zotero.Item;
};

type MainEventBinding = {
  addListener(listener: () => void | Promise<void>): void;
  removeListener(listener: () => void | Promise<void>): void;
};

type MainRowUpdateOptions = {
  readonly selection?: unknown;
  readonly selectInActiveWindow?: boolean;
  readonly restoreSelection?: boolean;
};
type MainRowUpdateBinding = {
  addListener(
    listener: (rows: unknown, options?: MainRowUpdateOptions) => void | Promise<void>,
  ): void;
  removeListener(
    listener: (rows: unknown, options?: MainRowUpdateOptions) => void | Promise<void>,
  ): void;
};

type ItemCursorView = {
  readonly rowCount?: number;
  readonly tree?: ScopeCursorTree;
  readonly onSelect?: MainEventBinding;
  readonly onRefresh?: MainEventBinding;
  readonly rowProvider?: { readonly onUpdate?: MainRowUpdateBinding };
  readonly _itemTreeLoadingDeferred?: unknown;
  readonly _loadingDeferredResolved?: boolean;
  readonly selection?: {
    readonly focused?: number;
    readonly selected?: ReadonlySet<number>;
    select?(index: number, shouldDebounce?: boolean): boolean | void;
  };
  getRow?(index: number): ItemTreeRow | undefined;
  getRowIndexByID?(id: number): number | false;
  ensureRowIsVisible?(index: number): void;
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
  const tabs = mainTabs(window);
  return tabs?.selectedID ?? tabs?._selectedID;
}

// Zotero 10 owns a single tree per window. In 11 the pane getters follow the most
// recently active library, even in a Reader. A missing view is NOT the primary tree.
const SINGLE_LIBRARY_TAB = 'zotero-pane';

export function mainLibrarySelected(window: MainWindow, info?: MainTabInfo): boolean {
  return (
    mainTabs(window)?.selectedIsLibrary ??
    (selectedMainTabID(window) === SINGLE_LIBRARY_TAB ||
      (info ?? selectedMainTabInfo(window))?.type?.startsWith('library') === true)
  );
}

function libraryView(
  window: MainWindow,
  pane = mainHost(window).ZoteroPane,
): LibraryView | null | undefined {
  if (!pane || !('libraryView' in pane)) return undefined;
  const view = pane.libraryView;
  if (
    !view?.tabID ||
    view.isConnected === false ||
    view.loaded === false ||
    (pane.getLibraryView && pane.getLibraryView(view.tabID) !== view) ||
    (mainTabs(window)?.selectedIsLibrary && selectedMainTabID(window) !== view.tabID)
  )
    return null;
  return view;
}

export function mainLibraryElement(window: MainWindow, id: string): HTMLElement | null {
  const view = libraryView(window);
  return view === undefined
    ? (window.document.getElementById?.(id) ?? null)
    : (view?.getElement?.(id) ?? null);
}

/** Capture native identity, never a tab label or a row generation. Invalidating the
 * view also fences work when a load, unload or selection event never arrives. */
export function captureMainLibrary(window: MainWindow): () => boolean {
  const pane = mainHost(window).ZoteroPane;
  const view = libraryView(window, pane);
  const items = pane?.itemsView;
  return () =>
    !window.closed &&
    mainHost(window).ZoteroPane === pane &&
    libraryView(window, pane) === view &&
    pane?.itemsView === items;
}

export function activateLibraryTab(window: MainWindow): boolean {
  const view = libraryView(window);
  const id = view === undefined ? SINGLE_LIBRARY_TAB : view?.tabID;
  if (!id) return false;
  if (selectedMainTabID(window) !== id) {
    const tabs = mainTabs(window);
    if (!tabs?.select || !tabs._tabs?.some((tab) => tab.id === id)) return false;
    // Otherwise native select queues a refocus that steals the identifier popup.
    tabs.select(id, false, { keepTabFocused: true });
  }
  return selectedMainTabID(window) === id && libraryView(window) === view;
}

export function selectedMainTabInfo(window: MainWindow): MainTabInfo | undefined {
  const info = mainTabs(window)?.getTabInfo?.(selectedMainTabID(window));
  if (!info) return undefined;
  return {
    id: info.id,
    type: info.type,
    subType: info.subType,
    data: info.data ? { itemID: info.data.itemID } : undefined,
  };
}

const mainTabSnapshots = new WeakMap<MainTab, MainTabSnapshot>();

function mainTabSnapshot(tab: MainTab): MainTabSnapshot {
  const id = tab.id ?? tab.tabID ?? tab.dataset?.id;
  const title = tab.title;
  const label = tab.label;
  const type = tab.type;
  const displayTitle = title ?? label ?? tab.dataset?.title ?? id;
  const kind = type ?? tab.dataset?.type ?? 'tab';
  const previous = mainTabSnapshots.get(tab);
  if (
    previous &&
    previous.id === id &&
    previous.title === title &&
    previous.label === label &&
    previous.type === type &&
    previous.displayTitle === displayTitle &&
    previous.kind === kind
  )
    return previous;
  const snapshot = Object.freeze({ id, title, label, type, displayTitle, kind });
  mainTabSnapshots.set(tab, snapshot);
  return snapshot;
}

/** Projects only the selected inventory member, preserving native ID fallbacks. */
export function selectedMainTabSnapshot(window: MainWindow): MainTabSnapshot | undefined {
  const tabs = mainTabs(window);
  const inventory = tabs?._tabs ?? tabs?.tabs;
  if (!inventory) return undefined;
  const selectedID = tabs?.selectedID ?? tabs?._selectedID;
  for (const tab of inventory) {
    if ((tab.id ?? tab.tabID ?? tab.dataset?.id) === selectedID) return mainTabSnapshot(tab);
  }
  return undefined;
}

/** Full inventory projection is reserved for explicit inventory consumers such as Picker. */
export function mainTabList(window: MainWindow): readonly MainTabSnapshot[] {
  const tabs = mainTabs(window);
  return (tabs?._tabs ?? tabs?.tabs ?? []).map(mainTabSnapshot);
}

/** Restores a minimized Library window before handing keyboard focus to its UI. */
export function activateMainWindow(window: MainWindow): void {
  const host = mainHost(window);
  if (typeof host.STATE_MINIMIZED === 'number' && host.windowState === host.STATE_MINIMIZED)
    host.restore?.();
  window.focus();
}

export function selectMainTab(window: MainWindow, id: string): boolean {
  const tabs = mainTabs(window);
  if (!tabs) return false;

  const inventory = tabs._tabs ?? tabs.tabs;
  if (
    (inventory && !inventory.some((tab) => (tab.id ?? tab.tabID ?? tab.dataset?.id) === id)) ||
    (!inventory && tabs.getTabInfo && !tabs.getTabInfo(id))
  ) {
    return false;
  }

  if (selectedMainTabID(window) === id) return true;
  const select = tabs.select ?? tabs.selectTab ?? tabs.showTab;
  if (!select) return false;
  select.call(tabs, id);
  return selectedMainTabID(window) === id;
}

export function cycleMainTab(window: MainWindow, direction: 1 | -1): void {
  const tabs = mainTabs(window);
  if (!tabs) return;
  if (direction < 0 && tabs.selectPrev) tabs.selectPrev();
  else if (direction > 0 && tabs.selectNext) tabs.selectNext();
  else {
    const ids: string[] = [];
    for (const tab of tabs._tabs ?? tabs.tabs ?? []) {
      const id = tab.id ?? tab.tabID ?? tab.dataset?.id;
      if (id) ids.push(id);
    }
    const index = ids.indexOf(selectedMainTabID(window) ?? '');
    const next = ids[(index + direction + ids.length) % ids.length];
    if (next) selectMainTab(window, next);
  }
}

export function closeSelectedMainTab(window: MainWindow): void {
  const tabs = mainTabs(window);
  tabs?.close?.(selectedMainTabID(window));
}

export function mainPane(window: MainWindow): MainPane | undefined {
  const pane = mainHost(window).ZoteroPane;
  return libraryView(window, pane) === null ? undefined : pane;
}

function mainQuickSearch(window: MainWindow): MainQuickSearch | undefined {
  return (mainLibraryElement(window, 'zotero-tb-search') as MainQuickSearch | null) ?? undefined;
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
    mainLibraryElement(window, 'item-tree-main-default'),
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
  const pane = mainPane(window);
  return pane?.itemsView?.collectionTreeRows ?? pane?.getCollectionTreeRows?.();
}

export function mainViewFilterState(window: MainWindow): MainViewFilterState {
  const rows = mainViewScopeRows(window) ?? [];
  const quick = mainQuickSearch(window);
  const quickSearchText = String(
    quick?.value ?? quick?.searchTextbox?.value ?? rows[0]?.searchText ?? '',
  );
  return {
    quickSearchText,
    tags: currentTagSelection(window),
    advancedSearch: rows.some((row) => !!row.advancedSearch),
  };
}

export function focusMainQuickSearch(window: MainWindow): boolean {
  const textbox = mainQuickSearch(window)?.searchTextbox;
  if (!textbox?.select) return false;
  textbox.select();
  return true;
}

export async function applyMainQuickSearch(window: MainWindow, text: string): Promise<boolean> {
  const view = mainPane(window)?.itemsView;
  const quick = mainQuickSearch(window);
  if (!view?.setFilter || !quick) return false;
  const current = captureMainLibrary(window);

  quick.value = text;
  if (!current()) return false;
  if (quick.searchTextbox) quick.searchTextbox.value = text;
  if (!current()) return false;
  await view.setFilter('search', text);
  return current();
}

export async function openMainAdvancedSearch(window: MainWindow): Promise<boolean> {
  const pane = mainPane(window);
  if (!pane) return false;
  const quick = mainQuickSearch(window);
  const text = String(quick?.value ?? quick?.searchTextbox?.value ?? '').trim();

  if (text && pane.openAdvancedSearchFromQuickSearch) {
    let mode = 'fields';
    try {
      const prefs = Zotero.Prefs as typeof Zotero.Prefs & {
        getForWindow?(owner: MainWindow, key: string): unknown;
      };
      const key = 'search.quicksearch-mode';
      mode = String(
        (prefs.getForWindow ? prefs.getForWindow(window, key) : prefs.get(key)) ?? mode,
      );
    } catch {}
    await pane.openAdvancedSearchFromQuickSearch(text, mode);
    return true;
  }

  if (!pane.toggleAdvancedSearchState) return false;
  await pane.toggleAdvancedSearchState('open');
  return true;
}

export async function closeMainAdvancedSearch(window: MainWindow): Promise<boolean> {
  const pane = mainPane(window);
  if (!pane?.toggleAdvancedSearchState) return false;
  await pane.toggleAdvancedSearchState('closed');
  return true;
}

function mainScopeView(window: MainWindow): ScopeCursorView | undefined {
  return mainPane(window)?.collectionsView as unknown as ScopeCursorView | undefined;
}

export function mainScopeCursorRow(window: MainWindow): number | undefined {
  return mainScopeView(window)?.selection?.focused;
}

export function mainScopeSelectedRows(window: MainWindow): number[] {
  const selection = mainScopeView(window)?.selection;
  if (!selection) return [];
  if (selection.selected) return [...selection.selected].filter((row) => Number.isInteger(row));
  const focused = selection.focused;
  return selection.count && focused !== undefined ? [focused] : [];
}

export function mainScopeSelectedIDs(window: MainWindow): string[] {
  const view = mainScopeView(window);
  if (!view) return [];
  return mainScopeSelectedRows(window)
    .map((row) => view.getRow?.(row)?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export async function restoreMainScopeIDs(
  window: MainWindow,
  ids: readonly string[],
  isCurrent: () => boolean,
): Promise<boolean> {
  const pane = mainPane(window);
  const view = mainScopeView(window);
  const selection = view?.selection;
  const current = () => isCurrent() && mainScopeView(window) === view;
  if (!view || !selection || !current()) return false;

  if (!ids.length) {
    if (mainScopeSelectedIDs(window).length) {
      if (!selection.clearSelection) return false;
      selection.clearSelection();
    }
    return current() && mainScopeSelectedIDs(window).length === 0;
  }
  if (!pane?.onCollectionSelected) return false;

  const rows = ids.map((id) => view.getRowIndexByID?.(id));
  if (
    rows.some((row) => typeof row !== 'number' || !Number.isInteger(row) || row < 0) ||
    new Set(ids).size !== ids.length
  ) {
    return false;
  }

  const [first, ...rest] = ids;
  if (!first) return false;
  if (view.selectByID) await view.selectByID(first, true);
  else {
    const row = rows[0];
    if (row === undefined || row === false || !selection.select) return false;
    selection.select(row, false);
  }
  for (const id of rest) {
    if (!current()) return false;
    // Selecting the first scope may have expanded or reordered the tree.
    const row = view.getRowIndexByID?.(id);
    if (typeof row !== 'number' || !Number.isInteger(row) || row < 0) return false;
    if (!mainScopeSelectedRows(window).includes(row)) selection.toggleSelect?.(row, false);
  }

  const selected = mainScopeSelectedIDs(window);
  if (!current() || selected.length !== ids.length || !ids.every((id) => selected.includes(id)))
    return false;

  // selectByID() may observe an earlier native select event. Queue behind the
  // pane's serial scope handler before restoring filters, Cursor or focus.
  await pane.onCollectionSelected();
  if (!current() || mainPane(window) !== pane) return false;
  const settled = mainScopeSelectedIDs(window);
  const rendered = pane.itemsView?.collectionTreeRows;
  return (
    settled.length === ids.length &&
    ids.every((id) => settled.includes(id)) &&
    rendered?.length === ids.length &&
    ids.every((id) => rendered.some((row) => row.id === id))
  );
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
  const view = mainScopeView(window);
  const last = Math.max(0, (view?.rowCount ?? 1) - 1);
  if (!view?.tree?._onSelection || index < 0 || index > last) return false;
  view.tree._onSelection(index, false, false, true, shouldDebounce);
  view.ensureRowIsVisible?.(index);
  return true;
}

/** Maps one rendered item-tree row to its stable item identity. */
export function mainItemRefAtRow(window: MainWindow, index: number): ItemRef | undefined {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const row = view?.getRow?.(index);
  const item = row?.ref;
  if (!item || row?.isObjectRow === false) return undefined;
  if (!Number.isInteger(item.id) || item.id <= 0) return undefined;
  if (!Number.isInteger(item.libraryID) || item.libraryID <= 0) return undefined;
  return { libraryID: item.libraryID, itemID: item.id };
}

export function currentMainItemCursorRef(window: MainWindow): ItemRef | undefined {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const focused = view?.selection?.focused;
  return focused === undefined ? undefined : mainItemRefAtRow(window, focused);
}

export function mainItemRowForRef(window: MainWindow, ref: ItemRef): number | undefined {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const index = view?.getRowIndexByID?.(ref.itemID);
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return undefined;
  const visible = mainItemRefAtRow(window, index);
  if (!visible || visible.itemID !== ref.itemID || visible.libraryID !== ref.libraryID)
    return undefined;
  return index;
}

export function visibleMainSelectionCount(window: MainWindow, refs: readonly ItemRef[]): number {
  let count = 0;
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.libraryID}:${ref.itemID}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (mainItemRowForRef(window, ref) !== undefined) count += 1;
  }
  return count;
}

export function mainItemCursorRow(window: MainWindow): number | undefined {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const focused = view?.selection?.focused;
  return focused === undefined ? undefined : focused;
}

export function mainItemViewSettled(window: MainWindow): boolean {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  return view?._loadingDeferredResolved !== false;
}

export type MainItemViewGeneration = string | number | boolean | bigint | symbol | null | undefined;
const itemViewGenerations = new WeakMap<object, symbol>();

/** Equality follows native identity, but the private deferred never leaves Toolkit. */
export function mainItemViewGenerationToken(window: MainWindow): MainItemViewGeneration {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const native = view?._itemTreeLoadingDeferred;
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
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  const ownsView = captureMainLibrary(window);
  let retired = false;
  const current = () => !retired && ownsView();
  const { onSelect, onRefresh, onRowsSettled } = handlers;
  const select =
    onSelect &&
    (() => {
      if (current()) return onSelect();
    });
  const refresh =
    onRefresh &&
    (() => {
      if (current()) return onRefresh();
    });
  const rows =
    onRowsSettled &&
    ((_rows: unknown, options?: MainRowUpdateOptions) => {
      if (!current() || view?._loadingDeferredResolved === false) return;
      const explicit =
        options?.selection &&
        (!options.restoreSelection ||
          (options.selectInActiveWindow &&
            (Zotero.getActiveZoteroPane() as unknown as MainPane | undefined)?.itemsView === view));
      if (current()) return onRowsSettled(explicit ? 'explicit' : 'preserve');
    });
  const providerUpdates = view?.rowProvider?.onUpdate;
  const cleanup = (): void => {
    if (retired) return;
    retired = true;
    const failure = new CleanupFailure();
    if (select) failure.run(() => view?.onSelect?.removeListener(select));
    if (refresh) failure.run(() => view?.onRefresh?.removeListener(refresh));
    if (rows) failure.run(() => providerUpdates?.removeListener(rows));
    failure.rethrow();
  };
  try {
    if (select) view?.onSelect?.addListener(select);
    if (refresh) view?.onRefresh?.addListener(refresh);
    if (rows) providerUpdates?.addListener(rows);
  } catch (error) {
    try {
      cleanup();
    } catch {
      // Acquired listeners are retired; preserve the registration error over cleanup failures.
    }
    throw error;
  }
  return cleanup;
}

export function mainItemRowCount(window: MainWindow): number {
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
  return Math.max(0, view?.rowCount ?? 0);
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
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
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
  const view = mainPane(window)?.itemsView as unknown as ItemCursorView | undefined;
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
  return mainPane(window)?.getSelectedItems?.() ?? [];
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

/** Prefers the active Reader item, then the selected main-window item. */
export function currentMainItem(window: MainWindow): Zotero.Item | undefined {
  const tabID = selectedMainTabID(window);
  const reader = tabID ? mainReaderForTab(tabID) : null;
  try {
    if (reader?.itemID) {
      const item = Zotero.Items.get(reader.itemID);
      if (item !== false) return item;
    }
  } catch {
    // Fall through to the selected main-window item.
  }
  return mainSelectedItems(window)[0];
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
  const selector = mainPane(window)?.tagSelector;
  if (selector?.selectedTags) selector.selectedTags = new Set(tags);
  return view.objectRowCount;
}

/** Preserve first-selected semantics, not the detached Scope Cursor. */
export function mainSelectedCollection(window: MainWindow): Zotero.Collection | undefined {
  const pane = mainPane(window);
  const selectedCount =
    pane?.collectionsView?.selection?.count ?? mainScopeSelectedRows(window).length;
  // Use the documented singular API only when its single-selection precondition holds.
  if (selectedCount === 1 && pane?.getSelectedCollection) {
    const collection = pane.getSelectedCollection();
    if (collection) return collection;
  }
  // The underdocumented outer plural API, then legacy tree access, preserves zero/multi selection.
  return (
    pane?.getSelectedCollections?.()[0] ?? pane?.collectionsView?.getSelectedCollections?.()[0]
  );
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
export function mainLibrarySelection(window: MainWindow): ShowInLibraryHost | undefined {
  const pane = mainHost(window).ZoteroPane;
  if (!pane?.selectItem) return undefined;
  const view = libraryView(window, pane);
  const current = captureMainLibrary(window);
  return {
    selectItem: async (itemID) => {
      if (!current()) return false;
      if (view === undefined) return pane.selectItem!(itemID);
      if (!view) return false;
      const result = await pane.selectItem!(itemID, { libraryView: view });
      return current() && selectedMainTabID(window) === view.tabID && result === true;
    },
  };
}

export function mainItemOpening(window: MainWindow): ItemOpenHost {
  const pane = mainPane(window);
  return {
    viewAttachment: pane?.viewAttachment ? (itemID) => pane.viewAttachment!(itemID) : undefined,
    openNote: pane?.openNote ? (itemID) => pane.openNote!(itemID) : undefined,
    loadURI: pane?.loadURI ? (uri) => pane.loadURI!(uri) : undefined,
  };
}

export async function openMainNote(
  window: MainWindow,
  itemID: number,
  openInWindow: boolean,
): Promise<void> {
  const pane = mainPane(window);
  if (pane?.openNote) await pane.openNote(itemID, { openInWindow });
  else await Zotero.Notes.open(itemID, null, { openInWindow });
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

type Lookup = (id: string) => unknown;

type LibraryMembers = {
  itemsView?: unknown;
  collectionsView?: unknown;
  tagSelector?: unknown;
  onCollectionSelected?: unknown;
  search?: unknown;
  selectItems?: unknown;
  openAdvancedSearchFromQuickSearch?: unknown;
  toggleAdvancedSearchState?: unknown;
  _getActiveAdvancedSearch?: unknown;
  setAdvancedSearchState?: unknown;
};

/** A single-window fixture with a native Zotero 11 library element and pane forwarding. */
export function libraryPane<T extends object>(
  pane: T,
  getElement: Lookup = () => null,
  tabID = 'tab-library',
) {
  const view = { tabID, loaded: true, isConnected: true, getElement } as {
    tabID: string;
    loaded: boolean;
    isConnected: boolean;
    getElement: Lookup;
  } & Pick<T & LibraryMembers, keyof LibraryMembers>;
  const host = Object.assign(pane, {
    libraryView: view,
    getLibraryView(id: string) {
      return this.libraryView?.tabID === id ? this.libraryView : null;
    },
    async waitForLibraryView(id: string) {
      return this.getLibraryView(id);
    },
  });
  for (const key of [
    'itemsView',
    'collectionsView',
    'tagSelector',
    'onCollectionSelected',
    'search',
    'selectItems',
    'openAdvancedSearchFromQuickSearch',
    'toggleAdvancedSearchState',
    'setAdvancedSearchState',
    '_getActiveAdvancedSearch',
  ] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(pane, key);
    if (descriptor) Object.defineProperty(view, key, descriptor);
    Object.defineProperty(pane, key, {
      configurable: true,
      get: () => host.libraryView?.[key],
      set: (value: unknown) => Reflect.set(host.libraryView, key, value),
    });
  }
  return host;
}

type Tab = { id: string; type?: string; title?: string; data?: { itemID: number } };

/** Inventory and commands from Zotero's window-level native tab manager. */
export function nativeTabs<
  T extends {
    selectedID: string;
    _tabs?: readonly Tab[];
  },
>(overrides: T) {
  return {
    _tabs: [{ id: overrides.selectedID, type: 'library' }] as readonly Tab[],
    select(id: string) {
      if (this._tabs.some((tab) => tab.id === id)) this.selectedID = id;
    },
    selectNext() {
      const index = this._tabs.findIndex(({ id }) => id === this.selectedID);
      const tab = this._tabs[index + 1] ?? this._tabs[0];
      if (tab) this.select(tab.id);
    },
    selectPrev() {
      const index = this._tabs.findIndex(({ id }) => id === this.selectedID);
      const tab = this._tabs[index - 1] ?? this._tabs.at(-1);
      if (tab) this.select(tab.id);
    },
    isLibraryTab(id: string) {
      return this._tabs.some((tab) => tab.id === id && tab.type?.split('-')[0] === 'library');
    },
    get selectedType(): string | undefined {
      return this._tabs.find(({ id }) => id === this.selectedID)?.type;
    },
    get selectedIsLibrary(): boolean {
      return this.isLibraryTab(this.selectedID);
    },
    getTabInfo(id: string) {
      return this._tabs.find((tab) => tab.id === id) ?? {};
    },
    ...overrides,
  };
}

export type ScopeRow = {
  readonly id?: string;
  readonly ref?: { readonly libraryID?: number };
};

/** Both Zotero trees share native selection mechanics, not row or ID types. */
export type TreeView<Row = ScopeRow, ID = string> = {
  readonly id?: string;
  tree?: {
    focus?(): void;
    readonly _topDiv?: HTMLElement;
    _onSelection?(
      index: number,
      shiftSelect: boolean,
      toggleSelection: boolean,
      moveFocused: boolean,
      shouldDebounce?: boolean,
    ): void;
  };
  domEl?: HTMLElement;
  rowCount?: number;
  selection?: {
    focused?: number;
    count?: number;
    selected?: ReadonlySet<number>;
    readonly selectEventsSuppressed?: boolean;
    clearSelection?(): void;
    select?(index: number, shouldDebounce?: boolean): boolean | void;
    toggleSelect?(index: number, shouldDebounce?: boolean): void;
  };
  focus?(): void;
  ensureRowIsVisible?(index: number): void;
  isContainer?(index: number): boolean;
  isContainerOpen?(index: number): boolean;
  isContainerEmpty?(index: number): boolean;
  toggleOpenState?(index: number): Promise<void> | void;
  getParentIndex?(index: number): number;
  getRow?(index: number): Row | undefined;
  getRowIndexByID?(id: ID): number | false;
};

export type CollectionView = TreeView & {
  readonly _filter?: string;
  expandToCollection?(id: number): Promise<unknown>;
  setFilter?(text: string): Promise<void>;
  getSelectedCollections?(): Zotero.Collection[];
};

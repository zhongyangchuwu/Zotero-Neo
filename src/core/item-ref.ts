export interface ItemRef {
  readonly libraryID: number;
  readonly itemID: number;
}

/** Zotero item keys are unique within a library, not across libraries. */
export interface ZoteroItemRef {
  readonly libraryID: number;
  readonly key: string;
}

export function isZoteroItemRef(ref: ZoteroItemRef): boolean {
  return (
    Number.isSafeInteger(ref?.libraryID) &&
    ref.libraryID > 0 &&
    typeof ref.key === 'string' &&
    /^[A-Z0-9]{8}$/u.test(ref.key)
  );
}

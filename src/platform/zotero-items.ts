/** An ID lookup is not a receipt for the requested identity. */
export function zoteroItem(itemID: number, libraryID?: number): Zotero.Item | undefined {
  if (!Number.isSafeInteger(itemID) || itemID <= 0) return;
  const item = Zotero.Items.get(itemID);
  return item && item.id === itemID && (libraryID === undefined || item.libraryID === libraryID)
    ? item
    : undefined;
}

export function zoteroItems(itemIDs: number[]): Zotero.Item[] {
  return Zotero.Items.get(itemIDs);
}

export function zoteroLibraryItems(
  libraryID: number,
  scope: 'top-level' | 'all',
): Promise<Zotero.Item[]> {
  return Zotero.Items.getAll(libraryID, scope === 'top-level', false);
}

export async function searchZoteroLibraryNotes(libraryID: number): Promise<Zotero.Item[]> {
  await Zotero.Schema.schemaUpdatePromise;
  const search = new Zotero.Search();
  search.addCondition('libraryID', 'is', libraryID);
  search.addCondition('itemType', 'is', 'note');
  return zoteroItems(await search.search());
}

/** Stable actual ownership used by Notes Preview and confirmation revalidation. */
export function noteOwnerKey(note: Zotero.Item): string {
  const parent = note.parentItemID;
  return typeof parent === 'number' && Number.isInteger(parent) && parent > 0
    ? `library:${note.libraryID}:item:${parent}`
    : `library:${note.libraryID}:note:${note.id}`;
}

/** Resolve only the parent declared by the admitted child. An untrusted bulk
 * projection must not be able to substitute a different target for a write. */
export function normalizeTopLevelItemTargets(items: readonly Zotero.Item[], missing: number) {
  const byRef = new Map<number, Zotero.Item>();
  for (const item of items) {
    const parent = (item.isAttachment?.() || item.isNote?.()) && item.parentItemID;
    const topLevel = parent ? zoteroItem(parent, item.libraryID) : item;
    if (!topLevel) {
      missing++;
      continue;
    }
    // An explicitly selected parent keeps its own position, not a child's.
    if (!parent) byRef.delete(item.id);
    byRef.set(topLevel.id, topLevel);
  }
  return { items: [...byRef.values()], missing };
}

export function zoteroLibraryTags(libraryID: number) {
  return Zotero.Tags.getAll(libraryID);
}

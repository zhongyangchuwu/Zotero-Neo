export function zoteroLocale(): string {
  return typeof Zotero === 'undefined' ? '' : (Zotero.locale ?? '');
}

export function zoteroVersion(): string {
  return Zotero.version;
}

export function zoteroMainWindow(): Window | undefined {
  return Zotero.getMainWindow();
}

export function zoteroUserLibraryID(): number {
  return Zotero.Libraries.userLibraryID;
}

export function unregisterZoteroMenu(key: string): void {
  Zotero.MenuManager.unregisterMenu(key);
  // Zotero 11's explicit unregister drops the key before its shutdown observer
  // can evict the cached XUL nodes. The returned key is a literal class token.
  for (const owner of Zotero.getMainWindows()) {
    owner.document.querySelectorAll<Element>('.zotero-custom-menu-item').forEach((item) => {
      if (item.classList.contains(key)) item.remove();
    });
  }
}

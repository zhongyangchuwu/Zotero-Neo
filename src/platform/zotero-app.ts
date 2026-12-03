export function zoteroLocale(): string {
  return typeof Zotero === 'undefined' ? '' : (Zotero.locale ?? '');
}

export function zoteroVersion(): string {
  return Zotero.version;
}

export function zoteroMainWindow(): Window | undefined {
  return Zotero.getMainWindow();
}

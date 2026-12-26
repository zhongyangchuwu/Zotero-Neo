export function isLivePDF(item: Zotero.Item | false | undefined): item is Zotero.Item {
  return !!item && !item.deleted && item.isPDFAttachment() && !item.parentItem?.deleted;
}

export class PaperSourceError extends Error {
  constructor(readonly problem: 'missing' | 'unreadable' | 'tooLarge') {
    super(problem);
  }
}

/** Stream the exact native file's hash without reading it into memory or opening a PDF parser. */
export async function verifyPaperSource(
  item: Zotero.Item | false | undefined,
  checkpoint?: () => void | Promise<void>,
  maxBytes = Infinity,
) {
  if (!isLivePDF(item)) throw new PaperSourceError('missing');
  if (typeof IOUtils === 'undefined') Components.utils.importGlobalProperties(['IOUtils']);
  const path = await item.getFilePathAsync();
  if (!path) throw new PaperSourceError('missing');
  if (checkpoint) await checkpoint();
  const { size, type } = await IOUtils.stat(path);
  if (type !== 'regular') throw new PaperSourceError('unreadable');
  if (size !== undefined && size > maxBytes) throw new PaperSourceError('tooLarge');
  if (checkpoint) await checkpoint();
  const hash = await IOUtils.computeHexDigest(path, 'sha256');
  if (checkpoint) await checkpoint();
  if (!isLivePDF(item)) throw new PaperSourceError('missing');
  return { path, size, hash };
}

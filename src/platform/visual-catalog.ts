import {
  adaptDetection,
  Overrides,
  type PageInfo,
  type VisualItem,
} from '../../packages/reader-ui/model';
import type { IndexedPaper } from '../core/visual-target';
import { createAbortController } from './abort-controller';
import { indexedPaperHashes, paperProfileFiles } from './paper-profile-files';
import { createPaperStorage } from './paper-storage';
import { record, validIndex } from './paper-storage-shapes';
import { VisualRenderer } from './visual-renderer';

interface Source {
  libraryID: number;
  key: string;
  size: number;
  lastModified: number;
}
type IndexListener = (batch?: AbortSignal) => void | Promise<void>;
const changed = new Set<IndexListener>();
const writes = new Map<string, Promise<void>>();
export function watchVisualIndex(listener: IndexListener) {
  changed.add(listener);
  return () => changed.delete(listener);
}
export async function indexChanged(batch?: AbortSignal) {
  for (const refresh of changed) await refresh(batch);
}

function sources(value: unknown): Source[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (source): source is Source =>
      source &&
      Number.isSafeInteger(source.libraryID) &&
      typeof source.key === 'string' &&
      /^[A-Z0-9]{8}$/u.test(source.key) &&
      Number.isFinite(source.size) &&
      Number.isFinite(source.lastModified),
  );
}

async function fileStamp(attachment: Zotero.Item) {
  const path = await attachment.getFilePathAsync();
  if (!path) return;
  const { size, lastModified } = await IOUtils.stat(path);
  if (size === undefined || lastModified === undefined) return;
  return { path, size, lastModified };
}

/** Bind by Zotero identity, never by title, active selection, or a path from a JSON file. */
export function rememberPaper(
  owner: Window,
  hash: string,
  attachmentID: number,
  pages?: PageInfo[],
  signal?: AbortSignal,
) {
  const files = paperProfileFiles(owner, hash, '');
  const task = (writes.get(hash) ?? Promise.resolve()).then(async () => {
    signal?.throwIfAborted();
    const attachment = await Zotero.Items.getAsync(attachmentID);
    if (!attachment || !attachment.isPDFAttachment() || attachment.deleted) return;
    const stamp = await fileStamp(attachment);
    if (!stamp) return;
    const { libraryID, key } = attachment;
    const { size, lastModified } = stamp;
    const bindings = sources(await files.read('sources.json'));
    if (pages) {
      // The batch already read the actual CropBoxes. Publish those before advancing
      // so a live library needn't open a second PDF just to place the new cards.
      const projection = await files.read('projection.json');
      if (!validIndex(projection, hash))
        await files.write(
          'projection.json',
          { version: 1, docHash: hash, pages, items: [] },
          signal,
        );
      if (changed.size) {
        const renderer = new VisualRenderer(owner);
        try {
          // Recover missing table notes in the gap between scans, never concurrently.
          await readVisuals(
            owner,
            hash,
            attachmentID,
            renderer,
            signal ?? createAbortController().signal,
          );
        } finally {
          renderer.destroy();
        }
      }
    }
    const old = bindings.find((s) => s.key === key && s.libraryID === libraryID);
    if (old && old.size === size && old.lastModified === lastModified) return;
    // The file could have been replaced since the Reader loaded its bytes.
    if ((await IOUtils.computeHexDigest(stamp.path, 'sha256')) !== hash) return;
    if (old) Object.assign(old, { size, lastModified });
    else bindings.push({ libraryID, key, size, lastModified });
    await files.write('sources.json', bindings, signal);
    signal?.throwIfAborted();
    // A batch publishes after the write lock is released: loadCatalog awaits it.
    if (!pages) void indexChanged();
  });
  const tail = task.catch(() => {});
  writes.set(hash, tail);
  void tail.then(() => {
    if (writes.get(hash) === tail) writes.delete(hash);
  });
  return task;
}

function paperMetadata(attachment: Zotero.Item, hash: string, items: VisualItem[]): IndexedPaper {
  const parent = attachment.parentItemID ? Zotero.Items.get(attachment.parentItemID) : attachment;
  if (!parent || parent.deleted || parent.libraryID !== attachment.libraryID)
    throw new Error('The source item is not available.');
  const creators = parent.getCreators();
  const first = creators.find((creator) => creator.creatorTypeID === 1) ?? creators[0];
  const author = first ? [first.firstName, first.lastName].filter(Boolean).join(' ') : '';
  const year = parent.getField('date').match(/\b[12]\d{3}\b/u)?.[0] ?? '';
  const venue =
    parent.getField('publicationTitle', false, true) || parent.getField('conferenceName');
  const origins = parent === attachment ? [attachment] : [parent, attachment];
  const collectionIDs = new Set(origins.flatMap((entry) => entry.getCollections()));
  const collections = [...collectionIDs].flatMap((id) => {
    const collection = Zotero.Collections.get(id);
    return collection && !collection.deleted
      ? [{ id: `${collection.libraryID}:${collection.key}`, name: collection.name }]
      : [];
  });
  return {
    attachmentID: attachment.id,
    paper: {
      id: `${attachment.libraryID}:${attachment.key}:${hash}`,
      hash,
      title: parent.getField('title') || parent.getDisplayTitle() || attachment.getDisplayTitle(),
      author,
      year,
      venue,
      collections,
      tags: [...new Set(origins.flatMap((entry) => entry.getTags().map(({ tag }) => tag)))],
      items,
    },
  };
}

/** Geometry and recovered table notes are derived data. Never rewrite the frozen engine index. */
async function readVisuals(
  owner: Window,
  hash: string,
  attachmentID: number,
  renderer: VisualRenderer,
  signal: AbortSignal,
) {
  const storage = createPaperStorage(owner, hash);
  const files = paperProfileFiles(owner, hash, '');
  const raw = await storage.read(`index.${hash}.json`);
  if (!raw) throw new Error('No index for this PDF.');
  const projection = await files.read('projection.json');
  const cached =
    record(projection)?.version === 1 && validIndex(projection, hash)
      ? (projection as { pages: PageInfo[]; items: VisualItem[] })
      : null;
  const pages = cached?.pages ?? (await renderer.pages(attachmentID, hash, signal));
  signal.throwIfAborted();
  const { index } = adaptDetection(raw, hash, pages);
  const extras = new Map(cached?.items.map((item) => [item.id, item]));
  const missing: VisualItem[] = [];
  for (const item of index.items) {
    if (item.kind !== 'table' || !item.subjectBox || item.footnotes.some(Boolean)) continue;
    const previous = extras.get(item.id);
    if (
      previous &&
      previous.pageIndex === item.pageIndex &&
      previous.subjectBox?.every((v, i) => v === item.subjectBox![i])
    ) {
      item.footnoteBoxes = previous.footnoteBoxes;
      item.footnotes = previous.footnotes;
    } else missing.push(item);
  }
  if (missing.length) await renderer.footnotes(attachmentID, hash, missing, signal);
  if (!cached || missing.length) {
    for (const table of missing) extras.set(table.id, table);
    await files.write('projection.json', { ...index, items: [...extras.values()] }, signal);
  }
  const overrides = new Overrides(index, storage);
  await overrides.load();
  return overrides.items;
}

export async function currentPaper(
  owner: Window,
  hash: string,
  attachmentID: number,
  renderer: VisualRenderer,
  signal: AbortSignal,
) {
  const item = await Zotero.Items.getAsync(attachmentID);
  if (!item || !item.isPDFAttachment() || item.deleted) throw new Error('PDF is unavailable.');
  const stamp = await fileStamp(item);
  if (!stamp || (await IOUtils.computeHexDigest(stamp.path, 'sha256')) !== hash)
    throw new Error('This attachment has changed. Reopen it before exporting.');
  const items = await readVisuals(owner, hash, attachmentID, renderer, signal);
  return paperMetadata(item, hash, items);
}

/** Older profiles have hashes but no attachment keys. Stream local files serially only for those hashes. */
async function recoverLegacy(owner: Window, missing: Set<string>, signal: AbortSignal) {
  const recovered = new Map<string, Zotero.Item>();
  const ids = await Zotero.DB.columnQueryAsync<number>(
    `SELECT itemID FROM itemAttachments WHERE contentType = 'application/pdf'
       AND itemID NOT IN (SELECT itemID FROM deletedItems)`,
  );
  for (const id of ids) {
    signal.throwIfAborted();
    if (!missing.size) break;
    const item = await Zotero.Items.getAsync(id);
    if (!item || !item.isPDFAttachment()) continue;
    const path = await item.getFilePathAsync();
    if (!path) continue;
    let hash: string;
    try {
      hash = await IOUtils.computeHexDigest(path, 'sha256');
    } catch {
      continue; // An unreadable linked file must not hide other matches.
    }
    if (!missing.delete(hash)) continue;
    recovered.set(hash, item);
    await rememberPaper(owner, hash, id);
  }
  return recovered;
}

export async function loadCatalog(owner: Window, renderer: VisualRenderer, signal: AbortSignal) {
  const hashes = await indexedPaperHashes();
  const matches = new Map<string, Zotero.Item[]>();
  const legacy = new Set<string>();
  const failures = new Set<string>();
  for (const hash of hashes) {
    signal.throwIfAborted();
    try {
      await writes.get(hash);
      const bindings = sources(await paperProfileFiles(owner, hash, '').read('sources.json'));
      if (!bindings.length) legacy.add(hash);
      const attachments: Zotero.Item[] = [];
      for (const binding of bindings) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(binding.libraryID, binding.key);
        if (!item || item.deleted || !item.isPDFAttachment()) continue;
        const stamp = await fileStamp(item);
        if (!stamp) continue;
        if (stamp.size !== binding.size || stamp.lastModified !== binding.lastModified) {
          if ((await IOUtils.computeHexDigest(stamp.path, 'sha256')) !== hash) continue;
          await rememberPaper(owner, hash, item.id);
        }
        attachments.push(item);
      }
      if (attachments.length) matches.set(hash, attachments);
    } catch {
      failures.add(hash);
    }
  }
  if (legacy.size) {
    for (const [hash, item] of await recoverLegacy(owner, legacy, signal))
      matches.set(hash, [item]);
  }
  const papers = new Map<string, IndexedPaper>();
  for (const hash of hashes) {
    signal.throwIfAborted();
    const attachments = matches.get(hash);
    if (!attachments) {
      failures.add(hash);
      continue;
    }
    try {
      const items = await readVisuals(owner, hash, attachments[0].id, renderer, signal);
      for (const attachment of attachments) {
        const source = paperMetadata(attachment, hash, items);
        papers.set(source.paper.id, source);
      }
    } catch {
      signal.throwIfAborted();
      failures.add(hash); // One stale index is reported separately from usable results.
    }
  }
  return { papers, unavailable: failures.size };
}

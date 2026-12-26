import type { NotePlan, NoteVisual } from '../core/visual-library';
import { visualNoteMarkup, visualPosition, type EmbeddedVisual } from '../core/visual-note-markup';
import { equationKey } from '../core/equation-cache';
import { createPaperStorage } from './paper-storage';
import { validAnalysis } from './paper-storage-shapes';
import { isDeadObject } from './cross-compartment';

function checkOwner(owner: Window, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (isDeadObject(owner) || owner.closed) throw new Error('The Zotero window has closed.');
}

async function pdfAttachment(id: number): Promise<Zotero.Item> {
  const item = await Zotero.Items.getAsync(id);
  if (!item || item.deleted || !item.isPDFAttachment() || item.parentItem?.deleted)
    throw new Error('The source PDF is no longer available.');
  return item;
}

async function erasePartial(item: Zotero.Item, error: unknown): Promise<never> {
  if (item.id) {
    try {
      // Zotero also deletes children and their stored files when erasing a note.
      await item.eraseTx();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Could not roll back the incomplete Zotero item.',
      );
    }
  }
  throw error;
}

export async function createVisualNote(
  owner: Window,
  plan: NotePlan,
  render: (entry: NoteVisual) => Promise<Blob>,
  signal: AbortSignal,
): Promise<number> {
  checkOwner(owner, signal);
  const first = plan.rows.find((row) => row.entries.length)?.entries[0];
  if (!first) throw new Error('There are no visuals to export.');

  const review = plan.reviewTitle !== undefined;
  const origin = await pdfAttachment(first.attachmentID);
  const attachments = new Map<number, Zotero.Item>([[origin.id, origin]]);
  const citations = new Map<number, EmbeddedVisual['citation']>();
  for (const row of plan.rows) {
    for (const entry of row.entries) {
      if (!review && entry.attachmentID !== origin.id)
        throw new Error('A visual summary must use a single source PDF.');
      if (attachments.has(entry.attachmentID)) continue;
      checkOwner(owner, signal);
      attachments.set(entry.attachmentID, await pdfAttachment(entry.attachmentID));
    }
  }
  checkOwner(owner, signal);

  const note = new Zotero.Item('note');
  if (!review && origin.library.editable && origin.library.filesEditable) {
    note.libraryID = origin.libraryID;
    if (origin.parentItem?.isRegularItem()) note.parentItemID = origin.parentItem.id;
  } else {
    // Reviews can cite multiple libraries; read-only sources can still be exported to My Library.
    note.libraryID = Zotero.Libraries.userLibraryID;
  }
  // Delay Zotero's add/modify notifications until images and markup are ready together.
  const notifier = Zotero.Notifier as typeof Zotero.Notifier & {
    Queue: new () => _ZoteroTypes.Notifier.Queue;
  };
  const notifierQueue = new notifier.Queue();
  const saveOptions = { skipSelect: true, notifierQueue };
  try {
    await note.saveTx(saveOptions);
    const images = new Map<NoteVisual, EmbeddedVisual>();
    for (const row of plan.rows) {
      for (const entry of row.entries) {
        if (images.has(entry)) continue;
        checkOwner(owner, signal);
        const attachment = attachments.get(entry.attachmentID)!;
        const attachmentURI = Zotero.URI.getItemURI(attachment);
        const source = attachment.parentItem ?? attachment;
        let citation = citations.get(source.id);
        if (!citation) {
          const uri = Zotero.URI.getItemURI(source);
          const title = source.getDisplayTitle();
          // Zotero's CSL conversion also maps a standalone PDF attachment to a document.
          const itemData: Record<string, unknown> = Zotero.Utilities.Item.itemToCSLJSON(source);
          citation = { uris: [uri], title, itemData };
          citations.set(source.id, citation);
          // Keep a single standalone review. Link from the note only: never
          // modify the original papers or relate items across libraries.
          if (review && source.libraryID === note.libraryID) note.addRelatedItem(source);
        }
        const blob = await render(entry);
        checkOwner(owner, signal);
        if (blob.type !== 'image/png' || !blob.size)
          throw new Error('The visual did not render to a PNG.');
        const image = await Zotero.Attachments.importEmbeddedImage({
          blob,
          parentItemID: note.id,
          saveOptions,
        });
        const embedded: EmbeddedVisual = { key: image.key, attachmentURI, citation };
        if (entry.item.kind === 'equation' && entry.item.subjectBox && !entry.panel) {
          const win = owner as Window & Pick<typeof globalThis, 'TextEncoder'>;
          const hash = entry.paper.hash;
          const key = await equationKey(hash, entry.item, win.crypto.subtle, win.TextEncoder);
          const cached = await createPaperStorage(owner, hash).read(key);
          if (validAnalysis(cached)) embedded.latex = cached.text;
        }
        images.set(entry, embedded);
      }
    }
    checkOwner(owner, signal);
    note.setNote(visualNoteMarkup(plan, images));
    await note.saveTx(saveOptions);
    checkOwner(owner, signal);
    await notifier.commit(notifierQueue);
    checkOwner(owner, signal);
    return note.id;
  } catch (error) {
    return erasePartial(note, error);
  }
}

/** An explicit Reader action; note export never calls this path or creates an annotation. */
export async function createImageAnnotation(
  owner: Window,
  entry: NoteVisual,
  signal: AbortSignal,
): Promise<number> {
  checkOwner(owner, signal);
  const attachment = await pdfAttachment(entry.attachmentID);
  checkOwner(owner, signal);
  if (!attachment.isEditable())
    throw new Error('The source PDF does not allow editing annotations.');

  const item = new Zotero.Item('annotation');
  item.libraryID = attachment.libraryID;
  item.parentItemID = attachment.id;
  item.annotationType = 'image';
  item.annotationColor = Zotero.Annotations.DEFAULT_COLOR;
  item.annotationComment = '';
  item.annotationIsExternal = false;
  item.annotationPageLabel = String(entry.item.pageIndex + 1);
  // Use the Reader's page-only ordering when its PDF character-offset data is unavailable.
  item.annotationSortIndex = `${String(entry.item.pageIndex).padStart(5, '0')}|000000|00000`;
  item.annotationPosition = JSON.stringify(visualPosition(entry));
  try {
    await item.saveTx({ skipSelect: true });
    checkOwner(owner, signal);
    return item.id;
  } catch (error) {
    return erasePartial(item, error);
  }
}

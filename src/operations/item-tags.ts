import { reportDiagnosticError, type Logger } from '../core/logging';
import type { BatchOutcome } from '../i18n/batch-result';
import { executeCollectionTransaction } from '../toolkit/main/collection-transactions';

/** Only the same live, editable item from the surface's target set may be changed. */
export function isWritableTagItem(item: Zotero.Item): boolean {
  if (
    !Number.isSafeInteger(item.id) ||
    item.id <= 0 ||
    Zotero.Items.get(item.id) !== item ||
    item.deleted ||
    item.isFeedItem ||
    !(item.isRegularItem() || item.isNote() || item.isAttachment())
  )
    return false;
  const library = Zotero.Libraries.get(item.libraryID);
  return (
    !!library &&
    library.editable &&
    !library.archived &&
    library.libraryType !== 'feed' &&
    item.isEditable() &&
    Zotero.Items.get(item.id) === item
  );
}

/** Apply one tag-presence operation, committing or restoring each item independently. */
export async function setItemTag(
  items: readonly Zotero.Item[],
  tag: string,
  present: boolean,
  request: { readonly isCurrent: () => boolean; readonly logger: Logger },
): Promise<BatchOutcome> {
  const name = tag.trim().normalize();
  if (!name) throw new Error('Tag name is empty');

  const result: BatchOutcome = { done: 0 };
  for (const { item, id, libraryID } of items.map((item) => ({
    item,
    id: item.id,
    libraryID: item.libraryID,
  }))) {
    const sameItem = () =>
      item.id === id && item.libraryID === libraryID && Zotero.Items.get(id) === item;
    // Closing the UI revokes the next admission, not a save already handed
    // to Zotero. Identity and write permission must hold through settlement.
    const current = (stage?: 'before' | 'saved') =>
      (stage === 'saved' || request.isCurrent()) &&
      isWritableTagItem(item) &&
      item.id === id &&
      item.libraryID === libraryID;
    let unavailable = false;
    function validate(stage?: 'before' | 'saved'): void {
      if (current(stage)) return;
      unavailable = true;
      throw new Error('Tag item changed');
    }
    try {
      const outcome = current()
        ? await executeCollectionTransaction<'done' | 'unchanged' | 'unavailable'>(
            async (mutation) => {
              if (!current()) return 'unavailable';
              const hadTag = item.hasTag(name);
              if (hadTag === present) return 'unchanged';
              const type = hadTag ? (item.getTagType(name) ?? 0) : null;
              const before = item.hasChanged() ? undefined : item.getTags();
              validate();
              mutation.restore(async () => {
                try {
                  if (!before || !sameItem() || item.deleted) return;
                  const oldTags = before.filter((tag) => tag.tag !== name);
                  const tags = item.getTags().filter((tag) => tag.tag !== name);
                  if (
                    tags.length === oldTags.length &&
                    tags.every(
                      (tag, i) => tag.tag === oldTags[i]!.tag && tag.type === oldTags[i]!.type,
                    ) &&
                    sameItem()
                  )
                    await item.reload(['primaryData', 'tags'], true);
                } finally {
                  if (sameItem()) {
                    if (type === null) {
                      if (item.hasTag(name)) item.removeTag(name);
                    } else if (!item.hasTag(name) || item.getTagType(name) !== type) {
                      item.addTag(name, type);
                    }
                  }
                }
              });
              const changed = present ? item.addTag(name, 0) : item.removeTag(name);
              validate();
              const hasTag = item.hasTag(name);
              if (changed === true && hasTag === present) {
                await mutation.save(item, validate);
                return 'done';
              }
              validate();
              if (changed === false && hasTag === hadTag) return 'unchanged';
              throw new Error('Invalid native tag mutation result');
            },
            {
              reportCommittedError: true,
              onCommittedError: (error) =>
                reportDiagnosticError(
                  request.logger,
                  `Tag saved for item ${id}; refresh failed`,
                  error,
                ),
              onRecoveryError: (error) =>
                reportDiagnosticError(request.logger, `Tag rollback failed for item ${id}`, error),
            },
          )
        : 'unavailable';
      result[outcome] = (result[outcome] ?? 0) + 1;
    } catch (error) {
      const outcome = unavailable ? 'unavailable' : 'failed';
      result[outcome] = (result[outcome] ?? 0) + 1;
      if (!unavailable)
        reportDiagnosticError(request.logger, `Tag save failed for item ${id}`, error);
    }
  }
  return result;
}

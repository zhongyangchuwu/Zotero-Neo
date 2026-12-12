import { reportDiagnosticError } from '../core/logging';
import type { BatchOutcome } from '../i18n/batch-result';
import { ZoteroLogger } from '../platform/zotero-logger';
import {
  type CollectionMutation,
  executeCollectionTransaction,
} from '../toolkit/main/collection-transactions';

export interface CollectionBatchOutcome extends BatchOutcome {
  collectionID?: number;
  cacheWarning?: boolean;
}

type MembershipScope =
  | {
      readonly target: Zotero.Collection;
      readonly present: boolean;
      readonly source?: Zotero.Collection;
    }
  | {
      readonly libraryID: number;
      readonly parentID: number | false;
      readonly createTarget: (
        mutation: CollectionMutation,
        validate: () => void,
      ) => Promise<Zotero.Collection>;
      readonly checkParent: () => void;
    };

type CollectionTarget = { readonly id: number; readonly collection: Zotero.Collection };

const logger = new ZoteroLogger();

export function writableLibrary(libraryID: number): void {
  const library = Zotero.Libraries.get(libraryID);
  if (!library || !library.editable || library.archived || library.libraryType === 'feed')
    throw new Error('Collection library is read-only');
}

export function writableCollection(
  collectionID: number,
  excludedAncestor?: number,
): Zotero.Collection {
  const collection = Zotero.Collections.get(collectionID);
  if (!collection || collection.id !== collectionID || collection.deleted)
    throw new Error('Collection target is unavailable');
  if (collectionID === excludedAncestor)
    throw new Error('Cannot move a collection into itself or its descendants');
  writableLibrary(collection.libraryID);
  const seen = new Set<number>([collection.id]);
  let parentID = collection.parentID;
  while (parentID) {
    if (parentID === excludedAncestor)
      throw new Error('Cannot move a collection into itself or its descendants');
    if (seen.has(parentID)) throw new Error('Collection ancestry is invalid');
    seen.add(parentID);
    const parent = Zotero.Collections.get(parentID);
    if (
      !parent ||
      parent.id !== parentID ||
      parent.deleted ||
      parent.libraryID !== collection.libraryID
    )
      throw new Error('Collection target is unavailable');
    parentID = parent.parentID;
  }
  return collection;
}

export function writableCollectionItem(item: Zotero.Item, libraryID: number): boolean {
  return ownsItem(item.id, libraryID, item) && editableItem(item);
}

function ownsItem(id: number | Zotero.Item, libraryID: number, item: Zotero.Item): boolean {
  return !!id && item.id === id && item.libraryID === libraryID && Zotero.Items.get(id) === item;
}

function editableItem(item: Zotero.Item): boolean {
  return !item.deleted && item.isTopLevelItem() && item.isEditable();
}

/** Zotero accepts includeTrashed; the bundled SDK declaration omits the optional argument. */
function allCollectionIDs(item: Zotero.Item): number[] {
  return (
    item as Zotero.Item & { getCollections(includeTrashed: boolean): number[] }
  ).getCollections(true);
}

/** Each item owns a SQL transaction and its cache recovery; a move never commits just one leg. */
export async function applyCollectionMembership(
  items: readonly Zotero.Item[],
  scope: MembershipScope,
  isCurrent: () => boolean,
): Promise<CollectionBatchOutcome> {
  const creation = 'createTarget' in scope ? scope : undefined;
  const source = 'source' in scope ? scope.source : undefined;
  const sourceID = source?.id;
  const present = 'present' in scope ? scope.present : true;
  const libraryID = 'target' in scope ? scope.target.libraryID : scope.libraryID;
  let target: CollectionTarget | undefined =
    'target' in scope ? { id: scope.target.id, collection: scope.target } : undefined;
  if (source && source.libraryID !== libraryID)
    throw new Error('Collection move requires one library');

  function checkScope(destination: CollectionTarget | undefined): void {
    if (!isCurrent()) throw new Error('Collection action is no longer current');
    writableLibrary(libraryID);
    creation?.checkParent();
    if (
      destination &&
      (writableCollection(destination.id) !== destination.collection ||
        destination.collection.libraryID !== libraryID ||
        (creation && (destination.collection.parentID || false) !== creation.parentID))
    )
      throw new Error('Collection target changed');
    if (
      source &&
      sourceID !== undefined &&
      (writableCollection(sourceID) !== source || source.libraryID !== libraryID)
    )
      throw new Error('Source collection changed');
  }

  checkScope(target);
  const result: CollectionBatchOutcome = { done: 0 };
  const transactionOptions = {
    reportCommittedError: true,
    onCommittedError: () => {
      result.cacheWarning = true;
    },
    onRecoveryError: (error: unknown) =>
      reportDiagnosticError(logger, 'Collection rollback state restoration failed', error),
  };
  const unique = new Map<number | Zotero.Item, Zotero.Item>();
  for (const item of items) {
    const key = item.id || item;
    if (!unique.has(key)) unique.set(key, item);
  }
  let remaining = unique.size;
  for (const [id, item] of unique) {
    let invalid: 'scope' | 'item' | undefined;
    try {
      const outcome = await executeCollectionTransaction(async (mutation) => {
        let destination = target;
        const sameItem = () => ownsItem(id, libraryID, item);
        function validate(itemMayHaveChanged = false): void {
          invalid = 'scope';
          checkScope(destination);
          invalid = undefined;
          if (itemMayHaveChanged && !(sameItem() && editableItem(item))) {
            invalid = 'item';
            throw new Error('Item target changed');
          }
        }
        validate();
        if (!(sameItem() && editableItem(item))) return 'unavailable' as const;
        if (!destination) {
          const collection = await creation!.createTarget(mutation, () => validate(true));
          destination = { id: collection.id, collection };
          validate(true);
        }
        const { id: destinationID } = destination;
        const before = allCollectionIDs(item);
        if (sourceID !== undefined) {
          if (!before.includes(sourceID)) return 'missingData' as const;
          if (sourceID === destinationID) return 'unchanged' as const;
        }
        const changeDestination = before.includes(destinationID) !== present;
        if (!changeDestination && sourceID === undefined) {
          if (!target) throw new Error('New collection already contains the item');
          return 'unchanged' as const;
        }

        const wasClean = !item.hasChanged();
        const changed: number[] = [];
        mutation.restore(async () => {
          if (!changed.length || !sameItem()) return;
          const current = allCollectionIDs(item);
          // Reload staged native data only if it won't discard another membership change.
          const untouched = wasClean ? before.filter((id) => !changed.includes(id)) : undefined;
          const remaining = untouched && current.filter((id) => !changed.includes(id));
          const reload =
            untouched &&
            !item.deleted &&
            remaining?.length === untouched.length &&
            remaining.every((id, i) => id === untouched[i]);
          try {
            for (const id of changed) {
              if (!sameItem()) break;
              const wasPresent = before.includes(id);
              if (current.includes(id) !== wasPresent) changeMembership(item, id, wasPresent);
            }
          } finally {
            if (reload && sameItem()) await item.reload(['primaryData', 'collections'], true);
          }
        });

        function change(id: number, keep: boolean): void {
          validate(true);
          mutation.assertActive();
          changed.push(id);
          changeMembership(item, id, keep);
        }
        if (changeDestination) change(destinationID, present);
        if (sourceID !== undefined) change(sourceID, false);
        await mutation.save(item, () => {
          validate(true);
          const staged = allCollectionIDs(item);
          if (
            staged.includes(destinationID) !== present ||
            (sourceID !== undefined && staged.includes(sourceID))
          )
            throw new Error('Collection membership changed');
        });
        return destination;
      }, transactionOptions);
      if (typeof outcome === 'string') result[outcome] = (result[outcome] ?? 0) + 1;
      else {
        result.done++;
        target = outcome;
      }
    } catch (error) {
      if (invalid === 'scope') {
        if (!result.done) throw error;
        result.unavailable = (result.unavailable ?? 0) + remaining;
        break;
      }
      const outcome = invalid === 'item' ? 'unavailable' : 'failed';
      if (outcome === 'failed')
        reportDiagnosticError(logger, 'Collection membership could not be saved', error);
      result[outcome] = (result[outcome] ?? 0) + 1;
    }
    remaining -= 1;
  }
  if (creation && target) result.collectionID = target.id;
  return result;
}

function changeMembership(item: Zotero.Item, id: number, present: boolean): void {
  if (present) item.addToCollection(id);
  else item.removeFromCollection(id);
}

/** Apply changed direct memberships only, after identity and permission revalidation. */
export async function setCollectionMembership(
  items: readonly Zotero.Item[],
  collectionID: number,
  present: boolean,
  isCurrent: () => boolean = () => true,
): Promise<CollectionBatchOutcome> {
  return applyCollectionMembership(
    items,
    { target: writableCollection(collectionID), present },
    isCurrent,
  );
}

/** Move explicit direct members A→B without disturbing any other collection memberships. */
export async function moveCollectionItems(
  items: readonly Zotero.Item[],
  sourceID: number,
  targetID: number,
  isCurrent: () => boolean = () => true,
): Promise<CollectionBatchOutcome> {
  return applyCollectionMembership(
    items,
    { target: writableCollection(targetID), source: writableCollection(sourceID), present: true },
    isCurrent,
  );
}

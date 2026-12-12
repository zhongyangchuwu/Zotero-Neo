import {
  type CollectionMutation,
  executeCollectionTransaction,
} from '../toolkit/main/collection-transactions';
import {
  applyCollectionMembership,
  type CollectionBatchOutcome,
  writableCollection as currentCollection,
  writableLibrary,
} from './item-collections';

const STRUCTURE_WRITE = { reportCommittedError: true };

function pinParent(libraryID: number, parentID: number | false, collectionID?: number): () => void {
  if (!parentID) {
    writableLibrary(libraryID);
    return () => writableLibrary(libraryID);
  }
  const parent = currentCollection(parentID, collectionID);
  if (parent.libraryID !== libraryID) throw new Error('Collection move requires one library');
  return () => {
    if (currentCollection(parentID, collectionID) !== parent || parent.libraryID !== libraryID)
      throw new Error('Collection parent changed');
  };
}

function checkCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new Error('Collection action is no longer current');
}

function collectionName(name: string): string {
  const value = name.trim().normalize();
  if (!value) throw new Error('Collection name cannot be empty');
  return value;
}

function newCollectionScope(libraryID: number, name: string, parentID: number | false) {
  const checkParent = pinParent(libraryID, parentID);
  const value = collectionName(name);
  return {
    libraryID,
    parentID,
    checkParent,
    async createTarget(mutation: CollectionMutation, validate: () => void) {
      const collection = new Zotero.Collection({ libraryID, name: value });
      mutation.restore(async () => {
        const library = Zotero.Libraries.get(libraryID);
        if (collection.id && library) await library.updateCollections();
      });
      if (parentID) collection.parentID = parentID;
      validate();
      mutation.assertActive();
      // Creation must not change the user's current library scope.
      const id = await collection.save({ skipSelect: true });
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
        throw new Error('Collection was not created');
      if (collection.id !== id) throw new Error('Collection target changed');
      return collection;
    },
  };
}

export async function createCollection(
  libraryID: number,
  name: string,
  parentID: number | false = false,
  isCurrent: () => boolean = () => true,
): Promise<number> {
  checkCurrent(isCurrent);
  const creation = newCollectionScope(libraryID, name, parentID);
  const validate = () => {
    checkCurrent(isCurrent);
    creation.checkParent();
  };
  return executeCollectionTransaction(async (mutation) => {
    validate();
    const collection = await creation.createTarget(mutation, validate);
    validate();
    const id = collection.id;
    if (
      currentCollection(id) !== collection ||
      collection.libraryID !== libraryID ||
      (collection.parentID || false) !== parentID
    )
      throw new Error('Collection target changed');
    return id;
  }, STRUCTURE_WRITE);
}

/** The first successful assignment commits with creation; a zero-write batch leaves no collection. */
export async function createCollectionAndAdd(
  items: readonly Zotero.Item[],
  libraryID: number,
  name: string,
  parentID: number | false = false,
  isCurrent: () => boolean = () => true,
): Promise<CollectionBatchOutcome> {
  return applyCollectionMembership(items, newCollectionScope(libraryID, name, parentID), isCurrent);
}

export async function moveCollection(
  collectionID: number,
  parentID: number | false,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  return editCollection(collectionID, 'parentID', parentID || 0, isCurrent);
}

export async function renameCollection(
  collectionID: number,
  name: string,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  return editCollection(collectionID, 'name', collectionName(name), isCurrent);
}

function ownsCollection(id: number, libraryID: number, collection: Zotero.Collection): boolean {
  return (
    collection.id === id &&
    collection.libraryID === libraryID &&
    Zotero.Collections.get(id) === collection
  );
}

function pinCollection(id: number, isCurrent: () => boolean) {
  checkCurrent(isCurrent);
  const collection = currentCollection(id);
  const { libraryID } = collection;
  return {
    collection,
    libraryID,
    check() {
      checkCurrent(isCurrent);
      if (currentCollection(id) !== collection || collection.libraryID !== libraryID)
        throw new Error('Collection target changed');
    },
  };
}

function editCollection<K extends 'name' | 'parentID'>(
  id: number,
  field: K,
  next: Zotero.Collection[K],
  isCurrent: () => boolean,
): Promise<boolean> {
  const { collection, libraryID, check } = pinCollection(id, isCurrent);
  const checkParent = typeof next === 'number' ? pinParent(libraryID, next, id) : undefined;
  // Zotero normalizes a falsy parent to the library root.
  const staged = () => (collection[field] || 0) === (next || 0);
  const validate = () => {
    check();
    checkParent?.();
  };
  return executeCollectionTransaction(async (mutation) => {
    validate();
    if (staged()) return false;
    const previous = collection[field];
    mutation.restore(async () => {
      if (!staged() || !ownsCollection(id, libraryID, collection)) return;
      collection[field] = previous;
      if (ownsCollection(id, libraryID, collection)) await collection.reload(['primaryData'], true);
    });
    collection[field] = next;
    await mutation.save(collection, () => {
      validate();
      if (!staged()) throw new Error('Collection field changed');
    });
    return true;
  }, STRUCTURE_WRITE);
}

/** Match native 10.0.6 deletion: trash the collection subtree, never its items. */
export async function deleteCollection(
  collectionID: number,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const { collection, libraryID, check } = pinCollection(collectionID, isCurrent);
  const subtree = new Map<number, Zotero.Collection>([[collectionID, collection]]);
  for (const { id } of collection.getDescendents(false, 'collection', true)) {
    const child = Zotero.Collections.get(id);
    if (!child || child.id !== id || child.libraryID !== libraryID || subtree.has(id))
      throw new Error('Collection subtree changed');
    subtree.set(id, child);
  }
  await executeCollectionTransaction(async (mutation) => {
    check();
    checkOwners();
    for (const [id, child] of subtree) {
      const deleted = child.deleted;
      mutation.restore(async () => {
        if (!ownsCollection(id, libraryID, child)) return;
        child.deleted = deleted;
        if (ownsCollection(id, libraryID, child))
          await child.reload(['primaryData', 'childCollections'], true);
      });
    }
    mutation.assertActive();
    collection.deleted = true;
    // deleteItems is a supported native save option missing from installed declarations.
    const options: Zotero.DataObject.SaveOptions & { deleteItems: false } = {
      deleteItems: false,
    };
    await mutation.save(collection, validate, options);
    if (!collection.deleted) throw new Error('Collection was not deleted');

    function validate(stage: 'before' | 'saved'): void {
      checkCurrent(isCurrent);
      writableLibrary(libraryID);
      // Native trash may change enumeration after saving. Require the exact set only before it.
      if (stage === 'before') {
        const remaining = new Set(subtree.keys());
        remaining.delete(collectionID);
        for (const { id } of collection.getDescendents(false, 'collection', true))
          if (!remaining.delete(id)) throw new Error('Collection subtree changed');
        if (remaining.size) throw new Error('Collection subtree changed');
      }
      checkOwners();
    }

    function checkOwners(): void {
      for (const [id, child] of subtree)
        if (!ownsCollection(id, libraryID, child)) throw new Error('Collection subtree changed');
    }
  }, STRUCTURE_WRITE);
}

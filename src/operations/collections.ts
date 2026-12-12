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

function pinParent(libraryID: number, parentID: number | false, collectionID?: number): () => void {
  writableLibrary(libraryID);
  const parent = parentID ? currentCollection(parentID, collectionID) : undefined;
  if (parent && parent.libraryID !== libraryID)
    throw new Error('Collection move requires one library');
  return () => {
    writableLibrary(libraryID);
    if (
      parentID &&
      (currentCollection(parentID, collectionID) !== parent || parent?.libraryID !== libraryID)
    )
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

async function saveNewCollection(
  mutation: CollectionMutation,
  libraryID: number,
  name: string,
  parentID: number | false,
  validate: () => void,
): Promise<Zotero.Collection> {
  const collection = new Zotero.Collection({ libraryID, name });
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
}

export async function createCollection(
  libraryID: number,
  name: string,
  parentID: number | false = false,
  isCurrent: () => boolean = () => true,
): Promise<number> {
  checkCurrent(isCurrent);
  const checkParent = pinParent(libraryID, parentID);
  const value = collectionName(name);
  function validate(): void {
    checkCurrent(isCurrent);
    checkParent();
  }
  return executeCollectionTransaction(
    async (mutation) => {
      validate();
      const collection = await saveNewCollection(mutation, libraryID, value, parentID, validate);
      validate();
      const id = collection.id;
      if (
        currentCollection(id) !== collection ||
        collection.libraryID !== libraryID ||
        (collection.parentID || false) !== parentID
      )
        throw new Error('Collection target changed');
      return id;
    },
    {
      reportCommittedError: true,
    },
  );
}

/** The first successful assignment commits with creation; a zero-write batch leaves no collection. */
export async function createCollectionAndAdd(
  items: readonly Zotero.Item[],
  libraryID: number,
  name: string,
  parentID: number | false = false,
  isCurrent: () => boolean = () => true,
): Promise<CollectionBatchOutcome> {
  const value = collectionName(name);
  const checkParent = pinParent(libraryID, parentID);
  return applyCollectionMembership(
    items,
    {
      libraryID,
      parentID,
      checkParent,
      createTarget: (mutation, validate) =>
        saveNewCollection(mutation, libraryID, value, parentID, validate),
    },
    isCurrent,
  );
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

function editCollection<K extends 'name' | 'parentID'>(
  id: number,
  field: K,
  next: Zotero.Collection[K],
  isCurrent: () => boolean,
): Promise<boolean> {
  checkCurrent(isCurrent);
  const collection = currentCollection(id);
  const { libraryID } = collection;
  const checkParent = typeof next === 'number' ? pinParent(libraryID, next, id) : undefined;
  const sameCollection = () =>
    collection.id === id &&
    collection.libraryID === libraryID &&
    Zotero.Collections.get(id) === collection;
  function validate(expected: Zotero.Collection[K]): void {
    checkCurrent(isCurrent);
    checkParent?.();
    if (currentCollection(id) !== collection || collection.libraryID !== libraryID)
      throw new Error('Collection target changed');
    // Zotero normalizes a falsy parent to the library root.
    if ((collection[field] || 0) !== (expected || 0)) throw new Error('Collection field changed');
  }
  return executeCollectionTransaction(
    async (mutation) => {
      const previous = collection[field];
      validate(previous);
      if ((previous || 0) === (next || 0)) return false;
      mutation.restore(async () => {
        if (!sameCollection()) return;
        collection[field] = previous;
        if (sameCollection()) await collection.reload(['primaryData'], true);
      });
      collection[field] = next;
      await mutation.save(collection, () => validate(next));
      return true;
    },
    { reportCommittedError: true },
  );
}

/** Match native 10.0.6 deletion: trash the collection subtree, never its items. */
export async function deleteCollection(
  collectionID: number,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  checkCurrent(isCurrent);
  const collection = currentCollection(collectionID);
  const { libraryID } = collection;
  await executeCollectionTransaction(
    async (mutation) => {
      checkCurrent(isCurrent);
      if (currentCollection(collectionID) !== collection || collection.libraryID !== libraryID)
        throw new Error('Collection target changed');
      const subtree = new Map<number, Zotero.Collection>([[collectionID, collection]]);
      for (const { id } of collection.getDescendents(false, 'collection', true)) {
        const child = Zotero.Collections.get(id);
        if (!child || child.id !== id || child.libraryID !== libraryID || subtree.has(id))
          throw new Error('Collection subtree changed');
        subtree.set(id, child);
      }
      for (const [id, child] of subtree) {
        const deleted = child.deleted;
        mutation.restore(async () => {
          if (!sameCollection(id, child)) return;
          child.deleted = deleted;
          if (sameCollection(id, child))
            await child.reload(['primaryData', 'childCollections'], true);
        });
      }
      validate();
      if (collection.deleted) throw new Error('Collection target changed');
      mutation.assertActive();
      collection.deleted = true;
      // deleteItems is a supported native save option missing from installed declarations.
      const options: Zotero.DataObject.SaveOptions & { deleteItems: false } = {
        deleteItems: false,
      };
      await mutation.save(collection, validate, options);
      if (!collection.deleted) throw new Error('Collection was not deleted');

      function validate(): void {
        checkCurrent(isCurrent);
        writableLibrary(libraryID);
        for (const [id, child] of subtree)
          if (!sameCollection(id, child)) throw new Error('Collection subtree changed');
      }
      function sameCollection(id: number, child: Zotero.Collection): boolean {
        return (
          child.id === id && child.libraryID === libraryID && Zotero.Collections.get(id) === child
        );
      }
    },
    { reportCommittedError: true },
  );
}

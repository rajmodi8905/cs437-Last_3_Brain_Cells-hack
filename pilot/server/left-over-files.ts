/// <reference types="node" />
// Files that nothing needs any more (P09, P10, E4): those of a removed library, of a deleted item,
// and the readable ones of an item that was encrypted since. They go right after that change has
// committed. When removing them failed, or the server stopped just then, this finds them later.
import { isSealed, type AnyStoredItem, type ObjectStore, type PilotStore } from './store';

interface ItemFile {
  key: string;
  ownerKey: string;
  epoch: number;
  globalId: string;
  name: string;
}

/** Uploads under way (`staging/`) have another form and are left out. */
function itemFile(key: string): ItemFile[] {
  const match = /^(.+)\/(\d+)\/([^/]+)\/([^/]+)$/.exec(key);
  if (!match) return [];
  const [, ownerKey, epoch, globalId, name] = match;
  return [{ key, ownerKey, epoch: Number(epoch), globalId, name }];
}

/**
 * Whether a file can go: only if no later state of the library could need it again. A database
 * restored from an older backup does not know newer items, or knows them as they were, and a newer
 * backup may still take its place. So a file it cannot explain stays.
 */
function isLeftOver(file: ItemFile, epoch: number, item?: AnyStoredItem) {
  if (file.epoch !== epoch) return file.epoch < epoch;
  if (!item) return false;
  if (item.deleted) return true;
  return (
    isSealed(item) &&
    file.name !== 'sealed' &&
    file.key !== item.objectKey &&
    file.key !== item.indexObjectKey
  );
}

/** Removes them and returns how many went. One that cannot be removed does not hold up the rest. */
export async function removeLeftOverFiles(options: { store: PilotStore; objects: ObjectStore }) {
  const { store, objects } = options;
  const files = (await objects.list('')).flatMap(itemFile);
  let removed = 0;
  for (const [ownerKey, owned] of Map.groupBy(files, (file) => file.ownerKey)) {
    const leftOver = async () => {
      const library = await store.library(ownerKey);
      if (!library) return [];
      const items = new Map(library.items.map((item) => [item.globalId, item]));
      return owned.filter((file) => isLeftOver(file, library.epoch, items.get(file.globalId)));
    };
    if (!(await leftOver()).length) continue;
    // Looked at again under the lock, because a request stores a file before the item that has it.
    await store.withOwnerLock(ownerKey, async () => {
      for (const { key } of await leftOver())
        await objects.delete(key).then(
          () => removed++,
          (cause: unknown) => console.error('A left-over file could not be removed', cause),
        );
    });
  }
  return removed;
}

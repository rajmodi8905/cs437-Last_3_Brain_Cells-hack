/// <reference types="node" />
// Opens the object stores the settings name: one for originals and index bundles, one for
// database backups. The server and the backup command share this, so both refuse the same mistakes.
import { AzureBlobObjectStore, managedIdentityCredential } from './blob';
import type { DurableStorage } from './config';
import { FileObjectStore, foldersOverlap } from './files';
import type { ObjectStore } from './store';

type AzureStorage = Extract<DurableStorage, { blob: unknown }>;

const openContainer = ({ blob }: AzureStorage, container: string) =>
  AzureBlobObjectStore.open(
    'connectionString' in blob
      ? { connectionString: blob.connectionString, container }
      : {
          accountUrl: blob.accountUrl,
          container,
          credential: managedIdentityCredential({ clientId: blob.clientId }),
        },
  );

/** `create` starts a new store in an empty folder; it changes nothing on Azure. */
export async function openOriginals(storage: DurableStorage, create = false): Promise<ObjectStore> {
  if (!('files' in storage)) return openContainer(storage, storage.blob.container);
  const { dir, minFreeBytes } = storage.files;
  return FileObjectStore.open({ dir, setting: 'PILOT_FILES_DIR', create, minFreeBytes });
}

export async function openBackups(storage: DurableStorage, create = false): Promise<ObjectStore> {
  if (!('files' in storage)) return openContainer(storage, storage.backup.container);
  return FileObjectStore.open({ dir: storage.backup.dir, setting: 'PILOT_BACKUP_DIR', create });
}

/**
 * Both stores for the running server. With files in folders, the database and the originals must
 * belong together: an empty database starts a new installation, and any other combination of an
 * empty side and a full one means that a disk is not mounted or a restore was not finished.
 */
export async function openObjectStores(
  storage: DurableStorage,
  databaseIsEmpty: () => Promise<boolean>,
): Promise<{ objects: ObjectStore; backups: ObjectStore }> {
  const isNew = 'files' in storage && (await databaseIsEmpty());
  const objects = await openOriginals(storage, isNew);
  if (isNew && objects instanceof FileObjectStore && !(await objects.isEmpty()))
    throw new Error(
      'PILOT_FILES_DIR already holds files, but the database is empty. Is the database disk mounted? ' +
        'On a new server, restore a database backup before the first start.',
    );
  const backups = await openBackups(storage, isNew);
  if (
    objects instanceof FileObjectStore &&
    backups instanceof FileObjectStore &&
    foldersOverlap(objects.root, backups.root)
  )
    throw new Error('PILOT_FILES_DIR and PILOT_BACKUP_DIR lead to the same place.');
  return { objects, backups };
}

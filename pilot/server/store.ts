// Storage boundary for the pilot API. Memory implementations back the tests; PostgreSQL, Azure
// Blob and plain-folder implementations must keep the same guarantees (docs/pilot/protocol.md).
import type { CloudItem } from '../contract';
import type { SealedIndexDescriptor, SealedItemFields, VaultE2eeSettings } from '../contract/e2ee';

export type ItemDescription = Omit<CloudItem, 'globalId' | 'revision' | 'deleted' | 'index'>;

export interface StoredItem extends CloudItem {
  objectKey?: string;
  indexObjectKey?: string;
  /** Stored size of the index bundle; it counts toward the quota like the original. */
  indexBytes?: number;
}

/**
 * An end-to-end encrypted item (docs/pilot/e2ee-design.md). It has no plaintext fields: only
 * the public `sealed` fields, the size of its stored ciphertext and where its objects are.
 * `PilotStore.getItem` never returns one, so code written for plain items (the bots) cannot
 * see it; the API routes read both kinds with `getAnyItem`.
 */
export interface SealedStoredItem {
  globalId: string;
  revision: number;
  deleted: boolean;
  /** Absent on a tombstone. */
  sealed?: SealedItemFields;
  sealedIndex?: SealedIndexDescriptor;
  /** Stored ciphertext bytes of the original; it counts toward the quota. */
  byteLength: number;
  objectKey?: string;
  indexObjectKey?: string;
  indexBytes?: number;
}

export type AnyStoredItem = StoredItem | SealedStoredItem;

/** True for an encrypted item, including its tombstone. */
export const isSealed = (item: AnyStoredItem): item is SealedStoredItem => !('kind' in item);

/** What an encrypted upload declares: the ciphertext's size and hash, and its public fields. */
export interface SealedUpload {
  byteLength: number;
  contentSha256: string;
  sealed: SealedItemFields;
  /** Set when the upload replaces a plain item of this revision with its sealed version. */
  reseal?: { expectedRevision: number };
}

/**
 * A pairing request from a new device (docs/pilot/e2ee-design.md, "Adding a device"). Each
 * step fills one field, once: the new device's commitment, the claim, the old device's public
 * key, the new device's public key, and the recovery secret sealed to it.
 */
export interface PairingRecord {
  pairingId: string;
  ownerKey: string;
  /** SHA-256 of the pairing code, never the code itself. */
  codeHash: string;
  /** Hash of the new device's public key, published before either key. */
  commitment?: string;
  /** Seconds. */
  expiresAt: number;
  claimed?: boolean;
  oldPublicKey?: string;
  newPublicKey?: string;
  sealedSecret?: string;
}

export interface Session {
  id: string;
  csrf: string;
  ownerKey: string;
  email: string;
  expiresAt: number;
  /**
   * `telegram` for a session opened from a Telegram bot's one-time app link rather than the
   * account's own sign-in. It works like any session of that account, but cannot link a Telegram
   * user (docs/pilot/telegram.md).
   */
  via?: 'telegram';
}

/** An upload in progress. Its chunk bytes live in the object store under `stagingKey`. */
export interface UploadRecord {
  uploadId: string;
  ownerKey: string;
  epoch: number;
  globalId: string;
  item: ItemDescription | SealedUpload;
  /** When the upload began, in seconds; unfinished uploads expire after a day. */
  createdAt: number;
  /** The published item, once completion succeeded. */
  result?: CloudItem | Change['item'];
}

export const stagingKey = (uploadId: string, n: number) => `staging/${uploadId}/${n}`;

/** An upload that will not be finished, with the numbers of the chunks it had received. */
export interface AbandonedUpload {
  uploadId: string;
  chunks: number[];
}

/** Thrown by `publish` when the account's cloud library was reset since the caller checked. */
export class VaultResetError extends Error {
  constructor() {
    super('The cloud library was reset.');
    this.name = 'VaultResetError';
  }
}

/**
 * Thrown by an object store that has no room for another file. What is stored stays as it was;
 * devices keep the file and send it again later.
 */
export class StorageFullError extends Error {
  constructor(options?: ErrorOptions) {
    super('The storage disk has no room for another file.', options);
    this.name = 'StorageFullError';
  }
}

/** One Google sign-in in progress, bound to the browser that started it. */
export interface LoginAttempt {
  id: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface Change {
  cursor: number;
  item: Partial<CloudItem> &
    Pick<CloudItem, 'globalId' | 'revision' | 'deleted'> & {
      sealed?: SealedItemFields;
      sealedIndex?: SealedIndexDescriptor;
    };
}

export interface SavedResponse {
  status: number;
  body: unknown;
}

export interface PilotStore {
  /** Serializes one owner's complete mutation; durable stores commit all its writes together. */
  withOwnerLock<T>(ownerKey: string, run: () => Promise<T>): Promise<T>;
  vault(ownerKey: string): Promise<{ epoch: number }>;
  createSession(session: Session): Promise<void>;
  getSession(id: string): Promise<Session | undefined>;
  deleteSession(id: string): Promise<void>;
  /** Ends every session of one account, as when a WhatsApp sender erases everything. */
  deleteOwnerSessions(ownerKey: string): Promise<void>;
  createLoginAttempt(attempt: LoginAttempt): Promise<void>;
  /** Returns and removes the attempt in one step, so it can be used only once. */
  takeLoginAttempt(id: string): Promise<LoginAttempt | undefined>;
  /** A plain item or tombstone; undefined for encrypted items, which bots must never see. */
  getItem(ownerKey: string, globalId: string): Promise<StoredItem | undefined>;
  /** Any item, plain or encrypted. */
  getAnyItem(ownerKey: string, globalId: string): Promise<AnyStoredItem | undefined>;
  /** The account's epoch and all its items, deleted ones too; undefined if it has no library. */
  library(ownerKey: string): Promise<{ epoch: number; items: AnyStoredItem[] } | undefined>;
  /** The vault's encryption settings for its current epoch, if encryption is on. */
  vaultE2ee(ownerKey: string): Promise<VaultE2eeSettings | undefined>;
  /**
   * Turns encryption on for `epoch`: `set`, or `same` when these exact settings are already
   * stored, `conflict` when others are, `reset` when the vault is no longer at `epoch`.
   */
  setVaultE2ee(
    ownerKey: string,
    epoch: number,
    settings: VaultE2eeSettings,
  ): Promise<'set' | 'same' | 'conflict' | 'reset'>;
  createPairing(pairing: PairingRecord): Promise<void>;
  getPairing(pairingId: string): Promise<PairingRecord | undefined>;
  /** The account's unexpired-or-not pairing with this code hash; cleanUp removes old ones. */
  findPairing(ownerKey: string, codeHash: string): Promise<PairingRecord | undefined>;
  updatePairing(pairing: PairingRecord): Promise<void>;
  deletePairing(pairingId: string): Promise<void>;
  /**
   * After an item was sealed in place or deleted: rewrites its earlier change-feed entries to
   * `item` and drops the saved operation results and finished uploads that still describe it,
   * except the upload `keepUploadId` that sealed it (empty after a deletion).
   */
  forgetPlaintext(
    ownerKey: string,
    globalId: string,
    item: Change['item'],
    keepUploadId: string,
  ): Promise<void>;
  /** Bytes held by live items and their index bundles plus reservations of unfinished uploads. */
  committedBytes(ownerKey: string): Promise<number>;
  savedResponse(ownerKey: string, opId: string): Promise<SavedResponse | undefined>;
  /** `savedAt` (seconds) decides when the result is cleaned up; defaults to now. */
  saveResponse(
    ownerKey: string,
    opId: string,
    response: SavedResponse,
    savedAt?: number,
  ): Promise<void>;
  createUpload(upload: UploadRecord): Promise<void>;
  getUpload(uploadId: string): Promise<UploadRecord | undefined>;
  /** Forgets the unfinished uploads of one item; returns their chunks so they can be deleted. */
  dropUploads(ownerKey: string, globalId: string): Promise<AbandonedUpload[]>;
  /** Notes that chunk `n` is stored; repeating it is harmless. */
  recordChunk(uploadId: string, n: number): Promise<void>;
  /** Received chunk numbers in ascending order. */
  receivedChunks(uploadId: string): Promise<number[]>;
  /** Marks the upload complete with its published item; it no longer reserves quota. */
  finishUpload(uploadId: string, result: CloudItem | Change['item']): Promise<void>;
  /**
   * Stores the item and appends its change in one step, allocating the next cursor, only if the
   * account is still at `epoch`; otherwise throws `VaultResetError` and changes nothing.
   */
  publish(ownerKey: string, item: AnyStoredItem, epoch: number): Promise<Change>;
  changesAfter(ownerKey: string, after: number): Promise<{ cursor: number; changes: Change[] }>;
  /**
   * An ID that changes whenever this data may have gone back to an earlier state, as after a
   * backup was restored. Devices then compare their whole library with the server again.
   */
  history(): Promise<string>;
  /**
   * Removes the account's cloud library: forgets its items, change feed, saved results,
   * unfinished uploads, encryption settings and pairings and moves to a new epoch. Returns the removed items and the abandoned
   * uploads' received chunks so their objects can be deleted.
   */
  resetVault(
    ownerKey: string,
  ): Promise<{ epoch: number; removed: AnyStoredItem[]; abandoned: AbandonedUpload[] }>;
  /**
   * Deletes sessions, sign-in attempts and pairings that expired by `now`, unfinished uploads begun before
   * `abandonedBefore`, finished uploads begun before `finishedBefore` and operation results
   * saved before `responsesBefore`. Returns the abandoned uploads' chunks to delete.
   */
  cleanUp(cutoffs: CleanUpCutoffs): Promise<{ abandoned: AbandonedUpload[] }>;
}

export interface CleanUpCutoffs {
  now: number;
  abandonedBefore: number;
  finishedBefore: number;
  responsesBefore: number;
}

export interface ObjectStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The object, or bytes `start` to `end` inclusive of it; undefined when it does not exist. */
  get(key: string, range?: { start: number; end: number }): Promise<Uint8Array | undefined>;
  /** Deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /** Writes `target` as the parts joined in order, holding at most one part in memory. */
  compose(target: string, parts: string[]): Promise<void>;
  /** Keys that start with `prefix`, sorted. */
  list(prefix: string): Promise<string[]>;
}

/** What other devices see: tombstones keep only identity and revision. */
export const publicItem = (item: AnyStoredItem): Change['item'] => {
  if (item.deleted) return { globalId: item.globalId, revision: item.revision, deleted: true };
  if (isSealed(item))
    return {
      globalId: item.globalId,
      revision: item.revision,
      deleted: false,
      sealed: item.sealed,
      ...(item.sealedIndex ? { sealedIndex: item.sealedIndex } : {}),
    };
  const {
    objectKey: _objectKey,
    indexObjectKey: _indexObjectKey,
    indexBytes: _indexBytes,
    ...visible
  } = item;
  return visible;
};

/**
 * Deletes an item for every device and returns what stays of it: its ID and revision, so that no
 * device can bring it back, and for a readable item its kind. Its title, source and hash go, also
 * from earlier changes and saved results. The caller deletes its objects once this has committed.
 */
export async function publishDeletion(
  store: PilotStore,
  ownerKey: string,
  item: AnyStoredItem,
  revision: number,
  epoch: number,
): Promise<AnyStoredItem> {
  const gone = { globalId: item.globalId, revision, deleted: true, byteLength: 0 };
  const tombstone: AnyStoredItem = isSealed(item)
    ? gone
    : { ...gone, kind: item.kind, title: '', mimeType: '', contentSha256: '', createdAt: 0 };
  await store.publish(ownerKey, tombstone, epoch);
  await store.forgetPlaintext(ownerKey, item.globalId, publicItem(tombstone), '');
  return tombstone;
}

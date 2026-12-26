/// <reference types="node" />
// P13 and P16 without a cloud account: the pilot API on PostgreSQL and folders survives a
// restart, and a backup restores on another server that received a copy of both folders.
// Runs with `npm run test:pilot:storage`; skipped (and reported as skipped) without it.
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../client/api';
import { MemoryLocalLibrary, MemorySyncStateStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import { backupDatabase, listBackups, restoreDatabase, verifyObjects } from '../server/backup';
import type { DurableStorage } from '../server/config';
import { openBackups, openObjectStores, openOriginals } from '../server/open-stores';
import { PostgresPilotStore } from '../server/postgres';
import { deviceFetch, idToken, sha256, startPilotServer } from './helpers';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One server's disk: a database schema and the two folders. */
async function machine() {
  const base = await mkdtemp(join(tmpdir(), 'anyrecall-machine-'));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const storage: DurableStorage = {
    kind: 'durable',
    databaseUrl: DATABASE!,
    schema: `test_${randomUUID().replaceAll('-', '')}`,
    files: { dir: join(base, 'files'), minFreeBytes: 0 },
    backup: { dir: join(base, 'backups'), everyHours: 24, keep: 14 },
  };
  cleanups.push(async () => {
    const last = await openDatabase(storage);
    await last.dropSchemaForTests();
    await last.close();
  });
  return { base, storage };
}
const openDatabase = ({ databaseUrl, schema }: DurableStorage) =>
  PostgresPilotStore.open({ connectionString: databaseUrl, schema });

/** Starts the server process on a machine, with the same checks as pilot/server/main.ts. */
async function boot(storage: DurableStorage) {
  const store = await openDatabase(storage);
  try {
    const stores = await openObjectStores(storage, () => store.isEmpty());
    const server = await startPilotServer(5_000_000, { store, objects: stores.objects });
    const stop = async () => {
      await server.close();
      await store.close();
    };
    return { ...server, ...stores, store, stop };
  } catch (cause) {
    await store.close();
    throw cause;
  }
}

const pdf = new TextEncoder().encode('%PDF-1.4\n' + 'Guests need a pass. '.repeat(3000));

describe.skipIf(!DATABASE)('P16 one server without a cloud account', () => {
  it('keeps a library across a restart, then moves it to another server from a backup', async () => {
    const old = await machine();
    await mkdir(join(old.base, 'files'));
    await mkdir(join(old.base, 'backups'));
    let server = await boot(old.storage);
    const net = deviceFetch();
    const library = new MemoryLocalLibrary();
    const state = new MemorySyncStateStore();
    let api = createApiClient({ base: server.base, fetch: net.fetchImpl });
    const engine = () => new SyncEngine({ api, library, state, libraryId: 'phone' });
    await engine().include((await api.signIn(idToken())).vault.epoch);
    const id = library.add(
      { kind: 'pdf', title: 'Hostel rules', mimeType: 'application/pdf' },
      pdf,
    );
    expect((await engine().runOnce()).uploaded).toBe(1);

    await server.stop();
    server = await boot(old.storage);
    api = createApiClient({ base: server.base, fetch: net.fetchImpl });
    expect((await api.restoreSession())?.email).toBe('student.a@iitgn.ac.in');
    library.setTitle(id, 'Hostel rules 2027');
    expect((await engine().runOnce()).renamed).toBe(1);
    const { key } = await backupDatabase({ store: server.store, target: server.backups });
    await server.stop();

    // A second server gets a copy of both folders and an empty database.
    const next = await machine();
    await cp(join(old.base, 'files'), join(next.base, 'files'), { recursive: true });
    await cp(join(old.base, 'backups'), join(next.base, 'backups'), { recursive: true });
    await expect(boot(next.storage)).rejects.toThrow(/restore a database backup/);

    const backups = await openBackups(next.storage);
    expect(await listBackups(backups)).toEqual([key]);
    const restored = await restoreDatabase({
      source: backups,
      key,
      connectionString: next.storage.databaseUrl,
      schema: next.storage.schema,
    });
    expect(
      await verifyObjects({ store: restored.store, objects: await openOriginals(next.storage) }),
    ).toEqual({ checked: 1, missing: [] });
    await restored.store.close();

    server = await boot(next.storage);
    cleanups.push(() => server.stop());
    const laptopApi = createApiClient({ base: server.base, fetch: deviceFetch().fetchImpl });
    const laptop = new SyncEngine({
      api: laptopApi,
      library: new MemoryLocalLibrary(),
      state: new MemorySyncStateStore(),
      libraryId: 'laptop',
    });
    await laptop.include((await laptopApi.signIn(idToken())).vault.epoch);
    await laptop.runOnce();
    const [entry] = await laptop.catalogue();
    expect(entry).toMatchObject({ title: 'Hostel rules 2027', revision: 2 });
    expect(sha256(await laptop.download(entry.globalId))).toBe(sha256(pdf));
  });

  it('names the missing original when the files copy is older than the database', async () => {
    const { base, storage } = await machine();
    await mkdir(join(base, 'files'));
    await mkdir(join(base, 'backups'));
    const server = await boot(storage);
    cleanups.push(() => server.stop());
    const api = createApiClient({ base: server.base, fetch: deviceFetch().fetchImpl });
    const library = new MemoryLocalLibrary();
    const engine = new SyncEngine({
      api,
      library,
      state: new MemorySyncStateStore(),
      libraryId: 'phone',
    });
    await engine.include((await api.signIn(idToken())).vault.epoch);
    library.add({ kind: 'pdf', title: 'Late', mimeType: 'application/pdf' }, pdf);
    await engine.runOnce();
    const [original] = await server.objects.list('google:');
    await server.objects.delete(original);
    expect(await verifyObjects({ store: server.store, objects: server.objects })).toEqual({
      checked: 1,
      missing: [original],
    });
  });
});

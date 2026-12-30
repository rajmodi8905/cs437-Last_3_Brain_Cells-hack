/// <reference types="node" />
// P08: uploads that do not finish at once, because the disk, the database or the connection fails
// on the way. The parts of an upload are its only copy on the server until the item is safe, so
// they go only after that. `npm run test:pilot:storage` also runs this with PostgreSQL.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient } from '../client/api';
import { MemoryLocalLibrary, MemorySyncStateStore, MemoryVaultSecretStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import { FileObjectStore } from '../server/files';
import { MemoryObjectStore } from '../server/memory';
import { PostgresPilotStore } from '../server/postgres';
import { StorageFullError } from '../server/store';
import { clock, deviceFetch, idToken, startPilotServer } from './helpers';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;
const original = new TextEncoder().encode(`%PDF-1.4 ${'Hostel rules. '.repeat(500)}`);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Server = Awaited<ReturnType<typeof startPilotServer>>;
async function device(server: Server) {
  const net = deviceFetch();
  const phone = {
    net,
    library: new MemoryLocalLibrary(),
    state: new MemorySyncStateStore(),
    /** Loses the network right before the first request that matches. */
    lostBefore: undefined as RegExp | undefined,
  };
  const api = createApiClient({
    base: server.base,
    fetch: (input, init = {}) => {
      const line = `${init.method ?? 'GET'} ${new URL(String(input)).pathname}`;
      if (phone.lostBefore?.test(line)) net.controls.down = true;
      return net.fetchImpl(input, init);
    },
  });
  const signIn = async () => (await api.signIn(idToken())).vault.epoch;
  const epoch = await signIn();
  const engine = new SyncEngine({
    api,
    library: phone.library,
    state: phone.state,
    vaultSecret: new MemoryVaultSecretStore(),
    libraryId: randomUUID(),
  });
  await engine.include(epoch);
  const titles = async () => (await engine.catalogue()).map((item) => item.title);
  return Object.assign(phone, { engine, signIn, titles });
}
const hostelRules = { kind: 'pdf', title: 'Hostel rules', mimeType: 'application/pdf' } as const;
const wifiPassword = { kind: 'pdf', title: 'Wifi password', mimeType: 'application/pdf' } as const;
/** In several parts of the test server's 32 KiB. */
const long = (title: string) => new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(6000));

it('E1 begins again, sealed, when encryption came in between and the upload expired', async () => {
  const start = clock.now;
  cleanups.push(() => void (clock.now = start));
  const server = await startPilotServer(5_000_000);
  cleanups.push(() => server.close());
  const phone = await device(server);
  phone.library.add(wifiPassword, long('Wifi password'));
  phone.lostBefore = /PUT .*\/chunks\/1$/;
  expect((await phone.engine.runOnce()).failed).toBe(1);
  phone.lostBefore = undefined;
  phone.net.controls.down = false;
  await phone.engine.turnOnEncryption();

  // Nobody opens the app for a day.
  clock.now += 25 * 3600;
  await phone.signIn();
  for (let pass = 0; pass < 3; pass++) expect((await phone.engine.runOnce()).failed).toBe(0);
  expect(await phone.titles()).toEqual(['Wifi password']);
  // The server took nothing readable after that day, and what it had expires.
  await server.cleanUp();
  const { changes } = await server.store.changesAfter('google:subject-a', 0);
  expect(changes).toHaveLength(1);
  expect(changes[0].item).toHaveProperty('sealed');
  for (const key of await server.objects.list('')) {
    const stored = Buffer.from((await server.objects.get(key))!).toString('latin1');
    expect(stored.includes('Wifi password')).toBe(false);
  }
});

it('sends a waiting delete to a server with a full disk, which makes room again', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(() => logged.mockRestore());
  const objects = new MemoryObjectStore();
  const [put, remove] = [objects.put.bind(objects), objects.delete.bind(objects)];
  let full = false;
  objects.put = async (key, bytes) => {
    if (full) throw new StorageFullError();
    await put(key, bytes);
  };
  objects.delete = async (key) => {
    full = false;
    await remove(key);
  };
  const server = await startPilotServer(5_000_000, { objects });
  cleanups.push(() => server.close());
  const phone = await device(server);
  const old = phone.library.add({ ...hostelRules, title: 'Old recording' }, original);
  await phone.engine.runOnce();
  full = true;
  phone.library.add(hostelRules, original);
  phone.library.add({ ...hostelRules, title: 'Timetable' }, long('Timetable'));
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 0, failed: 1 });
  phone.library.remove(old);
  // Only the first file is tried against the full disk; the delete behind it still goes out.
  phone.net.controls.log.length = 0;
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 0, deleted: 1, failed: 1 });
  expect(phone.net.controls.log.filter((line) => line.startsWith('PUT'))).toHaveLength(1);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 2, failed: 0 });
  expect(await phone.titles()).toEqual(['Hostel rules', 'Timetable']);
});

it('sends a file again when the server lost a part of it', async () => {
  const objects = new MemoryObjectStore();
  const server = await startPilotServer(5_000_000, { objects });
  cleanups.push(() => server.close());
  const phone = await device(server);
  phone.library.add(hostelRules, long('Hostel rules'));
  phone.lostBefore = /\/complete$/;
  await phone.engine.runOnce();
  phone.lostBefore = undefined;
  phone.net.controls.down = false;
  // The disk was put back to an earlier copy, but the database was not.
  const [part] = await objects.list('staging/');
  await objects.delete(part);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
  const [item] = await phone.engine.catalogue();
  expect(await phone.engine.download(item.globalId)).toEqual(long('Hostel rules'));
});

it('takes up no quota for a deleted item whose upload began without an answer', async () => {
  const server = await startPilotServer(5_000_000);
  cleanups.push(() => server.close());
  const phone = await device(server);
  const used = () => server.store.committedBytes('google:subject-a');
  const timetable = phone.library.add(hostelRules, long('Hostel rules'));
  phone.net.controls.loseResponse = /\/upload$/;
  expect((await phone.engine.runOnce()).failed).toBe(1);
  expect(await used()).toBeGreaterThan(0);
  phone.library.remove(timetable);
  expect(await phone.engine.runOnce()).toMatchObject({ failed: 0 });
  expect(await used()).toBe(0);
  expect(await phone.titles()).toEqual([]);
});

it('sweeps parts whose upload is finished or unknown, and only those', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(() => logged.mockRestore());
  const objects = new MemoryObjectStore();
  const server = await startPilotServer(5_000_000, { objects });
  cleanups.push(() => server.close());
  const phone = await device(server);
  // Finished, but the server stopped before it removed the parts.
  const remove = objects.delete.bind(objects);
  objects.delete = async () => {
    throw new Error('The server stopped.');
  };
  phone.library.add(hostelRules, original);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1 });
  objects.delete = remove;
  // Begun after the backup that the database was restored from.
  await objects.put(`staging/${randomUUID()}/0`, new Uint8Array(3));
  expect(await objects.list('staging/')).toHaveLength(2);
  // Under way.
  phone.library.add({ ...hostelRules, title: 'Timetable' }, long('Timetable'));
  phone.lostBefore = /PUT .*\/chunks\/2$/;
  await phone.engine.runOnce();
  phone.lostBefore = undefined;
  phone.net.controls.down = false;

  await server.cleanUp();
  expect(await objects.list('staging/')).toHaveLength(2);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
  expect(await objects.list('staging/')).toEqual([]);
  expect(await phone.titles()).toEqual(['Hostel rules', 'Timetable']);
});

it('answers that an item is saved, although its parts could not be removed', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(() => logged.mockRestore());
  const objects = new MemoryObjectStore();
  const remove = objects.delete.bind(objects);
  objects.delete = async (key) => {
    if (key.startsWith('staging/')) throw new Error('The disk did not answer.');
    await remove(key);
  };
  const server = await startPilotServer(5_000_000, { objects });
  cleanups.push(() => server.close());
  const phone = await device(server);
  phone.library.add(hostelRules, original);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
  expect(logged).toHaveBeenCalled();
});

it.skipIf(!DATABASE)('finishes an upload on the next try when its commit failed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anyrecall-parts-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const objects = await FileObjectStore.open({
    dir: root,
    setting: 'PILOT_FILES_DIR',
    create: true,
  });
  const store = await PostgresPilotStore.open({
    connectionString: DATABASE!,
    schema: `test_${randomUUID().replaceAll('-', '')}`,
  });
  cleanups.push(() => store.dropSchemaForTests().finally(() => store.close()));
  // The connection to the database breaks once, after everything else of the upload succeeded.
  let breaks = 0;
  const lock = store.withOwnerLock.bind(store);
  store.withOwnerLock = (ownerKey, action) =>
    lock(ownerKey, async () => {
      const result = await action();
      if (breaks === 0 && (await objects.list('google:')).length) {
        breaks++;
        throw new Error('The database went away.');
      }
      return result;
    });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(() => logged.mockRestore());
  const server = await startPilotServer(5_000_000, { store, objects });
  cleanups.push(() => server.close());

  const phone = await device(server);
  phone.library.add(hostelRules, original);
  await phone.engine.runOnce().catch(() => undefined);
  expect(breaks).toBe(1);
  expect(await objects.list('staging/')).not.toEqual([]);
  expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
  expect(await objects.list('staging/')).toEqual([]);

  const laptop = await device(server);
  await laptop.engine.runOnce();
  const [item] = await laptop.engine.catalogue();
  expect(await laptop.engine.download(item.globalId)).toEqual(original);
});

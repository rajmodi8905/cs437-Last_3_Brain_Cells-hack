/// <reference types="node" />
// P09 and E1: what stays on the server of an item a student deleted. A bare tombstone keeps old
// devices from bringing it back; its title, source, hash and keys must be gone everywhere.
// `npm run test:pilot:storage` also runs this with PostgreSQL.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../client/api';
import {
  MemoryLocalLibrary,
  MemoryOfflineStore,
  MemoryRemoteIndexStore,
  MemorySyncStateStore,
  MemoryVaultSecretStore,
} from '../client/memory';
import { SyncEngine } from '../client/sync';
import { MemoryObjectStore, MemoryPilotStore } from '../server/memory';
import { PostgresPilotStore } from '../server/postgres';
import type { PilotStore } from '../server/store';
import { deleteItemAsOwner } from '../server/telegram/erase';
import { deviceFetch, idToken, startPilotServer } from './helpers';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;
const OWNER = 'google:subject-a';
const TITLE = 'Counselling appointment';
const RENAMED = 'Counselling appointment on Monday';
const SOURCE = 'https://health.example.org/appointment-4711';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A store, and everything in it as text. */
interface Data {
  store: PilotStore;
  everything(): Promise<string>;
}
async function inMemory(): Promise<Data> {
  const store = new MemoryPilotStore();
  const plain = (_: string, value: unknown) =>
    value instanceof Map ? [...value] : value instanceof Set ? [...value] : value;
  return { store, everything: async () => JSON.stringify(store, plain) };
}
async function onPostgres(): Promise<Data> {
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const store = await PostgresPilotStore.open({ connectionString: DATABASE!, schema });
  const reader = new pg.Client({ connectionString: DATABASE });
  await reader.connect();
  cleanups.push(async () => {
    await reader.end();
    await store.dropSchemaForTests().finally(() => store.close());
  });
  return {
    store,
    everything: async () => {
      const { rows } = await reader.query<{ table_name: string }>(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
        [schema],
      );
      let all = '';
      for (const { table_name } of rows) {
        const table = await reader.query<{ all: string | null }>(
          `SELECT json_agg(t)::text AS all FROM "${schema}"."${table_name}" t`,
        );
        all += table.rows[0].all ?? '';
      }
      return all;
    },
  };
}

type Server = Awaited<ReturnType<typeof startPilotServer>>;
/** One of the student's devices, signed in, with its library included. */
async function device(server: Server) {
  const net = deviceFetch();
  const api = createApiClient({ base: server.base, fetch: net.fetchImpl });
  const { epoch } = (await api.signIn(idToken())).vault;
  const library = new MemoryLocalLibrary();
  const engine = new SyncEngine({
    api,
    library,
    state: new MemorySyncStateStore(),
    offline: new MemoryOfflineStore(),
    remoteIndex: new MemoryRemoteIndexStore(),
    vaultSecret: new MemoryVaultSecretStore(),
    libraryId: randomUUID(),
  });
  await engine.include(epoch);
  const save = (title: string, sourceUrl?: string) =>
    library.add(
      { kind: 'pdf', title, mimeType: 'application/pdf', ...(sourceUrl ? { sourceUrl } : {}) },
      new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(500)),
    );
  const find = async (title: string) =>
    (await engine.catalogue()).find((item) => item.title === title)!;
  return { net, api, epoch, library, engine, save, find };
}

describe.each([
  ['memory', inMemory],
  ...(DATABASE ? [['PostgreSQL', onPostgres] as const] : []),
] as const)('a deleted item in %s', (_, open) => {
  async function serve() {
    const { store, everything } = await open();
    const objects = new MemoryObjectStore();
    const server = await startPilotServer(5_000_000, { store, objects });
    cleanups.push(() => server.close());
    return { server, store, objects, everything };
  }

  it.each(['in the app', 'through the bot'])(
    'leaves only a bare tombstone when it is deleted %s',
    async (how) => {
      const { server, store, objects, everything } = await serve();
      const phone = await device(server);
      phone.save(TITLE, SOURCE);
      phone.save('Lab manual');
      await phone.engine.runOnce();
      const uploaded = await phone.find(TITLE);
      await phone.api.rename(uploaded.globalId, {
        opId: randomUUID(),
        epoch: phone.epoch,
        expectedRevision: uploaded.revision,
        title: RENAMED,
      });
      const traces = [TITLE, RENAMED, 'appointment-4711', uploaded.contentSha256!];
      const before = await everything();
      for (const trace of traces) expect(before).toContain(trace);

      const remove = { opId: randomUUID(), epoch: phone.epoch, expectedRevision: 2 };
      if (how === 'in the app') {
        const done = await phone.api.remove(uploaded.globalId, remove);
        // The same request again, as after a lost reply, has the same answer.
        expect(await phone.api.remove(uploaded.globalId, remove)).toEqual(done);
      } else await deleteItemAsOwner(store, objects, OWNER, uploaded.globalId);

      const after = await everything();
      for (const trace of traces) expect(after).not.toContain(trace);
      expect(after).toContain('Lab manual');
      expect((await objects.list('')).filter((key) => key.includes(uploaded.globalId))).toEqual([]);
      // A device that starts from the beginning reads the item as deleted, every time.
      const { changes } = await phone.api.changes(phone.epoch, 0);
      const tombstone = { globalId: uploaded.globalId, revision: 3, deleted: true };
      expect(changes.map(({ item }) => item).filter((item) => item.deleted)).toEqual([
        tombstone,
        tombstone,
        tombstone,
      ]);
      expect(await store.getItem(OWNER, uploaded.globalId)).toMatchObject({
        kind: 'pdf',
        ...tombstone,
      });
    },
  );

  it('keeps no key or sealed title of an encrypted item', async () => {
    const { server, everything } = await serve();
    const phone = await device(server);
    await phone.engine.turnOnEncryption();
    phone.save(TITLE);
    await phone.engine.runOnce();
    const { changes } = await phone.api.changes(phone.epoch, 0);
    const { globalId, revision, sealed } = changes.at(-1)!.item as {
      globalId: string;
      revision: number;
      sealed: { wrappedKey: string; sealedMeta: string };
    };
    const before = await everything();
    for (const trace of [sealed.wrappedKey, sealed.sealedMeta]) expect(before).toContain(trace);
    await phone.api.remove(globalId, {
      opId: randomUUID(),
      epoch: phone.epoch,
      expectedRevision: revision,
    });
    const after = await everything();
    for (const trace of [sealed.wrappedKey, sealed.sealedMeta]) expect(after).not.toContain(trace);
  });

  it('is not brought back by the device whose upload got no reply', async () => {
    const { server } = await serve();
    const [phone, laptop] = [await device(server), await device(server)];
    phone.save(TITLE);
    phone.net.controls.loseResponse = /\/complete$/;
    await phone.engine.runOnce().catch(() => undefined);
    await laptop.engine.runOnce();
    const item = await laptop.find(TITLE);
    await laptop.api.remove(item.globalId, {
      opId: randomUUID(),
      epoch: laptop.epoch,
      expectedRevision: item.revision,
    });
    for (let pass = 0; pass < 3; pass++) await phone.engine.runOnce().catch(() => undefined);
    await laptop.engine.runOnce();
    expect(await laptop.find(TITLE)).toBeUndefined();
    expect(await phone.find(TITLE)).toBeUndefined();
    expect(await phone.engine.runOnce()).toMatchObject({ failed: 0, uploaded: 0 });
    // A cloud deletion is for every device, so the phone that saved the item drops it as well.
    expect(await phone.library.listItems()).toEqual([]);
  });
});

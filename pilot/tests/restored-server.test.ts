/// <reference types="node" />
// P16 and E1: a server put back to an older backup. What devices saw since is missing there, and
// the same change and revision numbers soon stand for other changes, so every device compares
// its whole library with the server again. The files folder is not put back, only the database.
// `npm run test:pilot:storage` also runs this with PostgreSQL and the real backup and restore.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient, type ApiClient } from '../client/api';
import {
  MemoryLocalLibrary,
  MemoryOfflineStore,
  MemoryRemoteIndexStore,
  MemorySyncStateStore,
  MemoryVaultSecretStore,
} from '../client/memory';
import { SyncEngine } from '../client/sync';
import { PILOT_INDEX_VERSIONS } from '../contract';
import { backupDatabase, restoreDatabase } from '../server/backup';
import { MemoryObjectStore, MemoryPilotStore } from '../server/memory';
import { PostgresPilotStore } from '../server/postgres';
import type { ObjectStore, PilotStore } from '../server/store';
import { deviceFetch, idToken, sha256, startPilotServer } from './helpers';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;
const OWNER = 'google:subject-a';
const version = PILOT_INDEX_VERSIONS[0];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A server's data. `backup` keeps it as it is now and returns how to put that into a new store. */
interface Data {
  store: PilotStore;
  backup(): Promise<() => Promise<PilotStore>>;
}

async function inMemory(): Promise<Data> {
  const store = new MemoryPilotStore();
  return {
    store,
    backup: async () => {
      const { vaults, sessions } = store as unknown as Record<'vaults' | 'sessions', object>;
      const saved = structuredClone({ vaults, sessions });
      return async () => Object.assign(new MemoryPilotStore(), saved);
    },
  };
}

async function onPostgres(): Promise<Data> {
  const schema = () => `test_${randomUUID().replaceAll('-', '')}`;
  const dropped = (store: PostgresPilotStore) => {
    cleanups.push(() => store.dropSchemaForTests().finally(() => store.close()));
    return store;
  };
  const store = dropped(
    await PostgresPilotStore.open({ connectionString: DATABASE!, schema: schema() }),
  );
  return {
    store,
    backup: async () => {
      const source = new MemoryObjectStore();
      const { key } = await backupDatabase({ store, target: source });
      return async () =>
        dropped(
          (
            await restoreDatabase({
              source,
              key,
              connectionString: DATABASE!,
              schema: schema(),
            })
          ).store,
        );
    },
  };
}

async function serve(store: PilotStore, objects: ObjectStore = new MemoryObjectStore()) {
  const server = await startPilotServer(5_000_000, { store, objects });
  cleanups.push(() => server.close());
  return server;
}
type Server = Awaited<ReturnType<typeof serve>>;

const original = (title: string) => new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(3000));
const index = (axis: number) => [
  {
    modality: 'text' as const,
    location: { kind: 'page' as const, page: 1 },
    text: 'Paneer on Friday.',
    vector: Float32Array.from({ length: 768 }, (_, i) => (i === axis ? 1 : 0)),
  },
];

/** One of the student's devices; what it keeps survives connecting to the restored server. */
class Device {
  readonly net = deviceFetch();
  readonly library = new MemoryLocalLibrary();
  readonly offline = new MemoryOfflineStore();
  private state = new MemorySyncStateStore();
  private remoteIndex = new MemoryRemoteIndexStore();
  private vaultSecret = new MemoryVaultSecretStore();
  /** Everything this device sent, to look for text that must not leave it. */
  readonly sent: string[] = [];
  api!: ApiClient;
  engine!: SyncEngine;
  epoch!: number;

  async connect(server: Server) {
    this.api = createApiClient({
      base: server.base,
      fetch: (input, init = {}) => {
        if (init.body) this.sent.push(Buffer.from(init.body as Uint8Array).toString('latin1'));
        return this.net.fetchImpl(input, init);
      },
    });
    const { state, library, offline, remoteIndex, vaultSecret } = this;
    this.engine = new SyncEngine({
      api: this.api,
      library,
      state,
      offline,
      remoteIndex,
      vaultSecret,
      libraryId: 'library',
    });
    this.epoch = (await this.api.signIn(idToken())).vault.epoch;
    this.net.controls.log.length = 0;
    this.sent.length = 0;
    return this;
  }

  save(title: string) {
    return this.library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, original(title));
  }

  /** Two passes: a device plans its own changes first in a pass, then reads the server's. */
  async sync() {
    await this.engine.include(this.epoch);
    for (let pass = 0; pass < 2; pass++)
      expect(await this.engine.runOnce()).toMatchObject({ failed: 0, conflicts: 0 });
  }

  async titles() {
    return (await this.engine.catalogue()).map((item) => item.title);
  }

  async cloudId(title: string) {
    return (await this.engine.catalogue()).find((item) => item.title === title)!.globalId;
  }

  writes() {
    return this.net.controls.log.filter((line) => !line.startsWith('GET '));
  }
}

const kinds = [
  { where: 'in memory', open: inMemory, skip: false },
  { where: 'on PostgreSQL', open: onPostgres, skip: !DATABASE },
];

describe.each(kinds)('P16 devices and an older backup, $where', ({ open, skip }) => {
  /** A phone and a laptop of one student on a first server. */
  async function start() {
    const data = await open();
    const server = await serve(data.store);
    const phone = await new Device().connect(server);
    const laptop = await new Device().connect(server);
    return {
      phone,
      laptop,
      /** Takes a backup now; the result replaces the server with one restored from it. */
      backup: async () => {
        const restore = await data.backup();
        return async () => serve(await restore(), server.objects);
      },
    };
  }

  it.skipIf(skip)(
    'sends again what the backup lacks and reads what others saved since',
    async () => {
      const { phone, laptop, backup } = await start();
      const rules = phone.save('Hostel rules');
      await phone.sync();
      const restore = await backup();
      phone.save('Mess menu');
      phone.library.setTitle(rules, 'Hostel rules 2026');
      await phone.sync();
      await laptop.sync();
      const menuId = await laptop.cloudId('Mess menu');

      // While the server is away.
      phone.library.setTitle(rules, 'Hostel rules, final');
      const restored = await restore();
      await laptop.connect(restored);
      // Enough to pass the last change number the phone had seen on the lost server.
      for (const title of ['Lab 1', 'Lab 2', 'Lab 3', 'Lab 4']) laptop.save(title);
      await laptop.sync();
      expect(await laptop.titles()).toEqual(['Hostel rules', 'Lab 1', 'Lab 2', 'Lab 3', 'Lab 4']);
      await phone.connect(restored);
      await phone.sync();
      await laptop.sync();

      const all = ['Hostel rules, final', 'Lab 1', 'Lab 2', 'Lab 3', 'Lab 4', 'Mess menu'];
      for (const device of [phone, laptop]) expect(await device.titles()).toEqual(all);
      // The same cloud item as before, so no device ends up with two of it.
      expect(await laptop.cloudId('Mess menu')).toBe(menuId);
      expect(sha256(await laptop.engine.download(menuId))).toBe(sha256(original('Mess menu')));
    },
  );

  it.skipIf(skip)('sends nothing again when the server lost nothing', async () => {
    const { phone, laptop, backup } = await start();
    phone.library.setIndex(phone.save('Mess menu'), version, index(3));
    await phone.sync();
    await laptop.sync();
    await laptop.engine.keepOffline(await laptop.cloudId('Mess menu'));
    const restored = await (await backup())();
    for (const device of [phone, laptop]) {
      const before = await device.engine.catalogue();
      await device.connect(restored);
      await device.sync();
      // The change list twice in the first pass, once in the second, and no file or index.
      expect(device.net.controls.log).toEqual(['GET /changes', 'GET /changes', 'GET /changes']);
      expect(await device.engine.catalogue()).toEqual(before);
    }
    expect(await laptop.engine.offlineIds()).toHaveLength(1);
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
  });

  it.skipIf(skip)('still sends what changed on the device while the server was away', async () => {
    const { phone, laptop, backup } = await start();
    const rules = phone.save('Hostel rules 2025');
    const menu = phone.save('Mess menu');
    await phone.sync();
    phone.library.setTitle(rules, 'Hostel rules');
    await phone.sync();
    await laptop.sync();
    const restored = await (await backup())();
    phone.library.setTitle(rules, 'Hostel rules 2026');
    phone.library.remove(menu);
    const [rulesId, menuId] = await Promise.all(
      ['Hostel rules', 'Mess menu'].map((title) => laptop.cloudId(title)),
    );
    await phone.connect(restored);
    await phone.sync();
    expect(phone.writes().sort()).toEqual([`DELETE /items/${menuId}`, `PATCH /items/${rulesId}`]);
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Hostel rules 2026']);
  });

  it.skipIf(skip)(
    'takes a title given since, though its revision number is one it knows',
    async () => {
      const { phone, laptop, backup } = await start();
      const rules = phone.save('Hostel rules');
      await phone.sync();
      const restore = await backup();
      phone.library.setTitle(rules, 'Hostel rules 2026');
      await phone.sync();
      const globalId = await phone.cloudId('Hostel rules 2026');

      const restored = await restore();
      await laptop.connect(restored);
      const { item } = await laptop.api.rename(globalId, {
        opId: randomUUID(),
        epoch: laptop.epoch,
        expectedRevision: 1,
        title: 'Hostel rules, new',
      });
      expect(item.revision).toBe((await phone.engine.catalogue())[0].revision);
      await phone.connect(restored);
      await phone.sync();
      expect(phone.library.titleOf(rules)).toBe('Hostel rules, new');
      expect(await phone.titles()).toEqual(['Hostel rules, new']);
    },
  );

  it.skipIf(skip)('publishes a search index again when the backup lacks it', async () => {
    const { phone, laptop, backup } = await start();
    const menu = phone.save('Mess menu');
    await phone.sync();
    const restore = await backup();
    phone.library.setIndex(menu, version, index(3));
    await phone.sync();
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    expect(phone.writes()).toEqual([`PUT /items/${await phone.cloudId('Mess menu')}/index`]);
    await laptop.connect(restored);
    await laptop.sync();
    expect((await laptop.engine.cloudSegments()).map(({ text }) => text)).toEqual([
      'Paneer on Friday.',
    ]);
  });

  it.skipIf(skip)('keeps an offline copy, which may be the last one left', async () => {
    const { phone, laptop, backup } = await start();
    const restore = await backup();
    phone.save('Mess menu');
    phone.save('Old timetable');
    await phone.sync();
    await laptop.sync();
    const menuId = await laptop.cloudId('Mess menu');
    await laptop.engine.keepOffline(menuId);

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Mess menu']);
    laptop.net.controls.down = true;
    expect(sha256(await laptop.engine.download(menuId))).toBe(sha256(original('Mess menu')));
    laptop.net.controls.down = false;
    // The device that saved it is back: one item again, for every device.
    await phone.connect(restored);
    await phone.sync();
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Mess menu', 'Old timetable']);
    expect(await laptop.engine.offlineIds()).toEqual([menuId]);
  });

  it.skipIf(skip)('lists again what was deleted since, and leaves it to the student', async () => {
    const { phone, backup } = await start();
    const menu = phone.save('Mess menu');
    await phone.sync();
    const restore = await backup();
    phone.library.remove(menu);
    await phone.sync();
    expect(await phone.titles()).toEqual([]);

    await phone.connect(await restore());
    await phone.sync();
    expect(await phone.titles()).toEqual(['Mess menu']);
    expect(await phone.library.listItems()).toEqual([]);
    expect(phone.writes()).toEqual([]);
    await phone.engine.deleteCloudItem(await phone.cloudId('Mess menu'));
    await phone.sync();
    expect(await phone.titles()).toEqual([]);
  });

  it.skipIf(skip)(
    'E1 keeps a library encrypted that was still readable in the backup',
    async () => {
      const { phone, laptop, backup } = await start();
      phone.save('Locker plan');
      await phone.sync();
      const restore = await backup();
      const code = await phone.engine.turnOnEncryption();
      await phone.sync();
      phone.save('Wifi password');
      await phone.sync();
      // This laptop knows that the library is encrypted, but not its key.
      await laptop.engine.include(laptop.epoch);
      expect((await laptop.engine.runOnce()).locked).toBe(true);
      laptop.save('Exam notes');

      const restored = await restore();
      expect(await restored.store.vaultE2ee(OWNER)).toBeUndefined();
      await laptop.connect(restored);
      expect((await laptop.engine.runOnce()).locked).toBe(true);
      expect(laptop.writes()).toEqual([]);

      await phone.connect(restored);
      await phone.sync();
      await laptop.engine.runOnce();
      await laptop.engine.unlock(code);
      await laptop.sync();
      await phone.sync();
      const all = ['Exam notes', 'Locker plan', 'Wifi password'];
      for (const device of [phone, laptop]) expect(await device.titles()).toEqual(all);
      // The items the server now holds are all sealed, their originals are there, and no title or
      // content went out readable on the way.
      const { changes } = await restored.store.changesAfter(OWNER, 0);
      for (const { item } of changes) {
        expect(item).toHaveProperty('sealed');
        const stored = await restored.store.getAnyItem(OWNER, item.globalId);
        expect(await restored.objects.get(stored!.objectKey!)).toBeDefined();
      }
      for (const title of all)
        expect([...phone.sent, ...laptop.sent].filter((body) => body.includes(title))).toEqual([]);
    },
  );

  it.skipIf(skip)('knows a restored database from the one it was made from', async () => {
    const data = await open();
    const id = await data.store.history();
    expect(await data.store.history()).toBe(id);
    const restored = await (await data.backup())();
    expect(await restored.history()).not.toBe(id);
  });
});

describe('P10 a library removed elsewhere', () => {
  it('is a new, readable library to a device that had listed the encrypted one', async () => {
    const server = await serve(new MemoryPilotStore());
    const phone = await new Device().connect(server);
    await phone.engine.turnOnEncryption(phone.epoch);
    phone.save('Locker plan');
    await phone.sync();
    const [lists, joins] = [await new Device().connect(server), await new Device().connect(server)];
    for (const device of [lists, joins])
      expect((await device.engine.browse(device.epoch)).locked).toBe(true);

    const { vault } = await phone.engine.removeCloudLibrary();
    expect((await lists.engine.browse(vault.epoch)).locked).toBeUndefined();
    joins.save('Exam notes');
    await joins.engine.include(vault.epoch);
    expect(await joins.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await server.store.vaultE2ee(OWNER)).toBeUndefined();
  });
});

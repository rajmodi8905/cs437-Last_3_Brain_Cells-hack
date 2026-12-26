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
      type Tables = Record<'vaults' | 'sessions' | 'uploads' | 'received', object>;
      const { vaults, sessions, uploads, received } = store as unknown as Tables;
      const saved = structuredClone({ vaults, sessions, uploads, received });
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

/** Long enough to be sent in at least four parts. */
const original = (title: string) => new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(6000));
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
  /** Loses the network right before the first request that matches. */
  private lostBefore?: RegExp;
  api!: ApiClient;
  engine!: SyncEngine;
  epoch!: number;

  async connect(server: Server) {
    this.api = createApiClient({
      base: server.base,
      fetch: (input, init = {}) => {
        const line = `${init.method ?? 'GET'} ${new URL(String(input)).pathname}`;
        if (this.lostBefore?.test(line)) this.net.controls.down = true;
        if (init.body && !this.net.controls.down)
          this.sent.push(Buffer.from(init.body as Uint8Array).toString('latin1'));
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

  /** One pass that loses the network right before the first request that matches. */
  async syncUntil(lostBefore: RegExp) {
    await this.engine.include(this.epoch);
    this.lostBefore = lostBefore;
    expect((await this.engine.runOnce()).failed).toBe(1);
    this.lostBefore = undefined;
    this.net.controls.down = false;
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

  it.skipIf(skip)('starts an upload over that had gone further than the backup knows', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Lecture recording');
    await phone.syncUntil(/PUT .*\/chunks\/1$/);
    const restore = await backup();
    await phone.syncUntil(/PUT .*\/chunks\/3$/);
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    await laptop.connect(restored);
    await laptop.sync();
    const id = await laptop.cloudId('Lecture recording');
    expect(await laptop.engine.download(id)).toEqual(original('Lecture recording'));
  });

  it.skipIf(skip)('starts an upload over that finished since, but got no answer', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Lecture recording');
    await phone.syncUntil(/\/complete$/);
    const restore = await backup();
    phone.net.controls.loseResponse = /\/complete$/;
    expect((await phone.engine.runOnce()).failed).toBe(1);
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Lecture recording']);
  });

  it.skipIf(skip)('finishes an upload that the backup has, though no answer came', async () => {
    const { phone, backup } = await start();
    phone.save('Lecture recording');
    await phone.engine.include(phone.epoch);
    phone.net.controls.loseResponse = /\/complete$/;
    expect((await phone.engine.runOnce()).failed).toBe(1);
    await phone.connect(await (await backup())());
    await phone.sync();
    expect(await phone.titles()).toEqual(['Lecture recording']);
    expect(phone.writes()).toEqual([expect.stringMatching(/^POST \/uploads\/.*\/complete$/)]);
  });

  it.skipIf(skip)(
    'E1 starts an upload over sealed when it began before encryption was turned on',
    async () => {
      const { phone, backup } = await start();
      phone.save('Locker plan');
      await phone.sync();
      const restore = await backup();
      phone.save('Wifi password');
      await phone.syncUntil(/PUT .*\/chunks\/1$/);
      await phone.engine.turnOnEncryption();
      const restored = await restore();
      await phone.connect(restored);
      await phone.sync();
      expect(await phone.titles()).toEqual(['Locker plan', 'Wifi password']);
      expect(phone.sent.filter((body) => body.includes('Wifi password'))).toEqual([]);
      const stored = await restored.store.getAnyItem(OWNER, await phone.cloudId('Wifi password'));
      expect(stored).toHaveProperty('sealed');
    },
  );

  it.skipIf(skip)('asks only once for a search index that is gone', async () => {
    const { phone, laptop, backup } = await start();
    const menu = phone.save('Mess menu');
    const rules = phone.save('Hostel rules');
    phone.library.setIndex(menu, version, index(3));
    phone.library.setIndex(rules, version, index(4));
    await phone.sync();
    const restore = await backup();
    // One file goes, the other now belongs to a later title.
    phone.library.remove(menu);
    phone.library.setTitle(rules, 'Hostel rules 2026');
    phone.library.setIndex(rules, version, index(4));
    await phone.sync();

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.sync();
    const asked = () => laptop.net.controls.log.filter((line) => line.endsWith('/index')).length;
    expect(asked()).toBe(2);
    expect(await laptop.engine.cloudSegments()).toEqual([]);
    // Once the device that has them is back, both are right again.
    await phone.connect(restored);
    await phone.sync();
    await laptop.sync();
    expect(asked()).toBe(3);
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
  });

  it.skipIf(skip)('E1 asks only once for a sealed search index that is gone', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Degree certificate');
    const code = await phone.engine.turnOnEncryption(phone.epoch);
    const menu = phone.save('Mess menu');
    phone.library.setIndex(menu, version, index(3));
    await phone.sync();
    await laptop.engine.include(laptop.epoch);
    await laptop.engine.runOnce();
    await laptop.engine.unlock(code);
    await laptop.sync();
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
    const restore = await backup();
    phone.library.remove(menu);
    await phone.sync();
    await laptop.sync();

    await laptop.connect(await restore());
    await laptop.sync();
    expect(laptop.net.controls.log.filter((line) => line.endsWith('/index'))).toHaveLength(1);
    expect(await laptop.titles()).toEqual(['Degree certificate', 'Mess menu']);
  });

  it.skipIf(skip)(
    'E4 stops asking for an original that went when its item was sealed since',
    async () => {
      const { phone, laptop, backup } = await start();
      phone.save('Degree certificate');
      await phone.sync();
      const restore = await backup();
      const code = await phone.engine.turnOnEncryption();
      await phone.sync();
      await laptop.engine.include(laptop.epoch);
      await laptop.engine.runOnce();
      await laptop.engine.unlock(code);
      await laptop.sync();

      // The server lists the readable item again, but its readable original went when it was sealed.
      await laptop.connect(await restore());
      await laptop.sync();
      const asked = laptop.net.controls.log.length;
      await laptop.sync();
      expect(laptop.net.controls.log.slice(asked)).toEqual(['GET /changes', 'GET /changes']);
      expect(await laptop.titles()).toEqual(['Degree certificate']);
    },
  );

  describe('P10 files that the restored database does not name', () => {
    /** A timetable with its index, saved after the backup; the files folder still has both. */
    async function savedSince() {
      const { phone, laptop, backup } = await start();
      phone.save('Mess menu');
      await phone.sync();
      const restore = await backup();
      const timetable = phone.save('Timetable');
      phone.library.setIndex(timetable, version, index(3));
      await phone.sync();
      const restored = await restore();
      const files = () => restored.objects.list(`${OWNER}/`);
      expect(await files()).toHaveLength(3);
      return { phone, laptop, restored, timetable, files };
    }

    it.skipIf(skip)('go when their own device deletes the item', async () => {
      const { phone, restored, timetable, files } = await savedSince();
      phone.library.remove(timetable);
      await phone.connect(restored);
      await phone.sync();
      expect(await files()).toHaveLength(1);
      expect(await phone.titles()).toEqual(['Mess menu']);
    });

    it.skipIf(skip)('go with the whole library, though their own device is lost', async () => {
      const { laptop, restored, files } = await savedSince();
      await laptop.connect(restored);
      await laptop.sync();
      expect(await laptop.titles()).toEqual(['Mess menu']);
      await laptop.engine.removeCloudLibrary();
      expect(await files()).toEqual([]);
    });
  });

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

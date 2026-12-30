/// <reference types="node" />
// A student's devices and the server they sync with, for tests in which the network, the server
// or its database fails on the way. `npm run test:pilot:storage` also runs them with PostgreSQL.
import { randomUUID } from 'node:crypto';
import { afterEach, expect } from 'vitest';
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
import { deviceFetch, idToken, startPilotServer } from './helpers';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;
export const OWNER = 'google:subject-a';
export const version = PILOT_INDEX_VERSIONS[0];

/** Run after each test, the last one first. */
export const cleanups: (() => unknown)[] = [];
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
      return async () => Object.assign(new MemoryPilotStore(), structuredClone(saved));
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

/** Where a server keeps its data. */
export const kinds = [
  { where: 'in memory', open: inMemory, skip: false },
  { where: 'on PostgreSQL', open: onPostgres, skip: !DATABASE },
];

export async function serve(
  store: PilotStore = new MemoryPilotStore(),
  objects: ObjectStore = new MemoryObjectStore(),
  quota = 5_000_000,
) {
  const server = await startPilotServer(quota, { store, objects });
  cleanups.push(() => server.close());
  return server;
}
export type Server = Awaited<ReturnType<typeof serve>>;

/** A phone and a laptop of one student on a first server. */
export async function start(
  open = inMemory,
  { objects, quota }: { objects?: ObjectStore; quota?: number } = {},
) {
  const data = await open();
  const server = await serve(data.store, objects, quota);
  return {
    server,
    phone: await new Device().connect(server),
    laptop: await new Device().connect(server),
    /** Takes a backup now; the result replaces the server with one restored from it. */
    backup: async () => {
      const restore = await data.backup();
      return async () => serve(await restore(), server.objects, quota);
    },
    /** The database restarts: nothing is lost, but devices see another history. */
    restartDatabase: () => {
      const history = randomUUID();
      data.store.history = async () => history;
    },
  };
}

/** Long enough to be sent in at least four parts. */
export const original = (title: string) =>
  new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(6000));
export const index = (axis: number) => [
  {
    modality: 'text' as const,
    location: { kind: 'page' as const, page: 1 },
    text: 'Paneer on Friday.',
    vector: Float32Array.from({ length: 768 }, (_, i) => (i === axis ? 1 : 0)),
  },
];

/** One of the student's devices; what it keeps survives connecting to another server. */
export class Device {
  readonly net = deviceFetch();
  readonly library = new MemoryLocalLibrary();
  readonly offline = new MemoryOfflineStore();
  readonly state = new MemorySyncStateStore();
  private remoteIndex = new MemoryRemoteIndexStore();
  private vaultSecret = new MemoryVaultSecretStore();
  /** Everything this device sent, to look for text that must not leave it. */
  readonly sent: string[] = [];
  private next?: { request: RegExp; act: () => unknown };
  api!: ApiClient;
  engine!: SyncEngine;
  epoch!: number;

  async connect(server: Server) {
    this.api = createApiClient({
      base: server.base,
      fetch: async (input, init = {}) => {
        const line = `${init.method ?? 'GET'} ${new URL(String(input)).pathname}`;
        if (this.next?.request.test(line)) {
          const { act } = this.next;
          this.next = undefined;
          const answer = await act();
          if (answer instanceof Response) return answer;
        }
        if (init.body && !this.net.controls.down)
          this.sent.push(Buffer.from(init.body as Uint8Array).toString('latin1'));
        return this.net.fetchImpl(input, init);
      },
    });
    this.engine = this.otherTab();
    this.epoch = (await this.api.signIn(idToken())).vault.epoch;
    this.net.controls.log.length = 0;
    this.sent.length = 0;
    return this;
  }

  /** The engine of one more tab on this device. */
  otherTab() {
    const { api, state, library, offline, remoteIndex, vaultSecret } = this;
    return new SyncEngine({
      ...{ api, state, library, offline, remoteIndex, vaultSecret },
      libraryId: 'library',
    });
  }

  save(title: string) {
    return this.library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, original(title));
  }

  /** Runs `act` once, right before the next request that matches. It may answer in its place. */
  before(request: RegExp, act: () => unknown) {
    this.next = { request, act };
  }

  /** Two passes: a device plans its own changes first in a pass, then reads the server's. */
  async sync() {
    await this.engine.include(this.epoch);
    for (let pass = 0; pass < 2; pass++)
      expect(await this.engine.runOnce()).toMatchObject({ failed: 0, conflicts: 0 });
  }

  /** One pass that loses the network right before the first request that matches. */
  async syncUntil(request: RegExp) {
    await this.engine.include(this.epoch);
    this.before(request, () => {
      this.net.controls.down = true;
    });
    expect((await this.engine.runOnce()).failed).toBe(1);
    this.net.controls.down = false;
  }

  /** One pass in which the server gets the first request that matches, but its answer is lost. */
  async syncUnanswered(request: RegExp) {
    await this.engine.include(this.epoch);
    this.net.controls.loseResponse = request;
    expect((await this.engine.runOnce()).failed).toBe(1);
  }

  /** Learns that the library is encrypted, then opens it with the recovery code. */
  async unlock(code: string) {
    await this.engine.include(this.epoch);
    expect((await this.engine.runOnce()).locked).toBe(true);
    await this.engine.unlock(code);
  }

  async titles() {
    return (await this.engine.catalogue()).map((item) => item.title);
  }

  async cloudId(title: string) {
    return (await this.engine.catalogue()).find((item) => item.title === title)!.globalId;
  }

  /** What was sent to change something, as `POST /items/…/upload`. */
  writes() {
    return this.net.controls.log.filter((line) => !line.startsWith('GET '));
  }
}

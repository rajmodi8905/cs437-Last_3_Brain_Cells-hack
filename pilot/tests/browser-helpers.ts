/// <reference types="node" />
// One browser of a student, for tests of the app's Auto-sync in several tabs. The tabs share the
// session cookie, the saved sync state, the preferences and the library on the device. Each has a
// controller of its own, as when the app is open twice.
import 'fake-indexeddb/auto';
import { Blob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import type { AnyRecallServices } from '../../src/app/services';
import { createApiClient } from '../client/api';
import { getAutoSync } from '../client/autosync';
import { IndexedDbSyncStateStore } from '../client/idb';
import { MemoryLocalLibrary, MemorySyncStateStore, MemoryVaultSecretStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import { cleanups, index, version } from './device-helpers';
import { devSigner, origin, startPilotServer } from './helpers';

// Before anything replaces it: a test can open more than one browser.
const networkFetch = globalThis.fetch;

export const freshEmail = () => `student.${Math.random().toString(36).slice(2)}@iitgn.ac.in`;
const pdf = (title: string) => new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(200));
const saveTo = (library: MemoryLocalLibrary) => (title: string) =>
  library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, pdf(title));

/** What a test does with the requests of a browser, each given as `GET /changes`. */
interface Network {
  /** Runs before a request leaves. A response from it is the answer. */
  before?: (line: string) => Promise<Response | void> | Response | void;
  /** Runs once the server has answered, before the browser gets to know. */
  after?: (line: string) => Promise<void> | void;
  /** Runs at each of those moments, before a tab uses a shared preference, and once it is read. */
  moment?: () => Promise<unknown> | undefined | void;
  log: string[];
}

/** A fetch with a cookie of its own, as each browser has. */
function cookieJar(base: string, net: Network = { log: [] }): typeof fetch {
  let cookie = '';
  return async (input, init = {}) => {
    const url = new URL(String(input), base);
    const line = `${init.method ?? 'GET'} ${url.pathname.replace(/^\/api\/v1/, '')}`;
    net.log.push(line);
    await net.moment?.();
    const answer = await net.before?.(line);
    if (answer) return answer;
    const headers = new Headers(init.headers);
    headers.set('origin', origin);
    if (cookie) headers.set('cookie', cookie);
    const res = await networkFetch(url, { ...init, headers });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    await net.after?.(line);
    await net.moment?.();
    return res;
  };
}

/** Holds back what the tabs do every 15 seconds and right after a change, to run it in a test. */
function holdSchedules() {
  const { setInterval, clearInterval, setTimeout, clearTimeout } = globalThis;
  const [every, soon] = [new Map<unknown, () => unknown>(), new Map<unknown, () => unknown>()];
  const hold = (held: Map<unknown, () => unknown>, act: () => unknown) => {
    const id = {};
    held.set(id, act);
    return id;
  };
  type Set = (act: () => unknown, ms?: number, ...rest: unknown[]) => unknown;
  type Clear = (id: never) => void;
  Object.assign(globalThis, {
    setInterval: ((act, ms, ...rest) =>
      ms === 15_000 ? hold(every, act) : setInterval(act, ms, ...rest)) satisfies Set,
    setTimeout: ((act, ms, ...rest) =>
      ms === 800 ? hold(soon, act) : setTimeout(act, ms, ...rest)) satisfies Set,
    clearInterval: ((id) => every.delete(id) || clearInterval(id)) satisfies Clear,
    clearTimeout: ((id) => soon.delete(id) || clearTimeout(id)) satisfies Clear,
  });
  cleanups.push(() =>
    Object.assign(globalThis, { setInterval, clearInterval, setTimeout, clearTimeout }),
  );
  return {
    /** One second later: what a change on the device has led to. */
    async second() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const due = [...soon.values()];
      soon.clear();
      await Promise.all(due.map((act) => act()));
    },
    schedule: () => Promise.all([...every.values()].map((act) => act())),
  };
}

/** One tab at a time holds a lock, as in a browser. */
function shareLocks() {
  const held = new Set<string>();
  type Work = (lock: object | null) => Promise<unknown>;
  const request = async (name: string, _options: unknown, work: Work) => {
    if (held.has(name)) return work(null);
    held.add(name);
    return work({ name }).finally(() => held.delete(name));
  };
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  cleanups.push(() => void delete (navigator as { locks?: unknown }).locks);
}

export type App = ReturnType<typeof getAutoSync>;

export async function openBrowser() {
  const server = await startPilotServer(5_000_000, { devSigner });
  cleanups.push(() => server.close());
  const elsewhere = cookieJar(server.base);
  const net: Network = { log: [] };
  const jar = cookieJar(server.base, net);
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(jar);
  // Dexie says so when another tab removes the copies that a tab has open.
  const notice = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  cleanups.push(() => [mock, notice].forEach((spy) => spy.mockRestore()));
  shareLocks();
  const { second, schedule } = holdSchedules();
  const preferences = new Map<string, unknown>();
  const library = new MemoryLocalLibrary();
  const watching = new Set<() => void>();

  function tab() {
    const services = {
      engine: { indexItem: async () => undefined },
      library: {
        listItems: () => library.listItems(),
        renameItem: (id: string, title: string) => library.renameItem(id, title),
        deleteItem: (id: string) => library.deleteItem(id),
        // The app's library gives originals as Blobs.
        getOriginal: async (id: string) => {
          const bytes = await library.getOriginal(id);
          return bytes && new Blob([bytes], { type: 'application/pdf' });
        },
      },
      // The app's own reports the library as it is, too, soon after it is asked to.
      subscribeLibrary: (next: (items: []) => void) => {
        const tell = () => next([]);
        watching.add(tell);
        queueMicrotask(() => watching.has(tell) && tell());
        return () => watching.delete(tell);
      },
      preferences: {
        async get(key: string) {
          await net.moment?.();
          const value = preferences.get(key);
          await net.moment?.();
          return value;
        },
        async set(key: string, value: unknown) {
          await net.moment?.();
          preferences.set(key, value);
        },
      },
    } as unknown as AnyRecallServices;
    const app = getAutoSync(services);
    cleanups.push(() => app.dispose());
    return { app, services };
  }

  async function signIn(app: App, email = freshEmail()) {
    await app.activate();
    if (app.getView().status !== 'signed-in') await app.signInDev(email);
    return app;
  }

  return {
    server,
    net,
    library,
    preferences,
    save(title: string) {
      const id = saveTo(library)(title);
      watching.forEach((tell) => tell());
      return id;
    },
    /** Opens a tab in which nothing was started yet. */
    tab,
    signIn,
    /** Opens a tab that is signed in, as `email` unless the browser is signed in already. */
    openTab: (email?: string) => signIn(tab().app, email),
    second,
    /** Fifteen seconds later: every open tab does what it does on schedule. */
    async later() {
      await second();
      await schedule();
    },
    /** The server from this browser's cookie, for a page that is not one of the tabs. */
    api: () => createApiClient({ base: server.base, fetch: jar }),
    /** Another device of the student, with its library included. It has search data for each item. */
    async otherDevice(email: string) {
      const api = createApiClient({ base: server.base, fetch: elsewhere });
      const { vault } = await api.signIn(devSigner(email));
      const own = new MemoryLocalLibrary();
      const engine = new SyncEngine({
        api,
        library: own,
        state: new MemorySyncStateStore(),
        vaultSecret: new MemoryVaultSecretStore(),
        libraryId: 'other-device',
      });
      await engine.include(vault.epoch);
      const save = (title: string) => {
        const id = saveTo(own)(title);
        own.setIndex(id, version, index(3));
        return id;
      };
      return { api, engine, save };
    },
    /** The titles of the student's cloud items as the server has them; undefined when sealed. */
    async cloud(email: string) {
      const { changes } = await server.store.changesAfter(`google:dev-${email}`, 0);
      const items = new Map(changes.map(({ item }) => [item.globalId, item]));
      return [...items.values()]
        .filter((item) => !item.deleted)
        .map((item) => ('title' in item ? item.title : undefined))
        .sort();
    },
    encrypted: async (email: string) => !!(await server.store.vaultE2ee(`google:dev-${email}`)),
    /** What this browser keeps of the student's account. */
    async kept(email: string) {
      const state = new IndexedDbSyncStateStore(
        createHash('sha256').update(`google:dev-${email}`).digest('hex').slice(0, 32),
      );
      try {
        const { catalogue, mappings } = await state.load();
        return {
          items: Object.values(catalogue).map((item) => item.title),
          mapped: mappings.length,
          offline: await state.offline.keys(),
          searchable: (await state.remoteIndex.all()).length,
          code: await state.vaultSecret.get(),
        };
      } finally {
        state.close();
      }
    },
  };
}
export type Browser = Awaited<ReturnType<typeof openBrowser>>;

/**
 * Repeats `work` in new browsers, each time with `meanwhile` at another moment of it: when a
 * request leaves or its answer arrives, and when a tab uses a preference that all tabs share.
 * `meanwhile` gives nothing where it is not possible yet. `atOnce` checks the outcome right after
 * the work, and `later` once every tab has had its turn. Resolves with the number of moments.
 */
export async function atEveryMoment<T extends { browser: Browser }>(
  open: () => Promise<T>,
  work: (now: T) => Promise<unknown>,
  meanwhile: (now: T) => Promise<unknown> | undefined,
  { atOnce, later }: Partial<Record<'atOnce' | 'later', (now: T) => Promise<void> | void>>,
) {
  let moments = 0;
  for (let moment = 1; ; moment++) {
    const now = await open();
    let seen = 0;
    let done: Promise<unknown> | undefined;
    now.browser.net.moment = () => {
      if (++seen !== moment) return undefined;
      // Assigned first: what happens meanwhile uses preferences too, which counts as moments.
      done = meanwhile(now);
      return done;
    };
    await work(now);
    now.browser.net.moment = undefined;
    if (seen < moment) return moments;
    if (!done) continue;
    moments++;
    await atOnce?.(now);
    for (let turn = 0; turn < 2; turn++) await now.browser.later();
    await later?.(now);
  }
}

/// <reference types="node" />
// P08 and P12: a sign-in that ends, or is renewed in another tab, while this one syncs. It says
// nothing about the items that wait, so they stay queued, and the app follows the session. What
// the server really refuses is named instead of forgotten.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyRecallServices } from '../../src/app/services';
import { createApiClient, type ApiClient } from '../client/api';
import { AutoSyncController, syncSummary } from '../client/autosync';
import { MemoryLocalLibrary, MemorySyncStateStore, MemoryVaultSecretStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import { devSigner, origin, startPilotServer } from './helpers';

const EMAIL = 'student.a@iitgn.ac.in';
const pdf = (title: string) => new TextEncoder().encode(`%PDF-1.4 ${title} `.repeat(200));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

type Server = Awaited<ReturnType<typeof startPilotServer>>;
let server: Server;
/** Every tab of one browser shares its cookie. `before` runs ahead of each request. */
let before: ((line: string) => Promise<Response | void>) | undefined;
let jar: typeof fetch;
beforeEach(async () => {
  server = await startPilotServer(5_000_000, { devSigner });
  cleanups.push(() => server.close());
  before = undefined;
  let cookie = '';
  const request = globalThis.fetch;
  jar = async (input, init = {}) => {
    const answer = await before?.(`${init.method ?? 'GET'} ${new URL(String(input)).pathname}`);
    if (answer) return answer;
    const headers = new Headers(init.headers);
    headers.set('origin', origin);
    if (cookie) headers.set('cookie', cookie);
    const res = await request(String(input), { ...init, headers });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return res;
  };
});
const tab = () => createApiClient({ base: server.base, fetch: jar });

/** Runs `change` once, right before the second of the waiting items is sent. */
function duringSync(change: () => Promise<unknown>) {
  let uploads = 0;
  before = async (line) => {
    if (!line.endsWith('/upload') || ++uploads !== 2) return;
    before = undefined;
    await change();
  };
}
async function signOut(api: ApiClient) {
  await api.restoreSession();
  await api.signOut();
}

describe('the sync engine', () => {
  async function phone() {
    const api = tab();
    const { account, vault } = await api.signIn(devSigner(EMAIL));
    const library = new MemoryLocalLibrary();
    const engine = new SyncEngine({
      api: api.forAccount(account),
      library,
      state: new MemorySyncStateStore(),
      vaultSecret: new MemoryVaultSecretStore(),
      libraryId: 'library',
    });
    await engine.include(vault.epoch);
    const save = (title: string) =>
      library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, pdf(title));
    const titles = async () => (await engine.catalogue()).map((item) => item.title);
    return { api, engine, save, titles };
  }

  it('keeps the items that wait when the sign-in ends, and sends them after the next', async () => {
    const { api, engine, save, titles } = await phone();
    for (const title of ['Lab 1', 'Lab 2', 'Lab 3']) save(title);
    duringSync(() => signOut(tab()));
    await expect(engine.runOnce()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await titles()).toEqual(['Lab 1']);
    await api.signIn(devSigner(EMAIL));
    expect(await engine.runOnce()).toMatchObject({ uploaded: 2, failed: 0 });
    expect(await titles()).toEqual(['Lab 1', 'Lab 2', 'Lab 3']);
  });

  it('keeps them when the same student signs in again in another tab', async () => {
    const { api, engine, save, titles } = await phone();
    for (const title of ['Lab 1', 'Lab 2', 'Lab 3']) save(title);
    duringSync(async () => {
      await signOut(tab());
      await tab().signIn(devSigner(EMAIL));
    });
    // This tab still holds the ended session's CSRF token.
    await expect(engine.runOnce()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await api.restoreSession();
    expect(await engine.runOnce()).toMatchObject({ uploaded: 2, failed: 0 });
    expect(await titles()).toEqual(['Lab 1', 'Lab 2', 'Lab 3']);
  });

  it('E1 turns encryption on with the code the student wrote down, after signing in again', async () => {
    const { api, engine } = await phone();
    const written = await engine.prepareEncryption();
    await signOut(tab());
    await expect(engine.turnOnEncryption()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await api.signIn(devSigner(EMAIL));
    expect(await engine.turnOnEncryption()).toBe(written);
  });

  it('counts a refused item once, and sends it again only when asked', async () => {
    const { engine, save, titles } = await phone();
    save('Lab 1');
    save('Lab 2');
    before = async (line) => {
      if (!line.endsWith('/upload')) return;
      before = undefined;
      return Response.json({ error: { code: 'INVALID_INPUT', message: 'No.' } }, { status: 400 });
    };
    expect(await engine.runOnce()).toMatchObject({ uploaded: 1, failed: 1, refused: 1 });
    expect(await engine.runOnce()).toMatchObject({ uploaded: 0, failed: 0 });
    expect(await titles()).toEqual(['Lab 2']);
    expect(await engine.runOnce(true)).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await titles()).toEqual(['Lab 1', 'Lab 2']);
  });
});

describe('the app', () => {
  /** The app in one tab, signed in and with its library included. */
  async function openApp() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(jar);
    const library = new MemoryLocalLibrary();
    const values = new Map<string, unknown>();
    const services = {
      engine: { indexItem: async () => undefined },
      // The app's library gives originals as Blobs.
      library: {
        listItems: () => library.listItems(),
        getOriginal: async (id: string) =>
          new Blob([(await library.getOriginal(id)) as BlobPart], { type: 'application/pdf' }),
      },
      subscribeLibrary: () => () => undefined,
      preferences: {
        get: async (key: string) => values.get(key),
        set: async (key: string, value: unknown) => void values.set(key, value),
      },
    } as unknown as AnyRecallServices;
    const app = new AutoSyncController(services, server.base);
    cleanups.push(() => app.dispose());
    await app.activate();
    await app.signInDev(`student.${Math.random().toString(36).slice(2)}@iitgn.ac.in`);
    await app.include();
    const save = (title: string) =>
      library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, pdf(title));
    return { app, library, save };
  }

  it('sends the rest after the same student signed in again in another tab', async () => {
    const { app, save } = await openApp();
    const { email } = app.getView();
    save('Lab 1');
    save('Lab 2');
    duringSync(async () => {
      await signOut(tab());
      await tab().signIn(devSigner(email!));
    });
    await app.syncNow();
    expect(app.getView()).toMatchObject({
      status: 'signed-in',
      email,
      syncedCount: 1,
      refused: [],
    });
    expect(app.getView().error).toMatch(/could not be sent yet/);
    expect(await app.syncNow()).toMatchObject({ uploaded: 1 });
    expect(app.getView()).toMatchObject({ syncedCount: 2, error: undefined });
  });

  it.each([
    ['an item begins', '/upload'],
    ['the last item ends', '/complete'],
  ])('E1 seals everything when encryption is turned on as %s', async (_, request) => {
    const { app, save } = await openApp();
    for (const title of ['Lab 1', 'Lab 2', 'Lab 3']) save(title);
    const owner = `google:dev-${app.getView().email}`;
    let turnedOn: Promise<unknown> | undefined;
    let left = request === '/upload' ? 2 : 3;
    before = async (line) => {
      if (!line.endsWith(request) || --left) return;
      await app.prepareEncryption();
      turnedOn = app.turnOnEncryption();
      await vi.waitFor(async () => expect(await server.store.vaultE2ee(owner)).toBeDefined());
    };
    await app.syncNow();
    // What the button in Settings started; the student does nothing more.
    await turnedOn;
    expect(app.getView()).toMatchObject({ syncedCount: 3, refused: [], error: undefined });
    const { changes } = await server.store.changesAfter(owner, 0);
    const now = new Map(changes.map(({ item }) => [item.globalId, item]));
    expect(now.size).toBe(3);
    for (const item of now.values()) expect(item).toHaveProperty('sealed');
  });

  it('shows that the sign-in ended instead of retrying for ever', async () => {
    const { app } = await openApp();
    await signOut(tab());
    await app.syncNow();
    expect(app.getView()).toMatchObject({ status: 'signed-out', email: undefined });
    expect(app.getView().error).toBeUndefined();
  });

  it('names an item the server refused until it is accepted or deleted', async () => {
    const { app, library, save } = await openApp();
    before = async (line) =>
      line.endsWith('/upload')
        ? Response.json({ error: { code: 'INVALID_INPUT', message: 'No.' } }, { status: 400 })
        : undefined;
    const first = save('Lab 1');
    save('Lab 2');
    expect(syncSummary(await app.syncNow())).toBeUndefined();
    for (let pass = 0; pass < 2; pass++) {
      expect(app.getView()).toMatchObject({ refused: ['Lab 1', 'Lab 2'], error: undefined });
      await app.syncNow();
    }
    library.remove(first);
    await app.syncNow();
    expect(app.getView().refused).toEqual(['Lab 2']);
    before = undefined;
    // Also when it is pressed while a pass is running that leaves refused items alone.
    const running = app.syncNow();
    expect(syncSummary(await app.syncNow(true))).toBe('1 change synced.');
    expect(await running).toMatchObject({ uploaded: 0 });
    expect(app.getView()).toMatchObject({ refused: [], syncedCount: 1 });
  });
});

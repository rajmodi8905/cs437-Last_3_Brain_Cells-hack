/// <reference types="node" />
// P02, P09, P10 and E1: what the student chooses while a sync is running, in this tab or in
// another one. The sync read its state before that and saves it afterwards, and must not undo it.
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IndexedDbSyncStateStore } from '../client/idb';
import { MemorySyncStateStore } from '../client/memory';
import { freshEmail, openBrowser, type App, type Browser } from './browser-helpers';
import { cleanups, index, start, version } from './device-helpers';

// Many tests here repeat a sync once for each of its moments, which a slow machine needs time for.
vi.setConfig({ testTimeout: 30_000 });

interface Situation {
  browser: Browser;
  email: string;
  one: App;
  two: App;
}
const titled = (app: App, title: string) =>
  app.getView().cloudOnly.find((item) => item.title === title)?.globalId;

describe.each(['this tab', 'another tab'])('a choice while %s syncs', (who) => {
  /**
   * Makes a choice at every moment of a sync, right before a request leaves and right before its
   * answer arrives, each time in a new browser. That sync sends two files, and reads one with its
   * search data. `check` runs once both tabs have had their turn after it, `rightAfter` before.
   */
  async function atEveryMoment(
    choose: (situation: Situation) => Promise<unknown>,
    check: (situation: Situation) => Promise<void>,
    rightAfter: (syncing: App, requestsSince: string[]) => void = () => undefined,
  ) {
    let moments = 0;
    for (const when of ['before', 'after'] as const)
      for (let request = 1; ; request++) {
        const browser = await openBrowser();
        const email = freshEmail();
        const one = await browser.openTab(email);
        await one.include();
        const other = await browser.otherDevice(email);
        other.save('Medical report');
        await other.engine.runOnce();
        const two = await browser.openTab();
        for (const app of [one, two]) await app.syncNow();
        other.save('Hostel rules');
        await other.engine.runOnce();
        for (const title of ['Lab 1', 'Lab 2']) browser.save(title);
        const situation = { browser, email, one, two };
        const syncing = who === 'this tab' ? one : two;
        let left = request;
        let choice: Promise<unknown> | undefined;
        let requests = 0;
        browser.net[when] = async () => {
          if (--left) return;
          browser.net[when] = undefined;
          requests = browser.net.log.length;
          choice = choose(situation);
          // Some choices end with a sync of their own, which waits for the one that runs.
          await Promise.race([choice, new Promise((resolve) => setTimeout(resolve, 20))]);
        };
        await syncing.syncNow();
        if (left > 0) break;
        await choice;
        rightAfter(syncing, browser.net.log.slice(requests));
        // A tab that finds the other one syncing shows the result at its next turn.
        for (let turn = 0; turn < 2; turn++) await browser.later();
        await check(situation);
        moments++;
      }
    // It reads the changes and the search data, and begins, sends and completes both files.
    expect(moments).toBe(16);
  }
  const everything = ['Hostel rules', 'Lab 1', 'Lab 2', 'Medical report'];

  it('P10 stays paused', async () => {
    await atEveryMoment(
      ({ one }) => one.setPaused(true),
      async ({ browser, email, one, two }) => {
        browser.net.log.length = 0;
        await browser.later();
        expect(browser.net.log).toEqual([]);
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({ paused: true, error: undefined });
        await two.setPaused(false);
        expect(await browser.cloud(email)).toEqual(everything);
      },
      (_, requestsSince) => expect(requestsSince).toEqual([]),
    );
  });

  it('P10 is not left paused by a pause that was taken back', async () => {
    await atEveryMoment(
      async ({ one, two }) => {
        await one.setPaused(true);
        await two.setPaused(false);
      },
      async ({ browser, email, one, two }) => {
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({ paused: false, syncedCount: 2 });
        expect(await browser.cloud(email)).toEqual(everything);
      },
    );
  });

  it('P10 leaves a removed cloud library removed', async () => {
    await atEveryMoment(
      ({ one }) => one.removeCloudLibrary(),
      async ({ browser, email, one, two }) => {
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({
            ...{ included: false, needsResync: false, syncedCount: 0, cloudOnly: [] },
            error: undefined,
          });
        expect(await browser.cloud(email)).toEqual([]);
        expect(await browser.kept(email)).toMatchObject({ items: [], mapped: 0, searchable: 0 });
        await two.include();
        await browser.later();
        expect(await browser.cloud(email)).toEqual(['Lab 1', 'Lab 2']);
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({ included: true, syncedCount: 2 });
      },
    );
  });

  it('P02 keeps the library included that replaces a removed one', async () => {
    await atEveryMoment(
      async ({ one }) => {
        await one.removeCloudLibrary();
        await one.include();
      },
      async ({ browser, email, one, two }) => {
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({
            ...{ included: true, needsResync: false, syncedCount: 2, cloudOnly: [] },
            error: undefined,
          });
        expect(await browser.cloud(email)).toEqual(['Lab 1', 'Lab 2']);
      },
    );
  });

  it('P10 keeps the library that is set up again after its copies were removed', async () => {
    await atEveryMoment(
      async ({ browser, email, one }) => {
        await one.signOut(true);
        await browser.signIn(one, email);
        await one.include();
      },
      async ({ browser, email, one, two }) => {
        for (const app of [one, two]) {
          expect(app.getView()).toMatchObject({ included: true, syncedCount: 2, error: undefined });
          for (const title of ['Hostel rules', 'Medical report'])
            expect(titled(app, title)).toBeDefined();
        }
        const [lab] = await browser.library.listItems();
        await browser.library.renameItem(lab.id, 'Lab 1, final');
        await browser.later();
        expect(await browser.cloud(email)).toContain('Lab 1, final');
      },
    );
  });

  it('loses track of nothing when both sync at once in a browser without locks', async () => {
    await atEveryMoment(
      ({ one, two }) => {
        Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
        return (who === 'this tab' ? two : one).syncNow();
      },
      async ({ browser, email, one, two }) => {
        for (const app of [one, two])
          expect(app.getView()).toMatchObject({ syncedCount: 2, error: undefined });
        expect(await browser.cloud(email)).toEqual(everything);
      },
    );
  });

  it('P09 does not list a deleted item again', async () => {
    await atEveryMoment(
      ({ one }) => one.deleteCloudItem(titled(one, 'Medical report')!),
      async ({ browser, email, one, two }) => {
        for (const app of [one, two]) {
          expect(titled(app, 'Medical report')).toBeUndefined();
          expect(titled(app, 'Hostel rules')).toBeDefined();
          expect(app.getView()).toMatchObject({ syncedCount: 2, error: undefined });
        }
        expect(await browser.cloud(email)).toEqual(['Hostel rules', 'Lab 1', 'Lab 2']);
      },
      (syncing) => expect(titled(syncing, 'Medical report')).toBeUndefined(),
    );
  });

  it('E1 sends everything sealed once encryption is on', async () => {
    let code = '';
    await atEveryMoment(
      async ({ one }) => {
        code = await one.prepareEncryption();
        await one.turnOnEncryption(code);
      },
      async ({ browser, email, one, two }) => {
        // Sealed items have no title on the server.
        expect(await browser.cloud(email)).toEqual(everything.map(() => undefined));
        for (const app of [one, two]) {
          expect(await app.recoveryCode()).toBe(code);
          expect(app.getView().encryption).toEqual({ on: true, unlocked: true });
          expect(app.getView().cloudOnly.map((item) => item.title)).toEqual([
            'Hostel rules',
            'Medical report',
          ]);
        }
      },
    );
  });
});

it('P10 fetches no more search data after a pause, and only the rest after it', async () => {
  const { phone, laptop } = await start();
  for (const title of ['Hostel rules', 'Mess menu'])
    phone.library.setIndex(phone.save(title), version, index(3));
  await phone.sync();
  await laptop.engine.include(laptop.epoch);
  const fetched = () => laptop.net.controls.log.filter((line) => line.endsWith('/index')).length;
  laptop.before(/\/index$/, () => laptop.engine.setPaused(true));
  expect(await laptop.engine.runOnce()).toMatchObject({ paused: true, failed: 0 });
  expect(fetched()).toBe(1);
  await laptop.engine.setPaused(false);
  await laptop.sync();
  expect(fetched()).toBe(2);
  expect(await laptop.engine.cloudSegments()).toHaveLength(2);
});

it('P10 begins to encrypt nothing after a pause in another tab', async () => {
  const { phone } = await start();
  phone.save('Hostel rules');
  await phone.sync();
  await phone.engine.turnOnEncryption();
  phone.net.controls.log.length = 0;
  phone.before(/^GET .*\/changes$/, () => phone.otherTab().setPaused(true));
  expect(await phone.engine.runOnce()).toMatchObject({ paused: true, failed: 0 });
  expect(phone.net.controls.log).toEqual(['GET /changes']);
});

it.each([
  ['in memory', () => new MemorySyncStateStore()],
  ['in the browser', () => new IndexedDbSyncStateStore('severalAtOnce')],
])('takes in every change to the state %s, and nothing of one that fails', async (_, open) => {
  const store = open();
  if ('close' in store) cleanups.push(() => store.close());
  const add = (globalId: string) =>
    store.update((stored) => ({ ...stored, botItems: [...(stored.botItems ?? []), globalId] }));
  await Promise.all([add('one'), add('two'), add('three')]);
  const failed = store.update((stored) => {
    stored.botItems = [];
    throw new Error('No.');
  });
  await expect(failed).rejects.toThrow('No.');
  expect((await store.load()).botItems?.sort()).toEqual(['one', 'three', 'two']);
});

it('lists a deleted item again that the server has back from an older backup', async () => {
  const { server, phone, laptop, backup } = await start();
  phone.save('Mess menu');
  await phone.sync();
  await laptop.sync();
  const restore = await backup();
  await laptop.engine.deleteCloudItem(await laptop.cloudId('Mess menu'));
  // The app stays open while the server's data is put back.
  Object.assign(server.store, (await restore()).store);
  expect(await laptop.engine.runOnce()).toMatchObject({ failed: 0 });
  expect(await laptop.titles()).toEqual(['Mess menu']);
});

describe('a library that is listed before it is included', () => {
  async function listed() {
    const { phone, laptop } = await start();
    phone.save('Hostel rules');
    await phone.sync();
    laptop.save('Lab 1');
    return { phone, laptop };
  }

  it('P02 stays included when that was chosen while it was listed', async () => {
    const { laptop } = await listed();
    await laptop.engine.browse(laptop.epoch);
    laptop.before(/^GET .*\/changes$/, () => laptop.engine.include(laptop.epoch));
    expect(await laptop.engine.browse(laptop.epoch)).toMatchObject({ libraryChanged: true });
    expect((await laptop.engine.status()).included).toBe(true);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Hostel rules', 'Lab 1']);
  });

  it('P10 stays forgotten once another tab knows that it was removed', async () => {
    const { phone, laptop } = await listed();
    await laptop.engine.browse(laptop.epoch);
    let next = 0;
    laptop.before(/^GET .*\/changes$/, async () => {
      next = (await phone.engine.removeCloudLibrary()).vault.epoch;
      await laptop.otherTab().meet(next);
    });
    expect(await laptop.engine.browse(laptop.epoch)).toMatchObject({ libraryChanged: true });
    expect(await laptop.engine.status()).toMatchObject({ epoch: next, included: false });
    expect(await laptop.titles()).toEqual([]);
  });

  it('P10 is listed from the start when it follows one that was removed elsewhere', async () => {
    const { phone, laptop } = await listed();
    await laptop.engine.browse(laptop.epoch);
    expect(await laptop.titles()).toEqual(['Hostel rules']);
    const { vault } = await phone.engine.removeCloudLibrary();
    phone.epoch = vault.epoch;
    phone.save('Mess menu');
    await phone.sync();
    // The app asks for the new epoch then.
    expect(await laptop.engine.browse(laptop.epoch)).toMatchObject({
      needsResync: true,
      failed: 0,
    });
    expect(await laptop.titles()).toEqual([]);
    expect(await laptop.engine.browse(vault.epoch)).toMatchObject({ failed: 0 });
    expect(await laptop.titles()).toEqual(['Hostel rules', 'Mess menu']);
    expect((await laptop.engine.status()).included).toBe(false);
  });
});

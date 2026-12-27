/// <reference types="node" />
// P02, P07, P10, P12 and E1 in the app. AnyRecall is often open more than once in a browser, as an
// INSIIT link opens a tab of its own. What the student chooses in one tab holds in all of them,
// also while the server cannot be reached, and nothing of one account or library is shown or used
// for the next one.
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IndexedDbSyncStateStore } from '../client/idb';
import { atEveryMoment, freshEmail, openBrowser, type App, type Browser } from './browser-helpers';
import { cleanups } from './device-helpers';
import { clock, devSigner } from './helpers';

// Many tests here repeat a sync once for each of its moments, which a slow machine needs time for.
vi.setConfig({ testTimeout: 30_000 });

const NO_NETWORK = () => Promise.reject(new TypeError('Failed to fetch'));
const BAD_GATEWAY = () => new Response('<h1>502 Bad Gateway</h1>', { status: 502 });
const NOTHING_SHOWN = {
  ...{ email: undefined, included: false, syncedCount: 0, cloudOnly: [], conflicts: [] },
  ...{ refused: [], offlineIds: [], opened: undefined, error: undefined },
};

/** Two tabs of one student, whose library is included. */
async function twoTabs() {
  const browser = await openBrowser();
  const email = freshEmail();
  const one = await browser.openTab(email);
  await one.include();
  return { browser, email, one, two: await browser.openTab() };
}
/** An item that only the student's other device has, listed in this browser. */
async function cloudItem(browser: Browser, app: App, title: string) {
  const other = await browser.otherDevice(app.getView().email!);
  other.save(title);
  await other.engine.runOnce();
  await app.syncNow();
  return app.getView().cloudOnly.find((item) => item.title === title)!.globalId;
}
const NOTHING_KEPT = { items: [], mapped: 0, offline: [], searchable: 0, code: undefined };
/** As if a WhatsApp link had opened the account: it is then listed right after the sign-in. */
function fromWhatsApp(browser: Browser) {
  type Sessions = { sessions: Map<string, { ownerKey: string }> };
  const ownerKey = `wa:${freshEmail()}`;
  for (const session of (browser.server.store as unknown as Sessions).sessions.values())
    session.ownerKey = ownerKey;
}
/** Later than a session lasts. */
function nextDay() {
  const { now } = clock;
  cleanups.push(() => void (clock.now = now));
  clock.now += 24 * 3600;
}

describe('what the student chose in another tab', () => {
  it('P10 pauses and resumes the sync of every tab', async () => {
    const { browser, email, one, two } = await twoTabs();
    await one.setPaused(true);
    browser.save('Lab 1');
    browser.net.log.length = 0;
    await browser.later();
    expect(browser.net.log).toEqual([]);
    expect(two.getView().paused).toBe(true);
    await two.setPaused(false);
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
    two.dispose();
    browser.save('Lab 2');
    await browser.later();
    expect(one.getView()).toMatchObject({ paused: false, syncedCount: 2 });
  });

  it('P02 syncs a library that was included in a tab which is closed by now', async () => {
    const browser = await openBrowser();
    const email = freshEmail();
    const [one, two] = [await browser.openTab(email), await browser.openTab()];
    await one.include();
    one.dispose();
    browser.save('Lab 1');
    await browser.later();
    expect(two.getView()).toMatchObject({ included: true, syncedCount: 1 });
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it('P02 syncs a library that WhatsApp opened as soon as it is included', async () => {
    const browser = await openBrowser();
    const app = await browser.openTab(freshEmail());
    fromWhatsApp(browser);
    await app.activate();
    await browser.later();
    browser.save('Lab 1');
    expect(await app.include()).toBe(true);
    expect(app.getView()).toMatchObject({ included: true, syncedCount: 1 });
  });

  it('P02 says that the library is included only when it is', async () => {
    const browser = await openBrowser();
    const [email, next] = [freshEmail(), freshEmail()];
    const app = await browser.openTab(next);
    await app.include();
    await app.signOut();
    await browser.signIn(app, email);
    // Another tab signs in with the account that has its library included.
    await browser.api().signIn(devSigner(next));
    expect(await app.include()).toBe(false);
    expect(app.getView()).toMatchObject({ email: next, included: true });
  });

  it('P02 includes the library that follows one removed just before in another tab', async () => {
    const browser = await openBrowser();
    const email = freshEmail();
    const [one, two] = [await browser.openTab(email), await browser.openTab()];
    browser.save('Lab 1');
    await one.include();
    await one.removeCloudLibrary();
    expect(await two.include()).toBe(true);
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it('P02 keeps the library that replaces a removed one during its very first sync', async () => {
    const browser = await openBrowser();
    const email = freshEmail();
    const [one, two] = [await browser.openTab(email), await browser.openTab()];
    browser.save('Lab 1');
    browser.net.after = async (line) => {
      if (line !== 'GET /changes') return;
      browser.net.after = undefined;
      await two.removeCloudLibrary();
      await two.include();
    };
    await one.include();
    for (let i = 0; i < 2; i++) await browser.later();
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ included: true, needsResync: false, syncedCount: 1 });
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it('P10 includes the library that follows a removed one, also after a pause', async () => {
    const { browser, email, one, two } = await twoTabs();
    browser.save('Lab 1');
    await one.setPaused(true);
    await one.removeCloudLibrary();
    await browser.later();
    expect(two.getView()).toMatchObject({ included: false, needsResync: false });
    await two.include();
    await browser.later();
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ included: true, paused: false, syncedCount: 1 });
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it.each([
    ['syncs', async () => undefined],
    ['is paused', (app: App) => app.setPaused(true)],
    ['has not included the library', (app: App) => app.removeCloudLibrary()],
  ])('P12 signs out a tab that %s, also without the server', async (_, prepare) => {
    for (const reachable of [true, false]) {
      const { browser, one, two } = await twoTabs();
      await cloudItem(browser, one, 'Medical report');
      await prepare(one);
      await browser.later();
      if (!reachable) browser.net.before = NO_NETWORK;
      await one.signOut();
      expect(one.getView().signOutPending).toBe(!reachable);
      browser.net.log.length = 0;
      const { error } = one.getView();
      await browser.later();
      expect(two.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
      await browser.later();
      expect(browser.net.log).toEqual([]);
      // As long as nobody ended it, this tab says so.
      expect(one.getView()).toMatchObject({ status: 'local-only', signOutPending: !reachable });
      if (!reachable) expect(error).toMatch(/may still be signed in/);
      expect(one.getView().error).toBe(error);

      // Whoever sets it up again there does not get the account back, but a sign-in.
      browser.net.before = undefined;
      await two.activate();
      expect(two.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-out' });
      expect(await browser.api().restoreSession()).toBeUndefined();
    }
  });

  it('P01 asks the server nothing more once Local only is chosen', async () => {
    const { browser, one, two } = await twoTabs();
    for (const app of [one, two]) app.dispose();
    browser.net.before = NO_NETWORK;
    const [three, four] = [browser.tab().app, browser.tab().app];
    for (const app of [three, four]) await app.start();
    expect(four.getView().status).toBe('offline');
    await three.useLocalOnly();
    browser.net.before = undefined;
    browser.net.log.length = 0;
    for (let i = 0; i < 2; i++) await browser.later();
    expect(four.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
    expect(browser.net.log).toEqual([]);
  });

  it('P10 waits for the student when the library was removed while signed out', async () => {
    const { browser, email, one, two } = await twoTabs();
    two.dispose();
    browser.save('Lab 1');
    await one.syncNow();
    await one.signOut();
    await (await browser.otherDevice(email)).engine.removeCloudLibrary();
    await browser.signIn(one, email);
    await browser.later();
    expect(one.getView()).toMatchObject({ needsResync: true, error: undefined });
    expect(await browser.cloud(email)).toEqual([]);
    await one.startAgain();
    expect(one.getView()).toMatchObject({ included: false, needsResync: false });
    await one.include();
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it.each([
    ['another library', async () => undefined],
    ['an encrypted one', (app: App) => app.prepareEncryption()],
  ])('P10 starts again once, and leaves %s set up after that', async (_, prepare) => {
    const { browser, email, one, two } = await twoTabs();
    browser.save('Lab 1');
    await one.syncNow();
    await (await browser.otherDevice(email)).engine.removeCloudLibrary();
    for (let i = 0; i < 2; i++) await browser.later();
    for (const app of [one, two]) expect(app.getView().needsResync).toBe(true);
    await one.startAgain();
    const code = await prepare(one);
    expect(await (code ? one.includeEncrypted(code) : one.include())).toBe(true);
    // This tab has not had its turn, so it still offers that.
    await two.startAgain();
    await browser.later();
    for (const app of [one, two]) {
      expect(app.getView()).toMatchObject({ included: true, needsResync: false, syncedCount: 1 });
      expect(await app.recoveryCode()).toBe(code);
    }
    expect(await browser.cloud(email)).toHaveLength(1);
  });

  it('P10 removes only the library that is on the screen', async () => {
    const { browser, email, one, two } = await twoTabs();
    browser.save('Lab 1');
    await one.removeCloudLibrary();
    await one.include();
    await expect(two.removeCloudLibrary()).rejects.toThrow('already removed');
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
    expect(two.getView()).toMatchObject({ included: true, syncedCount: 1 });
    await two.removeCloudLibrary();
    expect(await browser.cloud(email)).toEqual([]);
  });

  it('P10 removes nothing of the account that signed in after a removal', async () => {
    const { browser, one, two } = await twoTabs();
    await two.removeCloudLibrary();
    const next = freshEmail();
    await two.signOut();
    await browser.signIn(two, next);
    browser.save('Lab 1');
    await two.include();
    await one.removeCloudLibrary();
    expect(one.getView()).toMatchObject({ email: next, included: true });
    expect(await browser.cloud(next)).toEqual(['Lab 1']);
  });

  it('P10 lists the library that follows a removed one before any is included', async () => {
    const browser = await openBrowser();
    const email = freshEmail();
    const app = await browser.openTab(email);
    const other = await browser.otherDevice(email);
    fromWhatsApp(browser);
    await app.activate();
    const listed = () => app.getView().cloudOnly.map((item) => item.title);
    other.save('Mess menu');
    await other.engine.runOnce();
    await browser.later();
    expect(listed()).toEqual(['Mess menu']);

    const { vault } = await other.engine.removeCloudLibrary();
    await browser.later();
    expect(listed()).toEqual([]);
    expect(app.getView().error).toBeUndefined();
    await other.engine.include(vault.epoch);
    other.save('Hostel rules');
    await other.engine.runOnce();
    await browser.later();
    expect(listed()).toEqual(['Hostel rules', 'Mess menu']);
    expect(app.getView()).toMatchObject({ included: false, needsResync: false, error: undefined });
  });

  it.each([
    ['signs out', (app: App) => app.signOut()],
    ['chooses Local only', (app: App) => app.useLocalOnly()],
    ['waits until the session has ended', async () => nextDay()],
  ])('P10 follows the next sign-in after the student %s', async (_, leave) => {
    const { browser, email, one, two } = await twoTabs();
    await leave(two);
    await browser.later();
    for (const app of [one, two]) expect(app.getView().status).not.toBe('signed-in');
    await browser.signIn(two, email);
    browser.save('Lab 1');
    for (let i = 0; i < 2; i++) await browser.later();
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
    expect(one.getView()).toMatchObject({ status: 'signed-in', email, syncedCount: 1 });
  });

  it('P01 asks nothing more when Local only is chosen while it would follow a sign-in', async () => {
    const moments = await atEveryMoment(
      async () => {
        const browser = await openBrowser();
        const [one, two] = [browser.tab().app, browser.tab().app];
        for (const app of [one, two]) await app.activate();
        await two.signInDev(freshEmail());
        two.dispose();
        return { browser, one, asked: 0 };
      },
      ({ browser }) => browser.later(),
      async (now) => {
        await now.one.useLocalOnly();
        now.asked = now.browser.net.log.length;
      },
      {
        atOnce({ browser, one, asked }) {
          expect(browser.net.log.slice(asked)).toEqual([]);
          expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
        },
      },
    );
    expect(moments).toBeGreaterThan(4);
  });

  it('P10 counts a sign-in that comes while a tab looks what the others did', async () => {
    const moments = await atEveryMoment(
      async () => {
        const browser = await openBrowser();
        const { app } = browser.tab();
        await app.start();
        return { browser, app, email: freshEmail() };
      },
      ({ browser }) => browser.later(),
      ({ app, email }) => app.activate().then(() => app.signInDev(email)),
      {
        atOnce: ({ app, email }) =>
          expect(app.getView()).toMatchObject({ status: 'signed-in', email }),
      },
    );
    expect(moments).toBeGreaterThan(0);
  });

  it('P10 follows a sign-in that came just before an older answer', async () => {
    const browser = await openBrowser();
    const [one, two] = [browser.tab().app, browser.tab().app];
    await two.activate();
    const email = freshEmail();
    browser.net.after = async (line) => {
      if (line !== 'GET /session') return;
      browser.net.after = undefined;
      await two.signInDev(email);
    };
    await one.start();
    expect(one.getView().status).toBe('signed-out');
    for (let i = 0; i < 2; i++) await browser.later();
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ status: 'signed-in', email });
  });

  it('P01 asks the server nothing while nobody is signed in', async () => {
    const browser = await openBrowser();
    for (const { app } of [browser.tab(), browser.tab()]) await app.activate();
    browser.net.log.length = 0;
    for (let i = 0; i < 2; i++) await browser.later();
    expect(browser.net.log).toEqual([]);
  });

  it('P12 does not undo a sign-in that came after it', async () => {
    const browser = await openBrowser();
    const [one, two] = [browser.tab().app, browser.tab().app];
    for (const app of [one, two]) await app.activate();
    await one.useLocalOnly();
    const email = freshEmail();
    await two.signInDev(email);
    await browser.later();
    expect(two.getView()).toMatchObject({ status: 'signed-in', email });
    expect((await browser.openTab()).getView()).toMatchObject({ status: 'signed-in', email });
  });

  it('P10 shows the account that signed in there, and nothing of the one before', async () => {
    const { browser, one, two } = await twoTabs();
    two.open(await cloudItem(browser, two, 'Medical report'));
    await two.setPaused(true);
    const next = freshEmail();
    await one.signOut();
    await browser.signIn(one, next);
    await browser.later();
    expect(two.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-in', email: next });
  });

  /** The first tab still shows an account that signed out in the second one, for another. */
  async function nextAccount() {
    const { browser, one, two } = await twoTabs();
    const next = freshEmail();
    await two.signOut();
    await browser.signIn(two, next);
    await two.include();
    return { browser, one, two, next };
  }

  const goesOn = ({ one, two, next }: Awaited<ReturnType<typeof nextAccount>>) => {
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ status: 'signed-in', email: next, included: true });
  };

  it('P10 leaves that account signed in when a tab still shows the one before', async () => {
    const { browser, one, two, next } = await nextAccount();
    await one.signOut();
    expect(one.getView()).toMatchObject({
      ...{ ...NOTHING_SHOWN, status: 'local-only', signOutPending: false },
    });
    browser.save('Lab 1');
    for (let i = 0; i < 2; i++) await browser.later();
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ status: 'signed-in', email: next, syncedCount: 1 });
  });

  it('P10 leaves it signed in whenever the tabs have their turn during that sign-out', async () => {
    const moments = await atEveryMoment(
      nextAccount,
      ({ one }) => one.signOut(),
      ({ browser }) => browser.later(),
      { later: goesOn },
    );
    expect(moments).toBeGreaterThan(4);

    // They have more than one when the server is slow.
    const now = await nextAccount();
    let turn: Promise<unknown> | undefined;
    now.browser.net.moment = async () => {
      if (turn) return;
      turn = now.browser.later();
      await turn;
      turn = undefined;
    };
    await now.one.signOut();
    now.browser.net.moment = undefined;
    for (let i = 0; i < 2; i++) await now.browser.later();
    goesOn(now);
  });

  it('P12 shows neither account when Local only is chosen while a tab changes over', async () => {
    const moments = await atEveryMoment(
      nextAccount,
      ({ browser }) => browser.later(),
      ({ one }) => one.useLocalOnly(),
      {
        atOnce: ({ one }) =>
          expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' }),
        later: ({ two }) =>
          expect(two.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' }),
      },
    );
    expect(moments).toBeGreaterThan(4);
  });
});

describe('P12 leaving while a tab opens the account', () => {
  /** A tab in which nothing was started yet, next to one of the student who has kept an item. */
  async function opening() {
    const { browser, one, two } = await twoTabs();
    two.dispose();
    await one.keepOffline(await cloudItem(browser, one, 'Medical report'));
    return { browser, one, app: browser.tab().app };
  }

  const onlyConfig = (line: string) => (line === 'GET /config' ? undefined : NO_NETWORK());

  describe.each(['at its start', 'at a later turn'])('%s', (when) => {
    it.each([
      ['opens it', () => undefined],
      ['cannot reach the server', ({ net }: Browser) => (net.before = NO_NETWORK)],
      ['gets no answer about the session', ({ net }: Browser) => (net.before = onlyConfig)],
      [
        'cannot finish an earlier sign-out',
        ({ net, preferences }: Browser) => {
          preferences.set('pilot-sign-out-pending', true);
          net.before = onlyConfig;
        },
      ],
    ])('shows nothing of it when Local only is chosen while the tab %s', async (_, prepare) => {
      const moments = await atEveryMoment(
        async () => {
          const { browser, one, app } = await opening();
          one.dispose();
          if (when === 'at a later turn') {
            browser.net.before = NO_NETWORK;
            await app.start();
            browser.net.before = undefined;
          }
          prepare(browser);
          return { browser, app, asked: 0 };
        },
        ({ browser, app }) => (when === 'at its start' ? app.start() : browser.later()),
        // A tab that has not begun to ask shows Local only anyway.
        (now) =>
          now.app.getView().status === 'local-only'
            ? undefined
            : now.app.useLocalOnly().then(() => (now.asked = now.browser.net.log.length)),
        {
          atOnce({ browser, app, asked }) {
            const { error, signOutPending } = app.getView();
            expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only', error });
            if (!signOutPending) expect(error).toBeUndefined();
            expect(browser.net.log.slice(asked)).toEqual([]);
          },
        },
      );
      expect(moments).toBeGreaterThan(2);
    });
  });

  it('shows the account that signs in there while the one before is being opened', async () => {
    const next = freshEmail();
    const moments = await atEveryMoment(
      opening,
      ({ app }) => app.start(),
      ({ app }) =>
        app.getView().status === 'local-only'
          ? undefined
          : app.signOut().then(() => app.signInDev(next)),
      {
        atOnce: ({ app }) =>
          expect(app.getView()).toMatchObject({
            ...{ ...NOTHING_SHOWN, status: 'signed-in', email: next },
          }),
      },
    );
    expect(moments).toBeGreaterThan(4);
  });

  it('shows and leaves nothing of it when the student signs out in another tab', async () => {
    const moments = await atEveryMoment(
      opening,
      ({ app }) => app.start(),
      ({ one }) => one.signOut(),
      {
        atOnce: ({ app }) => expect(app.getView().status).not.toBe('loading'),
        async later({ browser, one, app }) {
          for (const tab of [one, app])
            expect({ email: undefined, opened: undefined, error: undefined, ...tab.getView() })
              // A tab that never asked for the account has nothing of it at all.
              .toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
          expect(await browser.api().restoreSession()).toBeUndefined();
          // Somebody sets it up later, without a connection.
          browser.net.before = NO_NETWORK;
          const next = browser.tab().app;
          await next.activate();
          expect(next.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'unavailable' });
        },
      },
    );
    expect(moments).toBeGreaterThan(8);
  });
});

describe('P12 signing out', () => {
  it('ends a session that began in another tab since', async () => {
    const { browser, email, one, two } = await twoTabs();
    await two.signOut();
    await browser.signIn(two, email);
    await one.signOut();
    expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, signOutPending: false });
    expect(await browser.api().restoreSession()).toBeUndefined();
  });

  it('removes the copies although the tab is closed before the server answers', async () => {
    const { browser, email, one, two } = await twoTabs();
    two.dispose();
    await one.keepOffline(await cloudItem(browser, one, 'Medical report'));
    browser.net.before = () => {
      one.dispose();
      return new Promise<void>(() => undefined);
    };
    void one.signOut(true);
    await expect.poll(() => browser.kept(email)).toEqual(NOTHING_KEPT);
  });

  it('ends the session whenever the tabs have their turn during it', async () => {
    const moments = await atEveryMoment(
      twoTabs,
      ({ one }) => one.signOut(),
      ({ browser }) => browser.later(),
      {
        async later({ browser, one, two }) {
          for (const app of [one, two])
            expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
          expect(await browser.api().restoreSession()).toBeUndefined();
        },
      },
    );
    expect(moments).toBeGreaterThan(4);
  });

  it('is finished when the session had ended before', async () => {
    const { one } = await twoTabs();
    nextDay();
    await one.signOut();
    expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, signOutPending: false });
  });

  it('is known to be unfinished, and later finished, when Auto-sync is set up again', async () => {
    const { browser, one, two } = await twoTabs();
    browser.net.before = NO_NETWORK;
    await one.signOut();
    for (const app of [one, two]) {
      await app.activate();
      expect(app.getView()).toMatchObject({ status: 'unavailable', signOutPending: true });
    }
    browser.net.before = undefined;
    for (const app of [two, one]) {
      await app.activate();
      expect(app.getView()).toMatchObject({ status: 'signed-out', signOutPending: false });
    }
  });

  it('sends nothing more of a library that is on its way', async () => {
    const { browser, one } = await twoTabs();
    for (const title of ['Lab 1', 'Lab 2']) browser.save(title);
    let signedOut: Promise<void> | undefined;
    browser.net.before = (line) => {
      if (line.endsWith('/upload')) signedOut ??= one.signOut();
    };
    await one.syncNow();
    await signedOut;
    expect(browser.net.log.slice(-2)).toEqual([
      expect.stringMatching(/^POST .*\/upload$/),
      'DELETE /session',
    ]);
  });

  it.each([
    ['opened', (app: App) => app.start()],
    ['signed in to', (app: App) => app.signInDev(freshEmail())],
  ])('is no error while the account is still being %s', async (_, open) => {
    const { browser, one, two } = await twoTabs();
    for (const app of [one, two]) app.dispose();
    const { app } = browser.tab();
    const { update } = IndexedDbSyncStateStore.prototype;
    cleanups.push(() => void (IndexedDbSyncStateStore.prototype.update = update));
    IndexedDbSyncStateStore.prototype.update = async function (change) {
      await app.signOut();
      return update.call(this, change);
    };
    await open(app);
    expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
  });

  it('is not hidden by the answer to a removal from before', async () => {
    const { browser, one } = await twoTabs();
    browser.net.after = async (line) => {
      if (line !== 'DELETE /vault') return;
      browser.net.before = NO_NETWORK;
      await one.signOut();
    };
    await one.removeCloudLibrary().catch(() => undefined);
    expect(one.getView()).toMatchObject({
      ...{ ...NOTHING_SHOWN, status: 'local-only', signOutPending: true },
      error: expect.stringMatching(/may still be signed in/),
    });
  });

  it('stays signed out when another tab signs in just then', async () => {
    const { browser, one } = await twoTabs();
    await browser.api().signIn(devSigner(freshEmail()));
    browser.net.before = async (line) => {
      if (line !== 'GET /session') return;
      browser.net.before = undefined;
      await one.signOut();
    };
    await one.syncNow();
    expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
  });

  it.each(['this tab syncs', 'another tab syncs'])(
    'removes the copies of this account at any moment while %s',
    async (who) => {
      let moments = 0;
      for (const when of ['before', 'after'] as const)
        for (let request = 1; ; request++) {
          const { browser, email, one, two } = await twoTabs();
          await one.keepOffline(await cloudItem(browser, one, 'Medical report'));
          // Its search data comes in this sync.
          const other = await browser.otherDevice(email);
          other.save('Hostel rules');
          await other.engine.runOnce();
          for (const title of ['Lab 1', 'Lab 2']) browser.save(title);
          let left = request;
          browser.net[when] = async () => {
            if (--left) return;
            browser.net[when] = undefined;
            await one.signOut(true);
          };
          await (who === 'this tab syncs' ? one : two).syncNow();
          if (left > 0) break;
          moments++;
          await browser.later();
          expect(await browser.kept(email)).toEqual(NOTHING_KEPT);
          for (const app of [one, two])
            expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
        }
      // The changes and the search data, and begin, send and complete for each of the two files.
      expect(moments).toBe(16);
    },
  );

  it('leaves the copies of the account that signed in meanwhile in another tab', async () => {
    const browser = await openBrowser();
    const [mine, next] = [freshEmail(), freshEmail()];
    const first = await browser.openTab(next);
    await first.include();
    await first.keepOffline(await cloudItem(browser, first, 'Hostel rules'));
    await first.signOut();
    const app = await browser.openTab(mine);
    await app.include();
    await cloudItem(browser, app, 'Medical report');
    await browser.api().signIn(devSigner(next));
    await Promise.all([app.syncNow(), app.signOut(true)]);
    expect(await browser.kept(mine)).toEqual(NOTHING_KEPT);
    expect(await browser.kept(next)).toMatchObject({ items: ['Hostel rules'], mapped: 0 });
    expect((await browser.kept(next)).offline).toHaveLength(1);
  });

  it.each([
    ['signs out and removes them', (app: App) => app.signOut(true)],
    ['removes the cloud library', (app: App) => app.removeCloudLibrary()],
  ])('keeps no offline copy that arrives after another tab %s', async (_, choose) => {
    const { browser, email, one, two } = await twoTabs();
    const report = await cloudItem(browser, one, 'Medical report');
    browser.net.after = async (line) => {
      if (!line.endsWith('/original')) return;
      browser.net.after = undefined;
      await choose(two);
    };
    await expect(one.keepOffline(report)).rejects.toThrow('not in the cloud library');
    expect(await browser.kept(email)).toEqual(NOTHING_KEPT);
  });
});

describe('P12 an account whose session ended', () => {
  /** A tab that was opened without the network, and shows what was kept. */
  async function openedOffline() {
    const { browser, one, two } = await twoTabs();
    await one.keepOffline(await cloudItem(browser, one, 'Medical report'));
    for (const app of [one, two]) app.dispose();
    browser.net.before = NO_NETWORK;
    const { app } = browser.tab();
    await app.start();
    expect(app.getView()).toMatchObject({ status: 'offline', offlineIds: [expect.any(String)] });
    app.open(app.getView().offlineIds[0]);
    return { browser, app };
  }

  it('is not shown any more once the server says so', async () => {
    const { browser, app } = await openedOffline();
    nextDay();
    browser.net.before = undefined;
    await app.activate();
    expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-out' });
  });

  it('is not shown any more after Local only is chosen', async () => {
    const { app } = await openedOffline();
    await app.useLocalOnly();
    expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
  });

  it('leaves no message about its last sync behind', async () => {
    const { browser, one } = await twoTabs();
    browser.net.before = NO_NETWORK;
    await one.syncNow();
    expect(one.getView().error).toMatch(/Retrying/);
    browser.net.before = undefined;
    nextDay();
    await one.syncNow();
    expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-out' });
  });

  it('is asked to sign in when the student starts again after a removal elsewhere', async () => {
    const { browser, email, one } = await twoTabs();
    await (await browser.otherDevice(email)).engine.removeCloudLibrary();
    await one.syncNow();
    expect(one.getView()).toMatchObject({ needsResync: true, error: undefined });
    nextDay();
    await one.startAgain();
    expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-out' });
  });
});

it('P10 shows who is signed in now when the student starts again', async () => {
  const { browser, email, one } = await twoTabs();
  await (await browser.otherDevice(email)).engine.removeCloudLibrary();
  await one.syncNow();
  expect(one.getView().needsResync).toBe(true);
  const next = freshEmail();
  await browser.api().signIn(devSigner(next));
  await one.startAgain();
  expect(one.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'signed-in', email: next });
});

it.each([
  ['a pause', (one: App) => one.setPaused(true)],
  ['removing the cloud library', (one: App) => one.removeCloudLibrary()],
  [
    'a pause in another tab',
    async (one: App, two: App) => {
      await two.setPaused(true);
      await one.removeDownload('another item'); // Shows what is so now, before its turn.
    },
  ],
])('P10 does not say that it retries after %s', async (_, choose) => {
  const { browser, one, two } = await twoTabs();
  browser.save('Lab 1');
  browser.net.before = (line) => (line.endsWith('/upload') ? NO_NETWORK() : undefined);
  await one.syncNow();
  expect(one.getView().error).toMatch(/Retrying/);
  await choose(one, two);
  await browser.later();
  expect(one.getView().error).toBeUndefined();
});

it('P10 does not say that it retries in the tab that another one is always ahead of', async () => {
  const { browser, one, two } = await twoTabs();
  browser.net.before = NO_NETWORK;
  for (const app of [one, two]) {
    await app.syncNow();
    expect(app.getView().error).toMatch(/Retrying/);
  }
  browser.net.before = undefined;
  await Promise.all([one, two].map((app) => app.syncNow()));
  for (const app of [one, two]) expect(app.getView().error).toBeUndefined();
});

it('P11 says that the cloud library is full, also while another tab syncs', async () => {
  const { browser, one, two } = await twoTabs();
  browser.save('Lab 1');
  const error = { code: 'QUOTA_EXCEEDED', message: 'Full.', retryable: false };
  browser.net.before = (line) =>
    line.endsWith('/upload') ? Response.json({ error }, { status: 413 }) : undefined;
  for (const app of [one, two]) await app.syncNow();
  const said = one.getView().error;
  expect(said).toMatch(/full/);
  await Promise.all([two, one].map((app) => app.syncNow()));
  for (const app of [one, two]) expect(app.getView().error).toBe(said);
});

describe('E1 encryption belongs to one library of one account', () => {
  it('stays on in a tab that turned it on, when another one signs out and in meanwhile', async () => {
    const { browser, email, one, two } = await twoTabs();
    const code = await one.prepareEncryption();
    await one.turnOnEncryption(code);
    await two.signOut(true);
    await two.signInDev(email);
    for (let turn = 0; turn < 2; turn++) {
      await browser.later();
      for (const { getView } of [one, two])
        expect(getView()).toMatchObject({
          ...{ status: 'signed-in', included: false },
          encryption: { on: true, unlocked: false },
        });
    }
    // The key was removed with the copies, so both tabs need the code again.
    browser.save('Lab 1');
    await one.include();
    expect(one.getView()).toMatchObject({ included: true, encryption: { unlocked: false } });
    expect(await browser.cloud(email)).toEqual([]);
    await two.unlock(code);
    await browser.later();
    for (const { getView } of [one, two])
      expect(getView()).toMatchObject({ syncedCount: 1, encryption: { unlocked: true } });
    expect(await browser.cloud(email)).toEqual([undefined]); // Sealed, so it has no title there.
  });

  it('is off, and shown as off, for the library after a removed one', async () => {
    const { browser, email, one, two } = await twoTabs();
    await one.turnOnEncryption(await one.prepareEncryption());
    // As after a reload: these sessions say that the library is encrypted.
    for (const app of [one, two]) await app.activate();
    await one.removeCloudLibrary();
    await browser.later();
    for (const app of [one, two]) {
      expect(app.getView()).toMatchObject({ included: false, encryption: { on: false } });
      browser.save('Lab 1');
      await app.include();
      expect(app.getView().encryption.on).toBe(await browser.encrypted(email));
      await app.removeCloudLibrary();
    }
  });

  it('is not left out on a screen that still says it is on', async () => {
    const browser = await openBrowser();
    const email = freshEmail();
    await (await browser.otherDevice(email)).engine.turnOnEncryption();
    const [one, two] = [await browser.openTab(email), await browser.openTab()];
    await two.include();
    await two.removeCloudLibrary();
    browser.save('Lab 1');
    // "Nothing uploads from this device until then."
    expect(one.getView()).toMatchObject({ included: false, encryption: { on: true } });
    expect(await one.include()).toBe(false);
    expect(one.getView()).toMatchObject({
      ...{ included: false, encryption: { on: false } },
      error: expect.stringMatching(/not end-to-end encrypted any more\. Choose again/),
    });
    await browser.later();
    expect(await browser.cloud(email)).toEqual([]);
    expect(await one.include()).toBe(true);
    expect(one.getView().error).toBeUndefined();
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it.each([
    ['an encrypted library is included', false],
    ['encryption is turned on for it', true],
  ])('is not left out when the library is removed while %s', async (_, turnOn) => {
    let code = '';
    const moments = await atEveryMoment(
      async () => {
        const browser = await openBrowser();
        const email = freshEmail();
        if (!turnOn) await (await browser.otherDevice(email)).engine.turnOnEncryption();
        const [one, two] = [await browser.openTab(email), await browser.openTab()];
        browser.save('Lab 1');
        if (turnOn) code = await one.prepareEncryption();
        return { browser, email, one, two, included: true };
      },
      async (now) => {
        const { one } = now;
        now.included = await (turnOn ? one.includeEncrypted(code) : one.include()).catch(
          () => false,
        );
      },
      ({ two }) => two.removeCloudLibrary(),
      {
        atOnce: ({ included }) => expect(included).toBe(false),
        // Sealed items would have no title on the server.
        later: async ({ browser, email }) => expect(await browser.cloud(email)).toEqual([]),
      },
    );
    expect(moments).toBeGreaterThan(turnOn ? 4 : 1);
  });

  it('keeps its key when an older request to turn it on is refused late', async () => {
    const { browser, one, two } = await twoTabs();
    const written = await one.prepareEncryption();
    let code = '';
    browser.net.before = async (line) => {
      if (!line.endsWith('/e2ee')) return;
      browser.net.before = undefined;
      await two.removeCloudLibrary();
      code = await two.prepareEncryption();
      await two.includeEncrypted(code);
    };
    await expect(one.turnOnEncryption(written)).rejects.toThrow();
    expect(await two.recoveryCode()).toBe(code);
  });

  it('is never turned on with a code that another account or library had', async () => {
    const { browser, email, one, two } = await twoTabs();
    const written = await one.prepareEncryption();
    await two.removeCloudLibrary();
    await two.include();
    await expect(one.turnOnEncryption(written)).rejects.toThrow(/can no longer be used/);
    expect(await one.isPrepared(written)).toBe(false);
    expect(await browser.encrypted(email)).toBe(false);

    const next = freshEmail();
    const mine = await one.prepareEncryption();
    await two.signOut();
    await browser.signIn(two, next);
    await two.include();
    await browser.later();
    expect(one.getView().email).toBe(next);
    await expect(one.turnOnEncryption(mine)).rejects.toThrow(/can no longer be used/);
    for (const account of [email, next]) expect(await browser.encrypted(account)).toBe(false);
  });

  it('is never turned on with it while including, either', async () => {
    const browser = await openBrowser();
    const [email, next] = [freshEmail(), freshEmail()];
    const [one, two] = [await browser.openTab(email), await browser.openTab()];
    const written = await one.prepareEncryption();
    await two.signOut();
    await browser.signIn(two, next);
    await browser.later();
    expect(one.getView().email).toBe(next);
    await expect(one.includeEncrypted(written)).rejects.toThrow(/can no longer be used/);
    expect(one.getView().included).toBe(false);
    for (const account of [email, next]) expect(await browser.encrypted(account)).toBe(false);
  });

  it('does not pass to the library that follows one removed just then', async () => {
    const { browser, one, two } = await twoTabs();
    const written = await one.prepareEncryption();
    browser.net.after = async (line) => {
      if (!line.endsWith('/e2ee')) return;
      browser.net.after = undefined;
      await two.removeCloudLibrary();
    };
    await one.turnOnEncryption(written);
    await browser.later();
    for (const app of [one, two])
      expect(app.getView()).toMatchObject({ included: false, encryption: { on: false } });
  });

  it('is turned on with the code the student wrote down although an answer was lost', async () => {
    const { browser, email, one } = await twoTabs();
    const written = await one.prepareEncryption();
    browser.net.before = NO_NETWORK;
    await expect(one.turnOnEncryption(written)).rejects.toThrow();
    expect(await one.isPrepared(written)).toBe(true);
    browser.net.before = undefined;
    await one.turnOnEncryption(written);
    expect(await browser.encrypted(email)).toBe(true);
    expect(await one.recoveryCode()).toBe(written);
  });

  it.each([
    ['a library', false],
    ['the library after a removed one', true],
  ])('is offered again, with a new code, when %s was removed elsewhere', async (_, before) => {
    const browser = await openBrowser();
    const email = freshEmail();
    const app = await browser.openTab(email);
    if (before) {
      await app.include();
      await app.removeCloudLibrary();
    }
    const written = await app.prepareEncryption();
    const other = await browser.otherDevice(email);
    await other.engine.removeCloudLibrary();
    await expect(app.includeEncrypted(written)).rejects.toThrow(/removed on another device/);
    expect(app.getView().included).toBe(false);
    expect(await app.isPrepared(written)).toBe(false);
    browser.save('Lab 1');
    const code = await app.prepareEncryption();
    expect(await app.includeEncrypted(code)).toBe(true);
    expect(await app.recoveryCode()).toBe(code);
    expect(await browser.cloud(email)).toEqual([undefined]); // Sealed: no title.
  });

  it('is not said of a library that was removed elsewhere before the student signs in', async () => {
    const { browser, email, one, two } = await twoTabs();
    two.dispose();
    // Encrypted, but not included: that failed, or the student closed the tab.
    await one.removeCloudLibrary();
    const code = await one.prepareEncryption();
    await browser.api().restoreSession();
    browser.net.before = (line) => (line.startsWith('GET /changes') ? NO_NETWORK() : undefined);
    await one.includeEncrypted(code);
    browser.net.before = undefined;
    await one.removeCloudLibrary();
    expect(one.getView().encryption.on).toBe(false);
    expect(await browser.encrypted(email)).toBe(false);
  });
});

describe('without the server', () => {
  it.each([
    ['no network', 'offline', NO_NETWORK],
    ['a server that is starting', 'unavailable', BAD_GATEWAY],
  ])('P07 opens kept items and goes on by itself after %s', async (_, status, fault) => {
    const { browser, email, one, two } = await twoTabs();
    const report = await cloudItem(browser, one, 'Medical report');
    await one.keepOffline(report);
    for (const app of [one, two]) app.dispose();
    browser.save('Lab 1');
    browser.net.before = fault;
    const { app } = browser.tab();
    await app.start();
    expect(app.getView()).toMatchObject({ status, offlineIds: [report] });
    app.open(report);
    expect(await (await app.download(report)).blob.text()).toContain('Medical report');
    // Nothing changes on the screen as long as it does not answer.
    const before = app.getView();
    await browser.later();
    expect(app.getView()).toBe(before);

    browser.net.before = undefined;
    await browser.later();
    expect(app.getView()).toMatchObject({
      status: 'signed-in',
      email,
      opened: { globalId: report },
    });
    await browser.later();
    expect(await browser.cloud(email)).toEqual(['Lab 1', 'Medical report']);
  });

  it('asks again on schedule, not sooner, while only a part of the server answers', async () => {
    const { browser, one, two } = await twoTabs();
    for (const app of [one, two]) app.dispose();
    browser.net.before = (line) => (line === 'GET /config' ? undefined : BAD_GATEWAY());
    const { app } = browser.tab();
    await app.start();
    const shown = new Set<string>();
    app.subscribe(() => shown.add(app.getView().status));
    browser.net.log.length = 0;
    await browser.second();
    expect(browser.net.log).toEqual([]);
    await browser.later();
    expect(browser.net.log).toEqual(['GET /config', 'GET /session']);
    expect([...shown]).toEqual(['unavailable']);
  });

  it.each(['get', 'set'] as const)(
    'goes on by itself after the preferences could not be reached for a moment (%s)',
    async (use) => {
      const { browser, email, one, two } = await twoTabs();
      for (const app of [one, two]) app.dispose();
      const failOnce = () =>
        vi.spyOn(browser.preferences, use).mockImplementationOnce(() => {
          throw new Error('Connection to Indexed Database server lost.');
        });
      const { app } = browser.tab();
      failOnce();
      await app.start();
      expect(app.getView().status).not.toBe('signed-in');
      if (use === 'get') failOnce(); // At its next turn, too.
      for (let i = 0; i < 2; i++) await browser.later();
      expect(app.getView()).toMatchObject({ status: 'signed-in', email });
    },
  );

  it('waits for a slow answer instead of asking again', async () => {
    const { browser, email, one, two } = await twoTabs();
    for (const app of [one, two]) app.dispose();
    browser.net.before = NO_NETWORK;
    const { app } = browser.tab();
    await app.start();
    browser.net.log.length = 0;
    const answers: (() => void)[] = [];
    browser.net.before = (line) =>
      line === 'GET /session'
        ? new Promise<void>((resolve) => void answers.push(resolve))
        : undefined;
    void browser.later();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    // The student asks for it, too, and that is the answer to wait for.
    const asked = app.activate();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
    for (const answer of [...answers]) {
      void browser.later();
      await pause();
      expect(app.getView().status).toBe('loading');
      answer();
      await pause();
    }
    await asked;
    expect(app.getView()).toMatchObject({ status: 'signed-in', email });
    expect(browser.net.log.filter((line) => line === 'GET /session')).toHaveLength(2);
  });

  it('P01 ignores a slow answer once Local only is chosen in another tab', async () => {
    const { browser, one, two } = await twoTabs();
    for (const app of [one, two]) app.dispose();
    browser.net.before = NO_NETWORK;
    const { app } = browser.tab();
    await app.start();
    browser.net.before = undefined;
    browser.net.after = async (line) => {
      if (line !== 'GET /session') return;
      browser.net.after = undefined;
      await browser.tab().app.useLocalOnly();
      await browser.later();
    };
    await browser.later();
    expect(app.getView()).toMatchObject({ ...NOTHING_SHOWN, status: 'local-only' });
  });

  it.each([
    ['nothing answers', /./],
    ['only a part of the server answers', /\/session$/],
  ])('P12 ends the session it could not end before, when %s', async (_, unanswered) => {
    const { browser, one, two } = await twoTabs();
    two.dispose();
    browser.net.before = (line) => (unanswered.test(line) ? NO_NETWORK() : undefined);
    await one.signOut();
    // The student wants Auto-sync back, still without a network.
    await one.activate();
    expect(one.getView()).toMatchObject({ status: 'unavailable', signOutPending: true });
    browser.net.before = undefined;
    await browser.later();
    expect(one.getView()).toMatchObject({ status: 'signed-out', signOutPending: false });
    expect(await browser.api().restoreSession()).toBeUndefined();
  });
});

it('P02 sends what is saved within a second', async () => {
  const { browser, email, one, two } = await twoTabs();
  two.dispose();
  browser.save('Lab 1');
  await browser.second();
  expect(await browser.cloud(email)).toEqual(['Lab 1']);
  await one.signOut();
  browser.net.log.length = 0;
  browser.save('Lab 2');
  await browser.second();
  expect(browser.net.log).toEqual([]);
});

it('does nothing in a tab that was closed', async () => {
  const { browser, one, two } = await twoTabs();
  for (const app of [one, two]) app.dispose();
  let used = 0;
  browser.net.moment = () => void used++;
  browser.save('Lab 1');
  await browser.later();
  expect(used).toBe(0);
});

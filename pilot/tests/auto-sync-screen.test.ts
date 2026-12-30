// @vitest-environment jsdom
/// <reference types="node" />
// P07, P10, P12 and E1 on the Settings screen, when another tab, another device or the server
// changes what it stands for. pilot/e2e has the ways through it with nothing in between.
import 'fake-indexeddb/auto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnyRecallServices } from '../../src/app/services';
import { IndexedDbSyncStateStore } from '../client/idb';
import { AutoSyncSection } from '../ui/AutoSyncSection';
import { freshEmail, openBrowser } from './browser-helpers';
import { cleanups } from './device-helpers';
import { clock } from './helpers';

afterEach(cleanup);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const findButton = (name: string | RegExp) => screen.findByRole('button', { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const text = () => document.body.textContent ?? '';
const shownCode = () => document.querySelector('.recovery-code')?.textContent;
const NO_NETWORK = () => Promise.reject(new TypeError('Failed to fetch'));

/** Settings in one tab, and a second tab that the student uses in between. */
async function settings({ included = true } = {}) {
  const browser = await openBrowser();
  const email = freshEmail();
  const { app, services } = browser.tab();
  await browser.signIn(app, email);
  if (included) await app.include();
  const two = await browser.openTab();
  render(createElement(AutoSyncSection, { services: services as AnyRecallServices }));
  return { browser, email, app, two, later: () => act(() => browser.later()) };
}
/** Types the last group of the code on the screen, as asked, and confirms with `name`. */
function confirmCode(name: string) {
  fireEvent.change(screen.getByRole('textbox', { name: /last group of the code/ }), {
    target: { value: shownCode()!.split('-').at(-1) },
  });
  press(name);
}

describe('E1 encryption', () => {
  it('is offered again for the library after a removed one', async () => {
    const { browser, email, app } = await settings();
    await act(async () => {
      await app.turnOnEncryption(await app.prepareEncryption());
      await app.activate(); // As after a reload: the session says that it is encrypted.
    });
    press('Remove cloud library');
    press('Yes, remove cloud library');
    await findButton("Include this device's library");
    expect(text()).not.toMatch(/library is end-to-end encrypted/);
    expect(screen.getByRole('checkbox', { name: /Encrypt end to end/ })).toBeTruthy();
    browser.save('Lab 1');
    press("Include this device's library");
    await waitFor(() => expect(text()).toMatch(/1 item synced/));
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
    expect(text()).toMatch(/End-to-end encryptionOff\./);
  });

  it.each([
    ['another account signs in', true],
    ['another account signs in before including', false],
  ])('takes the recovery code off the screen when %s', async (_, included) => {
    const { browser, two, later } = await settings({ included });
    if (!included) fireEvent.click(screen.getByRole('checkbox', { name: /Encrypt end to end/ }));
    press(included ? 'Turn on end-to-end encryption' : "Include this device's library");
    await waitFor(() => expect(shownCode()).toBeTruthy());
    const next = freshEmail();
    await two.signOut();
    await browser.signIn(two, next);
    if (included) await two.include();
    await later();
    await waitFor(() => expect(text()).toContain(`Signed in as ${next}`));
    expect(shownCode()).toBeUndefined();
  });

  it('takes the recovery code off the screen when another library follows', async () => {
    const { two, later } = await settings();
    press('Turn on end-to-end encryption');
    await waitFor(() => expect(shownCode()).toBeTruthy());
    await two.removeCloudLibrary();
    await two.include();
    await later();
    await waitFor(() => expect(shownCode()).toBeUndefined());
  });

  it.each([
    ['Turn on encryption', true],
    ['Include and encrypt', false],
  ])('%s refuses a code on the screen that is no longer the right one', async (name, included) => {
    const { browser, email, two } = await settings({ included });
    if (!included) fireEvent.click(screen.getByRole('checkbox', { name: /Encrypt end to end/ }));
    press(included ? 'Turn on end-to-end encryption' : "Include this device's library");
    await waitFor(() => expect(shownCode()).toBeTruthy());
    // Another library follows in the other tab, and this one has not had its turn yet.
    await two.include();
    await two.removeCloudLibrary();
    if (included) await two.include();
    confirmCode(name);
    expect((await screen.findByRole('alert')).textContent).toMatch(/can no longer be used/);
    expect(shownCode()).toBeUndefined();
    expect(await browser.encrypted(email)).toBe(false);
  });

  it.each([
    ['Turn on encryption', true],
    ['Include and encrypt', false],
  ])(
    '%s keeps the code without an answer, and asks for a new one if refused',
    async (name, included) => {
      const { browser, email, app } = await settings({ included });
      if (!included) fireEvent.click(screen.getByRole('checkbox', { name: /Encrypt end to end/ }));
      const begin = included ? 'Turn on end-to-end encryption' : "Include this device's library";
      press(begin);
      await waitFor(() => expect(shownCode()).toBeTruthy());
      const written = shownCode();
      browser.net.before = NO_NETWORK;
      confirmCode(name);
      await screen.findByRole('alert');
      expect(shownCode()).toBe(written);

      // The library goes on another device meanwhile.
      browser.net.before = undefined;
      const other = await browser.otherDevice(email);
      await other.engine.removeCloudLibrary();
      press(name);
      await waitFor(() => expect(shownCode()).toBeUndefined());
      expect(await browser.encrypted(email)).toBe(false);
      if (included) return;
      expect(screen.getByRole('alert').textContent).toMatch(/removed on another device/);
      press(begin);
      await waitFor(() => expect(shownCode()).toBeTruthy());
      expect(shownCode()).not.toBe(written);
      const code = shownCode();
      confirmCode(name);
      await waitFor(() => expect(app.getView().included).toBe(true));
      expect(await app.recoveryCode()).toBe(code);
    },
  );
});

describe('P10 and P12', () => {
  it('says On when it syncs, also after a pause, a removal and including again', async () => {
    const { browser, email } = await settings();
    browser.save('Lab 1');
    press('Pause sync on this device');
    await findButton('Resume sync');
    press('Remove cloud library');
    press('Yes, remove cloud library');
    fireEvent.click(await findButton("Include this device's library"));
    await waitFor(() => expect(text()).toMatch(/Auto-sync is on\. 1 item synced/));
    expect(document.querySelector('.status')!.textContent).toBe('On');
    expect(await browser.cloud(email)).toEqual(['Lab 1']);
  });

  it.each(["Include this device's library", 'Sync now', 'Resume sync'])(
    'says that it syncs, and can be paused or signed out of, during a long one after %s',
    async (name) => {
      const { browser, app } = await settings({
        included: name !== "Include this device's library",
      });
      if (name === 'Resume sync') press('Pause sync on this device');
      browser.save('Lab 1');
      let go = () => {};
      const slow = new Promise<void>((resolve) => (go = resolve));
      browser.net.before = (line) => (line.endsWith('/upload') ? slow : undefined);
      fireEvent.click(await findButton(name));
      await waitFor(() => expect(browser.net.log.at(-1)).toMatch(/upload$/));
      expect(text()).toContain('Auto-sync is on. 0 items synced. Syncing…');
      expect(text()).not.toMatch(/Nothing is (uploaded until you include|sent or received)/);
      expect(button('Sign out')).toHaveProperty('disabled', false);
      press('Pause sync on this device');
      await findButton('Resume sync');
      go();
      await waitFor(() => expect(app.getView().syncing).toBe(false));
      expect(browser.net.log.at(-1)).toMatch(/upload$/);
    },
  );

  it('asks once more before it removes a library that followed in another tab', async () => {
    const { two, later } = await settings();
    press('Remove cloud library');
    expect(button('Yes, remove cloud library')).toBeTruthy();
    await two.removeCloudLibrary();
    await two.include();
    await later();
    await findButton('Remove cloud library');
    expect(screen.queryByRole('button', { name: 'Yes, remove cloud library' })).toBeNull();
  });

  it('says no more what did not work once something else does', async () => {
    const { browser } = await settings();
    browser.net.before = NO_NETWORK;
    press('Export cloud library');
    await screen.findByRole('alert');
    browser.net.before = undefined;
    press('Pause sync on this device');
    await findButton('Resume sync');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks to sign in when Start again finds that the session ended', async () => {
    const { browser, email, later } = await settings();
    await (await browser.otherDevice(email)).engine.removeCloudLibrary();
    await later();
    await findButton('Start again');
    const { now } = clock;
    cleanups.push(() => void (clock.now = now));
    clock.now += 24 * 3600;
    press('Start again');
    await findButton('Sign in (development)');
    expect(text()).not.toContain(email);
  });

  it('forgets for the next account what was begun for the one before', async () => {
    const { browser, two, later } = await settings();
    browser.net.before = NO_NETWORK;
    press('Export cloud library');
    await screen.findByRole('alert');
    browser.net.before = undefined;
    const removal = () => screen.getByRole('checkbox', { name: /also remove this account/ });
    fireEvent.click(removal());
    press('Remove cloud library');
    expect(button('Yes, remove cloud library')).toBeTruthy();
    const next = freshEmail();
    await two.signOut();
    await browser.signIn(two, next);
    await two.include();
    await later();
    await waitFor(() => expect(text()).toContain(`Signed in as ${next}`));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(removal()).toHaveProperty('checked', false);
    expect(screen.queryByRole('button', { name: 'Yes, remove cloud library' })).toBeNull();
  });

  it('says so when that data could not be removed at sign-out', async () => {
    const { browser } = await settings();
    const { destroy } = IndexedDbSyncStateStore.prototype;
    cleanups.push(() => void (IndexedDbSyncStateStore.prototype.destroy = destroy));
    IndexedDbSyncStateStore.prototype.destroy = () => Promise.reject(new Error('Aborted'));
    // It is known before the server has answered.
    browser.net.before = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
    fireEvent.click(screen.getByRole('checkbox', { name: /also remove this account/ }));
    press('Sign out');
    await findButton('Set up Auto-sync');
    expect(screen.getByRole('alert').textContent).toMatch(/could not be removed from this device/);
    expect(await browser.api().restoreSession()).toBeUndefined();
  });

  it('says what removing the sync data at sign-out means', async () => {
    await settings();
    const choice = screen.getByRole('checkbox', { name: /also remove this account/ });
    const help = document.getElementById(choice.getAttribute('aria-describedby')!)!;
    expect(help.textContent).toMatch(/they are uploaded again, next to the earlier copies/);
  });
});

it.each([
  ['offline', NO_NETWORK],
  ['starting', () => new Response('<h1>502 Bad Gateway</h1>', { status: 502 })],
])('P07 lists the kept items while the server is %s, and goes on by itself', async (_, fault) => {
  const browser = await openBrowser();
  const email = freshEmail();
  const first = await browser.openTab(email);
  await first.include();
  const other = await browser.otherDevice(email);
  other.save('Medical report');
  await other.engine.runOnce();
  await first.syncNow();
  await first.keepOffline(first.getView().cloudOnly[0].globalId);
  first.dispose();

  browser.net.before = fault;
  const { app, services } = browser.tab();
  render(createElement(AutoSyncSection, { services: services as AnyRecallServices }));
  await waitFor(() => button('Open Medical report'));
  press('Open Medical report');
  expect(app.getView().opened).toBeDefined();
  browser.net.before = undefined;
  await act(() => browser.later());
  await waitFor(() => expect(text()).toContain(`Signed in as ${email}`));
});

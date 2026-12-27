// P17: a student who opened AnyRecall from INSIIT is offered one tap to Google sign-in.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyRecallServices } from '../../src/app/services';
import { AutoSyncController } from '../client/autosync';

const values = new Map<string, unknown>();
const services = () =>
  ({
    engine: { indexItem: async () => undefined },
    library: { listItems: async () => [] },
    subscribeLibrary: () => () => undefined,
    preferences: {
      get: async <T>(key: string) => values.get(key) as T | undefined,
      set: async (key: string, value: unknown) => void values.set(key, value),
    },
  }) as unknown as AnyRecallServices;
/** A visit to `href`; the controller drops the entry parameters from the address itself. */
async function visit(href = 'https://recall.test/?from=insiit#/library') {
  vi.stubGlobal('location', { href });
  vi.stubGlobal('history', { state: null, replaceState: vi.fn() });
  const controller = new AutoSyncController(services());
  await controller.start();
  return controller;
}
const session = {
  csrf: 'c',
  email: 'student.a@iitgn.ac.in',
  account: 'a'.repeat(32),
  vault: { epoch: 1 },
};
/** The service: `config` 'google' or 'dev', with a session or not. Undefined: not reachable. */
function service(signIn?: 'google' | 'dev', signedIn = false) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (!signIn) throw new TypeError('fetch failed');
    if (String(input).endsWith('/config')) return Response.json({ signIn });
    return signedIn
      ? Response.json(session)
      : Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
  });
}
beforeEach(() => values.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('P17 the sign-in offer after opening from INSIIT', () => {
  it('appears without contacting the service, and one tap goes to Google', async () => {
    const network = service('google');
    const controller = await visit();
    expect(controller.getView().signInOffer).toBe(true);
    expect(controller.getView().status).toBe('local-only');
    expect(network).not.toHaveBeenCalled();
    const go = vi.fn();
    expect(await controller.acceptSignInOffer(go)).toBe(true);
    expect(go).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/google/start');
    expect(network.mock.calls.map(([url]) => url)).toEqual(['/api/v1/config', '/api/v1/session']);
  });

  it('leads back signed in, also when another tab chose Local only just before', async () => {
    service('google');
    const [controller, other] = [await visit(), await visit()];
    const go = vi.fn();
    vi.spyOn(controller, 'activate').mockImplementation(async () => {
      await AutoSyncController.prototype.activate.call(controller);
      await other.useLocalOnly();
    });
    expect(await controller.acceptSignInOffer(go)).toBe(true);
    // Back from Google, which is a new page.
    vi.mocked(fetch).mockRestore();
    service('google', true);
    expect((await visit('https://recall.test/#/settings')).getView().status).toBe('signed-in');
  });

  it('is not made to a student who came another way', async () => {
    expect((await visit('https://recall.test/#/library')).getView().signInOffer).toBeFalsy();
    expect(
      (await visit('https://recall.test/?from=elsewhere#/library')).getView().signInOffer,
    ).toBeFalsy();
  });

  it('appears when INSIIT opens its link where AnyRecall is already open', async () => {
    const network = service('google');
    const opened = { href: 'https://recall.test/#/library' };
    const page = new EventTarget();
    const history = { state: null, replaceState: vi.fn() };
    vi.stubGlobal('location', opened);
    vi.stubGlobal('window', page);
    vi.stubGlobal('history', history);
    const controller = new AutoSyncController(services());
    await controller.start();
    page.dispatchEvent(new Event('hashchange'));
    expect(controller.getView().signInOffer).toBeFalsy();

    opened.href = 'https://recall.test/#/library?from=insiit';
    page.dispatchEvent(new Event('hashchange'));
    await vi.waitFor(() => expect(controller.getView().signInOffer).toBe(true));
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
      null,
      '',
      'https://recall.test/#/library',
    );
    expect(network).not.toHaveBeenCalled();
  });

  it('is not made to a signed-in student, and a valid session never goes to Google', async () => {
    service('google', true);
    values.set('pilot-auto-sync-activated', true);
    const signedIn = await visit();
    expect(signedIn.getView().status).toBe('signed-in');
    expect(signedIn.getView().signInOffer).toBeFalsy();

    // In Local only the app does not know about the session until the tap.
    values.clear();
    const local = await visit();
    expect(local.getView().signInOffer).toBe(true);
    const go = vi.fn();
    expect(await local.acceptSignInOffer(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(local.getView()).toMatchObject({ status: 'signed-in', signInOffer: false });
  });

  it('goes away when the student signs in from Settings instead', async () => {
    service('google', true);
    const controller = await visit();
    expect(controller.getView().signInOffer).toBe(true);
    await controller.activate();
    expect(controller.getView()).toMatchObject({ status: 'signed-in', signInOffer: false });
  });

  it('returns when a session of a student who uses Auto-sync has expired', async () => {
    values.set('pilot-auto-sync-activated', true);
    service('google');
    const controller = await visit();
    expect(controller.getView()).toMatchObject({ status: 'signed-out', signInOffer: true });
  });

  it('stays away once declined, and when the student chooses Local only', async () => {
    service('google');
    const first = await visit();
    await first.declineSignInOffer();
    expect(first.getView().signInOffer).toBe(false);
    expect((await visit()).getView().signInOffer).toBeFalsy();

    values.clear();
    const second = await visit();
    await second.activate();
    await second.useLocalOnly();
    expect(second.getView().signInOffer).toBe(false);
    expect((await visit()).getView().signInOffer).toBeFalsy();

    // Signing in later is the newer choice, so the offer helps again once that session ends.
    vi.restoreAllMocks();
    service('google', true);
    await (await visit()).activate();
    vi.restoreAllMocks();
    service('google');
    expect((await visit()).getView()).toMatchObject({ status: 'signed-out', signInOffer: true });
  });

  it.each([
    ['a server without Google sign-in', 'dev' as const, 'signed-out'],
    ['a service that cannot be reached', undefined, 'unavailable'],
  ])('leaves %s to Settings', async (_, signIn, status) => {
    service(signIn);
    const controller = await visit();
    const go = vi.fn();
    expect(await controller.acceptSignInOffer(go)).toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(controller.getView()).toMatchObject({ status, signInOffer: false });
  });
});

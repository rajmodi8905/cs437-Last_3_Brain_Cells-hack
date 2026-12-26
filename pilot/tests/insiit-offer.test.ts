// P17: a student who opened AnyRecall from INSIIT is offered one tap to Google sign-in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyRecallServices } from '../../src/app/services';
import { AutoSyncController } from '../client/autosync';

const values = new Map<string, unknown>();
const services = () =>
  ({
    engine: {},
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
/** The service: `config` 'google' or 'dev', no session. Undefined: it cannot be reached. */
function service(signIn?: 'google' | 'dev') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (!signIn) throw new TypeError('fetch failed');
    return String(input).endsWith('/config')
      ? Response.json({ signIn })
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

  it('is not made to a student who came another way', async () => {
    expect((await visit('https://recall.test/#/library')).getView().signInOffer).toBeFalsy();
    expect(
      (await visit('https://recall.test/?from=elsewhere#/library')).getView().signInOffer,
    ).toBeFalsy();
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
    await second.useLocalOnly();
    expect(second.getView().signInOffer).toBe(false);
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

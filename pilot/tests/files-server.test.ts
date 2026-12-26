/// <reference types="node" />
// P16: the pilot API on folder storage, from a device's upload to what is left on the disk.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiFailure, createApiClient } from '../client/api';
import { MemoryLocalLibrary, MemorySyncStateStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import type { HostingInfo } from '../contract/hosting';
import { createPilotHandler } from '../server/app';
import { FileObjectStore } from '../server/files';
import { MemoryObjectStore, MemoryPilotStore } from '../server/memory';
import { StorageFullError } from '../server/store';
import { staticKeySource } from '../server/tokens';
import { HostingNotice } from '../ui/HostingNotice';
import { clientId, deviceFetch, idToken, origin, sha256, startPilotServer } from './helpers';

let dir: string;
let objects: FileObjectStore;
let pilot: Awaited<ReturnType<typeof startPilotServer>>;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'anyrecall-server-')));
  objects = await FileObjectStore.open({ dir, setting: 'PILOT_FILES_DIR', create: true });
  pilot = await startPilotServer(5_000_000, { objects });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pilot.close();
  await rm(dir, { recursive: true, force: true });
});

const pdf = (text: string) => new TextEncoder().encode('%PDF-1.4\n' + text.repeat(4000));
async function device(name: string, token = idToken()) {
  const net = deviceFetch();
  const api = createApiClient({ base: pilot.base, fetch: net.fetchImpl });
  const { vault } = await api.signIn(token);
  const library = new MemoryLocalLibrary();
  const engine = new SyncEngine({
    api,
    library,
    state: new MemorySyncStateStore(),
    libraryId: name,
    downloadRangeBytes: 32 * 1024,
  });
  await engine.include(vault.epoch);
  return { api, library, engine, net, vault };
}
const add = (library: MemoryLocalLibrary, title: string, bytes: Uint8Array) =>
  library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, bytes);

describe('The pilot API with originals in folders', () => {
  it('syncs an exact original to another device, in ranges, and keeps no upload parts', async () => {
    const rules = pdf('Guests need a pass. ');
    const phone = await device('phone');
    add(phone.library, 'Hostel rules', rules);
    expect((await phone.engine.runOnce()).uploaded).toBe(1);
    expect(await objects.list('staging/')).toEqual([]);
    expect(await objects.list('google:subject-a/')).toHaveLength(1);

    const laptop = await device('laptop');
    await laptop.engine.runOnce();
    const [entry] = await laptop.engine.catalogue();
    expect(sha256(await laptop.engine.download(entry.globalId))).toBe(sha256(rules));
  });

  it('leaves nothing of a deleted item or a removed library on the disk', async () => {
    const other = await device('other', idToken({ sub: 'subject-b' }));
    add(other.library, 'Not to be touched', pdf('B. '));
    await other.engine.runOnce();
    const mine = await device('phone');
    const first = add(mine.library, 'First', pdf('One. '));
    add(mine.library, 'Second', pdf('Two. '));
    await mine.engine.runOnce();
    mine.library.remove(first);
    await mine.engine.runOnce();
    expect(await objects.list('google:subject-a/')).toHaveLength(1);

    await mine.api.removeVault({ epoch: mine.vault.epoch, confirm: 'remove-cloud-library' });
    const left = (await readdir(dir)).filter((name) => !name.startsWith('.'));
    expect(left).toEqual(['google%3Asubject-b']);
  });

  it('keeps an upload waiting on the device while the server disk is full, then finishes it', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const phone = await device('phone');
    const menu = pdf('Paneer on Friday. ');
    add(phone.library, 'Mess menu', menu);
    const full = vi.spyOn(objects, 'put').mockRejectedValue(new StorageFullError());

    // The app shows `failed` as "Some changes could not be sent yet. Retrying."
    expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 0, failed: 1 });
    expect(report).toHaveBeenCalledWith('Pilot API error', expect.any(StorageFullError));
    const refused = await phone.api
      .beginUpload(randomUUID(), {
        opId: randomUUID(),
        epoch: phone.vault.epoch,
        item: {
          kind: 'pdf',
          title: 'Mess menu',
          mimeType: 'application/pdf',
          byteLength: 9,
          contentSha256: sha256(menu.slice(0, 9)),
          createdAt: 1,
        },
      })
      .then(({ uploadId }) => phone.api.putChunk(uploadId, 0, menu.slice(0, 9)))
      .catch((cause: unknown) => cause);
    expect(refused).toBeInstanceOf(ApiFailure);
    expect(refused).toMatchObject({ status: 507, code: 'INTERNAL_ERROR' });
    expect((refused as ApiFailure).body).toMatchObject({ error: { retryable: true } });

    full.mockRestore();
    expect((await phone.engine.runOnce()).uploaded).toBe(1);
    const laptop = await device('laptop');
    await laptop.engine.runOnce();
    const [entry] = await laptop.engine.catalogue();
    expect(sha256(await laptop.engine.download(entry.globalId))).toBe(sha256(menu));
  });
});

describe('Who runs this server', () => {
  const hosting: HostingInfo = {
    operator: { name: 'Campus Apps Team', contact: 'recall@iitgn.ac.in' },
    endsAt: '2027-05-31T18:29:00Z',
  };
  async function configOf(over: { hosting?: HostingInfo }) {
    const server = createServer(
      createPilotHandler({
        clientId,
        allowedEmailDomain: 'iitgn.ac.in',
        origin,
        keys: staticKeySource({}),
        store: new MemoryPilotStore(),
        objects: new MemoryObjectStore(),
        quotaBytes: 1,
        ...over,
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      return await (await fetch(`http://127.0.0.1:${port}/api/v1/config`)).json();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const text = (info: HostingInfo) =>
    renderToStaticMarkup(createElement(HostingNotice, { hosting: info })).replace(/<[^>]+>/g, '');

  it('reaches the app through /config, and a server that says nothing sends nothing', async () => {
    expect(await configOf({ hosting })).toEqual({ signIn: 'google', hosting });
    expect(await configOf({})).toEqual({ signIn: 'google' });
  });

  it('tells students the operator, the contact and the end date in Indian time', () => {
    expect(text(hosting)).toContain('Campus Apps Team runs this server.');
    expect(text(hosting)).toContain('recall@iitgn.ac.in');
    expect(text({ endsAt: '2099-05-31T18:29:00Z' })).toBe(
      'Cloud access and export end on 31 May 2099 at 23:59 IST. Download your cloud export before then.',
    );
  });

  it('asks for the export at once when the planned end has passed, and invents no end date', () => {
    expect(text({ endsAt: '2026-12-06T12:17:00Z' })).toBe(
      'This server was due to close on 6 December 2026 at 17:47 IST. Download your cloud export now.',
    );
    for (const info of [{}, { operator: hosting.operator }])
      expect(text(info)).toContain(
        'Cloud access and export end when this server closes. No date is set.',
      );
  });
});

/// <reference types="node" />
// P14: one request that the static handler cannot answer must not stop the server for everyone.
import { readdirSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStaticHandler } from '../server/static';

let root: string;
let port: number;
let close: () => Promise<void>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'anyrecall-static-'));
  await writeFile(join(root, 'index.html'), '<title>AnyRecall</title>');
  // More than a connection holds, so it cannot be sent while nobody reads.
  await writeFile(join(root, 'large.wasm'), new Uint8Array(20_000_000));
  const server = createServer(createStaticHandler(root, (_req, res) => void res.end('api')));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});
afterEach(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

/** Sends `path` exactly as it is; `fetch` would tidy it up first. */
const ask = (path: string) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path, agent: false }, resolve).on('error', reject);
  });
const works = async () => {
  const res = await ask('/');
  res.resume();
  return res.statusCode === 200;
};

it.each(['//', '///', '/%', '/%00', '/\\', '//evil.example/%2e%2e'])(
  'answers %j, which names no file, and goes on',
  async (path) => {
    const res = await ask(path);
    res.resume();
    expect([200, 404]).toContain(res.statusCode);
    expect(await works()).toBe(true);
  },
);

it('closes the file when a browser leaves halfway', async () => {
  const open = () => readdirSync('/dev/fd').length;
  expect(await works()).toBe(true);
  const before = open();
  for (let i = 0; i < 5; i++) {
    const res = await ask('/large.wasm');
    await new Promise((resolve) => res.once('data', resolve));
    res.destroy();
  }
  await vi.waitFor(() => expect(open()).toBeLessThanOrEqual(before));
  expect(await works()).toBe(true);
});

it.skipIf(process.getuid?.() === 0)('goes on after a file it may not read', async () => {
  await chmod(join(root, 'large.wasm'), 0o000);
  await expect(
    ask('/large.wasm').then(
      (res) =>
        new Promise((resolve, reject) => res.on('end', resolve).on('error', reject).resume()),
    ),
  ).rejects.toThrow();
  expect(await works()).toBe(true);
});

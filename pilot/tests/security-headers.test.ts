/// <reference types="node" />
// P16: the server sends its own security headers, so they do not depend on which proxy is in
// front of it. The Caddyfile of the Azure deployment is the reference for their values.
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPilotHandler } from '../server/app';
import { MemoryObjectStore, MemoryPilotStore } from '../server/memory';
import { withSecurityHeaders } from '../server/security-headers';
import { createStaticHandler } from '../server/static';
import { staticKeySource } from '../server/tokens';

const caddyfile = readFileSync('pilot/deploy/Caddyfile', 'utf8');
/** Every header the Azure proxy adds, by lower-case name: `Name value` or `?Name "value"`. */
const proxied = new Map(
  [...caddyfile.matchAll(/^\t\t\??([A-Z][A-Za-z-]+) (?:"([^"]+)"|(\S+))$/gm)].map((match) => [
    match[1].toLowerCase(),
    match[2] ?? match[3],
  ]),
);

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(origin: string) {
  const dist = await mkdtemp(join(tmpdir(), 'anyrecall-dist-'));
  cleanups.push(() => rm(dist, { recursive: true, force: true }));
  await mkdir(join(dist, 'assets'));
  await writeFile(join(dist, 'index.html'), '<title>AnyRecall</title>');
  await writeFile(join(dist, 'assets', 'app.js'), '1');
  const api = createPilotHandler({
    clientId: 'test',
    allowedEmailDomain: 'iitgn.ac.in',
    origin,
    keys: staticKeySource({}),
    store: new MemoryPilotStore(),
    objects: new MemoryObjectStore(),
    quotaBytes: 1,
  });
  const own: Record<string, string> = {
    'content-security-policy': 'sandbox',
    'referrer-policy': 'same-origin',
  };
  const site = createStaticHandler(dist, api);
  const server = createServer(
    withSecurityHeaders(origin, (req, res) =>
      // Stands for the pages with their own policy: originals and the bots' link pages.
      req.url === '/own-policy' ? void res.writeHead(200, own).end() : site(req, res),
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return async (path: string) => {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
    );
    await response.arrayBuffer();
    return response;
  };
}

describe('Security headers from the server itself', () => {
  it('match the Azure proxy, on the app, its files, the API and errors', async () => {
    expect([...proxied.keys()].sort()).toEqual([
      'content-security-policy',
      'cross-origin-opener-policy',
      'permissions-policy',
      'referrer-policy',
      'strict-transport-security',
      'x-content-type-options',
      'x-frame-options',
    ]);
    const get = await serve('https://recall.example.org');
    for (const [path, status] of [
      ['/', 200],
      ['/assets/app.js', 200],
      ['/api/v1/config', 200],
      ['/api/v1/changes', 401],
      ['/nothing-here', 404],
    ] as const) {
      const response = await get(path);
      expect(response.status, path).toBe(status);
      for (const [name, value] of proxied)
        expect(response.headers.get(name), `${name} on ${path}`).toBe(value);
    }
  });

  it('leave a response its own stricter policy', async () => {
    const response = await (await serve('https://recall.example.org'))('/own-policy');
    expect(response.headers.get('content-security-policy')).toBe('sandbox');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  it('on a local address, do not insist on HTTPS and allow local model files, nothing else', async () => {
    const response = await (await serve('http://127.0.0.1:4600'))('/');
    expect(response.headers.get('strict-transport-security')).toBeNull();
    const policy = response.headers.get('content-security-policy')!;
    expect(policy).toContain(' http://127.0.0.1:*');
    expect(policy.replace(' http://127.0.0.1:*', '')).toBe(proxied.get('content-security-policy'));
  });
});

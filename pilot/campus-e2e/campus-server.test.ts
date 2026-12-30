/// <reference types="node" />
// P16, end to end: the real server image, PostgreSQL and two folders from pilot/deploy/campus,
// behind a real nginx with the example site file. Not covered here: HTTPS (Certbot adds it) and
// a real Google account, so sessions are written into the database.
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campusServer, copyFolders, docker, ENDS_AT, OPERATOR, ORIGIN, sha256 } from './server';
import type { CampusServer } from './server';

const original = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(5_000_000)]);
let image = process.env.CAMPUS_IMAGE;
let server: CampusServer;
let next: CampusServer | undefined;
let cookie: string;

/** The message of a command that must fail. */
const failure = (command: Promise<unknown>) =>
  command.then(
    () => 'it did not fail',
    (cause: Error) => cause.message,
  );
/** What a new device of the same student finds in the cloud library. */
async function readBack(from: CampusServer, session: string) {
  const { engine } = await from.device(session);
  await engine.runOnce();
  return Promise.all(
    (await engine.catalogue()).map(async (entry) => ({
      title: entry.title,
      sha256: sha256(await engine.download(entry.globalId)),
    })),
  );
}
const saved = [{ title: 'Hostel rules', sha256: sha256(original) }];

beforeAll(async () => {
  if (!image) {
    image = 'anyrecall-campus:test';
    await docker([
      'build',
      '-f',
      'pilot/deploy/Dockerfile',
      '--target',
      'runtime',
      '-t',
      image,
      '.',
    ]);
  }
  server = await campusServer(image);
  await server.start();
});
afterAll(async () => {
  await Promise.all([server?.remove(), next?.remove()]);
});

describe('P16 one campus server behind nginx', () => {
  it('serves the app with its security headers once, and says who runs it', async () => {
    const page = await server.fetch('/');
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('server')).toBe('nginx');
    for (const [name, value] of [
      ['content-security-policy', /^default-src 'self'; [^,]+$/],
      ['strict-transport-security', /^max-age=31536000$/],
      ['x-frame-options', /^DENY$/],
      ['x-content-type-options', /^nosniff$/],
      ['referrer-policy', /^no-referrer$/],
      ['cross-origin-opener-policy', /^same-origin$/],
    ] as const)
      expect(page.headers.get(name), name).toMatch(value);
    const config = await server.fetch('/api/v1/config');
    expect(await config.json()).toEqual({
      signIn: 'google',
      hosting: { operator: OPERATOR, endsAt: ENDS_AT },
    });
  });

  it('lets 60 students sign in within a minute from one address, which cannot be forged', async () => {
    const start = (forged: number) =>
      server.fetch('/api/v1/auth/google/start', {
        redirect: 'manual',
        headers: { 'x-forwarded-for': `10.0.0.${forged}` },
      });
    // A sign-in is two requests: this one, and the return from Google.
    const responses = await Promise.all(Array.from({ length: 120 }, (_, i) => start(i)));
    expect(new Set(responses.map((response) => response.status))).toEqual(new Set([302]));
    const google = new URL(responses[0].headers.get('location')!);
    expect(google.host).toBe('accounts.google.com');
    expect(google.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/v1/auth/google/callback`);
    const more = await Promise.all(Array.from({ length: 60 }, (_, i) => start(120 + i)));
    expect(more.map((response) => response.status)).toContain(429);
  });

  it('keeps an exact original when both containers are replaced', async () => {
    cookie = await server.signIn('student-a');
    const phone = await server.device(cookie);
    phone.library.add(
      { kind: 'pdf', title: 'Hostel rules', mimeType: 'application/pdf' },
      original,
    );
    expect((await phone.engine.runOnce()).uploaded).toBe(1);
    await server.compose('down');
    await server.start();
    expect(await readBack(server, cookie)).toEqual(saved);
    expect(await readBack(server, await server.signIn('student-b'))).toEqual([]);
  });

  it('passes the largest search index through nginx to the app', async () => {
    const device = await server.device(cookie);
    const [entry] = (await device.api.changes(1, 0)).changes;
    const response = await device.fetch(
      `${device.site}/api/v1/items/${entry.item.globalId}/index`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-recall-csrf': device.csrf },
        body: new Uint8Array(24 * 1024 * 1024).fill(0x20),
      },
    );
    // Refused by the app for its content, not by nginx for its size.
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });

  it('never writes a file passing through nginx to its disk', async () => {
    // nginx unlinks a temporary file as soon as it is made, so only its open files show one.
    const openFiles = "ls -l /proc/[0-9]*/fd 2>/dev/null | grep -o '/var/cache/nginx/.*' || true";
    const inNginx = (script: string) =>
      server.compose('exec', '-T', '--privileged', 'nginx', 'sh', '-c', script);
    const arriving = request(`${server.site()}/api/v1/uploads/none/chunks/0`, {
      method: 'PUT',
      headers: { 'content-length': 4_000_000 },
    });
    arriving.on('error', () => undefined);
    arriving.write(randomBytes(2_000_000));
    await new Promise((done) => setTimeout(done, 1000));
    expect(await inNginx(openFiles)).toBe('');
    arriving.destroy();

    const device = await server.device(cookie);
    const [entry] = (await device.api.changes(1, 0)).changes;
    const leaving = `curl -sf --limit-rate 50k -o /dev/null -H 'cookie: recall_session=${cookie}' \
      http://127.0.0.1/api/v1/items/${entry.item.globalId}/original & sleep 1; kill -0 $! || echo ended
      ${openFiles}; kill $!`;
    expect(await inNginx(leaving)).toBe('');
  });

  it('keeps addresses out of the logs, also when nginx refuses a request', async () => {
    const large = request(`${server.site()}/api/v1/uploads/private-address/chunks/0`, {
      method: 'PUT',
      headers: { 'content-length': 30_000_000 },
    });
    const status = new Promise((resolve, reject) => {
      large.on('response', (response) => resolve(response.resume().statusCode));
      large.on('error', reject);
    });
    large.flushHeaders();
    expect(await status).toBe(413);
    large.destroy();
    const errors = ['exec', '-T', 'nginx', 'cat', '/var/log/nginx/anyrecall-error.log'];
    expect(await server.compose(...errors)).toBe('');
    expect(await server.compose('logs', 'nginx', 'app')).not.toMatch(/\/api\/v1\/|Hostel|student-/);
  });

  it('refuses to start, rather than show an empty library, when the disk is missing', async () => {
    await server.compose('down');
    await server.asRoot('mv /server/data/files /server/data/elsewhere');
    expect(await failure(server.compose('up', '--detach', '--no-build'))).toMatch(
      /bind source path does not exist|no such file or directory/i,
    );
    // An empty folder in its place, such as the mount point of a disk that is not mounted.
    await server.asRoot('install -d -m 700 -o 1000 -g 1000 /server/data/files');
    await server.compose('up', '--detach', '--wait', 'postgres');
    expect(await failure(server.compose('run', '--rm', '--no-deps', 'app'))).toContain(
      'Is the right disk mounted?',
    );
    await server.asRoot('rmdir /server/data/files; mv /server/data/elsewhere /server/data/files');
    await server.start();
    expect(await readBack(server, cookie)).toEqual(saved);
  });

  it('gets back from a device what an earlier copy of the disk lacks', async () => {
    const session = await server.signIn('student-c');
    const phone = await server.device(session);
    const save = async (title: string) => {
      phone.library.add({ kind: 'pdf', title, mimeType: 'application/pdf' }, Buffer.from(title));
      expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    };
    await save('Saved before the copy');
    await server.compose('down');
    await server.asRoot('cp -a /server/data/postgres /server/data/earlier');
    await server.start();
    await save('Saved since');
    await server.compose('down');
    await server.asRoot('cd /server/data; rm -rf postgres; mv earlier postgres');
    await server.start();
    expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await readBack(server, session)).toEqual(
      ['Saved before the copy', 'Saved since'].map((title) => ({ title, sha256: sha256(title) })),
    );
  });

  it('moves to another server from a backup and a copy of the folders', async () => {
    const [, key] = /Stored (\S+)/.exec(await server.backup('now')) ?? [];
    expect(key).toMatch(/^database\//);
    expect(await server.backup('verify')).toContain('missing: 0');

    next = await campusServer(image!);
    await copyFolders(server, next);
    await next.compose('up', '--detach', '--wait', 'postgres');
    expect(await failure(next.compose('run', '--rm', '--no-deps', 'app'))).toContain(
      'restore a database backup before the first start',
    );
    expect(await next.backup('list')).toContain(key);
    expect(await next.backup('restore', key)).toContain('missing: 0');
    await next.start();
    expect(await readBack(next, cookie)).toEqual(saved);
  });
});

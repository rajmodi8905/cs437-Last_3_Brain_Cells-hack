/// <reference types="node" />
// One campus server for the test: its own folders and Compose project, set up as in
// docs/pilot/campus-hosting.md, with nginx in front.
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createApiClient } from '../client/api';
import { MemoryLocalLibrary, MemorySyncStateStore } from '../client/memory';
import { SyncEngine } from '../client/sync';
import type { LocalLibrary, RemoteIndexStore } from '../client/types';

export const DOMAIN = 'recall.example.org';
export const ORIGIN = `https://${DOMAIN}`;
export const OPERATOR = { name: 'Campus Apps Team', contact: 'recall@iitgn.ac.in' };
export const ENDS_AT = '2099-05-31T18:29:00Z';

const DEPLOY = resolve('pilot/deploy/campus');
const TOOLS = 'postgres:17.11-alpine';
const run = promisify(execFile);
/** Runs Docker and returns both outputs; a failure's message includes them. */
export const docker = async (args: string[], env: Record<string, string> = {}) => {
  const { stdout, stderr } = await run('docker', args, {
    env: { ...process.env, ...env },
    maxBuffer: 50_000_000,
  });
  return stdout + stderr;
};
/** Runs a shell command as root over one or more servers' folders, as an administrator would. */
const asRoot = (mounts: Record<string, string>, script: string) =>
  docker([
    'run',
    '--rm',
    ...Object.entries(mounts).flatMap(([inside, folder]) => ['-v', `${folder}:${inside}`]),
    '--entrypoint',
    'sh',
    TOOLS,
    '-ec',
    script,
  ]);

export const sha256 = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');

export type CampusServer = Awaited<ReturnType<typeof campusServer>>;

/**
 * Starts from the example settings; `settings` replaces some of them, as an operator would. The
 * server's folders are made in `parent`.
 */
export async function campusServer(
  image: string,
  settings: Record<string, string> = {},
  parent = tmpdir(),
) {
  const base = await realpath(await mkdtemp(join(parent, 'anyrecall-campus-')));
  const project = `anyrecall-campus-${randomUUID().slice(0, 8)}`;
  // The folders, as the runbook makes them: the app runs as user 1000.
  await asRoot(
    { '/server': base },
    `install -d -m 700 /server/data /server/data/postgres
     install -d -m 700 -o 1000 -g 1000 /server/data/files /server/backups`,
  );
  await mkdir(join(base, 'secrets'));
  for (const [name, value] of [
    ['google_client_secret', 'placeholder-not-a-secret'],
    ['database_password', randomBytes(32).toString('base64')],
  ]) {
    await writeFile(join(base, 'secrets', name), value);
    await chmod(join(base, 'secrets', name), 0o444);
  }
  // The example settings with their blanks filled in, so a setting it forgets fails here.
  let env = await readFile(join(DEPLOY, 'campus.env.example'), 'utf8');
  for (const [name, value] of Object.entries({
    PILOT_DOMAIN: DOMAIN,
    PILOT_GOOGLE_CLIENT_ID: 'campus-test.apps.googleusercontent.com',
    PILOT_OPERATOR_NAME: OPERATOR.name,
    PILOT_OPERATOR_CONTACT: OPERATOR.contact,
    PILOT_ENDS_AT: ENDS_AT,
    HOST_DATA_DIR: join(base, 'data'),
    HOST_BACKUP_DIR: join(base, 'backups'),
    HOST_SECRETS_DIR: join(base, 'secrets'),
    // Any free port.
    HOST_PORT: '0',
    ...settings,
  })) {
    const line = new RegExp(`^${name}=.*$`, 'm');
    if (!line.test(env)) throw new Error(`campus.env.example has no ${name}.`);
    env = env.replace(line, () => `${name}=${value}`);
  }
  await writeFile(join(base, 'campus.env'), env);

  const compose = (...args: string[]) =>
    docker(
      [
        'compose',
        '--project-name',
        project,
        '--env-file',
        join(base, 'campus.env'),
        '-f',
        join(DEPLOY, 'compose.yaml'),
        '-f',
        resolve('pilot/campus-e2e/nginx.compose.yaml'),
        ...args,
      ],
      { ANYRECALL_IMAGE: image },
    );
  let site = '';

  return {
    base,
    compose,
    asRoot: (script: string) => asRoot({ '/server': base }, script),
    /** Starts everything and waits until nginx answers with the app. */
    async start() {
      await compose('up', '--detach', '--wait', '--no-build');
      site = `http://${(await compose('port', 'app', '80')).trim()}`;
      for (let attempt = 0; ; attempt++) {
        const status = await fetch(site).then(
          (response) => response.status,
          () => 0,
        );
        if (status === 200) return;
        if (attempt > 50) throw new Error(`nginx answered ${status}.`);
        await new Promise((done) => setTimeout(done, 200));
      }
    },
    site: () => site,
    /** A container's name, for `docker stats`. */
    container: (service: string) => `${project}-${service}-1`,
    fetch: (path: string, init?: RequestInit) => fetch(site + path, init),
    /** An operator command from the runbook. */
    backup: (...args: string[]) =>
      compose('run', '--rm', '--no-deps', 'app', '/app/server/backup.mjs', ...args),
    /**
     * A session as Google sign-in leaves it, since the test has no Google account: the server
     * stores only the cookie's hash.
     */
    async signIn(subject: string) {
      const cookie = randomBytes(32).toString('base64url');
      const expires = Math.floor(Date.now() / 1000) + 3600;
      await compose(
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'pilot',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `INSERT INTO pilot.sessions (id, csrf, owner_key, email, expires_at) VALUES
         ('${sha256(cookie)}', '${randomUUID()}', 'google:${subject}', '${subject}@iitgn.ac.in', ${expires})`,
      );
      return cookie;
    },
    /** Sessions for many students at once: student `i` (from 1) has the cookie `cookies[i - 1]`. */
    async signInMany(prefix: string, count: number) {
      const secret = randomBytes(32).toString('base64url');
      const expires = Math.floor(Date.now() / 1000) + 6 * 3600;
      await compose(
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'pilot',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `INSERT INTO pilot.sessions (id, csrf, owner_key, email, expires_at)
         SELECT encode(sha256(convert_to('${secret}-' || n, 'UTF8')), 'hex'), gen_random_uuid()::text,
           'google:${prefix}-' || n, '${prefix}-' || n || '@iitgn.ac.in', ${expires}
         FROM generate_series(1, ${count}) AS n`,
      );
      return Array.from({ length: count }, (_, i) => `${secret}-${i + 1}`);
    },
    /**
     * A device with the app's own sync client, signed in with that session. A load test brings
     * its own library, a place for search indexes and a `fetch` that measures.
     */
    async device<L extends LocalLibrary = MemoryLocalLibrary>(
      cookie: string,
      options: { library?: L; remoteIndex?: RemoteIndexStore; fetch?: typeof fetch } = {},
    ) {
      const send = options.fetch ?? fetch;
      const signed: typeof fetch = (input, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set('origin', ORIGIN);
        headers.set('cookie', `recall_session=${cookie}`);
        // The server gets another port each time it starts.
        return send(String(input).replace(ORIGIN, site), { ...init, headers });
      };
      const api = createApiClient({ base: `${ORIGIN}/api/v1`, fetch: signed });
      const session = await api.restoreSession();
      if (!session) throw new Error('The session was not accepted.');
      const library = options.library ?? (new MemoryLocalLibrary() as LocalLibrary as L);
      const engine = new SyncEngine({
        api,
        library,
        state: new MemorySyncStateStore(),
        remoteIndex: options.remoteIndex,
        libraryId: randomUUID(),
      });
      await engine.include(session.vault.epoch);
      return { api, library, engine, fetch: signed, site, csrf: session.csrf };
    },
    async remove() {
      await compose('down', '--volumes', '--remove-orphans', '--timeout', '2');
      await asRoot({ '/server': base }, 'rm -rf /server/data /server/backups');
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** Copies the originals and backups to another server, as `rsync -a` does. */
export const copyFolders = (from: CampusServer, to: CampusServer) =>
  asRoot(
    { '/from': from.base, '/to': to.base },
    `cp -a /from/data/files/. /to/data/files/
     cp -a /from/backups/. /to/backups/`,
  );

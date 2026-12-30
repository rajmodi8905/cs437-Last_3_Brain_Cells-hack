/// <reference types="node" />
// P16: settings for hosting on one server without a cloud account, and what they refuse.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type DurableStorage } from '../server/config';
import { MARKER } from '../server/files';
import { openBackups, openObjectStores, openOriginals } from '../server/open-stores';

const FOLDERS = {
  PILOT_DATABASE_URL: 'postgres://pilot@postgres:5432/pilot',
  PILOT_FILES_DIR: '/data/files',
  PILOT_BACKUP_DIR: '/data/backups',
  PILOT_STATIC_DIR: '/app/dist',
};
const OPERATOR = {
  PILOT_OPERATOR_NAME: 'Campus Apps Team',
  PILOT_OPERATOR_CONTACT: 'recall@iitgn.ac.in',
};
const PUBLIC = {
  ...FOLDERS,
  ...OPERATOR,
  PILOT_GOOGLE_CLIENT_ID: 'c',
  PILOT_GOOGLE_CLIENT_SECRET: 's',
  PILOT_ORIGIN: 'https://recall.example.in',
};
const without = (env: Record<string, string>, ...names: string[]) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

describe('Who runs the server, on Azure', () => {
  const AZURE = {
    PILOT_DATABASE_URL: 'postgres://pilot@postgres:5432/pilot',
    PILOT_BLOB_ACCOUNT_URL: 'https://account.blob.core.windows.net',
    PILOT_GOOGLE_CLIENT_ID: 'c',
    PILOT_GOOGLE_CLIENT_SECRET: 's',
    PILOT_ORIGIN: 'https://recall.example.in',
  };

  it('is optional, and the blanks its Compose file passes on mean nothing is set', () => {
    const blank = { PILOT_OPERATOR_NAME: '', PILOT_OPERATOR_CONTACT: '', PILOT_ENDS_AT: '' };
    expect(loadConfig({ ...AZURE, ...blank }).hosting).toBeUndefined();
    expect(loadConfig({ ...AZURE, ...OPERATOR }).hosting).toEqual({
      operator: { name: 'Campus Apps Team', contact: 'recall@iitgn.ac.in' },
    });
  });
});

describe('Limits for a campus behind one public address', () => {
  it('keeps the usual limits unless the operator raises them', () => {
    const usual = loadConfig(PUBLIC);
    expect(usual.signInPerMinute).toBe(10);
    expect(usual.requestsPerSecond).toBeUndefined();
    expect(
      loadConfig({ ...PUBLIC, PILOT_SIGN_IN_PER_MINUTE: '120', PILOT_REQUESTS_PER_SECOND: '100' }),
    ).toMatchObject({ signInPerMinute: 120, requestsPerSecond: 100 });
  });

  it.each(['0', '-5', '2.5', 'many'])('refuses %s requests a second', (value) => {
    expect(() => loadConfig({ ...PUBLIC, PILOT_REQUESTS_PER_SECOND: value })).toThrow(
      'PILOT_REQUESTS_PER_SECOND must be a positive whole number.',
    );
  });
});

describe('Settings for storage in folders', () => {
  it('runs a public server on PostgreSQL and two folders, with no cloud settings', () => {
    const config = loadConfig({ ...PUBLIC, PILOT_ENDS_AT: '2027-05-31T18:29:00Z' });
    expect(config.storage).toEqual({
      kind: 'durable',
      databaseUrl: 'postgres://pilot@postgres:5432/pilot',
      schema: 'pilot',
      files: { dir: resolve('/data/files'), minFreeBytes: 2_000_000_000 },
      backup: { dir: resolve('/data/backups'), everyHours: 24, keep: 14 },
    });
    expect(config.hosting).toEqual({
      operator: { name: 'Campus Apps Team', contact: 'recall@iitgn.ac.in' },
      endsAt: '2027-05-31T18:29:00Z',
    });
    expect(loadConfig({ ...PUBLIC, PILOT_MIN_FREE_BYTES: '0' }).storage).toMatchObject({
      files: { minFreeBytes: 0 },
    });
  });

  it.each([
    'PILOT_BLOB_ACCOUNT_URL',
    'PILOT_BLOB_CONNECTION_STRING',
    'PILOT_BLOB_CONTAINER',
    'PILOT_MANAGED_IDENTITY_CLIENT_ID',
    'PILOT_BACKUP_CONTAINER',
  ])('refuses folders together with %s', (name) => {
    expect(() => loadConfig({ ...PUBLIC, [name]: 'x' })).toThrow(`remove ${name}`);
  });

  it.each([
    ['folders without a database', without(PUBLIC, 'PILOT_DATABASE_URL'), /PILOT_DATABASE_URL/],
    ['originals without a backup folder', without(PUBLIC, 'PILOT_BACKUP_DIR'), /PILOT_BACKUP_DIR/],
    ['a relative path', { ...PUBLIC, PILOT_FILES_DIR: 'files' }, /full path/],
    ['one folder for both', { ...PUBLIC, PILOT_BACKUP_DIR: '/data/files/' }, /separate folders/],
    [
      'backups inside the originals',
      { ...PUBLIC, PILOT_BACKUP_DIR: '/data/files/backups' },
      /separate folders/,
    ],
    [
      'originals inside the folder served to everyone',
      { ...PUBLIC, PILOT_FILES_DIR: '/app/dist/files' },
      /separate folders/,
    ],
    ['the whole disk', { ...PUBLIC, PILOT_FILES_DIR: '/' }, /separate folders/],
    [
      'a free-space limit that is no number',
      { ...PUBLIC, PILOT_MIN_FREE_BYTES: '2GB' },
      /MIN_FREE/,
    ],
    [
      'a backup folder without folder storage',
      without(PUBLIC, 'PILOT_FILES_DIR'),
      /PILOT_BACKUP_DIR only applies with PILOT_FILES_DIR/,
    ],
  ])('refuses %s', (_name, env, message) => {
    expect(() => loadConfig(env)).toThrow(message);
  });

  it('names both ways to store data when a public server has none', () => {
    const env = without(PUBLIC, 'PILOT_DATABASE_URL', 'PILOT_FILES_DIR', 'PILOT_BACKUP_DIR');
    expect(() => loadConfig(env)).toThrow(/PILOT_FILES_DIR.*PILOT_BLOB_ACCOUNT_URL/);
  });
});

describe('Who runs the server', () => {
  it('has to be said on a public server that keeps files in its own folders', () => {
    const anonymous = without(PUBLIC, 'PILOT_OPERATOR_NAME', 'PILOT_OPERATOR_CONTACT');
    expect(() => loadConfig(anonymous)).toThrow(/PILOT_OPERATOR_NAME and PILOT_OPERATOR_CONTACT/);
    // A developer's own machine has no students to tell.
    const local = { ...FOLDERS, PILOT_DEV_KEY_FILE: '/tmp/k.pem' };
    expect(loadConfig(local).hosting).toBeUndefined();
  });

  it.each([
    ['a name without a contact', { PILOT_OPERATOR_CONTACT: '' }],
    ['a contact without a name', { PILOT_OPERATOR_NAME: ' ' }],
    ['a contact that is no email address', { PILOT_OPERATOR_CONTACT: 'ask in the office' }],
    ['a name on two lines', { PILOT_OPERATOR_NAME: 'Campus\nApps' }],
    ['a date without a time', { PILOT_ENDS_AT: '2027-05-31' }],
    ['a time that is not UTC', { PILOT_ENDS_AT: '2027-05-31T23:59:00+05:30' }],
    ['a day that does not exist', { PILOT_ENDS_AT: '2027-02-30T10:00:00Z' }],
  ])('refuses %s', (_name, over) => {
    expect(() => loadConfig({ ...PUBLIC, ...over })).toThrow(/PILOT_(OPERATOR|ENDS_AT)/);
  });

  it('lets the Azure pilot announce an end date on its own', () => {
    const azure = {
      ...without(PUBLIC, ...Object.keys(FOLDERS), ...Object.keys(OPERATOR)),
      PILOT_DATABASE_URL: 'postgres://pilot@db.internal:5432/pilot',
      PILOT_BLOB_ACCOUNT_URL: 'https://anyrecallpilot.blob.core.windows.net',
    };
    expect(loadConfig(azure)).not.toHaveProperty('hosting');
    expect(loadConfig({ ...azure, PILOT_ENDS_AT: '2027-05-31T18:29:00Z' }).hosting).toEqual({
      endsAt: '2027-05-31T18:29:00Z',
    });
  });
});

describe('Opening the folders', () => {
  let base: string;
  let storage: DurableStorage;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'anyrecall-open-'));
    await mkdir(join(base, 'files'));
    await mkdir(join(base, 'backups'));
    storage = loadConfig({
      ...PUBLIC,
      PILOT_FILES_DIR: join(base, 'files'),
      PILOT_BACKUP_DIR: join(base, 'backups'),
      PILOT_MIN_FREE_BYTES: '0',
    }).storage as DurableStorage;
  });
  afterEach(() => rm(base, { recursive: true, force: true }));
  const start = (databaseIsEmpty: boolean) =>
    openObjectStores(storage, async () => databaseIsEmpty);

  it('starts a new installation once, and then recognises it', async () => {
    const { objects, backups } = await start(true);
    await backups.put('database/first', new Uint8Array(1));
    // Restarted before anyone used it, then after.
    await start(true);
    await objects.put('google:1/1/x/original', new Uint8Array(3));
    const again = await start(false);
    expect(await again.objects.list('')).toEqual(['google:1/1/x/original']);
  });

  it('refuses to start with data in the database and an unmounted folder', async () => {
    await start(true);
    await rm(join(base, 'files', MARKER));
    await expect(start(false)).rejects.toThrow(/PILOT_FILES_DIR.*right disk mounted/);
    await writeFile(join(base, 'files', MARKER), '');
    await rm(join(base, 'backups', MARKER));
    await expect(start(false)).rejects.toThrow(/PILOT_BACKUP_DIR.*right disk mounted/);
  });

  it('refuses to start with originals on disk and an empty database', async () => {
    const { objects } = await start(true);
    await objects.put('google:1/1/x/original', new Uint8Array(3));
    await expect(start(true)).rejects.toThrow(/restore a database backup before the first start/);
  });

  it('refuses folders that were swapped, also for the backup command', async () => {
    await start(true);
    const { files, backup } = storage as Extract<DurableStorage, { files: unknown }>;
    storage = {
      ...storage,
      files: { ...files, dir: backup.dir },
      backup: { ...backup, dir: files.dir },
    } as DurableStorage;
    const swapped = /PILOT_FILES_DIR .* is the folder of PILOT_BACKUP_DIR.*swapped/;
    await expect(start(false)).rejects.toThrow(swapped);
    await expect(openOriginals(storage)).rejects.toThrow(swapped);
    await expect(openBackups(storage)).rejects.toThrow(/PILOT_BACKUP_DIR .* PILOT_FILES_DIR/);
  });

  it('gives the backup command only folders that are already in use', async () => {
    await expect(openBackups(storage)).rejects.toThrow(/PILOT_BACKUP_DIR/);
    await expect(openOriginals(storage)).rejects.toThrow(/PILOT_FILES_DIR/);
    await start(true);
    await expect(openBackups(storage)).resolves.toBeDefined();
    await expect(openOriginals(storage)).resolves.toBeDefined();
  });

  it.skipIf(process.platform === 'win32')('sees through links to the same place', async () => {
    await rm(join(base, 'backups'), { recursive: true });
    await symlink(join(base, 'files'), join(base, 'backups'));
    await expect(start(true)).rejects.toThrow(/same place/);
  });
});

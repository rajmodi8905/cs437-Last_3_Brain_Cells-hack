/// <reference types="node" />
// P16: originals in ordinary folders keep the same guarantees as Azure Blob, and a folder that
// is not the right one is refused. Runs everywhere; no Docker and no account needed.
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileObjectStore, MARKER, foldersOverlap } from '../server/files';
import { StorageFullError } from '../server/store';

const posix = process.platform !== 'win32';
let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'anyrecall-files-'));
});
afterEach(() => rm(base, { recursive: true, force: true }));

const folder = async (name = 'files') => {
  await mkdir(join(base, name), { recursive: true });
  return join(base, name);
};
const open = async (dir?: string, minFreeBytes?: number) =>
  FileObjectStore.open({
    dir: dir ?? (await folder()),
    setting: 'PILOT_FILES_DIR',
    create: true,
    minFreeBytes,
  });
const bytes = (length: number, seed = 1) =>
  Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);
/** Every file under the folder, as paths relative to it. */
const filesIn = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();

describe('ObjectStore: folders on this server', () => {
  // The same cases as pilot/tests/store-conformance.test.ts runs on memory and Azure Blob.
  it('stores, reads whole and in ranges, overwrites and deletes', async () => {
    const objects = await open();
    expect(await objects.get('missing')).toBeUndefined();
    await objects.put('a/b', bytes(1000));
    expect(await objects.get('a/b')).toEqual(bytes(1000));
    expect(await objects.get('a/b', { start: 10, end: 19 })).toEqual(bytes(1000).slice(10, 20));
    await objects.put('a/b', bytes(5, 7));
    expect(await objects.get('a/b')).toEqual(bytes(5, 7));
    await objects.delete('a/b');
    expect(await objects.get('a/b')).toBeUndefined();
    await objects.delete('a/b');
  });

  it('lists keys under a prefix in order', async () => {
    const objects = await open();
    for (const key of ['b/2', 'a/1', 'b/1', 'b10/x', 'b/c/3']) await objects.put(key, bytes(3));
    expect(await objects.list('b/')).toEqual(['b/1', 'b/2', 'b/c/3']);
    expect(await objects.list('b')).toEqual(['b/1', 'b/2', 'b/c/3', 'b10/x']);
    expect(await objects.list('b/c/3')).toEqual(['b/c/3']);
    expect(await objects.list('zzz/')).toEqual([]);
    expect(await objects.list('')).toHaveLength(5);
  });

  it('joins parts into one object in order', async () => {
    const objects = await open();
    const parts = [bytes(300, 1), bytes(300, 2), bytes(17, 3)];
    for (const [n, part] of parts.entries()) await objects.put(`staging/u/${n}`, part);
    await objects.compose('final', ['staging/u/0', 'staging/u/1', 'staging/u/2']);
    const joined = new Uint8Array([...parts[0], ...parts[1], ...parts[2]]);
    expect(await objects.get('final')).toEqual(joined);
    expect(await objects.get('final', { start: 295, end: 305 })).toEqual(joined.slice(295, 306));
  });

  it('answers an empty object as present, which the backup check relies on', async () => {
    const objects = await open();
    await objects.put('empty', new Uint8Array());
    expect(await objects.get('empty', { start: 0, end: 0 })).toEqual(new Uint8Array());
    expect(await objects.get('empty', { start: 5, end: 9 })).toEqual(new Uint8Array());
  });

  it('keeps everything when the server opens the folder again', async () => {
    const dir = await folder();
    await (await open(dir)).put('google:1/1/x/original', bytes(4000));
    const again = await FileObjectStore.open({ dir, setting: 'PILOT_FILES_DIR' });
    expect(await again.get('google:1/1/x/original')).toEqual(bytes(4000));
    expect(await again.isEmpty()).toBe(false);
  });
});

describe('Keys as file names', () => {
  it('stores real key shapes, capitals and any other text, and lists them back exactly', async () => {
    const objects = await open();
    const keys = [
      `google:104857600000000000000/1/${randomUUID()}/original`,
      `google:104857600000000000000/1/${randomUUID()}/index`,
      `wa:919900000000/2/${randomUUID()}/sealed`,
      'google:dev-ABC/1/x/original',
      'google:dev-abc/1/x/original',
      'google:हिन्दी 100% ok?*"<>|\\/1/x/original',
      'database/2026-12-26T14-24-05Z.jsonl.gz',
      `staging/${randomUUID()}/12`,
    ];
    for (const [n, key] of keys.entries()) await objects.put(key, bytes(10, n));
    for (const [n, key] of keys.entries()) expect(await objects.get(key)).toEqual(bytes(10, n));
    expect(await objects.list('')).toEqual([...keys].sort());
    // Only characters that every filesystem accepts, and no names that differ only in case.
    const names = await readdir(objects.root, { recursive: true });
    const stored = names.filter((name) => !name.startsWith('.'));
    for (const name of stored) expect(name).toMatch(/^[a-z0-9_.%A-F/\\-]+$/);
    expect(new Set(stored.map((name) => name.toLowerCase())).size).toBe(stored.length);
  });

  it.each(['', '/etc/passwd', '../outside', 'a/../../outside', 'a//b', 'a/.', '.', '..', 'a/'])(
    'refuses %j as a key for every operation',
    async (key) => {
      const objects = await open();
      await expect(objects.put(key, bytes(1))).rejects.toThrow(/key/);
      await expect(objects.get(key)).rejects.toThrow(/key/);
      await expect(objects.delete(key)).rejects.toThrow(/key/);
      await expect(objects.compose(key, [])).rejects.toThrow(/key/);
      expect(await filesIn(base)).toEqual([join('files', MARKER)]);
    },
  );

  it('never lets a key reach its own marker or unfinished writes', async () => {
    const objects = await open();
    const marker = await readFile(join(objects.root, MARKER), 'utf8');
    await objects.put(MARKER, bytes(3));
    await objects.put('.tmp/x', bytes(3));
    await objects.delete(MARKER);
    await objects.delete('.tmp/x');
    expect(await readFile(join(objects.root, MARKER), 'utf8')).toBe(marker);
    expect(await objects.isEmpty()).toBe(true);
  });

  it('refuses a key that is too long for a file name instead of cutting it', async () => {
    const objects = await open();
    await expect(objects.put(`google:${'A'.repeat(100)}/1/x`, bytes(1))).rejects.toThrow(/long/);
  });

  it.skipIf(!posix)('keeps files private to the server user', async () => {
    const objects = await open();
    await objects.put('google:1/1/x/original', bytes(3));
    const at = (...parts: string[]) => stat(join(objects.root, ...parts));
    expect((await at('google%3A1', '1', 'x', 'original')).mode & 0o777).toBe(0o600);
    expect((await at('google%3A1')).mode & 0o777).toBe(0o700);
    expect((await at('.tmp')).mode & 0o777).toBe(0o700);
  });
});

describe('Links inside the storage folder', () => {
  it.skipIf(!posix)('are never followed out of it', async () => {
    const objects = await open();
    const outside = await folder('outside');
    await writeFile(join(outside, 'secret'), 'not ours');
    await objects.put('a/kept', bytes(3));
    await symlink(join(outside, 'secret'), join(objects.root, 'a', 'link'));
    await symlink(outside, join(objects.root, 'linked'));

    await expect(objects.get('a/link')).rejects.toThrow();
    await expect(objects.get('linked/secret')).rejects.toThrow(/link/);
    await expect(objects.put('linked/new', bytes(3))).rejects.toThrow(/link/);
    await expect(objects.delete('linked/secret')).rejects.toThrow(/link/);
    await expect(objects.list('linked/')).rejects.toThrow(/link/);
    expect(await objects.list('')).toEqual(['a/kept']);
    // Deleting the name removes the link, never what it points at.
    await objects.delete('a/link');
    expect(await filesIn(outside)).toEqual(['secret']);
  });
});

describe('Interrupted and refused writes', () => {
  it('keeps the old object when joining parts fails, and leaves nothing behind', async () => {
    const objects = await open();
    await objects.put('final', bytes(50));
    await objects.put('staging/u/0', bytes(40, 2));
    await expect(objects.compose('final', ['staging/u/0', 'staging/u/1'])).rejects.toThrow(
      'Missing part staging/u/1',
    );
    expect(await objects.get('final')).toEqual(bytes(50));
    expect(await readdir(join(objects.root, '.tmp'))).toEqual([]);
  });

  it('stops taking files while the disk is nearly full, but still reads and deletes', async () => {
    const dir = await folder();
    await (await open(dir)).put('a/b', bytes(10));
    const full = await FileObjectStore.open({
      dir,
      setting: 'PILOT_FILES_DIR',
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });
    await expect(full.put('a/b', bytes(10, 9))).rejects.toThrow(StorageFullError);
    await expect(full.compose('a/c', ['a/b'])).rejects.toThrow(StorageFullError);
    expect(await full.get('a/b')).toEqual(bytes(10));
    await full.delete('a/b');
    expect(await full.list('')).toEqual([]);
  });

  it('hides unfinished writes, and sweeps only the ones a crash left long ago', async () => {
    const dir = await folder();
    await open(dir);
    await writeFile(join(dir, '.tmp', 'old'), 'half');
    await writeFile(join(dir, '.tmp', 'recent'), 'half');
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    await utimes(join(dir, '.tmp', 'old'), twoDaysAgo, twoDaysAgo);
    const again = await FileObjectStore.open({ dir, setting: 'PILOT_FILES_DIR' });
    expect(await again.list('')).toEqual([]);
    expect(await again.isEmpty()).toBe(true);
    // The backup command may be writing next to the running server.
    expect(await readdir(join(dir, '.tmp'))).toEqual(['recent']);
  });

  it('leaves one complete value when two writes of a key overlap', async () => {
    const objects = await open();
    const values = Array.from({ length: 12 }, (_, n) => bytes(200_000, n));
    await Promise.all(values.map((value) => objects.put('google:1/1/x/index', value)));
    const kept = await objects.get('google:1/1/x/index');
    expect(values.some((value) => Buffer.from(value).equals(Buffer.from(kept!)))).toBe(true);
  });
});

describe('Deleting', () => {
  it('removes emptied folders, so nothing of a removed library is left on disk', async () => {
    const objects = await open();
    await objects.put('google:1/1/x/original', bytes(3));
    await objects.put('google:1/1/x/index', bytes(3));
    await objects.put('google:2/1/y/original', bytes(3));
    await objects.delete('google:1/1/x/original');
    expect(await objects.list('google:1/')).toEqual(['google:1/1/x/index']);
    await objects.delete('google:1/1/x/index');
    const left = (await readdir(objects.root)).filter((name) => !name.startsWith('.'));
    expect(left).toEqual(['google%3A2']);
  });

  it('does not mistake a folder of other keys for an object', async () => {
    const objects = await open();
    await objects.put('a/b/c', bytes(3));
    await objects.delete('a/b');
    expect(await objects.get('a/b')).toBeUndefined();
    expect(await objects.get('a/b/c/d')).toBeUndefined();
    await objects.delete('a/b/c/d');
    expect(await objects.get('a/b/c')).toEqual(bytes(3));
  });

  it('never loses a file saved while the last one in its folder is deleted', async () => {
    const objects = await open();
    for (let round = 0; round < 40; round++) {
      await objects.put('u/1/old', bytes(20));
      await Promise.all([objects.delete('u/1/old'), objects.put('u/1/new', bytes(20, round))]);
      expect(await objects.get('u/1/new')).toEqual(bytes(20, round));
      await objects.delete('u/1/new');
    }
  }, 30_000);
});

describe('The right folder', () => {
  const openExisting = (dir: string) => FileObjectStore.open({ dir, setting: 'PILOT_FILES_DIR' });

  it('refuses a folder that should be in use but is not marked, such as a lost disk', async () => {
    const dir = await folder();
    await expect(openExisting(dir)).rejects.toThrow(/PILOT_FILES_DIR.*right disk mounted/);
    expect(await readdir(dir)).toEqual([]);
    // What the message says to do when it really is the folder.
    await writeFile(join(dir, MARKER), '');
    await expect(openExisting(dir)).resolves.toBeDefined();
  });

  it('starts a new store only in an empty folder, or at the top of a fresh disk', async () => {
    const disk = await folder('disk');
    await mkdir(join(disk, 'lost+found'));
    expect(await (await open(disk)).isEmpty()).toBe(true);
    const used = await folder('used');
    await writeFile(join(used, 'Thesis.docx'), 'mine');
    await expect(open(used)).rejects.toThrow(/other files/);
    expect(await readdir(used)).toEqual(['Thesis.docx']);
  });

  it('refuses a path that is missing or not a folder', async () => {
    await expect(open(join(base, 'nowhere'))).rejects.toThrow(/existing folder/);
    await writeFile(join(base, 'file'), '');
    await expect(open(join(base, 'file'))).rejects.toThrow(/existing folder/);
  });

  it.skipIf(!posix || process.getuid?.() === 0)(
    'says which setting and which user when the folder is not writable',
    async () => {
      const dir = await folder();
      await writeFile(join(dir, MARKER), '');
      await import('node:fs/promises').then((fs) => fs.chmod(dir, 0o500));
      await expect(openExisting(dir)).rejects.toThrow(
        new RegExp(`user ID ${process.getuid!()}\\) cannot write to PILOT_FILES_DIR`),
      );
      await import('node:fs/promises').then((fs) => fs.chmod(dir, 0o700));
    },
  );

  it('knows when one folder lies inside another', () => {
    expect(foldersOverlap('/srv/a', '/srv/a')).toBe(true);
    expect(foldersOverlap('/srv/a', '/srv/a/b')).toBe(true);
    expect(foldersOverlap('/srv/a/b', '/srv/a')).toBe(true);
    expect(foldersOverlap('/', '/srv/a')).toBe(true);
    expect(foldersOverlap('/srv/a', '/srv/ab')).toBe(false);
    expect(foldersOverlap('/srv/a', '/srv/..a')).toBe(false);
  });
});

/// <reference types="node" />
// P16: what folder storage does when the disk fails it. The faults are injected at the file
// system boundary, because a full disk or a power cut cannot be produced on demand.
import { mkdtemp, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileObjectStore } from '../server/files';
import { StorageFullError } from '../server/store';

const disk = vi.hoisted(() => ({
  /** Fails a write after this many bytes, with this error code. */
  failWrite: undefined as { after: number; code: string } | undefined,
  beforeRename: undefined as ((to: string) => Promise<void>) | undefined,
  /** Runs once, right after a file got its name. */
  afterRename: undefined as (() => Promise<void>) | undefined,
  /** Runs once, right after a folder could not be removed because it is not empty. */
  folderStays: undefined as (() => Promise<void>) | undefined,
  /** Runs once, right after a folder was read. */
  afterRead: undefined as (() => Promise<void>) | undefined,
  /** What reached the disk, in order: `sync <path>` and `rename <path>`. */
  log: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof fs.open = async (path, ...rest) => {
    const file = await fs.open(path, ...rest);
    const { sync, writeFile } = file;
    file.sync = async () => {
      await sync.call(file);
      disk.log.push(`sync ${String(path)}`);
    };
    file.writeFile = async (data) => {
      const fault = disk.failWrite;
      if (!fault) return writeFile.call(file, data);
      await writeFile.call(file, (data as Uint8Array).subarray(0, fault.after));
      throw Object.assign(new Error('write failed'), { code: fault.code });
    };
    return file;
  };
  const rename: typeof fs.rename = async (from, to) => {
    await disk.beforeRename?.(String(to));
    await fs.rename(from, to);
    disk.log.push(`rename ${String(to)}`);
    await once('afterRename');
  };
  const once = async (moment: 'afterRename' | 'folderStays' | 'afterRead') => {
    const meanwhile = disk[moment];
    disk[moment] = undefined;
    await meanwhile?.();
  };
  const rmdir: typeof fs.rmdir = (path) =>
    fs.rmdir(path).catch(async (cause: unknown) => {
      await once('folderStays');
      throw cause;
    });
  const readdir = async (...args: Parameters<typeof fs.readdir>) => {
    const entries = await fs.readdir(...args);
    await once('afterRead');
    return entries;
  };
  return { ...fs, open, rename, rmdir, readdir };
});

let root: string;
let objects: FileObjectStore;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'anyrecall-faults-')));
  objects = await FileObjectStore.open({ dir: root, setting: 'PILOT_FILES_DIR', create: true });
  disk.log = [];
});
afterEach(async () => {
  disk.failWrite = undefined;
  disk.beforeRename = undefined;
  disk.afterRename = undefined;
  disk.folderStays = undefined;
  disk.afterRead = undefined;
  await rm(root, { recursive: true, force: true });
});
const text = (value: string) => new TextEncoder().encode(value);
const unfinished = () => readdir(join(root, '.tmp'));

describe('A disk that fails in the middle of a write', () => {
  it.each(['ENOSPC', 'EDQUOT'])(
    'reports %s as a full disk and keeps the old file',
    async (code) => {
      await objects.put('a/b', text('the old and complete value'));
      disk.failWrite = { after: 5, code };
      await expect(objects.put('a/b', text('a newer value'))).rejects.toThrow(StorageFullError);
      await expect(objects.compose('a/b', ['a/b'])).rejects.toThrow(StorageFullError);
      expect(await objects.get('a/b')).toEqual(text('the old and complete value'));
      expect(await unfinished()).toEqual([]);
      disk.failWrite = undefined;
      await objects.put('a/b', text('a newer value'));
      expect(await objects.get('a/b')).toEqual(text('a newer value'));
    },
  );

  it('does not call another disk error a full disk', async () => {
    disk.failWrite = { after: 5, code: 'EIO' };
    const failure = await objects.put('a/b', text('a value')).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'EIO' });
    expect(failure).not.toBeInstanceOf(StorageFullError);
    expect(await objects.get('a/b')).toBeUndefined();
    expect(await unfinished()).toEqual([]);
  });
});

describe('A folder that disappears while a file is saved into it', () => {
  it('is made again, because deleting its last file had just removed it', async () => {
    let times = 0;
    disk.beforeRename = async (to) => {
      if (times++ < 2) await rmdir(dirname(to));
    };
    await objects.put('u/1/new', text('kept'));
    expect(times).toBe(3);
    expect(await objects.get('u/1/new')).toEqual(text('kept'));
  });

  it('gives up with the real error when it keeps disappearing', async () => {
    disk.beforeRename = (to) => rmdir(dirname(to));
    await expect(objects.put('u/1/new', text('lost'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await unfinished()).toEqual([]);
  });
});

describe('Two requests in one folder at the same moment', () => {
  it('lets a delete succeed when the next one removes the emptied folder', async () => {
    await objects.put('u/1/a', text('one'));
    await objects.put('u/1/b', text('two'));
    let second: Promise<void> | undefined;
    disk.folderStays = () => (second = objects.delete('u/1/b'));
    await objects.delete('u/1/a');
    expect(second).toBeDefined();
    await second;
    expect(await objects.isEmpty()).toBe(true);
  });

  it('lists the other files when a folder goes with its last one', async () => {
    for (const key of ['u/1/a', 'u/2/b', 'u/3/c']) await objects.put(key, text('value'));
    // The second folder that is read is `u`. Its folder `2` goes before that one is read.
    disk.afterRead = async () => {
      disk.afterRead = () => objects.delete('u/2/b');
    };
    expect((await objects.list('')).sort()).toEqual(['u/1/a', 'u/3/c']);
  });

  it('lets a save succeed when the file is deleted right after', async () => {
    let deleted: Promise<void> | undefined;
    disk.afterRename = () => (deleted = objects.delete('u/1/new'));
    await objects.put('u/1/new', text('short-lived'));
    expect(deleted).toBeDefined();
    await deleted;
    expect(await objects.isEmpty()).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('A power cut', () => {
  const at = (...parts: string[]) => join(root, ...parts);

  it('finds the whole file on disk before its name appears, and the name after', async () => {
    await objects.put('google:1/7/original', text('value'));
    const file = at('google%3A1', '7', 'original');
    const temp = disk.log[0];
    expect(temp).toMatch(/^sync .*\.tmp/);
    // Each new folder's name is made durable in its parent, then the file's own name.
    expect(disk.log.slice(1)).toEqual([
      `sync ${at('google%3A1')}`,
      `sync ${root}`,
      `rename ${file}`,
      `sync ${at('google%3A1', '7')}`,
    ]);
  });

  it('does not bring a deleted file back', async () => {
    await objects.put('google:1/7/original', text('value'));
    await objects.put('google:1/8/original', text('value'));
    disk.log = [];
    await objects.delete('google:1/7/original');
    // The folder `7` went with its last file, so the surviving parent is what is written out.
    expect(disk.log).toEqual([`sync ${at('google%3A1')}`]);
  });
});

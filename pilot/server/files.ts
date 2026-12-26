/// <reference types="node" />
// ObjectStore in ordinary folders on the server's own disk, for hosting without a cloud account
// (docs/pilot/campus-hosting.md). A key always holds its complete old bytes or its complete new
// bytes, also after a crash or a full disk: every write goes to a temporary file first, reaches
// the disk, and is then renamed into place.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { StorageFullError, type ObjectStore } from './store';

/** Proves that this is the storage folder and not, say, the empty mount point of a lost disk. */
export const MARKER = '.anyrecall-store';
/** Names the setting: in a container, two settings can lead to one folder without a sign of it. */
const markerText = (setting: string) =>
  `AnyRecall keeps files in this folder (${setting}). This file tells the server that the right\n` +
  'disk is mounted. Do not delete it, and copy it along when you copy the folder.\n';
/** Unfinished writes. In the same folder as the rest, so that renaming out of it is atomic. */
const TEMP = '.tmp';
/** Another process (the backup command) may be writing, so only clearly dead files are swept. */
const STALE_TEMP_MS = 24 * 3600_000;
/** Most filesystems allow a name of at most this many bytes. */
const MAX_NAME_BYTES = 255;
// Absent on Windows, where the pilot is only developed.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const code = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;
const isMissing = (cause: unknown) => code(cause) === 'ENOENT' || code(cause) === 'ENOTDIR';
const isFull = (cause: unknown) => code(cause) === 'ENOSPC' || code(cause) === 'EDQUOT';

/**
 * One part of a key as a file name. Anything but `a-z 0-9 _ - .` is written as %XX, including
 * capitals, so keys that differ only in case stay apart on filesystems that ignore it, and a
 * leading dot, so no key can name the marker or the temporary folder.
 */
function encodeName(part: string) {
  let name = '';
  for (const byte of Buffer.from(part, 'utf8')) {
    const char = String.fromCharCode(byte);
    name +=
      /[a-z0-9_-]/.test(char) || (char === '.' && name)
        ? char
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return name;
}

/** The key part a file name stands for; undefined for names this store did not write. */
function decodeName(name: string) {
  const bytes: number[] = [];
  for (let at = 0; at < name.length; at++) {
    if (name[at] === '%') {
      bytes.push(Number.parseInt(name.slice(at + 1, at + 3), 16));
      at += 2;
    } else bytes.push(name.charCodeAt(at));
  }
  const part = Buffer.from(bytes).toString('utf8');
  return encodeName(part) === name ? part : undefined;
}

/** Makes a folder's own entries (new, renamed or removed names) survive a power cut. */
async function syncFolder(path: string) {
  // Windows cannot open a folder for this.
  if (process.platform === 'win32') return;
  const folder = await open(path, constants.O_RDONLY);
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/**
 * The same, for a folder that another request may have emptied and removed since. That request
 * makes the removal durable, and with it all that happened in the folder.
 */
const syncFolderIfLeft = (path: string) =>
  syncFolder(path).catch((cause: unknown) => {
    if (!isMissing(cause)) throw cause;
  });

export interface FileStoreOptions {
  /** An existing folder. It is never created here: a missing one means a missing disk. */
  dir: string;
  /** The setting that named the folder, for error messages. */
  setting: string;
  /** Start a new store when the folder is empty; otherwise a folder without a marker is refused. */
  create?: boolean;
  /** New files are refused while the disk has less free space than this. */
  minFreeBytes?: number;
}

/** True when one folder is the other or lies inside it. */
export function foldersOverlap(a: string, b: string) {
  const inside = (child: string, parent: string) => {
    const path = relative(parent, child);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  return inside(a, b) || inside(b, a);
}

export class FileObjectStore implements ObjectStore {
  private constructor(
    /** The folder's real path, with links resolved. */
    readonly root: string,
    private minFreeBytes: number,
  ) {}

  static async open({ dir, setting, create, minFreeBytes = 0 }: FileStoreOptions) {
    let root: string;
    try {
      root = await realpath(dir);
      if (!(await lstat(root)).isDirectory()) throw new Error('not a folder');
    } catch {
      throw new Error(`${setting} must name an existing folder; ${dir} is not one.`);
    }
    const store = new FileObjectStore(root, minFreeBytes);
    try {
      const marker = await store.readMarker();
      const owner = marker && /\((PILOT_\w+)\)/.exec(marker)?.[1];
      if (owner && owner !== setting)
        throw new Error(
          `${setting} (${dir}) is the folder of ${owner}. Are the two swapped, or do both lead ` +
            'to the same place?',
        );
      if (marker === undefined) {
        if (!create)
          throw new Error(
            `${setting} (${dir}) has no ${MARKER} file, but it should already be in use. ` +
              'Is the right disk mounted? If this really is the folder, create that file in it.',
          );
        // A disk's own top folder holds `lost+found`; anything else is not ours to take over.
        if ((await readdir(root)).some((name) => name !== 'lost+found'))
          throw new Error(
            `${setting} (${dir}) holds other files. A new installation needs an empty folder.`,
          );
        await store.mark(setting);
      }
      await mkdir(join(root, TEMP), { recursive: true, mode: 0o700 });
      await store.sweepTemp();
    } catch (cause) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(code(cause) ?? '')) throw cause;
      const user = process.getuid ? ` (user ID ${process.getuid()})` : '';
      throw new Error(`The server${user} cannot write to ${setting} (${dir}).`, { cause });
    }
    return store;
  }

  async put(key: string, bytes: Uint8Array) {
    await this.write(key, (file) => file.writeFile(bytes));
  }

  async get(key: string, range?: { start: number; end: number }) {
    const file = await this.openObject(this.pathOf(key));
    if (!file) return undefined;
    try {
      const { size } = await file.stat();
      const start = range?.start ?? 0;
      const end = range ? Math.min(range.end + 1, size) : size;
      const bytes = new Uint8Array(Math.max(0, end - start));
      for (let at = 0; at < bytes.length;) {
        const { bytesRead } = await file.read(bytes, at, bytes.length - at, start + at);
        if (!bytesRead) throw new Error(`${key} is shorter on disk than its size.`);
        at += bytesRead;
      }
      return bytes;
    } finally {
      await file.close();
    }
  }

  async delete(key: string) {
    const path = this.pathOf(key);
    try {
      await this.refuseLinks(dirname(path));
      await unlink(path);
    } catch (cause) {
      if (isMissing(cause)) return;
      // A folder of other keys, so there is no object with this one.
      const found = await lstat(path).catch(() => undefined);
      if (found?.isDirectory()) return;
      throw cause;
    }
    // Emptied folders go too, so nothing of a removed library is left, not even its name.
    let folder = dirname(path);
    for (; folder !== this.root; folder = dirname(folder)) {
      try {
        await rmdir(folder);
      } catch (cause) {
        if (!isMissing(cause)) break;
      }
    }
    await syncFolderIfLeft(folder);
  }

  async compose(target: string, parts: string[]) {
    await this.write(target, async (file) => {
      for (const key of parts) {
        const part = await this.get(key);
        if (!part) throw new Error(`Missing part ${key}`);
        // Continues where the last part ended.
        await file.writeFile(part);
      }
    });
  }

  async list(prefix: string) {
    const keys: string[] = [];
    const walk = async (folder: string, before: string) => {
      // A folder can go with its last file after its parent was read; the others are still there.
      const entries = await readdir(folder, { withFileTypes: true }).catch((cause: unknown) => {
        if (!isMissing(cause)) throw cause;
        return [];
      });
      for (const entry of entries) {
        // Skips the marker, unfinished writes, and what the system keeps on a disk (lost+found).
        const part = decodeName(entry.name);
        if (part === undefined || !(before + part).startsWith(prefix)) continue;
        if (entry.isDirectory()) await walk(join(folder, entry.name), `${before}${part}/`);
        else if (entry.isFile()) keys.push(before + part);
      }
    };
    // `a/b` looks in the folder `a` for names that start with `b`.
    const parent = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    try {
      const folder = parent ? this.pathOf(parent.slice(0, -1)) : this.root;
      await this.refuseLinks(folder);
      await walk(folder, parent);
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
    }
    return keys.sort();
  }

  /** True when nothing is stored yet, apart from the marker and unfinished writes. */
  async isEmpty() {
    for (const { name } of await readdir(this.root, { withFileTypes: true }))
      if (decodeName(name) !== undefined) return false;
    return true;
  }

  private pathOf(key: string) {
    const parts = key.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..'))
      throw new Error('Not a usable object key.');
    const names = parts.map(encodeName);
    if (names.some((name) => name.length > MAX_NAME_BYTES))
      throw new Error('An object key is too long for this filesystem.');
    return join(this.root, ...names);
  }

  /** Nothing in the store is a link; one put there could lead a read or a delete outside it. */
  private async refuseLinks(folder: string) {
    if ((await realpath(folder)) !== folder)
      throw new Error(`${folder} is a link, which does not belong in the storage folder.`);
  }

  /** The stored file, or undefined when the key has none. */
  private async openObject(path: string): Promise<FileHandle | undefined> {
    let file: FileHandle;
    try {
      await this.refuseLinks(dirname(path));
      file = await open(path, constants.O_RDONLY | NO_FOLLOW);
    } catch (cause) {
      if (isMissing(cause)) return undefined;
      throw cause;
    }
    if ((await file.stat()).isFile()) return file;
    await file.close();
    return undefined;
  }

  /** Fills a temporary file, makes sure it is on the disk, and only then gives it its name. */
  private async write(key: string, fill: (file: FileHandle) => Promise<void>) {
    const path = this.pathOf(key);
    await this.requireSpace();
    const temp = join(this.root, TEMP, randomUUID());
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await fill(file);
        await file.sync();
      } finally {
        await file.close();
      }
      await this.moveInto(temp, path);
    } catch (cause) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw isFull(cause) ? new StorageFullError({ cause }) : cause;
    }
  }

  private async moveInto(temp: string, path: string) {
    const folder = dirname(path);
    for (let tries = 1; ; tries++) {
      try {
        const created = await mkdir(folder, { recursive: true, mode: 0o700 });
        await this.refuseLinks(folder);
        if (created)
          for (let at = folder; at !== this.root; at = dirname(at)) await syncFolder(dirname(at));
        await rename(temp, path);
        break;
      } catch (cause) {
        // Deleting the folder's last object just removed the folder: make it again.
        if (!isMissing(cause) || tries === 5) throw cause;
      }
    }
    await syncFolderIfLeft(folder);
  }

  /** Leaves room for PostgreSQL and whatever else shares the disk. */
  private async requireSpace() {
    if (!this.minFreeBytes) return;
    const { bavail, bsize } = await statfs(this.root);
    if (bavail * bsize < this.minFreeBytes) throw new StorageFullError();
  }

  /** The marker's text, which is empty when an operator made it; undefined without a marker. */
  private async readMarker() {
    const path = join(this.root, MARKER);
    try {
      return (await lstat(path)).isFile() ? await readFile(path, 'utf8') : undefined;
    } catch (cause) {
      if (isMissing(cause)) return undefined;
      throw cause;
    }
  }

  private async mark(setting: string) {
    const file = await open(join(this.root, MARKER), 'w', 0o600);
    try {
      await file.writeFile(markerText(setting));
      await file.sync();
    } finally {
      await file.close();
    }
    await syncFolder(this.root);
  }

  /** Removes what writes interrupted by a crash left behind. */
  private async sweepTemp() {
    const temp = join(this.root, TEMP);
    for (const name of await readdir(temp)) {
      const path = join(temp, name);
      const found = await lstat(path).catch(() => undefined);
      if (found && Date.now() - found.mtimeMs > STALE_TEMP_MS) await rm(path, { force: true });
    }
  }
}

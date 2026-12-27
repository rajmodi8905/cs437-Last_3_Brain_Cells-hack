/// <reference types="node" />
// Many students who send their whole library for the first time at the same moment, and then open
// every file on a second device.
import { createCipheriv, createHash } from 'node:crypto';
import type { CampusServer } from '../campus-e2e/server';
import { sha256 } from '../campus-e2e/server';
import { ApiFailure } from '../client/api';
import { MemoryRemoteIndexStore } from '../client/memory';
import type { LocalItem, LocalLibrary } from '../client/types';
import { INDEX_DIMENSION, PILOT_INDEX_VERSIONS } from '../contract';
import { Answers, diskUse, measuredFetch, watchContainers } from './measure';

export const FILES = 20;
const FILE_BYTES = 2_000_000;
const SEGMENTS = 20;
/** How often the app starts a sync. */
const EVERY_MS = 15_000;
const GIVE_UP_MS = 30 * 60_000;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The same made-up bytes for the same name, so 4 GB of files need no memory. */
function madeUpBytes(name: string, length: number) {
  const key = createHash('sha256').update(name).digest();
  const cipher = createCipheriv('aes-128-ctr', key.subarray(0, 16), key.subarray(16));
  return cipher.update(Buffer.alloc(length));
}
function madeUpFile(name: string) {
  const bytes = madeUpBytes(name, FILE_BYTES);
  bytes.write('%PDF-1.7\n');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}
function madeUpIndex(name: string) {
  return Array.from({ length: SEGMENTS }, (_, n) => {
    const bytes = madeUpBytes(`${name}/${n}`, INDEX_DIMENSION);
    const vector = Float32Array.from(bytes, (byte) => byte - 127.5);
    const norm = Math.hypot(...vector);
    return {
      modality: 'text' as const,
      location: { kind: 'page' as const, page: n + 1 },
      text: `Page ${n + 1} of ${name}. `.repeat(40),
      vector: vector.map((value) => value / norm),
    };
  });
}

/** A student's library, whose files are made again each time they are read. */
class MadeUpLibrary implements LocalLibrary {
  private items: LocalItem[];
  constructor(student: string) {
    this.items = Array.from({ length: FILES }, (_, n) => {
      const title = `${student} file ${String(n + 1).padStart(2, '0')}`;
      return {
        id: title,
        kind: 'pdf' as const,
        title,
        mimeType: 'application/pdf',
        byteLength: FILE_BYTES,
        contentSha256: sha256(madeUpFile(title)),
        createdAt: 1_762_000_000_000 + n,
        status: 'ready' as const,
      };
    });
  }
  /** Title and SHA-256 of every file. */
  files() {
    return this.items.map((item) => `${item.title} ${item.contentSha256}`).sort();
  }
  async listItems() {
    return this.items.map((item) => ({ ...item }));
  }
  async getOriginal(id: string) {
    return madeUpFile(id);
  }
  async getIndex(id: string) {
    return { indexVersion: PILOT_INDEX_VERSIONS[0], segments: madeUpIndex(id) };
  }
  async renameItem(id: string, title: string) {
    this.items.find((item) => item.id === id)!.title = title;
  }
  async deleteItem(id: string) {
    this.items = this.items.filter((item) => item.id !== id);
  }
}

/** Tries again when the server asks to wait or is away, as the student or the app would. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  const giveUp = performance.now() + GIVE_UP_MS;
  for (;;) {
    try {
      return await work();
    } catch (cause) {
      const refused = cause instanceof ApiFailure;
      const wait = refused
        ? cause.status === 429 || cause.status >= 500
        : cause instanceof TypeError;
      if (!wait || performance.now() > giveUp) throw cause;
      await pause(1000 * ((refused && cause.retryAfterSeconds) || 1));
    }
  }
}

/** Runs `meanwhile` once a quarter of all files has arrived, and tells it how many have. */
export async function firstSyncs(
  server: CampusServer,
  students: number,
  meanwhile?: (arrived: () => number) => Promise<void>,
) {
  const names = Array.from({ length: students }, (_, i) => `load-${i + 1}`);
  const cookies = await server.signInMany('load', students);
  const libraries = names.map((name) => new MadeUpLibrary(name));
  const sending = new Answers();
  const reading = new Answers();
  let arrived = 0;
  let trouble: Promise<void> | undefined;
  const measured = measuredFetch(sending);
  const sendingFetch: typeof fetch = async (input, init) => {
    const response = await measured(input, init);
    if (response.ok && String(input).endsWith('/complete')) {
      arrived++;
      if (arrived >= (students * FILES) / 4) trouble ??= meanwhile?.(() => arrived);
    }
    return response;
  };

  const stopWatching = watchContainers(server);
  const started = performance.now();
  /** Resolves to the seconds until everything of this student was in the cloud. */
  const send = async (i: number) => {
    const { engine } = await patiently(() =>
      server.device(cookies[i], { library: libraries[i], fetch: sendingFetch }),
    );
    let done = 0;
    for (;;) {
      const pass = performance.now();
      const { uploaded, indexed, failed } = await engine.runOnce();
      if (uploaded || indexed) done = performance.now() - started;
      // A pass that had nothing left to do. The app would notice 15 seconds later.
      else if (!failed) return done / 1000;
      if (performance.now() - started > GIVE_UP_MS) throw new Error('The sync did not finish.');
      // After a failure the app waits for its next turn; otherwise look at once.
      if (failed) await pause(Math.max(0, EVERY_MS - (performance.now() - pass)));
    }
  };
  const seconds = (await Promise.all(cookies.map((_, i) => send(i)))).sort((a, b) => a - b);
  await trouble;
  const containers = await stopWatching();

  // A second device of every student, all at the same time too.
  const readFrom = performance.now();
  const lost = await Promise.all(
    cookies.map(async (cookie, i) => {
      const remoteIndex = new MemoryRemoteIndexStore();
      const { engine } = await patiently(() =>
        server.device(cookie, { remoteIndex, fetch: measuredFetch(reading) }),
      );
      while ((await engine.runOnce()).failed) await pause(1000);
      const found = new Set<string>();
      for (const item of await engine.catalogue()) {
        const bytes = await patiently(() => engine.download(item.globalId));
        // Without its search index the file could not be found there.
        if (await remoteIndex.get(item.globalId)) found.add(`${item.title} ${sha256(bytes)}`);
      }
      return libraries[i].files().filter((file) => !found.has(file));
    }),
  );
  return {
    students,
    files: students * FILES,
    firstDoneSeconds: Math.round(seconds[0]),
    lastDoneSeconds: Math.round(seconds.at(-1)!),
    ...sending.summary(),
    containers,
    disk: await diskUse(server),
    secondDevices: {
      seconds: Math.round((performance.now() - readFrom) / 1000),
      ...reading.summary(),
    },
    lost: lost.flat(),
  };
}
export type FirstSyncs = Awaited<ReturnType<typeof firstSyncs>>;

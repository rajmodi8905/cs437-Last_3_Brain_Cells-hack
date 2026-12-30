/// <reference types="node" />
// P09, P10 and E4: files that nothing needs any more. They are removed right after the change that
// made them useless, but the storage may not answer just then, or the server may stop. A look once
// a day finds those. It must never take a file that the library has, or that it has again after a
// newer backup is restored. `npm run test:pilot:storage` also runs this with PostgreSQL.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeLeftOverFiles } from '../server/left-over-files';
import { MemoryObjectStore } from '../server/memory';
import { OWNER, index, kinds, start as startAt, version } from './device-helpers';

/** Storage that can be told not to remove a file. */
class FailingObjects extends MemoryObjectStore {
  failing: (key: string) => boolean = () => false;
  override async delete(key: string) {
    if (this.failing(key)) throw new Error('The storage did not answer.');
    await super.delete(key);
  }
}
/** The names of the files, such as `original`. */
const names = (keys: string[]) => keys.map((key) => key.split('/').at(-1)).sort();

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => logged.mockRestore());

describe.each(kinds)('files that nothing needs, $where', ({ open, skip }) => {
  const test = it.skipIf(skip);

  /** A phone that has saved a letter with its search index. */
  async function start() {
    const objects = new FailingObjects();
    const { server, phone, laptop } = await startAt(open, { objects });
    const letter = phone.save('Counselling letter');
    phone.library.setIndex(letter, version, index(3));
    await phone.sync();
    expect(names(await objects.list(''))).toEqual(['index', 'original']);
    const sweep = () => removeLeftOverFiles(server);
    /** Runs `change` while no file can be removed. */
    const whileFailing = async (change: () => Promise<unknown>) => {
      objects.failing = () => true;
      await change();
      objects.failing = () => false;
      expect(logged).toHaveBeenCalled();
    };
    return { server, objects, phone, laptop, letter, sweep, whileFailing };
  }

  test('P09 go once a day when they stayed after a deletion', async () => {
    const { objects, phone, letter, sweep, whileFailing } = await start();
    phone.library.remove(letter);
    await whileFailing(() => phone.sync());
    expect(await phone.titles()).toEqual([]);
    expect(names(await objects.list(''))).toEqual(['index', 'original']);
    expect(await sweep()).toBe(2);
    expect(await objects.list('')).toEqual([]);
    expect(await sweep()).toBe(0);
  });

  test.each(['the same request', 'another device'])(
    'P09 go when %s deletes the item once more',
    async (again) => {
      const { objects, phone, laptop, whileFailing } = await start();
      const globalId = await phone.cloudId('Counselling letter');
      const request = { opId: randomUUID(), epoch: phone.epoch, expectedRevision: 1 };
      await whileFailing(() => phone.api.remove(globalId, request));
      expect(await objects.list('')).toHaveLength(2);
      if (again === 'the same request') await phone.api.remove(globalId, request);
      else
        await expect(
          laptop.api.remove(globalId, { ...request, opId: randomUUID() }),
        ).rejects.toMatchObject({ code: 'ITEM_DELETED' });
      expect(await objects.list('')).toEqual([]);
    },
  );

  test('E4 go once a day when readable ones stayed after sealing', async () => {
    const { objects, phone, sweep, whileFailing } = await start();
    await phone.engine.turnOnEncryption();
    await whileFailing(() => phone.sync());
    expect(names(await objects.list(OWNER))).toEqual(['index', 'original', 'sealed']);
    expect(await sweep()).toBe(1);
    // The index is the sealed one, which took the place of the readable one.
    expect(names(await objects.list(OWNER))).toEqual(['index', 'sealed']);
    for (const key of await objects.list(OWNER))
      expect(Buffer.from((await objects.get(key))!).toString('latin1')).not.toMatch(
        /Counselling|Paneer/,
      );
  });

  test('P10 go once a day when they stayed after the library was removed', async () => {
    const { objects, phone, sweep, whileFailing } = await start();
    await whileFailing(() => phone.engine.removeCloudLibrary());
    phone.epoch = 2;
    await phone.sync();
    expect(await objects.list('')).toHaveLength(4);
    expect(await sweep()).toBe(2);
    // The new library has the item again, in files of its own.
    expect((await objects.list('')).every((key) => key.startsWith(`${OWNER}/2/`))).toBe(true);
    expect(await objects.list('')).toHaveLength(2);
  });

  test('do not hold each other up when one cannot be removed', async () => {
    const { objects, phone, letter, sweep, whileFailing } = await start();
    phone.library.remove(letter);
    await whileFailing(() => phone.sync());
    objects.failing = (key) => key.endsWith('/index');
    expect(await sweep()).toBe(1);
    expect(names(await objects.list(''))).toEqual(['index']);
  });

  test('are only those that no later state of a library can need', async () => {
    const { objects, phone, sweep } = await start();
    phone.save('Lab manual');
    await phone.sync();
    const manual = `${OWNER}/1/${await phone.cloudId('Lab manual')}`;
    const current = await objects.list('');
    const kept = [
      ...current,
      // The database came from a backup. What happened since is known again with a newer one:
      `${OWNER}/1/${randomUUID()}/original`, // an item saved,
      `${manual}/index`, // an index published,
      `${manual}/sealed`, // an item sealed,
      `${OWNER}/2/${randomUUID()}/original`, // the library removed and begun again,
      `google:subject-b/1/${randomUUID()}/original`, // and another student who joined.
      `staging/${randomUUID()}/0`,
      'notes.txt',
    ];
    for (const key of kept.slice(current.length)) await objects.put(key, new Uint8Array(3));
    expect(await sweep()).toBe(0);
    expect((await objects.list('')).sort()).toEqual(kept.sort());
  });

  test('E4 are never sealed ones, which a newer backup may name', async () => {
    const { objects, phone, sweep } = await start();
    await phone.engine.turnOnEncryption();
    phone.save('Locker plan');
    await phone.sync();
    // The item was given back to an older database. The newer one has it as it was sealed in place.
    const folder = `${OWNER}/1/${await phone.cloudId('Locker plan')}`;
    await objects.put(`${folder}/sealed`, new Uint8Array(3));
    expect(await sweep()).toBe(0);
    expect(names(await objects.list(folder))).toEqual(['original', 'sealed']);
  });

  test('E4 are looked at again before they go, as a new index has the name of the old', async () => {
    const { server, objects, phone, laptop, sweep, whileFailing } = await start();
    const code = await phone.engine.turnOnEncryption();
    // Seals the item. Its index follows in the next pass, and until then the old one is left over.
    await whileFailing(() => phone.engine.runOnce());
    const { store } = server;
    const lock = store.withOwnerLock.bind(store);
    store.withOwnerLock = async (ownerKey, run) => {
      store.withOwnerLock = lock;
      await phone.sync();
      return lock(ownerKey, run);
    };
    expect(await sweep()).toBe(1);
    expect(names(await objects.list(OWNER))).toEqual(['index', 'sealed']);
    await laptop.unlock(code);
    await laptop.sync();
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
  });

  test('P09 are also the parts of an upload whose item is deleted on the way', async () => {
    const { server, objects, phone, letter } = await start();
    phone.library.remove(letter);
    const recording = phone.save('Lecture recording');
    await phone.syncUntil(/PUT .*\/chunks\/2$/);
    expect(await objects.list('staging/')).toHaveLength(2);
    phone.library.remove(recording);
    await phone.sync();
    // Not only after a day, when an unfinished upload expires.
    expect(await objects.list('')).toEqual([]);
    expect(await server.store.committedBytes(OWNER)).toBe(0);
  });
});

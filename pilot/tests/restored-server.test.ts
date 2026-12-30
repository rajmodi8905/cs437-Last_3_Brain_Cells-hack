/// <reference types="node" />
// P16 and E1: a server put back to an older backup. What devices saw since is missing there, and
// the same change and revision numbers soon stand for other changes, so every device compares
// its whole library with the server again. The files folder is not put back, only the database.
// `npm run test:pilot:storage` also runs this with PostgreSQL and the real backup and restore.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  Device,
  OWNER,
  index,
  kinds,
  original,
  serve,
  start as startAt,
  version,
} from './device-helpers';
import { sha256 } from './helpers';

const refuse = () =>
  Response.json({ error: { code: 'INVALID_INPUT', message: 'No.' } }, { status: 400 });

describe.each(kinds)('P16 devices and an older backup, $where', ({ open, skip }) => {
  const test = it.skipIf(skip);
  const start = (options?: { quota?: number }) => startAt(open, options);

  test('sends again what the backup lacks and reads what others saved since', async () => {
    const { phone, laptop, backup } = await start();
    const rules = phone.save('Hostel rules');
    await phone.sync();
    const restore = await backup();
    phone.save('Mess menu');
    phone.library.setTitle(rules, 'Hostel rules 2026');
    await phone.sync();
    await laptop.sync();
    const menuId = await laptop.cloudId('Mess menu');

    // While the server is away.
    phone.library.setTitle(rules, 'Hostel rules, final');
    const restored = await restore();
    await laptop.connect(restored);
    // Enough to pass the last change number the phone had seen on the lost server.
    for (const title of ['Lab 1', 'Lab 2', 'Lab 3', 'Lab 4']) laptop.save(title);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Hostel rules', 'Lab 1', 'Lab 2', 'Lab 3', 'Lab 4']);
    await phone.connect(restored);
    await phone.sync();
    await laptop.sync();

    const all = ['Hostel rules, final', 'Lab 1', 'Lab 2', 'Lab 3', 'Lab 4', 'Mess menu'];
    for (const device of [phone, laptop]) expect(await device.titles()).toEqual(all);
    // The same cloud item as before, so no device ends up with two of it.
    expect(await laptop.cloudId('Mess menu')).toBe(menuId);
    expect(sha256(await laptop.engine.download(menuId))).toBe(sha256(original('Mess menu')));
  });

  test('sends nothing again when the server lost nothing', async () => {
    const { phone, laptop, backup } = await start();
    phone.library.setIndex(phone.save('Mess menu'), version, index(3));
    await phone.sync();
    await laptop.sync();
    await laptop.engine.keepOffline(await laptop.cloudId('Mess menu'));
    const restored = await (await backup())();
    for (const device of [phone, laptop]) {
      const before = await device.engine.catalogue();
      await device.connect(restored);
      await device.sync();
      // The change list twice in the first pass, once in the second, and no file or index.
      expect(device.net.controls.log).toEqual(['GET /changes', 'GET /changes', 'GET /changes']);
      expect(await device.engine.catalogue()).toEqual(before);
    }
    expect(await laptop.engine.offlineIds()).toHaveLength(1);
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
  });

  test('still sends what changed on the device while the server was away', async () => {
    const { phone, laptop, backup } = await start();
    const rules = phone.save('Hostel rules 2025');
    const menu = phone.save('Mess menu');
    await phone.sync();
    phone.library.setTitle(rules, 'Hostel rules');
    await phone.sync();
    await laptop.sync();
    const restored = await (await backup())();
    phone.library.setTitle(rules, 'Hostel rules 2026');
    phone.library.remove(menu);
    const [rulesId, menuId] = await Promise.all(
      ['Hostel rules', 'Mess menu'].map((title) => laptop.cloudId(title)),
    );
    await phone.connect(restored);
    await phone.sync();
    expect(phone.writes().sort()).toEqual([`DELETE /items/${menuId}`, `PATCH /items/${rulesId}`]);
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Hostel rules 2026']);
  });

  test('E4 keeps a title given here when another device sealed the older copy first', async () => {
    const { phone, laptop, backup } = await start();
    const plan = phone.save('Locker plan');
    await phone.sync();
    const restore = await backup();
    phone.library.setTitle(plan, 'Locker plan 2026');
    await phone.sync();
    const known = (await phone.engine.catalogue())[0];

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.engine.include(laptop.epoch);
    const code = await laptop.engine.turnOnEncryption();
    await laptop.sync();
    // Sealing gave the old title the revision that the phone knows for its new one.
    const listed = (await laptop.engine.catalogue())[0];
    expect(listed).toMatchObject({ title: 'Locker plan', revision: known.revision });
    await phone.connect(restored);
    await phone.unlock(code);
    await phone.sync();
    await laptop.sync();
    for (const device of [phone, laptop])
      expect(await device.titles()).toEqual(['Locker plan 2026']);
    expect(phone.library.titleOf(plan)).toBe('Locker plan 2026');
  });

  test('gives back an item whose last rename was refused', async () => {
    const { phone, laptop, backup } = await start();
    const restore = await backup();
    const manual = phone.save('Lab manual');
    await phone.sync();
    phone.library.setTitle(manual, 'Lab manual, week 2');
    phone.before(/^PATCH /, refuse);
    expect(await phone.engine.runOnce()).toMatchObject({ failed: 1, refused: 1 });

    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Lab manual, week 2']);
  });

  test('takes a title given since, though its revision number is one it knows', async () => {
    const { phone, laptop, backup } = await start();
    const rules = phone.save('Hostel rules');
    await phone.sync();
    const restore = await backup();
    phone.library.setTitle(rules, 'Hostel rules 2026');
    await phone.sync();
    const globalId = await phone.cloudId('Hostel rules 2026');

    const restored = await restore();
    await laptop.connect(restored);
    const { item } = await laptop.api.rename(globalId, {
      opId: randomUUID(),
      epoch: laptop.epoch,
      expectedRevision: 1,
      title: 'Hostel rules, new',
    });
    expect(item.revision).toBe((await phone.engine.catalogue())[0].revision);
    await phone.connect(restored);
    await phone.sync();
    expect(phone.library.titleOf(rules)).toBe('Hostel rules, new');
    expect(await phone.titles()).toEqual(['Hostel rules, new']);
  });

  test('publishes a search index again when the backup lacks it', async () => {
    const { phone, laptop, backup } = await start();
    const menu = phone.save('Mess menu');
    await phone.sync();
    const restore = await backup();
    phone.library.setIndex(menu, version, index(3));
    await phone.sync();
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    expect(phone.writes()).toEqual([`PUT /items/${await phone.cloudId('Mess menu')}/index`]);
    await laptop.connect(restored);
    await laptop.sync();
    expect((await laptop.engine.cloudSegments()).map(({ text }) => text)).toEqual([
      'Paneer on Friday.',
    ]);
  });

  test('keeps an offline copy, which may be the last one left', async () => {
    const { phone, laptop, backup } = await start();
    const restore = await backup();
    phone.save('Mess menu');
    phone.save('Old timetable');
    await phone.sync();
    await laptop.sync();
    const menuId = await laptop.cloudId('Mess menu');
    await laptop.engine.keepOffline(menuId);

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Mess menu']);
    laptop.net.controls.down = true;
    expect(sha256(await laptop.engine.download(menuId))).toBe(sha256(original('Mess menu')));
    laptop.net.controls.down = false;
    // The device that saved it is back: one item again, for every device.
    await phone.connect(restored);
    await phone.sync();
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Mess menu', 'Old timetable']);
    expect(await laptop.engine.offlineIds()).toEqual([menuId]);
  });

  test('lists again what was deleted since, and leaves it to the student', async () => {
    const { phone, backup } = await start();
    const menu = phone.save('Mess menu');
    await phone.sync();
    const restore = await backup();
    phone.library.remove(menu);
    await phone.sync();
    expect(await phone.titles()).toEqual([]);

    await phone.connect(await restore());
    await phone.sync();
    expect(await phone.titles()).toEqual(['Mess menu']);
    expect(await phone.library.listItems()).toEqual([]);
    expect(phone.writes()).toEqual([]);
    await phone.engine.deleteCloudItem(await phone.cloudId('Mess menu'));
    await phone.sync();
    expect(await phone.titles()).toEqual([]);
  });

  test('E1 keeps a library encrypted that was still readable in the backup', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Locker plan');
    await phone.sync();
    const restore = await backup();
    const code = await phone.engine.turnOnEncryption();
    await phone.sync();
    phone.save('Wifi password');
    await phone.sync();
    // This laptop knows that the library is encrypted, but not its key.
    await laptop.engine.include(laptop.epoch);
    expect((await laptop.engine.runOnce()).locked).toBe(true);
    laptop.save('Exam notes');

    const restored = await restore();
    expect(await restored.store.vaultE2ee(OWNER)).toBeUndefined();
    await laptop.connect(restored);
    expect((await laptop.engine.runOnce()).locked).toBe(true);
    expect(laptop.writes()).toEqual([]);

    await phone.connect(restored);
    await phone.sync();
    await laptop.engine.runOnce();
    await laptop.engine.unlock(code);
    await laptop.sync();
    await phone.sync();
    const all = ['Exam notes', 'Locker plan', 'Wifi password'];
    for (const device of [phone, laptop]) expect(await device.titles()).toEqual(all);
    // The items the server now holds are all sealed, their originals are there, and no title or
    // content went out readable on the way.
    const { changes } = await restored.store.changesAfter(OWNER, 0);
    for (const { item } of changes) {
      expect(item).toHaveProperty('sealed');
      const stored = await restored.store.getAnyItem(OWNER, item.globalId);
      expect(await restored.objects.get(stored!.objectKey!)).toBeDefined();
    }
    for (const title of all)
      expect([...phone.sent, ...laptop.sent].filter((body) => body.includes(title))).toEqual([]);
  });

  test('starts an upload over that had gone further than the backup knows', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Lecture recording');
    await phone.syncUntil(/PUT .*\/chunks\/1$/);
    const restore = await backup();
    await phone.syncUntil(/PUT .*\/chunks\/3$/);
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    await laptop.connect(restored);
    await laptop.sync();
    const id = await laptop.cloudId('Lecture recording');
    expect(await laptop.engine.download(id)).toEqual(original('Lecture recording'));
  });

  test('starts an upload over that finished since, but got no answer', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Lecture recording');
    await phone.syncUntil(/\/complete$/);
    const restore = await backup();
    await phone.syncUnanswered(/\/complete$/);
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    await laptop.connect(restored);
    await laptop.sync();
    expect(await laptop.titles()).toEqual(['Lecture recording']);
  });

  test('counts an upload that the backup has as sent, though no answer came', async () => {
    const { phone, backup } = await start();
    phone.save('Lecture recording');
    await phone.syncUnanswered(/\/complete$/);
    await phone.connect(await (await backup())());
    await phone.sync();
    expect(await phone.titles()).toEqual(['Lecture recording']);
    expect(phone.writes()).toEqual([]);
  });

  test.each([
    ['readable', false],
    ['sealed', true],
  ])('starts a large %s upload over within the quota', async (_, encrypted) => {
    const { server, phone, restartDatabase } = await start({ quota: 200_000 });
    if (encrypted) await phone.engine.turnOnEncryption(phone.epoch);
    phone.save('Lecture recording');
    await phone.syncUntil(/PUT .*\/chunks\/3$/);
    restartDatabase();
    await phone.sync();
    expect(await phone.titles()).toEqual(['Lecture recording']);
    // The first try would take up most of the quota for a day.
    expect(await server.store.committedBytes(OWNER)).toBeLessThan(165_000);
    expect(await server.objects.list('staging/')).toEqual([]);
  });

  test('E4 goes on sealing a large file under the upload it has', async () => {
    const { phone, backup } = await start({ quota: 200_000 });
    phone.save('Lecture recording');
    await phone.sync();
    await phone.engine.turnOnEncryption();
    await phone.syncUntil(/PUT .*\/chunks\/1$/);
    // The backup knows this upload, but only its first part.
    const restore = await backup();
    await phone.syncUntil(/PUT .*\/chunks\/3$/);
    await phone.connect(await restore());
    await phone.sync();
    expect(phone.writes().filter((line) => line.endsWith('/upload'))).toEqual([]);
    expect((await phone.engine.catalogue())[0]).toHaveProperty('sealed');
  });

  test('E4 seals an item again that two devices had sealed at the same time', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Medical report');
    await phone.sync();
    await laptop.sync();
    const code = await phone.engine.turnOnEncryption();
    await laptop.unlock(code);
    const restore = await backup();
    // The laptop is a moment earlier, so the server refuses what the phone sends.
    phone.before(/^POST .*\/upload$/, () => laptop.engine.runOnce());
    await phone.engine.runOnce();
    await laptop.sync();

    // Encrypted again, but with this item readable, and its readable file is gone.
    const restored = await restore();
    for (const device of [phone, laptop]) await device.connect(restored);
    for (const device of [phone, laptop, phone]) await device.sync();
    const [report] = await laptop.engine.catalogue();
    expect(report).toMatchObject({ title: 'Medical report', sealed: { metaRevision: 1 } });
    expect(await laptop.engine.download(report.globalId)).toEqual(original('Medical report'));
  });

  test('E1 seals anew when another device encrypted the library again', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Locker plan');
    await phone.sync();
    const restore = await backup();
    await phone.engine.turnOnEncryption();
    await phone.syncUntil(/PUT .*\/chunks\/2$/);

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.engine.include(laptop.epoch);
    const code = await laptop.engine.turnOnEncryption();
    // The phone comes first. What it began to seal is under a key that is no longer valid.
    await phone.connect(restored);
    await phone.unlock(code);
    await phone.sync();
    await laptop.sync();
    const [plan] = await laptop.engine.catalogue();
    expect(plan).toMatchObject({ title: 'Locker plan', sealed: { metaRevision: 1 } });
    expect(await laptop.engine.download(plan.globalId)).toEqual(original('Locker plan'));
  });

  test('E1 remembers encryption that was turned on in the middle of a pass', async () => {
    const { phone, backup } = await start();
    phone.save('Hostel rules');
    await phone.sync();
    const restore = await backup();
    phone.save('Mess menu');
    phone.before(/\/complete$/, async () => {
      await phone.engine.turnOnEncryption();
      phone.net.controls.down = true;
    });
    expect((await phone.engine.runOnce()).failed).toBe(1);
    phone.net.controls.down = false;

    // The server is back from before, when it knew of no encryption.
    const restored = await restore();
    await phone.connect(restored);
    phone.save('Wifi password');
    await phone.sync();
    expect(await phone.titles()).toEqual(['Hostel rules', 'Mess menu', 'Wifi password']);
    expect(phone.sent.filter((body) => body.includes('Wifi password'))).toEqual([]);
    for (const item of await phone.engine.catalogue()) expect(item).toHaveProperty('sealed');
  });

  test('E4 seals an item that is readable again, though it was deleted here', async () => {
    const { server, phone, backup } = await start();
    const letter = phone.save('Counselling letter');
    phone.library.setIndex(letter, version, index(3));
    await phone.sync();
    const restore = await backup();
    const files = new Map<string, Uint8Array>();
    for (const key of await server.objects.list(`${OWNER}/`))
      files.set(key, (await server.objects.get(key))!);
    phone.library.remove(letter);
    await phone.sync();
    await phone.engine.turnOnEncryption();

    // This time the files are put back too.
    const restored = await restore();
    for (const [key, bytes] of files) await restored.objects.put(key, bytes);
    await phone.connect(restored);
    await phone.sync();
    expect(await phone.engine.catalogue()).toMatchObject([
      {
        title: 'Counselling letter',
        sealed: { metaRevision: 1 },
        sealedIndex: { metaRevision: 1 },
      },
    ]);
    expect(await phone.engine.cloudSegments()).toHaveLength(1);
    const stored = await restored.objects.list(`${OWNER}/`);
    expect(stored.map((key) => key.split('/').at(-1)).sort()).toEqual(['index', 'sealed']);
  });

  test('E1 starts an upload over sealed when it began before encryption was turned on', async () => {
    const { phone, backup } = await start();
    phone.save('Locker plan');
    await phone.sync();
    const restore = await backup();
    phone.save('Wifi password');
    await phone.syncUntil(/PUT .*\/chunks\/1$/);
    await phone.engine.turnOnEncryption();
    const restored = await restore();
    await phone.connect(restored);
    await phone.sync();
    expect(await phone.titles()).toEqual(['Locker plan', 'Wifi password']);
    expect(phone.sent.filter((body) => body.includes('Wifi password'))).toEqual([]);
    const stored = await restored.store.getAnyItem(OWNER, await phone.cloudId('Wifi password'));
    expect(stored).toHaveProperty('sealed');
  });

  test('asks only once for a search index that is gone', async () => {
    const { phone, laptop, backup } = await start();
    const menu = phone.save('Mess menu');
    const rules = phone.save('Hostel rules');
    phone.library.setIndex(menu, version, index(3));
    phone.library.setIndex(rules, version, index(4));
    await phone.sync();
    const restore = await backup();
    // One file goes, the other now belongs to a later title.
    phone.library.remove(menu);
    phone.library.setTitle(rules, 'Hostel rules 2026');
    phone.library.setIndex(rules, version, index(4));
    await phone.sync();

    const restored = await restore();
    await laptop.connect(restored);
    await laptop.sync();
    const asked = () => laptop.net.controls.log.filter((line) => line.endsWith('/index')).length;
    expect(asked()).toBe(2);
    expect(await laptop.engine.cloudSegments()).toEqual([]);
    // Once the device that has them is back, both are right again.
    await phone.connect(restored);
    await phone.sync();
    await laptop.sync();
    expect(asked()).toBe(3);
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
  });

  test('E1 asks only once for a sealed search index that is gone', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Degree certificate');
    const code = await phone.engine.turnOnEncryption(phone.epoch);
    const menu = phone.save('Mess menu');
    phone.library.setIndex(menu, version, index(3));
    await phone.sync();
    await laptop.unlock(code);
    await laptop.sync();
    expect(await laptop.engine.cloudSegments()).toHaveLength(1);
    const restore = await backup();
    phone.library.remove(menu);
    await phone.sync();
    await laptop.sync();

    await laptop.connect(await restore());
    await laptop.sync();
    expect(laptop.net.controls.log.filter((line) => line.endsWith('/index'))).toHaveLength(1);
    expect(await laptop.titles()).toEqual(['Degree certificate', 'Mess menu']);
  });

  test('E4 stops asking for an original that went when its item was sealed since', async () => {
    const { phone, laptop, backup } = await start();
    phone.save('Degree certificate');
    await phone.sync();
    const restore = await backup();
    const code = await phone.engine.turnOnEncryption();
    await phone.sync();
    await laptop.unlock(code);
    await laptop.sync();

    // The server lists the readable item again, but its readable original went when it was sealed.
    await laptop.connect(await restore());
    await laptop.sync();
    const asked = laptop.net.controls.log.length;
    await laptop.sync();
    expect(laptop.net.controls.log.slice(asked)).toEqual(['GET /changes', 'GET /changes']);
    expect(await laptop.titles()).toEqual(['Degree certificate']);
  });

  describe('P10 files that the restored database does not name', () => {
    /** A timetable with its index, saved after the backup; the files folder still has both. */
    async function savedSince() {
      const { phone, laptop, backup } = await start();
      phone.save('Mess menu');
      await phone.sync();
      const restore = await backup();
      const timetable = phone.save('Timetable');
      phone.library.setIndex(timetable, version, index(3));
      await phone.sync();
      const restored = await restore();
      const files = () => restored.objects.list(`${OWNER}/`);
      expect(await files()).toHaveLength(3);
      return { phone, laptop, restored, timetable, files };
    }

    test('go when their own device deletes the item', async () => {
      const { phone, restored, timetable, files } = await savedSince();
      phone.library.remove(timetable);
      await phone.connect(restored);
      await phone.sync();
      expect(await files()).toHaveLength(1);
      expect(await phone.titles()).toEqual(['Mess menu']);
    });

    test.each([
      ['before', /POST .*\/upload$/],
      ['while', /PUT .*\/chunks\/2$/],
    ])('go when it is deleted %s its device gives it back', async (_, request) => {
      const { phone, restored, timetable, files } = await savedSince();
      await phone.connect(restored);
      await phone.syncUntil(request);
      phone.library.remove(timetable);
      await phone.sync();
      expect(await files()).toHaveLength(1);
      expect(await restored.objects.list('staging/')).toEqual([]);
      expect(await phone.titles()).toEqual(['Mess menu']);
    });

    test('go when the item is deleted, though its upload had finished without an answer', async () => {
      const { phone, backup } = await start();
      const restore = await backup();
      const timetable = phone.save('Timetable');
      await phone.syncUnanswered(/\/complete$/);
      const restored = await restore();
      expect(await restored.objects.list(`${OWNER}/`)).toHaveLength(1);
      phone.library.remove(timetable);
      await phone.connect(restored);
      await phone.sync();
      expect(await restored.objects.list(`${OWNER}/`)).toEqual([]);
    });

    test('go with the whole library, though their own device is lost', async () => {
      const { laptop, restored, files } = await savedSince();
      await laptop.connect(restored);
      await laptop.sync();
      expect(await laptop.titles()).toEqual(['Mess menu']);
      await laptop.engine.removeCloudLibrary();
      expect(await files()).toEqual([]);
    });
  });

  test('knows a restored database from the one it was made from', async () => {
    const data = await open();
    const id = await data.store.history();
    expect(await data.store.history()).toBe(id);
    const restored = await (await data.backup())();
    expect(await restored.history()).not.toBe(id);
  });
});

describe('P10 a library removed elsewhere', () => {
  it('is a new, readable library to a device that had listed the encrypted one', async () => {
    const server = await serve();
    const phone = await new Device().connect(server);
    await phone.engine.turnOnEncryption(phone.epoch);
    phone.save('Locker plan');
    await phone.sync();
    const [lists, joins] = [await new Device().connect(server), await new Device().connect(server)];
    for (const device of [lists, joins])
      expect((await device.engine.browse(device.epoch)).locked).toBe(true);

    const { vault } = await phone.engine.removeCloudLibrary();
    expect((await lists.engine.browse(vault.epoch)).locked).toBeUndefined();
    joins.save('Exam notes');
    await joins.engine.include(vault.epoch);
    expect(await joins.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    expect(await server.store.vaultE2ee(OWNER)).toBeUndefined();
  });
});

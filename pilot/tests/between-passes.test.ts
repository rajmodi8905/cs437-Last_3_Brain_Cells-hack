/// <reference types="node" />
// P08, P09, E1 and E4: an answer that never reached the device, and what the student or another
// device did before the next pass. The device cannot know whether the server did what it asked,
// so it goes by what the server lists: nothing twice, nothing lost, and no change against itself.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cleanups, start, type Device } from './device-helpers';
import { clock } from './helpers';

const refuse = () =>
  Response.json({ error: { code: 'INVALID_INPUT', message: 'No.' } }, { status: 400 });
/** Gives a cloud item another title, as another device that has the item too would do. */
async function rename(device: Device, title: string, next: string) {
  const { globalId, revision } = (await device.engine.catalogue()).find((i) => i.title === title)!;
  await device.api.rename(globalId, {
    opId: randomUUID(),
    epoch: device.epoch,
    expectedRevision: revision,
    title: next,
  });
}
const allSealed = async (device: Device) => {
  for (const item of await device.engine.catalogue()) expect(item).toHaveProperty('sealed');
};

describe('an upload that finished without an answer', () => {
  async function unanswered() {
    const devices = await start();
    const { phone, laptop } = devices;
    const timetable = phone.save('Exam timetable');
    await phone.syncUnanswered(/\/complete$/);
    await laptop.sync();
    phone.net.controls.log.length = 0;
    return { ...devices, timetable };
  }

  it('is still one item when another device sealed it meanwhile', async () => {
    const { phone, laptop } = await unanswered();
    const code = await laptop.engine.turnOnEncryption();
    await laptop.sync();
    await phone.unlock(code);
    expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    await laptop.sync();
    for (const device of [phone, laptop]) expect(await device.titles()).toEqual(['Exam timetable']);
    expect(phone.writes()).toEqual([]);
  });

  it('takes the title that another device gave it meanwhile', async () => {
    const { phone, laptop, timetable } = await unanswered();
    await rename(laptop, 'Exam timetable', 'Exam timetable, corrected');
    await phone.sync();
    expect(phone.library.titleOf(timetable)).toBe('Exam timetable, corrected');
    expect(await phone.titles()).toEqual(['Exam timetable, corrected']);
    expect(phone.writes()).toEqual([]);
  });

  it('gets the title that it was given here meanwhile', async () => {
    const { phone } = await start();
    const timetable = phone.save('Timetable');
    // It waited under one title, was sent with the next, and now has a third.
    await phone.syncUntil(/\/upload$/);
    phone.library.setTitle(timetable, 'Exam timetable');
    await phone.syncUnanswered(/\/complete$/);
    phone.library.setTitle(timetable, 'Exam timetable, corrected');
    await phone.sync();
    expect(await phone.titles()).toEqual(['Exam timetable, corrected']);
  });

  it('goes from the cloud when it is deleted here, although another device sealed it', async () => {
    const { phone, laptop, timetable } = await unanswered();
    const code = await laptop.engine.turnOnEncryption();
    await laptop.sync();
    phone.library.remove(timetable);
    await phone.unlock(code);
    await phone.sync();
    await laptop.sync();
    expect(await laptop.titles()).toEqual([]);
  });

  it('is still one item when the device is back only after a month', async () => {
    const { server, phone, laptop } = await unanswered();
    const { now } = clock;
    cleanups.push(() => (clock.now = now));
    // By then the server has forgotten the upload and what it answered.
    clock.now += 31 * 24 * 3600;
    await server.cleanUp();
    for (const device of [phone, laptop]) {
      await device.connect(server);
      await device.sync();
      expect(await device.titles()).toEqual(['Exam timetable']);
    }
    expect(phone.writes()).toEqual([]);
  });
});

describe('E1 encryption turned on while a library is being uploaded', () => {
  it.each([
    { by: 'this device', at: 'between two items' },
    { by: 'this device', at: 'as an item begins' },
    { by: 'another device', at: 'as an item begins' },
  ])('leaves nothing out when $by does it $at', async ({ by, at }) => {
    const { phone, laptop } = await start();
    const titles = ['Lab 1', 'Lab 2', 'Lab 3', 'Lab 4'];
    for (const title of titles) phone.save(title);
    for (const device of [phone, laptop]) await device.engine.include(device.epoch);
    const other = by === 'this device' ? phone : laptop;
    let code = '';
    const turnOn = async () => {
      code = await other.engine.turnOnEncryption();
    };
    phone.before(
      /\/complete$/,
      at === 'between two items' ? turnOn : () => phone.before(/\/upload$/, turnOn),
    );
    const first = await phone.engine.runOnce();
    if (other === phone) expect(first).toMatchObject({ uploaded: 4, failed: 0 });
    else {
      // The items that wait are sent once this device can seal them.
      expect(first).toMatchObject({ uploaded: 1, failed: 0, locked: true });
      await phone.engine.unlock(code);
    }
    await phone.sync();
    expect(await phone.titles()).toEqual(titles);
    await allSealed(phone);
    if (at === 'between two items')
      expect(phone.sent.filter((body) => /Lab [234]/.test(body))).toEqual([]);
  });

  it('seals an item whose readable upload had begun without an answer', async () => {
    const { server, phone } = await start();
    phone.save('Wifi password');
    await phone.syncUnanswered(/\/upload$/);
    await phone.engine.turnOnEncryption();
    expect(await phone.engine.runOnce()).toMatchObject({ uploaded: 1, failed: 0 });
    await allSealed(phone);
    // Nothing is left of the one begun first, which still counted towards the quota.
    const [item] = await phone.engine.catalogue();
    const used = await server.store.committedBytes('google:subject-a');
    expect(used).toBe(item.sealed!.cipherByteLength);
  });
});

describe('a new title', () => {
  it.each([
    ['', false],
    [', and the database restarted', true],
  ])('follows one whose answer was lost%s', async (_, restarted) => {
    const { phone, restartDatabase } = await start();
    const rules = phone.save('Hostel rules');
    await phone.sync();
    phone.library.setTitle(rules, 'Hostel rules 2026');
    await phone.syncUnanswered(/^PATCH /);
    phone.library.setTitle(rules, 'Hostel rules, final');
    if (restarted) restartDatabase();
    await phone.sync();
    expect(await phone.titles()).toEqual(['Hostel rules, final']);
  });

  it('E4 is no conflict with the sealing that this device had begun', async () => {
    const { phone } = await start();
    const lecture = phone.save('Lecture 1');
    await phone.sync();
    await phone.engine.turnOnEncryption();
    await phone.syncUntil(/\/complete$/);
    phone.library.setTitle(lecture, 'Lecture 1, week 4');
    await phone.sync();
    expect(await phone.titles()).toEqual(['Lecture 1, week 4']);
    await allSealed(phone);
  });

  it('E4 is sent again, sealed, when another device sealed the item just before', async () => {
    const { phone, laptop } = await start();
    const manual = phone.save('Lab manual');
    await phone.sync();
    await laptop.sync();
    phone.library.setTitle(manual, 'Lab manual, week 2');
    let code = '';
    phone.before(/^PATCH /, async () => {
      code = await laptop.engine.turnOnEncryption();
      await laptop.sync();
    });
    const pass = await phone.engine.runOnce();
    expect(pass).toMatchObject({ failed: 0, conflicts: 0, locked: true });
    expect(pass.refused).toBeUndefined();
    await phone.engine.unlock(code);
    await phone.sync();
    await laptop.sync();
    for (const device of [phone, laptop])
      expect(await device.titles()).toEqual(['Lab manual, week 2']);
  });

  it('P09 goes with its item, which another device deleted just before', async () => {
    const { phone, laptop } = await start();
    const manual = phone.save('Lab manual');
    await phone.sync();
    await laptop.sync();
    const globalId = await laptop.cloudId('Lab manual');
    phone.library.setTitle(manual, 'Lab manual, week 2');
    phone.before(/^PATCH /, () => laptop.engine.deleteCloudItem(globalId));
    expect(await phone.engine.runOnce()).toMatchObject({ renamed: 0, failed: 0 });
    await phone.sync();
    expect(await phone.library.listItems()).toEqual([]);
    expect(await phone.titles()).toEqual([]);
  });
});

describe('a new title that the server refused', () => {
  async function refused() {
    const devices = await start();
    const { phone } = devices;
    const manual = phone.save('Lab manual');
    await phone.sync();
    const path = `/items/${await phone.cloudId('Lab manual')}`;
    phone.library.setTitle(manual, 'Lab manual, week 2');
    phone.before(/^PATCH /, refuse);
    expect(await phone.engine.runOnce()).toMatchObject({ failed: 1, refused: 1 });
    // It is not sent over and over.
    expect(await phone.engine.runOnce()).toMatchObject({ renamed: 0, failed: 0 });
    phone.net.controls.log.length = 0;
    return { ...devices, manual, path };
  }

  it('is sent once more by Sync now, without the file', async () => {
    const { phone, path } = await refused();
    expect(await phone.engine.runOnce(true)).toMatchObject({ renamed: 1, failed: 0 });
    expect(phone.writes()).toEqual([`PATCH ${path}`]);
    expect(await phone.titles()).toEqual(['Lab manual, week 2']);
  });

  it('does not keep the item in the cloud when it is deleted here', async () => {
    const { phone, manual, path } = await refused();
    phone.library.remove(manual);
    await phone.sync();
    expect(phone.writes()).toEqual([`DELETE ${path}`]);
    expect(await phone.titles()).toEqual([]);
  });

  it('is sent again by itself once the item has changed in the cloud', async () => {
    const { phone, laptop } = await refused();
    await laptop.sync();
    const code = await laptop.engine.turnOnEncryption();
    await laptop.sync();
    await phone.unlock(code);
    await phone.sync();
    expect(await phone.titles()).toEqual(['Lab manual, week 2']);
  });
});

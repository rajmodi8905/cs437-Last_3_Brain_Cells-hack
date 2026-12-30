/// <reference types="node" />
// P13 and P16: when the running server makes a database backup. It keeps only the newest few, so a
// server that starts over and over must not push out the older ones.
import { expect, it } from 'vitest';
import { backUpWhenDue, listBackups } from '../server/backup';
import { MemoryObjectStore } from '../server/memory';
import type { PostgresPilotStore } from '../server/postgres';

const HOUR = 3600_000;
const start = Date.parse('2026-12-26T09:30:00Z');

/** A server that checks for a due backup at each start and later, over an empty database. */
function server() {
  const target = new MemoryObjectStore();
  const store = { exportRows: async () => undefined } as unknown as PostgresPilotStore;
  const check = (hours: number) =>
    backUpWhenDue({ store, target, everyMs: 24 * HOUR, keep: 3, now: () => start + hours * HOUR });
  const stored = async () => (await listBackups(target)).map((key) => key.slice(9, 25));
  return { target, check, stored };
}

it('makes one at the first start and then once a day, however often it starts', async () => {
  const { check, stored } = server();
  expect(await check(0)).toMatchObject({ key: 'database/2026-12-26T09-30-00Z.jsonl.gz' });
  for (const hours of [0.1, 1, 12, 23.9]) expect(await check(hours)).toBeUndefined();
  expect(await check(24)).toBeDefined();
  expect(await stored()).toEqual(['2026-12-27T09-30', '2026-12-26T09-30']);
});

it('keeps the newest few and says which went', async () => {
  const { check, stored } = server();
  for (const day of [0, 1, 2]) expect((await check(day * 24))?.removed).toEqual([]);
  expect((await check(72))?.removed).toEqual(['database/2026-12-26T09-30-00Z.jsonl.gz']);
  expect(await stored()).toEqual(['2026-12-29T09-30', '2026-12-28T09-30', '2026-12-27T09-30']);
});

it('is not held up by a backup from a time when the clock was wrong', async () => {
  const { check, stored } = server();
  await check(24 * 365);
  expect(await check(0)).toBeDefined();
  expect(await check(1)).toBeUndefined();
  expect(await stored()).toEqual(['2027-12-26T09-30', '2026-12-26T09-30']);
});

it('replaces those dated in the future first, and not the one just made', async () => {
  const { check, stored } = server();
  // The clock was a year ahead for long enough to fill the folder.
  for (const day of [365, 366, 367]) await check(day * 24);
  // Now it is right again, and the server looks every ten minutes.
  let made = 0;
  const lookUntil = async (hours: number) => {
    for (; minutes < hours * 60; minutes += 10) if (await check(minutes / 60)) made++;
  };
  let minutes = 0;
  await lookUntil(24);
  expect(made).toBe(1);
  expect(await stored()).toEqual(['2027-12-28T09-30', '2027-12-27T09-30', '2026-12-26T09-30']);
  await lookUntil(72);
  expect(made).toBe(3);
  expect(await stored()).toEqual(['2026-12-28T09-30', '2026-12-27T09-30', '2026-12-26T09-30']);
});

it('makes a new one when the last cannot be restored by this version, or is damaged', async () => {
  const { target, check } = server();
  await check(0);
  const manifest = 'database/2026-12-26T09-30-00Z.json';
  const saved = JSON.parse(new TextDecoder().decode((await target.get(manifest))!));
  const put = (text: string) => target.put(manifest, new TextEncoder().encode(text));
  // Right after an upgrade that changed the database.
  await put(JSON.stringify({ ...saved, databaseVersion: saved.databaseVersion - 1 }));
  expect(await check(1)).toBeDefined();
  expect(await check(2)).toBeUndefined();
  await target.delete('database/2026-12-26T10-30-00Z.json');
  await put('{');
  expect(await check(3)).toBeDefined();
});

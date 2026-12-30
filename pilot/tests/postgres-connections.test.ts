/// <reference types="node" />
// P13: PostgreSQL drops its connections, for example when it restarts. The server goes on and
// opens others. Needs PostgreSQL: `npm run test:pilot:storage`.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PostgresPilotStore } from '../server/postgres';

const DATABASE = process.env.PILOT_TEST_DATABASE_URL;
const OWNER = 'google:subject-a';

let store: PostgresPilotStore;
let operator: PostgresPilotStore;
beforeEach(async () => {
  if (!DATABASE) return;
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  store = await PostgresPilotStore.open({ connectionString: DATABASE, schema });
  operator = await PostgresPilotStore.open({ connectionString: DATABASE, schema });
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (!DATABASE) return;
  await operator.dropSchemaForTests();
  await Promise.all([store.close(), operator.close()]);
});

type Database = Pick<pg.PoolClient, 'query'>;
const pid = async (db: Database) =>
  (await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
/** Ends one of the store's connections, as a restart does, and waits until the store hears it. */
async function drop(connection: number) {
  await operator.inTransaction((db) => db.query('SELECT pg_terminate_backend($1)', [connection]));
  await delay(100);
}

it.skipIf(!DATABASE)('goes on when a connection is dropped while nobody uses it', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await drop(await store.inTransaction(pid));
  expect(logged).toHaveBeenCalledWith('A database connection was lost:', expect.any(String));
  expect(await store.vault(OWNER)).toMatchObject({ epoch: 1 });
});

it.skipIf(!DATABASE)('goes on when it is dropped between the steps of a request', async () => {
  await expect(
    store.withOwnerLock(OWNER, async () => {
      await store.inTransaction(async (db) => drop(await pid(db)));
      return store.vault(OWNER);
    }),
  ).rejects.toThrow();
  expect(await store.vault(OWNER)).toMatchObject({ epoch: 1 });
});

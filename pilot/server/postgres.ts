/// <reference types="node" />
// PilotStore on PostgreSQL. Every multi-row change runs in one transaction; change cursors are
// allocated under a row lock on the account's vault, so they commit in order.
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import type { CloudItem } from '../contract';
import type { VaultE2eeSettings } from '../contract/e2ee';
import {
  VaultResetError,
  isSealed,
  publicItem,
  type AbandonedUpload,
  type AnyStoredItem,
  type Change,
  type CleanUpCutoffs,
  type LoginAttempt,
  type PairingRecord,
  type PilotStore,
  type SavedResponse,
  type Session,
  type StoredItem,
  type UploadRecord,
} from './store';

/** Applied in order, once each; never edit a released step, add a new one. */
const MIGRATIONS = [
  `
  CREATE TABLE vaults (
    owner_key text PRIMARY KEY,
    epoch integer NOT NULL DEFAULT 1,
    last_cursor bigint NOT NULL DEFAULT 0
  );
  CREATE TABLE items (
    owner_key text NOT NULL,
    global_id text NOT NULL,
    data jsonb NOT NULL,
    deleted boolean NOT NULL,
    byte_length bigint NOT NULL,
    PRIMARY KEY (owner_key, global_id)
  );
  CREATE TABLE changes (
    owner_key text NOT NULL,
    cursor bigint NOT NULL,
    item jsonb NOT NULL,
    PRIMARY KEY (owner_key, cursor)
  );
  CREATE TABLE responses (
    owner_key text NOT NULL,
    op_id text NOT NULL,
    status integer NOT NULL,
    body jsonb NOT NULL,
    PRIMARY KEY (owner_key, op_id)
  );
  CREATE TABLE uploads (
    upload_id text PRIMARY KEY,
    owner_key text NOT NULL,
    epoch integer NOT NULL,
    global_id text NOT NULL,
    item jsonb NOT NULL,
    result jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX uploads_open_by_owner ON uploads (owner_key) WHERE result IS NULL;
  CREATE TABLE upload_chunks (
    upload_id text NOT NULL REFERENCES uploads ON DELETE CASCADE,
    n integer NOT NULL,
    PRIMARY KEY (upload_id, n)
  );
  CREATE TABLE sessions (
    id text PRIMARY KEY,
    csrf text NOT NULL,
    owner_key text NOT NULL,
    email text NOT NULL,
    expires_at bigint NOT NULL
  );
  CREATE TABLE login_attempts (
    id text PRIMARY KEY,
    state text NOT NULL,
    nonce text NOT NULL,
    code_verifier text NOT NULL,
    expires_at bigint NOT NULL
  );
  `,
  // 2: times the clean-up uses, in seconds like the rest of the server.
  `
  ALTER TABLE uploads ADD COLUMN created_seconds bigint NOT NULL
    DEFAULT (extract(epoch FROM now()))::bigint;
  ALTER TABLE responses ADD COLUMN saved_at bigint NOT NULL
    DEFAULT (extract(epoch FROM now()))::bigint;
  CREATE INDEX uploads_created ON uploads (created_seconds);
  CREATE INDEX responses_saved ON responses (saved_at);
  CREATE INDEX sessions_expiry ON sessions (expires_at);
  CREATE INDEX login_attempts_expiry ON login_attempts (expires_at);
  `,
  // 3: the WhatsApp channel (docs/pilot/whatsapp.md). Times in seconds.
  `
  CREATE TABLE wa_senders (
    user_id text PRIMARY KEY,
    owner_key text NOT NULL,
    wa_id text,
    first_seen bigint NOT NULL,
    last_seen bigint NOT NULL
  );
  CREATE INDEX wa_senders_owner ON wa_senders (owner_key);
  CREATE TABLE wa_inbound (
    wamid text PRIMARY KEY,
    sender_id text NOT NULL,
    owner_key text NOT NULL,
    received_at bigint NOT NULL,
    message jsonb NOT NULL,
    replied boolean NOT NULL DEFAULT false
  );
  CREATE TABLE wa_jobs (
    id text PRIMARY KEY,
    kind text NOT NULL,
    wamid text NOT NULL,
    owner_key text NOT NULL,
    state text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    run_after bigint NOT NULL,
    locked_until bigint,
    last_error text,
    created_at bigint NOT NULL
  );
  CREATE INDEX wa_jobs_due ON wa_jobs (run_after, created_at) WHERE state IN ('pending', 'running');
  `,
  // 4: WhatsApp consent, commands and app links (docs/pilot/whatsapp.md). Times in seconds.
  `
  ALTER TABLE wa_senders ADD COLUMN notice_sent_at bigint;
  ALTER TABLE wa_senders ADD COLUMN consented_at bigint;
  ALTER TABLE wa_senders ADD COLUMN notice_version text;
  ALTER TABLE wa_senders ADD COLUMN stopped_at bigint;
  ALTER TABLE wa_senders ADD COLUMN delete_requested_at bigint;
  CREATE TABLE wa_links (
    token_hash text PRIMARY KEY,
    owner_key text NOT NULL,
    label text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL
  );
  CREATE INDEX wa_links_owner ON wa_links (owner_key);
  CREATE INDEX wa_inbound_owner ON wa_inbound (owner_key);
  CREATE INDEX sessions_owner ON sessions (owner_key);
  `,
  // 5: the Telegram channel (docs/pilot/telegram.md). Its bot state has the same layout as the
  // WhatsApp tables, so the same store code serves both; in these tables `wamid` holds the
  // Telegram message key and `wa_id` the @username. Times in seconds.
  `
  CREATE TABLE tg_senders (LIKE wa_senders INCLUDING ALL);
  CREATE TABLE tg_inbound (LIKE wa_inbound INCLUDING ALL);
  CREATE TABLE tg_jobs (LIKE wa_jobs INCLUDING ALL);
  CREATE TABLE tg_links (LIKE wa_links INCLUDING ALL);
  CREATE TABLE tg_state (
    name text PRIMARY KEY,
    value bigint NOT NULL
  );
  CREATE TABLE tg_picks (
    token text PRIMARY KEY,
    owner_key text NOT NULL,
    global_id text NOT NULL,
    location jsonb NOT NULL,
    expires_at bigint NOT NULL
  );
  CREATE INDEX tg_picks_owner ON tg_picks (owner_key);
  CREATE INDEX tg_picks_expiry ON tg_picks (expires_at);
  `,
  // 6: Telegram users link their IITGN Google account, and the bot saves into that account's own
  // vault (docs/pilot/telegram.md). `tg_links` now holds one-time login and app links per
  // Telegram user; links made before this step opened a separate Telegram vault and are dropped.
  // `sessions.via` marks a session opened from a Telegram app link. Times in seconds.
  `
  CREATE TABLE tg_accounts (
    user_id text PRIMARY KEY,
    owner_key text NOT NULL,
    email text NOT NULL,
    linked_at bigint NOT NULL
  );
  CREATE INDEX tg_accounts_owner ON tg_accounts (owner_key);
  DELETE FROM tg_links;
  ALTER TABLE tg_links ADD COLUMN purpose text NOT NULL DEFAULT 'open';
  ALTER TABLE tg_links ADD COLUMN user_id text;
  ALTER TABLE tg_links ADD COLUMN message_id bigint;
  CREATE INDEX tg_links_user ON tg_links (user_id);
  CREATE TABLE tg_saved (
    owner_key text NOT NULL,
    global_id text NOT NULL,
    user_id text NOT NULL,
    saved_at bigint NOT NULL,
    PRIMARY KEY (owner_key, global_id)
  );
  ALTER TABLE sessions ADD COLUMN via text;
  `,
  // 7: end-to-end encrypted Auto-sync (docs/pilot/e2ee-design.md). `vaults.e2ee` holds the
  // vault salt and key check for the current epoch; encrypted items live in `items` like plain
  // ones, with only public fields in `data`. Pairing requests last ten minutes and are not
  // backed up. Times in seconds.
  `
  ALTER TABLE vaults ADD COLUMN e2ee jsonb;
  CREATE TABLE pairings (
    pairing_id text PRIMARY KEY,
    owner_key text NOT NULL,
    code_hash text NOT NULL,
    data jsonb NOT NULL,
    expires_at bigint NOT NULL
  );
  CREATE INDEX pairings_by_code ON pairings (owner_key, code_hash);
  CREATE INDEX pairings_expiry ON pairings (expires_at);
  `,
];

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
/** Every table a backup holds, in an order that satisfies foreign keys on restore. */
export const BACKUP_TABLES = [
  'vaults',
  'items',
  'changes',
  'responses',
  'uploads',
  'upload_chunks',
  'sessions',
  'login_attempts',
  'wa_senders',
  'wa_inbound',
  'wa_jobs',
  'wa_links',
  'tg_senders',
  'tg_inbound',
  'tg_jobs',
  'tg_links',
  'tg_state',
  'tg_picks',
  'tg_accounts',
  'tg_saved',
] as const;
export type BackupTable = (typeof BACKUP_TABLES)[number];
/** The database version this code writes and can restore. */
export const DATABASE_VERSION = MIGRATIONS.length;
export type Query = Pick<pg.PoolClient, 'query'>;

export class PostgresPilotStore implements PilotStore {
  // Each API mutation reuses one connection through all nested store calls.
  private transactionScope = new AsyncLocalStorage<pg.PoolClient>();

  private get database() {
    return this.transactionScope.getStore() ?? this.pool;
  }

  async withOwnerLock<T>(ownerKey: string, run: () => Promise<T>): Promise<T> {
    return this.transaction(async (db) => {
      // Namespace by schema as tests and restore rehearsals can share one database.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `pilot-owner:${this.schema}:${ownerKey}`,
      ]);
      return run();
    });
  }

  private constructor(
    private pool: pg.Pool,
    private schema: string,
  ) {}

  /** Connects, creates the schema if needed and applies pending migrations. */
  static async open(options: { connectionString: string; schema?: string; max?: number }) {
    const schema = options.schema ?? 'pilot';
    if (!SCHEMA.test(schema)) throw new Error('The schema name must be a plain lowercase name.');
    const pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.max ?? 10,
      options: `-c search_path=${schema}`,
    });
    // PostgreSQL drops connections, for example when it restarts, and the next query opens another.
    // Left unheard, that would stop this server. The pool reports only idle connections; one in
    // use says so itself, and its next query then fails.
    pool.on('error', (cause) => console.error('A database connection was lost:', cause.message));
    pool.on('connect', (client) => client.on('error', () => undefined));
    const store = new PostgresPilotStore(pool, schema);
    try {
      await store.migrate();
    } catch (cause) {
      await pool.end();
      throw cause;
    }
    return store;
  }

  private async migrate() {
    await this.transaction(async (db) => {
      // One migrator at a time per schema, even with several server processes.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `pilot-migrate:${this.schema}`,
      ]);
      await db.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
      await db.query(
        `CREATE TABLE IF NOT EXISTS ${this.schema}.schema_migrations (
          version integer PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`,
      );
      const { rows } = await db.query<{ version: number }>(
        `SELECT version FROM ${this.schema}.schema_migrations`,
      );
      const applied = new Set(rows.map((row) => row.version));
      for (const [index, sql] of MIGRATIONS.entries()) {
        const version = index + 1;
        if (applied.has(version)) continue;
        await db.query(`SET LOCAL search_path TO ${this.schema}`);
        await db.query(sql);
        await db.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      }
    });
  }

  /**
   * Runs `run` in a transaction on this store's schema, joining the one already open in this
   * call chain (for example inside `withOwnerLock`). For stores that share the schema.
   */
  inTransaction<T>(run: (db: Query) => Promise<T>): Promise<T> {
    return this.transaction(run);
  }

  private async transaction<T>(run: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const active = this.transactionScope.getStore();
    if (active) return run(active);
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      return await this.transactionScope.run(db, async () => {
        const result = await run(db);
        await db.query('COMMIT');
        return result;
      });
    } catch (cause) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw cause;
    } finally {
      db.release();
    }
  }

  /** The account's vault row, created at epoch 1 when first seen, locked for this transaction. */
  private async lockVault(db: Query, ownerKey: string) {
    await db.query('INSERT INTO vaults (owner_key) VALUES ($1) ON CONFLICT DO NOTHING', [ownerKey]);
    const { rows } = await db.query<{ epoch: number; last_cursor: string }>(
      'SELECT epoch, last_cursor FROM vaults WHERE owner_key = $1 FOR UPDATE',
      [ownerKey],
    );
    return { epoch: rows[0].epoch, lastCursor: Number(rows[0].last_cursor) };
  }

  async close() {
    await this.pool.end();
  }

  get schemaName() {
    return this.schema;
  }

  /** True when no table holds a row. */
  async isEmpty() {
    for (const table of BACKUP_TABLES) {
      const { rows } = await this.database.query(`SELECT 1 FROM ${table} LIMIT 1`);
      if (rows.length) return false;
    }
    return true;
  }

  /**
   * Reads every row of every table from one consistent snapshot, as JSON, in restore order.
   * Writes that commit meanwhile are either wholly in the snapshot or wholly not.
   */
  async exportRows(onRow: (table: BackupTable, row: unknown) => void) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      for (const table of BACKUP_TABLES) {
        const { rows } = await db.query<{ row: unknown }>(
          `SELECT to_jsonb(t) AS row FROM ${table} t`,
        );
        for (const { row } of rows) onRow(table, row);
      }
      await db.query('COMMIT');
    } catch (cause) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw cause;
    } finally {
      db.release();
    }
  }

  /** Writes exported rows into this (empty) schema in one transaction. */
  async importRows(rows: Map<BackupTable, unknown[]>) {
    await this.transaction(async (db) => {
      for (const table of BACKUP_TABLES) {
        const all = rows.get(table) ?? [];
        for (let i = 0; i < all.length; i += 500)
          await db.query(
            `INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
            [JSON.stringify(all.slice(i, i + 500))],
          );
      }
    });
  }

  /** Live items' stored object keys, for checking object storage after a restore. */
  async liveObjectKeys() {
    const { rows } = await this.database.query<{ key: string }>(
      `SELECT data->>'objectKey' AS key FROM items WHERE NOT deleted AND data ? 'objectKey'
       UNION ALL
       SELECT data->>'indexObjectKey' FROM items WHERE NOT deleted AND data ? 'indexObjectKey'
       ORDER BY 1`,
    );
    return rows.map((row) => row.key);
  }

  /** Tests only: removes everything this store created. */
  async dropSchemaForTests() {
    await this.database.query(`DROP SCHEMA IF EXISTS ${this.schema} CASCADE`);
  }

  async vault(ownerKey: string): Promise<{ epoch: number }> {
    const { rows } = await this.database.query<{ epoch: number }>(
      'SELECT epoch FROM vaults WHERE owner_key = $1',
      [ownerKey],
    );
    if (rows[0]) return { epoch: rows[0].epoch };
    await this.database.query('INSERT INTO vaults (owner_key) VALUES ($1) ON CONFLICT DO NOTHING', [
      ownerKey,
    ]);
    return this.vault(ownerKey);
  }

  async createSession(session: Session) {
    await this.database.query(
      'INSERT INTO sessions (id, csrf, owner_key, email, expires_at, via) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        session.id,
        session.csrf,
        session.ownerKey,
        session.email,
        session.expiresAt,
        session.via ?? null,
      ],
    );
  }
  async getSession(id: string): Promise<Session | undefined> {
    const { rows } = await this.database.query(
      'SELECT id, csrf, owner_key, email, expires_at, via FROM sessions WHERE id = $1',
      [id],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          csrf: row.csrf,
          ownerKey: row.owner_key,
          email: row.email,
          expiresAt: Number(row.expires_at),
          ...(row.via === 'telegram' ? { via: 'telegram' as const } : {}),
        }
      : undefined;
  }
  async deleteSession(id: string) {
    await this.database.query('DELETE FROM sessions WHERE id = $1', [id]);
  }
  async deleteOwnerSessions(ownerKey: string) {
    await this.database.query('DELETE FROM sessions WHERE owner_key = $1', [ownerKey]);
  }

  async createLoginAttempt(attempt: LoginAttempt) {
    await this.database.query(
      'INSERT INTO login_attempts (id, state, nonce, code_verifier, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [attempt.id, attempt.state, attempt.nonce, attempt.codeVerifier, attempt.expiresAt],
    );
  }
  async takeLoginAttempt(id: string) {
    const { rows } = await this.database.query(
      'DELETE FROM login_attempts WHERE id = $1 RETURNING id, state, nonce, code_verifier, expires_at',
      [id],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          state: row.state,
          nonce: row.nonce,
          codeVerifier: row.code_verifier,
          expiresAt: Number(row.expires_at),
        }
      : undefined;
  }

  async getItem(ownerKey: string, globalId: string): Promise<StoredItem | undefined> {
    const item = await this.getAnyItem(ownerKey, globalId);
    return item && !isSealed(item) ? item : undefined;
  }
  async getAnyItem(ownerKey: string, globalId: string) {
    const { rows } = await this.database.query<{ data: AnyStoredItem }>(
      'SELECT data FROM items WHERE owner_key = $1 AND global_id = $2',
      [ownerKey, globalId],
    );
    return rows[0]?.data;
  }
  async library(ownerKey: string) {
    const vault = await this.database.query<{ epoch: number }>(
      'SELECT epoch FROM vaults WHERE owner_key = $1',
      [ownerKey],
    );
    if (!vault.rows[0]) return undefined;
    const items = await this.database.query<{ data: AnyStoredItem }>(
      'SELECT data FROM items WHERE owner_key = $1',
      [ownerKey],
    );
    return { epoch: vault.rows[0].epoch, items: items.rows.map((row) => row.data) };
  }

  async vaultE2ee(ownerKey: string) {
    const { rows } = await this.database.query<{ e2ee: VaultE2eeSettings | null }>(
      'SELECT e2ee FROM vaults WHERE owner_key = $1',
      [ownerKey],
    );
    return rows[0]?.e2ee ?? undefined;
  }
  async setVaultE2ee(ownerKey: string, epoch: number, settings: VaultE2eeSettings) {
    return this.transaction(async (db) => {
      const vault = await this.lockVault(db, ownerKey);
      if (vault.epoch !== epoch) return 'reset' as const;
      const { rows } = await db.query<{ e2ee: VaultE2eeSettings | null }>(
        'SELECT e2ee FROM vaults WHERE owner_key = $1',
        [ownerKey],
      );
      const current = rows[0].e2ee;
      if (current)
        return current.vaultSalt === settings.vaultSalt && current.keyCheck === settings.keyCheck
          ? ('same' as const)
          : ('conflict' as const);
      await db.query('UPDATE vaults SET e2ee = $2 WHERE owner_key = $1', [
        ownerKey,
        JSON.stringify({ vaultSalt: settings.vaultSalt, keyCheck: settings.keyCheck }),
      ]);
      return 'set' as const;
    });
  }

  async createPairing(pairing: PairingRecord) {
    await this.database.query(
      `INSERT INTO pairings (pairing_id, owner_key, code_hash, data, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        pairing.pairingId,
        pairing.ownerKey,
        pairing.codeHash,
        JSON.stringify(pairing),
        pairing.expiresAt,
      ],
    );
  }
  async getPairing(pairingId: string) {
    const { rows } = await this.database.query<{ data: PairingRecord }>(
      'SELECT data FROM pairings WHERE pairing_id = $1',
      [pairingId],
    );
    return rows[0]?.data;
  }
  async findPairing(ownerKey: string, codeHash: string) {
    const { rows } = await this.database.query<{ data: PairingRecord }>(
      'SELECT data FROM pairings WHERE owner_key = $1 AND code_hash = $2 LIMIT 1',
      [ownerKey, codeHash],
    );
    return rows[0]?.data;
  }
  async updatePairing(pairing: PairingRecord) {
    await this.database.query('UPDATE pairings SET data = $2 WHERE pairing_id = $1', [
      pairing.pairingId,
      JSON.stringify(pairing),
    ]);
  }
  async deletePairing(pairingId: string) {
    await this.database.query('DELETE FROM pairings WHERE pairing_id = $1', [pairingId]);
  }

  async forgetPlaintext(
    ownerKey: string,
    globalId: string,
    item: Change['item'],
    keepUploadId: string,
  ) {
    await this.transaction(async (db) => {
      await db.query(
        `UPDATE changes SET item = $3 WHERE owner_key = $1 AND item->>'globalId' = $2`,
        [ownerKey, globalId, JSON.stringify(item)],
      );
      await db.query(
        `DELETE FROM responses WHERE owner_key = $1 AND body->'item'->>'globalId' = $2`,
        [ownerKey, globalId],
      );
      await db.query(
        `DELETE FROM uploads
          WHERE owner_key = $1 AND global_id = $2 AND result IS NOT NULL AND upload_id <> $3`,
        [ownerKey, globalId, keepUploadId],
      );
    });
  }

  async committedBytes(ownerKey: string) {
    const { rows } = await this.database.query<{ bytes: string }>(
      `SELECT
         (SELECT COALESCE(SUM(byte_length + COALESCE((data->>'indexBytes')::bigint, 0)), 0)
            FROM items WHERE owner_key = $1 AND NOT deleted) +
         (SELECT COALESCE(SUM((item->>'byteLength')::bigint), 0)
            FROM uploads WHERE owner_key = $1 AND result IS NULL) AS bytes`,
      [ownerKey],
    );
    return Number(rows[0].bytes);
  }

  async savedResponse(ownerKey: string, opId: string) {
    const { rows } = await this.database.query<SavedResponse>(
      'SELECT status, body FROM responses WHERE owner_key = $1 AND op_id = $2',
      [ownerKey, opId],
    );
    return rows[0] ? { status: rows[0].status, body: rows[0].body } : undefined;
  }
  async saveResponse(
    ownerKey: string,
    opId: string,
    response: SavedResponse,
    savedAt = Math.floor(Date.now() / 1000),
  ) {
    await this.database.query(
      `INSERT INTO responses (owner_key, op_id, status, body, saved_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [ownerKey, opId, response.status, JSON.stringify(response.body), savedAt],
    );
  }

  async createUpload(upload: UploadRecord) {
    await this.database.query(
      `INSERT INTO uploads (upload_id, owner_key, epoch, global_id, item, created_seconds)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        upload.uploadId,
        upload.ownerKey,
        upload.epoch,
        upload.globalId,
        JSON.stringify(upload.item),
        upload.createdAt,
      ],
    );
  }
  async getUpload(uploadId: string): Promise<UploadRecord | undefined> {
    const { rows } = await this.database.query(
      `SELECT upload_id, owner_key, epoch, global_id, item, result, created_seconds
         FROM uploads WHERE upload_id = $1`,
      [uploadId],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      uploadId: row.upload_id,
      ownerKey: row.owner_key,
      epoch: row.epoch,
      globalId: row.global_id,
      item: row.item,
      createdAt: Number(row.created_seconds),
      ...(row.result ? { result: row.result } : {}),
    };
  }
  async dropUploads(ownerKey: string, globalId: string) {
    return this.transaction(async (db) => {
      const dropped = await this.unfinishedUploads(db, ownerKey, globalId);
      await db.query('DELETE FROM uploads WHERE upload_id = ANY($1)', [
        dropped.map((upload) => upload.uploadId),
      ]);
      return dropped;
    });
  }
  /** The account's unfinished uploads, or only those of one item. */
  private async unfinishedUploads(
    db: Query,
    ownerKey: string,
    globalId?: string,
  ): Promise<AbandonedUpload[]> {
    const { rows } = await db.query<{ upload_id: string; chunks: number[] }>(
      `SELECT u.upload_id, COALESCE(array_agg(c.n ORDER BY c.n) FILTER (WHERE c.n IS NOT NULL), '{}') AS chunks
         FROM uploads u LEFT JOIN upload_chunks c ON c.upload_id = u.upload_id
        WHERE u.owner_key = $1 AND u.result IS NULL AND ($2::text IS NULL OR u.global_id = $2)
        GROUP BY u.upload_id ORDER BY u.upload_id`,
      [ownerKey, globalId ?? null],
    );
    return rows.map((row) => ({ uploadId: row.upload_id, chunks: row.chunks }));
  }
  async recordChunk(uploadId: string, n: number) {
    await this.database.query(
      'INSERT INTO upload_chunks (upload_id, n) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [uploadId, n],
    );
  }
  async receivedChunks(uploadId: string) {
    const { rows } = await this.database.query<{ n: number }>(
      'SELECT n FROM upload_chunks WHERE upload_id = $1 ORDER BY n',
      [uploadId],
    );
    return rows.map((row) => row.n);
  }
  async finishUpload(uploadId: string, result: CloudItem | Change['item']) {
    await this.transaction(async (db) => {
      await db.query('UPDATE uploads SET result = $2 WHERE upload_id = $1', [
        uploadId,
        JSON.stringify(result),
      ]);
      await db.query('DELETE FROM upload_chunks WHERE upload_id = $1', [uploadId]);
    });
  }

  async publish(ownerKey: string, item: AnyStoredItem, epoch: number): Promise<Change> {
    return this.transaction(async (db) => {
      const vault = await this.lockVault(db, ownerKey);
      if (vault.epoch !== epoch) throw new VaultResetError();
      const cursor = vault.lastCursor + 1;
      const visible = publicItem(item);
      await db.query(
        `INSERT INTO items (owner_key, global_id, data, deleted, byte_length)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (owner_key, global_id)
         DO UPDATE SET data = EXCLUDED.data, deleted = EXCLUDED.deleted, byte_length = EXCLUDED.byte_length`,
        [ownerKey, item.globalId, JSON.stringify(item), item.deleted, item.byteLength],
      );
      await db.query('INSERT INTO changes (owner_key, cursor, item) VALUES ($1, $2, $3)', [
        ownerKey,
        cursor,
        JSON.stringify(visible),
      ]);
      await db.query('UPDATE vaults SET last_cursor = $2 WHERE owner_key = $1', [ownerKey, cursor]);
      return { cursor, item: visible };
    });
  }

  async changesAfter(ownerKey: string, after: number) {
    const { rows } = await this.database.query<{ cursor: string; item: Change['item'] }>(
      'SELECT cursor, item FROM changes WHERE owner_key = $1 AND cursor > $2 ORDER BY cursor',
      [ownerKey, after],
    );
    const changes = rows.map((row) => ({ cursor: Number(row.cursor), item: row.item }));
    // The cursor is the last change returned, so a change committed meanwhile is never skipped.
    return { cursor: changes.at(-1)?.cursor ?? after, changes };
  }

  /**
   * When this database was made and when its PostgreSQL started. A backup is restored into a
   * new database, and a copy of the disk can only be put back while PostgreSQL is stopped.
   */
  async history() {
    const { rows } = await this.database.query<{ id: string }>(
      `SELECT extract(epoch FROM applied_at) || '/' || extract(epoch FROM pg_postmaster_start_time())
         AS id FROM schema_migrations WHERE version = 1`,
    );
    return rows[0].id;
  }

  async cleanUp(cutoffs: CleanUpCutoffs) {
    return this.transaction(async (db) => {
      await db.query('DELETE FROM sessions WHERE expires_at <= $1', [cutoffs.now]);
      await db.query('DELETE FROM login_attempts WHERE expires_at <= $1', [cutoffs.now]);
      await db.query('DELETE FROM pairings WHERE expires_at <= $1', [cutoffs.now]);
      const stale = await db.query<{ upload_id: string; finished: boolean; chunks: number[] }>(
        `SELECT u.upload_id, u.result IS NOT NULL AS finished,
                COALESCE(array_agg(c.n ORDER BY c.n) FILTER (WHERE c.n IS NOT NULL), '{}') AS chunks
           FROM uploads u LEFT JOIN upload_chunks c ON c.upload_id = u.upload_id
          WHERE (u.result IS NULL AND u.created_seconds < $1)
             OR (u.result IS NOT NULL AND u.created_seconds < $2)
          GROUP BY u.upload_id ORDER BY u.upload_id`,
        [cutoffs.abandonedBefore, cutoffs.finishedBefore],
      );
      await db.query('DELETE FROM uploads WHERE upload_id = ANY($1)', [
        stale.rows.map((row) => row.upload_id),
      ]);
      await db.query('DELETE FROM responses WHERE saved_at < $1', [cutoffs.responsesBefore]);
      return {
        abandoned: stale.rows
          .filter((row) => !row.finished)
          .map((row) => ({ uploadId: row.upload_id, chunks: row.chunks })),
      };
    });
  }

  async resetVault(ownerKey: string) {
    return this.transaction(async (db) => {
      const vault = await this.lockVault(db, ownerKey);
      const epoch = vault.epoch + 1;
      await db.query(
        'UPDATE vaults SET epoch = $2, last_cursor = 0, e2ee = NULL WHERE owner_key = $1',
        [ownerKey, epoch],
      );
      await db.query('DELETE FROM pairings WHERE owner_key = $1', [ownerKey]);
      const removed = await db.query<{ data: AnyStoredItem }>(
        'DELETE FROM items WHERE owner_key = $1 RETURNING data',
        [ownerKey],
      );
      await db.query('DELETE FROM changes WHERE owner_key = $1', [ownerKey]);
      await db.query('DELETE FROM responses WHERE owner_key = $1', [ownerKey]);
      const abandoned = await this.unfinishedUploads(db, ownerKey);
      await db.query('DELETE FROM uploads WHERE owner_key = $1', [ownerKey]);
      return {
        epoch,
        removed: removed.rows.map((row) => row.data).filter((item) => !item.deleted),
        abandoned,
      };
    });
  }
}

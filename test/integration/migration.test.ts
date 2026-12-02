import { describe, expect, it } from 'vitest';
import { appliedVersions, migrate } from '../../src/db/migrations/index.js';
import { createTestDb, testLogger } from '../helpers.js';

/**
 * Exhaustive schema conformance (P0-R20, R2-003).
 *
 * The expected schema below is written by hand from the frozen definition
 * in `docs/schema.md` — it is NOT generated from, and does not import,
 * `src/db/migrations/001_initial.ts`. If the migration drifts from the
 * frozen definition in any column, type, nullability, default, primary
 * key, CHECK, index (including autoindexes and partial predicates) or
 * foreign key, this test fails. CHECK constraints are not visible in
 * `PRAGMA table_info`, so they are asserted against the stored table SQL
 * in `sqlite_master` (whitespace-normalised).
 *
 * `dflt` is the raw `PRAGMA table_info` default: `null` for none, the
 * literal text otherwise (SQLite quotes string defaults, e.g. `'pending'`).
 * TEXT PRIMARY KEY columns report `notnull: 0` in `table_info` even
 * though a NULL primary key is impossible — that is SQLite's reporting,
 * not a schema gap, and the expectation records it as observed.
 */

type Dflt = string | null;

interface ExpectedColumn {
  name: string;
  type: string;
  notnull: 0 | 1;
  dflt: Dflt;
  pk: number;
}

interface ExpectedIndex {
  name: string;
  unique: 0 | 1;
  partial: 0 | 1;
  columns: string[];
  /** Substring of the stored index SQL (whitespace-normalised), or null. */
  where: string | null;
}

interface ExpectedFk {
  from: string;
  table: string;
  to: string;
  onDelete: string;
}

interface ExpectedTable {
  columns: ExpectedColumn[];
  checks: string[];
  indexes: ExpectedIndex[];
  fks: ExpectedFk[];
}

const col = (
  name: string,
  type: string,
  notnull: 0 | 1 = 0,
  dflt: Dflt = null,
  pk = 0,
): ExpectedColumn => ({ name, type, notnull, dflt, pk });

const EXPECTED_SCHEMA: Record<string, ExpectedTable> = {
  settings: {
    columns: [
      col('key', 'TEXT', 0, null, 1),
      col('value', 'TEXT', 1),
      col('updated_at', 'INTEGER', 1),
      col('updated_by', 'TEXT', 1),
    ],
    checks: [],
    indexes: [
      { name: 'sqlite_autoindex_settings_1', unique: 1, partial: 0, columns: ['key'], where: null },
    ],
    fks: [],
  },
  schedule_slots: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('weekday', 'INTEGER', 1),
      col('local_time', 'TEXT', 1),
      col('title', 'TEXT', 1),
      col('category', 'TEXT'),
      col('active', 'INTEGER', 1, '1'),
      col('created_at', 'INTEGER', 1),
      col('updated_at', 'INTEGER', 1),
    ],
    checks: ['CHECK (weekday BETWEEN 0 AND 6)', 'CHECK (active IN (0, 1))'],
    indexes: [],
    fks: [],
  },
  schedule_instances: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('slot_id', 'INTEGER'),
      col('origin', 'TEXT', 1),
      col('scheduled_start_utc', 'INTEGER', 1),
      col('original_start_utc', 'INTEGER'),
      col('moved_from_instance_id', 'INTEGER'),
      col('status', 'TEXT', 1, "'scheduled'"),
      col('title', 'TEXT', 1),
      col('category', 'TEXT'),
      col('note', 'TEXT'),
      col('created_by', 'TEXT'),
      col('created_at', 'INTEGER', 1),
      col('updated_at', 'INTEGER', 1),
    ],
    checks: [
      "CHECK (origin IN ('recurring', 'additional', 'moved'))",
      "CHECK (status IN ('scheduled', 'tentative', 'cancelled', 'rest', 'completed'))",
    ],
    indexes: [
      {
        name: 'uq_schedule_instances_slot_start',
        unique: 1,
        partial: 1,
        columns: ['slot_id', 'scheduled_start_utc'],
        where: 'WHERE slot_id IS NOT NULL',
      },
    ],
    fks: [
      { from: 'slot_id', table: 'schedule_slots', to: 'id', onDelete: 'SET NULL' },
      {
        from: 'moved_from_instance_id',
        table: 'schedule_instances',
        to: 'id',
        onDelete: 'SET NULL',
      },
    ],
  },
  streams: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('twitch_stream_id', 'TEXT', 1),
      col('started_at', 'INTEGER'),
      col('ended_at', 'INTEGER'),
      col('title', 'TEXT'),
      col('vod_url', 'TEXT'),
      col('is_recovered', 'INTEGER', 1, '0'),
    ],
    checks: ['CHECK (is_recovered IN (0, 1))'],
    indexes: [
      {
        name: 'sqlite_autoindex_streams_1',
        unique: 1,
        partial: 0,
        columns: ['twitch_stream_id'],
        where: null,
      },
    ],
    fks: [],
  },
  stream_category_history: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('stream_id', 'INTEGER', 1),
      col('category_id', 'TEXT'),
      col('category_name', 'TEXT', 1),
      col('observed_at_utc', 'INTEGER', 1),
    ],
    checks: [],
    indexes: [
      {
        name: 'ix_category_history_stream',
        unique: 0,
        partial: 0,
        columns: ['stream_id', 'observed_at_utc'],
        where: null,
      },
    ],
    fks: [{ from: 'stream_id', table: 'streams', to: 'id', onDelete: 'CASCADE' }],
  },
  stream_viewer_samples: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('stream_id', 'INTEGER', 1),
      col('sampled_at_utc', 'INTEGER', 1),
      col('viewer_count', 'INTEGER', 1),
    ],
    checks: ['CHECK (viewer_count >= 0)'],
    indexes: [
      {
        name: 'ix_viewer_samples_stream',
        unique: 0,
        partial: 0,
        columns: ['stream_id', 'sampled_at_utc'],
        where: null,
      },
    ],
    fks: [{ from: 'stream_id', table: 'streams', to: 'id', onDelete: 'CASCADE' }],
  },
  publications: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('type', 'TEXT', 1),
      col('stream_id', 'INTEGER'),
      col('channel_id', 'TEXT', 1),
      col('message_id', 'TEXT'),
      col('thread_id', 'TEXT'),
      col('idempotency_key', 'TEXT', 1),
      col('published_at', 'INTEGER'),
    ],
    checks: [],
    indexes: [
      {
        name: 'uq_publications_type_stream',
        unique: 1,
        partial: 1,
        columns: ['type', 'stream_id'],
        where: 'WHERE stream_id IS NOT NULL',
      },
      {
        name: 'sqlite_autoindex_publications_1',
        unique: 1,
        partial: 0,
        columns: ['idempotency_key'],
        where: null,
      },
    ],
    fks: [{ from: 'stream_id', table: 'streams', to: 'id', onDelete: 'SET NULL' }],
  },
  dashboard_state: {
    columns: [
      col('guild_id', 'TEXT', 0, null, 1),
      col('channel_id', 'TEXT'),
      col('message_id', 'TEXT'),
      col('last_payload_hash', 'TEXT'),
      col('last_rendered_at', 'INTEGER'),
    ],
    checks: [],
    indexes: [
      {
        name: 'sqlite_autoindex_dashboard_state_1',
        unique: 1,
        partial: 0,
        columns: ['guild_id'],
        where: null,
      },
    ],
    fks: [],
  },
  outbox_jobs: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('idempotency_key', 'TEXT', 1),
      col('kind', 'TEXT', 1),
      col('payload', 'TEXT', 1),
      col('state', 'TEXT', 1, "'pending'"),
      col('attempts', 'INTEGER', 1, '0'),
      col('next_attempt_at', 'INTEGER'),
      col('claimed_by', 'TEXT'),
      col('claimed_at', 'INTEGER'),
      col('claiming_epoch', 'INTEGER'),
      col('result_message_id', 'TEXT'),
      col('result_thread_id', 'TEXT'),
      col('created_at', 'INTEGER', 1),
      col('updated_at', 'INTEGER', 1),
    ],
    checks: [
      "CHECK (kind IN ('announce', 'recap', 'dashboard-edit', 'thread-continuation', 'manual'))",
      "CHECK (state IN ('pending', 'dispatching', 'delivered', 'needs_review', 'dead', 'superseded'))",
      'CHECK (attempts >= 0)',
    ],
    indexes: [
      {
        name: 'uq_outbox_one_pending_dashboard',
        unique: 1,
        partial: 1,
        columns: ['kind'],
        where: "WHERE kind = 'dashboard-edit' AND state = 'pending'",
      },
      {
        name: 'ix_outbox_state',
        unique: 0,
        partial: 0,
        columns: ['state', 'created_at'],
        where: null,
      },
      {
        name: 'sqlite_autoindex_outbox_jobs_1',
        unique: 1,
        partial: 0,
        columns: ['idempotency_key'],
        where: null,
      },
    ],
    fks: [],
  },
  instance_lock: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('owner_instance_id', 'TEXT'),
      col('ownership_epoch', 'INTEGER', 1, '0'),
      col('acquired_at', 'INTEGER'),
      col('heartbeat_at', 'INTEGER'),
    ],
    checks: ['CHECK (id = 1)'],
    indexes: [],
    fks: [],
  },
  processed_events: {
    columns: [
      col('event_id', 'TEXT', 0, null, 1),
      col('type', 'TEXT', 1),
      col('received_at', 'INTEGER', 1),
    ],
    checks: [],
    indexes: [
      {
        name: 'sqlite_autoindex_processed_events_1',
        unique: 1,
        partial: 0,
        columns: ['event_id'],
        where: null,
      },
    ],
    fks: [],
  },
  audit_log: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('actor_id', 'TEXT', 1),
      col('action', 'TEXT', 1),
      col('detail', 'TEXT'),
      col('created_at', 'INTEGER', 1),
    ],
    checks: [],
    indexes: [
      {
        name: 'ix_audit_actor',
        unique: 0,
        partial: 0,
        columns: ['actor_id', 'created_at'],
        where: null,
      },
    ],
    fks: [],
  },
  twitch_tokens: {
    columns: [
      col('id', 'INTEGER', 0, null, 1),
      col('access_token_encrypted', 'TEXT'),
      col('refresh_token_encrypted', 'TEXT'),
      col('expires_at', 'INTEGER'),
      col('scopes', 'TEXT'),
      col('updated_at', 'INTEGER'),
    ],
    checks: ['CHECK (id = 1)'],
    indexes: [],
    fks: [],
  },
};

/** The 13 tables of the frozen schema (Addendum R2 §A3). */
const FROZEN_TABLES = Object.keys(EXPECTED_SCHEMA);

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function tableNames(db: ReturnType<typeof createTestDb>): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function tableSql(db: ReturnType<typeof createTestDb>, table: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string };
  return normalizeSql(row.sql);
}

function actualColumns(db: ReturnType<typeof createTestDb>, table: string): ExpectedColumn[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }>;
  return rows.map((row) => ({
    name: row.name,
    type: row.type,
    notnull: row.notnull as 0 | 1,
    dflt: row.dflt_value,
    pk: row.pk,
  }));
}

function actualIndexes(db: ReturnType<typeof createTestDb>, table: string): ExpectedIndex[] {
  const list = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{
    name: string;
    unique: number;
    partial: number;
  }>;
  return list
    .map((index) => {
      const cols = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{
        seqno: number;
        name: string;
      }>;
      const columns = cols.sort((a, b) => a.seqno - b.seqno).map((c) => c.name);
      let where: string | null = null;
      if (index.partial === 1) {
        const row = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get(index.name) as { sql: string };
        const normalized = normalizeSql(row.sql);
        const match = /WHERE (.+)$/.exec(normalized);
        where = match !== null ? `WHERE ${match[1]}` : null;
      }
      return {
        name: index.name,
        unique: index.unique as 0 | 1,
        partial: index.partial as 0 | 1,
        columns,
        where,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function actualFks(db: ReturnType<typeof createTestDb>, table: string): ExpectedFk[] {
  const rows = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
    from: string;
    table: string;
    to: string;
    on_delete: string;
  }>;
  return rows
    .map((row) => ({ from: row.from, table: row.table, to: row.to, onDelete: row.on_delete }))
    .sort((a, b) => a.from.localeCompare(b.from));
}

describe('migration 001 — schema conformance vs frozen definition (R2-003, P0-R20)', () => {
  it('applies cleanly on an empty database and records its version', () => {
    const db = createTestDb();
    expect(appliedVersions(db)).toEqual([1]);
    expect(migrate(db, testLogger)).toEqual([]);
    db.close();
  });

  it('creates exactly the 13 frozen tables — no more, no fewer', () => {
    const db = createTestDb();
    expect(tableNames(db).sort()).toEqual([...FROZEN_TABLES].sort());
    db.close();
  });

  it('matches the frozen definition exactly for every table: columns, types, nullability, defaults, PKs, CHECKs, indexes and foreign keys', () => {
    const db = createTestDb();
    for (const table of FROZEN_TABLES) {
      const expected = EXPECTED_SCHEMA[table];
      expect(actualColumns(db, table)).toEqual(expected.columns);
      const sql = tableSql(db, table);
      for (const check of expected.checks) {
        expect(sql).toContain(check);
      }
      expect(actualIndexes(db, table)).toEqual(
        [...expected.indexes].sort((a, b) => a.name.localeCompare(b.name)),
      );
      expect(actualFks(db, table)).toEqual(
        [...expected.fks].sort((a, b) => a.from.localeCompare(b.from)),
      );
    }
    db.close();
  });

  it('accounts for migration bookkeeping: schema_migrations and the AUTOINCREMENT sequence table', () => {
    const db = createTestDb();
    // schema_migrations is created by the migrator, not by migration 001:
    // exact shape, one row, version 1 / 001_initial with a real timestamp.
    expect(actualColumns(db, 'schema_migrations')).toEqual([
      col('version', 'INTEGER', 0, null, 1),
      col('name', 'TEXT', 1),
      col('applied_at', 'INTEGER', 1),
    ]);
    const rows = db.prepare('SELECT * FROM schema_migrations').all() as Array<{
      version: number;
      name: string;
      applied_at: number;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.version).toBe(1);
    expect(rows[0]?.name).toBe('001_initial');
    expect(rows[0]?.applied_at).toBeGreaterThan(0);
    // AUTOINCREMENT tables create sqlite_sequence; it is SQLite
    // bookkeeping, not a schema table, and must not be mistaken for one.
    const sequence = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
      .get() as { name: string } | undefined;
    expect(sequence?.name).toBe('sqlite_sequence');
    db.close();
  });

  it('resolves the v0.2 overlaps: no schedule_overrides table, no streams.categories JSON, no duplicated message IDs on streams', () => {
    const db = createTestDb();
    expect(tableNames(db)).not.toContain('schedule_overrides');
    expect(actualColumns(db, 'streams').map((c) => c.name)).not.toContain('categories');
    expect(actualColumns(db, 'streams').map((c) => c.name)).not.toContain(
      'announcement_message_id',
    );
    expect(actualColumns(db, 'streams').map((c) => c.name)).not.toContain('recap_message_id');
    expect(actualColumns(db, 'streams').map((c) => c.name)).toContain('is_recovered');
    db.close();
  });

  it('streams.is_recovered defaults to false', () => {
    const db = createTestDb();
    db.prepare('INSERT INTO streams (twitch_stream_id) VALUES (?)').run('4242424242');
    const row = db
      .prepare('SELECT is_recovered FROM streams WHERE twitch_stream_id = ?')
      .get('4242424242') as { is_recovered: number };
    expect(row.is_recovered).toBe(0);
    db.close();
  });

  it('schedule_instances has origin/status/moved_from and the (slot, start) uniqueness rule', () => {
    const db = createTestDb();
    const cols = actualColumns(db, 'schedule_instances').map((c) => c.name);
    for (const colName of [
      'slot_id',
      'origin',
      'scheduled_start_utc',
      'original_start_utc',
      'moved_from_instance_id',
      'status',
    ]) {
      expect(cols).toContain(colName);
    }
    db.prepare(
      "INSERT INTO schedule_slots (weekday, local_time, title, created_at, updated_at) VALUES (0, '19:00', 'Mon stream', 0, 0)",
    ).run();
    const insert = db.prepare(
      "INSERT INTO schedule_instances (slot_id, origin, scheduled_start_utc, status, title, created_at, updated_at) VALUES (1, 'recurring', ?, 'scheduled', 'Mon stream', 0, 0)",
    );
    insert.run(1790000000000);
    expect(() => insert.run(1790000000000)).toThrow(/UNIQUE/);
    db.close();
  });

  it('publications enforces uniqueness on (type, stream) independently of idempotency_key', () => {
    const db = createTestDb();
    db.prepare('INSERT INTO streams (twitch_stream_id) VALUES (?)').run('4242424242');
    // P0-R20 fix: the old test reused the same idempotency key for the
    // second insert, so the UNIQUE violation could have come from the
    // idempotency_key constraint instead of the (type, stream) partial
    // index. Same (type, stream), DIFFERENT key: only the partial index
    // can reject this.
    const insert = db.prepare(
      "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('recap', 1, '111', ?)",
    );
    insert.run('recap:4242424242');
    expect(() => insert.run('recap:4242424242:second')).toThrow(/UNIQUE/);
    db.close();
  });

  it('publications enforces uniqueness on idempotency_key independently of (type, stream)', () => {
    const db = createTestDb();
    db.prepare('INSERT INTO streams (twitch_stream_id) VALUES (?)').run('4242424242');
    // Same key, different type and a NULL stream_id (the partial index
    // does not apply to NULL streams): only the idempotency_key UNIQUE
    // constraint can reject this.
    db.prepare(
      "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('recap', 1, '111', 'shared-key')",
    ).run();
    expect(() =>
      db
        .prepare(
          "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('announcement', NULL, '111', 'shared-key')",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it('outbox_jobs carries a claiming epoch and the single pending dashboard-job rule (R2-007)', () => {
    const db = createTestDb();
    expect(actualColumns(db, 'outbox_jobs').map((c) => c.name)).toContain('claiming_epoch');
    const insert = db.prepare(
      "INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, created_at, updated_at) VALUES (?, 'dashboard-edit', '{}', 'pending', 0, 0)",
    );
    insert.run('dash-1');
    expect(() => insert.run('dash-2')).toThrow(/UNIQUE/);
    db.close();
  });

  it('instance_lock is a single seeded row with an ownership epoch', () => {
    const db = createTestDb();
    const rows = db.prepare('SELECT * FROM instance_lock').all() as Array<{
      id: number;
      ownership_epoch: number;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(1);
    expect(rows[0]?.ownership_epoch).toBe(0);
    db.close();
  });

  it('foreign keys are enforced', () => {
    const db = createTestDb();
    expect(() =>
      db
        .prepare(
          "INSERT INTO stream_category_history (stream_id, category_name, observed_at_utc) VALUES (999, 'Test', 0)",
        )
        .run(),
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

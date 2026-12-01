import { describe, expect, it } from 'vitest';
import { appliedVersions, migrate } from '../../src/db/migrations/index.js';
import { createTestDb, testLogger } from '../helpers.js';

/** The 13 tables of the frozen schema (Addendum R2 §A3). */
const FROZEN_TABLES = [
  'settings',
  'schedule_slots',
  'schedule_instances',
  'streams',
  'stream_category_history',
  'stream_viewer_samples',
  'publications',
  'dashboard_state',
  'outbox_jobs',
  'instance_lock',
  'processed_events',
  'audit_log',
  'twitch_tokens',
];

function tableNames(db: ReturnType<typeof createTestDb>): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function columns(db: ReturnType<typeof createTestDb>, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

describe('migration 001 — schema conformance vs frozen definition (R2-003)', () => {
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

  it('resolves the v0.2 overlaps: no schedule_overrides table, no streams.categories JSON, no duplicated message IDs on streams', () => {
    const db = createTestDb();
    expect(tableNames(db)).not.toContain('schedule_overrides');
    expect(columns(db, 'streams')).not.toContain('categories');
    expect(columns(db, 'streams')).not.toContain('announcement_message_id');
    expect(columns(db, 'streams')).not.toContain('recap_message_id');
    expect(columns(db, 'streams')).toContain('is_recovered');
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
    const cols = columns(db, 'schedule_instances');
    for (const col of [
      'slot_id',
      'origin',
      'scheduled_start_utc',
      'original_start_utc',
      'moved_from_instance_id',
      'status',
    ]) {
      expect(cols).toContain(col);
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

  it('publications enforces uniqueness on (type, stream) and on idempotency_key', () => {
    const db = createTestDb();
    db.prepare('INSERT INTO streams (twitch_stream_id) VALUES (?)').run('4242424242');
    const insert = db.prepare(
      "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('recap', 1, '111', ?)",
    );
    insert.run('recap:4242424242');
    expect(() => insert.run('recap:4242424242')).toThrow(/UNIQUE/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO publications (type, stream_id, channel_id, idempotency_key) VALUES ('announcement', 1, '111', 'recap:4242424242')",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it('outbox_jobs carries a claiming epoch and the single pending dashboard-job rule (R2-007)', () => {
    const db = createTestDb();
    expect(columns(db, 'outbox_jobs')).toContain('claiming_epoch');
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

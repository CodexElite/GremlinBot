/** Frozen schema definition — docs/schema.md is the single source of truth.
 * Migration 001 is generated from it (Addendum R2 §A3). */

export const MIGRATION_001_SQL = `
-- Saber Lounge Bot — migration 001 (frozen schema, Spec v0.2 §5 as amended by Addendum R2 §A3)
-- Forward-only. Never edit after it ships; later changes are new migrations.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  local_time TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_instances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_id INTEGER REFERENCES schedule_slots(id) ON DELETE SET NULL,
  origin TEXT NOT NULL CHECK (origin IN ('recurring', 'additional', 'moved')),
  scheduled_start_utc INTEGER NOT NULL,
  original_start_utc INTEGER,
  moved_from_instance_id INTEGER REFERENCES schedule_instances(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'tentative', 'cancelled', 'rest', 'completed')),
  title TEXT NOT NULL,
  category TEXT,
  note TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_schedule_instances_slot_start
  ON schedule_instances(slot_id, scheduled_start_utc) WHERE slot_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS streams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  twitch_stream_id TEXT NOT NULL UNIQUE,
  started_at INTEGER,
  ended_at INTEGER,
  title TEXT,
  vod_url TEXT,
  is_recovered INTEGER NOT NULL DEFAULT 0 CHECK (is_recovered IN (0, 1))
);

CREATE TABLE IF NOT EXISTS stream_category_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stream_id INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  category_id TEXT,
  category_name TEXT NOT NULL,
  observed_at_utc INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_category_history_stream
  ON stream_category_history(stream_id, observed_at_utc);

CREATE TABLE IF NOT EXISTS stream_viewer_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stream_id INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  sampled_at_utc INTEGER NOT NULL,
  viewer_count INTEGER NOT NULL CHECK (viewer_count >= 0)
);
CREATE INDEX IF NOT EXISTS ix_viewer_samples_stream
  ON stream_viewer_samples(stream_id, sampled_at_utc);

CREATE TABLE IF NOT EXISTS publications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  stream_id INTEGER REFERENCES streams(id) ON DELETE SET NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT,
  thread_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  published_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_publications_type_stream
  ON publications(type, stream_id) WHERE stream_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS dashboard_state (
  guild_id TEXT PRIMARY KEY,
  channel_id TEXT,
  message_id TEXT,
  last_payload_hash TEXT,
  last_rendered_at INTEGER
);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('announce', 'recap', 'dashboard-edit', 'thread-continuation', 'manual')),
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'dispatching', 'delivered', 'needs_review', 'dead', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  claimed_by TEXT,
  claimed_at INTEGER,
  claiming_epoch INTEGER,
  result_message_id TEXT,
  result_thread_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_outbox_state ON outbox_jobs(state, created_at);
-- R2-007: at most one pending dashboard-edit job per guild. The guild is
-- carried in the payload; the partial unique index below is on kind+state
-- for the single-guild MVP (one guild, one dashboard). Multi-guild would
-- need a guild_id column and a (guild_id, kind, state) index instead.
CREATE UNIQUE INDEX IF NOT EXISTS uq_outbox_one_pending_dashboard
  ON outbox_jobs(kind) WHERE kind = 'dashboard-edit' AND state = 'pending';

CREATE TABLE IF NOT EXISTS instance_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_instance_id TEXT,
  ownership_epoch INTEGER NOT NULL DEFAULT 0,
  acquired_at INTEGER,
  heartbeat_at INTEGER
);
INSERT OR IGNORE INTO instance_lock (id, owner_instance_id, ownership_epoch, acquired_at, heartbeat_at)
  VALUES (1, NULL, 0, NULL, NULL);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_audit_actor ON audit_log(actor_id, created_at);

CREATE TABLE IF NOT EXISTS twitch_tokens (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_token_encrypted TEXT,
  refresh_token_encrypted TEXT,
  expires_at INTEGER,
  scopes TEXT,
  updated_at INTEGER
);
`;

# Frozen Schema — Authoritative Definition (Migration 001)

**Status: FROZEN for Phase 0.** This document is the single source of truth for
the database schema (Addendum R2 §A3, R2-003.1). Every table, column, type,
constraint, index, and foreign key is listed exactly once here. From the freeze
onward, this definition prevails over any prose description in Specification
v0.2 or Addendum R2. Migration 001 (`src/db/migrations/001_initial.ts`) is
generated from this definition. No table or column may exist in migration 001
that is not in this definition, and no post-freeze change is made by editing
migration 001 — changes go through this definition and a later migration.

**Conventions:** one SQLite file, WAL mode, foreign keys ON. All timestamps are
UTC epoch milliseconds (INTEGER). IDs from Discord and Twitch are TEXT. No
secrets are ever stored in the database (tokens live only in the encrypted
protected store, `twitch_tokens`, as ciphertext columns).

## Tables (13)

### settings

| Column     | Type    | Constraints                 |
| ---------- | ------- | --------------------------- |
| key        | TEXT    | PRIMARY KEY                 |
| value      | TEXT    | NOT NULL (JSON text)        |
| updated_at | INTEGER | NOT NULL (UTC epoch ms)     |
| updated_by | TEXT    | NOT NULL (actor Discord ID) |

Guild configuration. Keys and their authorization policies are declared in
`src/config/settings.ts` (R2-002); the registry is the other half of the freeze.

### schedule_slots — recurring template

| Column     | Type    | Constraints                      |
| ---------- | ------- | -------------------------------- |
| id         | INTEGER | PRIMARY KEY AUTOINCREMENT        |
| weekday    | INTEGER | NOT NULL, CHECK 0–6 (0 = Sunday) |
| local_time | TEXT    | NOT NULL (`HH:MM` local time)    |
| title      | TEXT    | NOT NULL                         |
| category   | TEXT    | NULL                             |
| active     | INTEGER | NOT NULL DEFAULT 1, CHECK 0/1    |
| created_at | INTEGER | NOT NULL                         |
| updated_at | INTEGER | NOT NULL                         |

### schedule_instances — one row per concrete broadcast

| Column                 | Type    | Constraints                                                                                         |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| id                     | INTEGER | PRIMARY KEY AUTOINCREMENT                                                                           |
| slot_id                | INTEGER | NULL, REFERENCES schedule_slots(id) ON DELETE SET NULL (null = additional broadcast)                |
| origin                 | TEXT    | NOT NULL, CHECK IN ('recurring', 'additional', 'moved')                                             |
| scheduled_start_utc    | INTEGER | NOT NULL (UTC epoch ms)                                                                             |
| original_start_utc     | INTEGER | NULL (set when moved)                                                                               |
| moved_from_instance_id | INTEGER | NULL, self-reference REFERENCES schedule_instances(id) ON DELETE SET NULL                           |
| status                 | TEXT    | NOT NULL DEFAULT 'scheduled', CHECK IN ('scheduled', 'tentative', 'cancelled', 'rest', 'completed') |
| title                  | TEXT    | NOT NULL                                                                                            |
| category               | TEXT    | NULL                                                                                                |
| note                   | TEXT    | NULL                                                                                                |
| created_by             | TEXT    | NULL (actor Discord ID)                                                                             |
| created_at             | INTEGER | NOT NULL                                                                                            |
| updated_at             | INTEGER | NOT NULL                                                                                            |

Unique partial index `uq_schedule_instances_slot_start` on
`(slot_id, scheduled_start_utc) WHERE slot_id IS NOT NULL` — materialization
is idempotent; a move never edits a time in place (it cancels the original and
creates a linked moved instance).

### streams — one row per broadcast

| Column           | Type    | Constraints                   |
| ---------------- | ------- | ----------------------------- |
| id               | INTEGER | PRIMARY KEY AUTOINCREMENT     |
| twitch_stream_id | TEXT    | NOT NULL UNIQUE               |
| started_at       | INTEGER | NULL (UTC epoch ms)           |
| ended_at         | INTEGER | NULL                          |
| title            | TEXT    | NULL                          |
| vod_url          | TEXT    | NULL                          |
| is_recovered     | INTEGER | NOT NULL DEFAULT 0, CHECK 0/1 |

`is_recovered` (R2-003.4) is set true only when a record is created or closed
by Helix reconciliation rather than an observed EventSub event. A recovered
record must never present a go-live time as observed; its recap takes start/end
from the VOD. The flag is permanent; it is not cleared when the recap posts.
There is NO `categories` JSON column and NO `announcement_message_id` /
`recap_message_id` columns (R2-003 resolutions) — categories live in
`stream_category_history`, postings live in `publications`.

### stream_category_history — timestamped category observations

| Column          | Type    | Constraints                                        |
| --------------- | ------- | -------------------------------------------------- |
| id              | INTEGER | PRIMARY KEY AUTOINCREMENT                          |
| stream_id       | INTEGER | NOT NULL, REFERENCES streams(id) ON DELETE CASCADE |
| category_id     | TEXT    | NULL                                               |
| category_name   | TEXT    | NOT NULL                                           |
| observed_at_utc | INTEGER | NOT NULL                                           |

Index `ix_category_history_stream` on `(stream_id, observed_at_utc)`. The recap
lists categories in observed order with no duplicates.

### stream_viewer_samples — the only MVP viewer statistic

| Column         | Type    | Constraints                                        |
| -------------- | ------- | -------------------------------------------------- |
| id             | INTEGER | PRIMARY KEY AUTOINCREMENT                          |
| stream_id      | INTEGER | NOT NULL, REFERENCES streams(id) ON DELETE CASCADE |
| sampled_at_utc | INTEGER | NOT NULL                                           |
| viewer_count   | INTEGER | NOT NULL, CHECK >= 0                               |

Index `ix_viewer_samples_stream` on `(stream_id, sampled_at_utc)`. Default
sampling interval 5 minutes (configurable). Peak/average are computed only from
these samples and labelled as sampled figures.

### publications — registry of everything posted

| Column          | Type    | Constraints                                     |
| --------------- | ------- | ----------------------------------------------- |
| id              | INTEGER | PRIMARY KEY AUTOINCREMENT                       |
| type            | TEXT    | NOT NULL (recap / announcement / future types)  |
| stream_id       | INTEGER | NULL, REFERENCES streams(id) ON DELETE SET NULL |
| channel_id      | TEXT    | NOT NULL                                        |
| message_id      | TEXT    | NULL                                            |
| thread_id       | TEXT    | NULL                                            |
| idempotency_key | TEXT    | NOT NULL UNIQUE                                 |
| published_at    | INTEGER | NULL                                            |

Unique partial index `uq_publications_type_stream` on `(type, stream_id)
WHERE stream_id IS NOT NULL` — one publication per (type, stream) at the
database level, not just in code.

### dashboard_state — persistent dashboard anchor

| Column            | Type    | Constraints |
| ----------------- | ------- | ----------- |
| guild_id          | TEXT    | PRIMARY KEY |
| channel_id        | TEXT    | NULL        |
| message_id        | TEXT    | NULL        |
| last_payload_hash | TEXT    | NULL        |
| last_rendered_at  | INTEGER | NULL        |

`last_payload_hash` is a hash of the canonical dashboard payload EXCLUDING
volatile fields (last-updated timestamp, relative-time strings, countdown
text). Volatile text is rendered at edit time, not compared (D6).

### outbox_jobs — persistent pending-job store (transactional outbox)

| Column            | Type    | Constraints                                                                                                        |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| id                | INTEGER | PRIMARY KEY AUTOINCREMENT                                                                                          |
| idempotency_key   | TEXT    | NOT NULL UNIQUE                                                                                                    |
| kind              | TEXT    | NOT NULL, CHECK IN ('announce', 'recap', 'dashboard-edit', 'thread-continuation', 'manual')                        |
| payload           | TEXT    | NOT NULL (JSON)                                                                                                    |
| state             | TEXT    | NOT NULL DEFAULT 'pending', CHECK IN ('pending', 'dispatching', 'delivered', 'needs_review', 'dead', 'superseded') |
| attempts          | INTEGER | NOT NULL DEFAULT 0, CHECK >= 0                                                                                     |
| next_attempt_at   | INTEGER | NULL                                                                                                               |
| claimed_by        | TEXT    | NULL (instance ID)                                                                                                 |
| claimed_at        | INTEGER | NULL                                                                                                               |
| claiming_epoch    | INTEGER | NULL (R2-001.4 — epoch recorded when the job was claimed)                                                          |
| result_message_id | TEXT    | NULL                                                                                                               |
| result_thread_id  | TEXT    | NULL                                                                                                               |
| created_at        | INTEGER | NOT NULL                                                                                                           |
| updated_at        | INTEGER | NOT NULL                                                                                                           |

Index `ix_outbox_state` on `(state, created_at)`. Unique partial index
`uq_outbox_one_pending_dashboard` on `(kind) WHERE kind = 'dashboard-edit'
AND state = 'pending'` (R2-007, single-guild MVP: at most one pending
dashboard-edit job; a new one supersedes the old in the same transaction as
its insert). Announcements, recaps, and thread continuations are never
coalesced.

### instance_lock — single row, epoch fencing (R2-001)

| Column            | Type    | Constraints                                                   |
| ----------------- | ------- | ------------------------------------------------------------- |
| id                | INTEGER | PRIMARY KEY CHECK (id = 1)                                    |
| owner_instance_id | TEXT    | NULL (fresh random ID per process start)                      |
| ownership_epoch   | INTEGER | NOT NULL DEFAULT 0 (increments on every acquisition/takeover) |
| acquired_at       | INTEGER | NULL                                                          |
| heartbeat_at      | INTEGER | NULL                                                          |

Seeded with one row `(1, NULL, 0, NULL, NULL)` by migration 001. Stale
takeover threshold default 60s; heartbeat every 15s (both configurable).

### processed_events — idempotency ledger

| Column      | Type    | Constraints                       |
| ----------- | ------- | --------------------------------- |
| event_id    | TEXT    | PRIMARY KEY (EventSub message ID) |
| type        | TEXT    | NOT NULL                          |
| received_at | INTEGER | NOT NULL                          |

Pruned after 30 days.

### audit_log

| Column     | Type    | Constraints                                 |
| ---------- | ------- | ------------------------------------------- |
| id         | INTEGER | PRIMARY KEY AUTOINCREMENT                   |
| actor_id   | TEXT    | NOT NULL (Discord ID)                       |
| action     | TEXT    | NOT NULL                                    |
| detail     | TEXT    | NULL (JSON; never a requested/secret value) |
| created_at | INTEGER | NOT NULL                                    |

Index `ix_audit_actor` on `(actor_id, created_at)`. Retention 90 days,
owner-configurable 30–365 days.

### twitch_tokens — protected store (ciphertext only)

| Column                  | Type    | Constraints                |
| ----------------------- | ------- | -------------------------- |
| id                      | INTEGER | PRIMARY KEY CHECK (id = 1) |
| access_token_encrypted  | TEXT    | NULL                       |
| refresh_token_encrypted | TEXT    | NULL                       |
| expires_at              | INTEGER | NULL                       |
| scopes                  | TEXT    | NULL                       |
| updated_at              | INTEGER | NULL                       |

Plaintext tokens are never stored anywhere in the database or logs. Without
an encryption key, this table holds only expiry/scope metadata.

## Resolved overlaps (R2-003)

- `schedule_overrides` (v0.2 base list) is REMOVED — `schedule_instances` is
  the only occurrence table.
- `streams.categories` JSON is REMOVED — `stream_category_history` only.
- `streams.announcement_message_id` / `recap_message_id` are REMOVED —
  `publications` is the record of what was posted.
- Recovered-stream flag is `streams.is_recovered` (defined above).
- `dashboard_state` is defined once, with the volatile-excluded hash.

## Actor / author columns (for deletion, R2-006)

Columns naming a person: `settings.updated_by`, `schedule_instances.created_by`,
`audit_log.actor_id`. Deletion procedures must cover these plus
`outbox_jobs` payloads naming the identifier, host log files, and backups
(via the hash-only tombstone re-applied on restore).

# Phase 1 — Slice 5: Privacy and Deletion — Completion Record

**Status: implemented, all gates green, awaiting independent review.**
**Authorization:** Phase 1 Slice 5, authorized by the Product Owner Dec 2, 2026
under the approved Phase 1 specification, implementation plan, and recorded
owner decisions. No schema changes (no migration, no new database table), no
Phase 2 work, no production deployment.

**Scope (plan §4 Slice 5; traceability P1-10, P1-11, P1-12, P1-14, P1-24,
P1-25, P1-26, P1-27, P1-33, P1-34; Spec §7 + Addendum A6/R2-006):**
`/owner purge` (per-person + guild), keyed-HMAC deletion tombstones,
dispatch coordination, interrupted-purge recovery, restore gate, backup
expiration by age, host-log honesty, retention pruning, the plain-language
privacy statement, and tombstone/key state in `/status`.

## What was built

### Tombstone store — `src/core/tombstones.ts`

- Owner-only JSON file `deletion-tombstones.json` on the data volume beside
  the database (same directory as `backup-status.json`), mode 0600, written
  atomically (temp file + fsync + rename + directory fsync). Never inside a
  backup payload, never overwritten by a restore — it survives a restore by
  construction.
- Entries carry the keyed HMAC hash (never the raw identifier), kind
  (`person`/`guild`), status (`in-progress`/`completed`/`failed`), steps
  completed, per-table counts, timestamps, key version, age-out date and
  assurance flag. A corrupt file is reported as corrupt, never treated as
  empty — an empty store would claim no deletions ever happened.
- Key scheme (D-P1-36): `DELETION_TOMBSTONE_KEY` (current, ≥ 32 chars) +
  `DELETION_TOMBSTONE_RETIRED_KEYS` (comma-separated, verify-only) +
  `DELETION_TOMBSTONE_KEYS_LOST=acknowledged`. Key version = first 8 hex of
  SHA-256(key); HMAC-SHA256 over `kind:identifier`, so a person hash can
  never collide with a guild hash of the same string. Rotation keeps the old
  key for verification — tombstones cannot be re-derived without the raw
  identifiers, which are deleted. If every key is lost, publishing stays
  refused until the owner explicitly acknowledges the loss; old entries are
  kept but marked unverifiable, never deleted, never re-verified.
- Fail-closed (F-3): a missing, short, or lost-unacknowledged key, a corrupt
  file, an unfinished purge, or a standing restore marker all make
  `canPublish()` false. The bot still starts and answers `/status` — it
  starts degraded, not dead — so the owner can see why and fix the key by
  restarting. The key value never appears in code, tests (injected test key),
  logs, chat, or the repo; `.env.example` carries a commented placeholder
  only.

### Purge service — `src/modules/privacy/purge-service.ts`

- `/owner purge user <id>` and `/owner purge guild`, owner-only, guild-scoped
  registration alongside the Slice 4 commands. Guild purge additionally gated
  by the `guild_purge_enabled` setting.
- Confirmation (D-P1-38): preview first (per-table counts + confirmation
  code = first 8 hex of the tombstone hash), second invocation with the
  matching code executes. The code is a typo guard bound to the target, not a
  secret — the owner tier is the authentication. Destructive work never runs
  on a single invocation.
- Order: the tombstone entry is durably written and verified by re-read
  BEFORE any row is purged. Each step runs in its own transaction
  (all-or-nothing per step) and is idempotent. The verification search runs
  last and must return zero before the entry is marked completed; a purge
  never reports completion it did not achieve — a failed verification leaves
  the entry unfinished with the remaining counts, and the reply says exactly
  what was and was not removed.
- Coverage (P1-27): `audit_log.actor_id` AND detail JSON,
  `settings.updated_by` AND value JSON, `schedule_instances.created_by` AND
  note, outbox payloads. Attribution columns are anonymized with the
  `deleted-user` marker (D-P1-03, F-2); rows that ARE the person's data
  (person-only outbox jobs — payload with an exact-identifier leaf, any kind
  except `dashboard-edit` — and rows naming the identifier as subject) are
  deleted outright. Shared jobs are scrubbed; terminal jobs are scrubbed, not
  cancelled. The post-purge verification search must return zero.
- The purge audit entry, log line, and reply contain the tombstone hash +
  counts only — never the raw identifier. The completion audit entry is
  written after verification passes and before the entry is marked completed,
  deduped by hash so a resumed purge does not write it twice. A successful
  person purge enqueues a dashboard-edit job so the live message is
  re-rendered from scrubbed state.
- Guild purge (D-P1-43): deletes every guild row — settings, slots,
  instances, streams (+ cascade children), publications, dashboard state,
  outbox jobs, processed events, audit log, Twitch tokens — except
  `instance_lock`, which is the publisher lock, not guild data. The live
  Discord dashboard message is deleted best-effort first (via the lifecycle),
  and listed in the reply for manual deletion when that fails or is unwired.
  After a guild purge the bot holds no configuration at all and must be set
  up again; the reply says so.

### Dispatch coordination — dispatcher + lifecycle (P1-24, F-5)

- Purges serialize through the dispatcher's executor (`runExclusive`), so no
  dashboard dispatch is in flight while rows are being scrubbed.
- The dispatcher gates poll, tick, and all four admin facades on
  `canPublish()` at cycle entry (D-P1-42). While the gate is closed it
  attempts a purge resume once (throttled to one attempt a minute — a failed
  purge must not be retried every 2 s poll cycle), then refuses the cycle:
  no job is claimed, no lifecycle call is made.
- The lifecycle re-checks the gate immediately before every Discord publish
  (edit in place, adopt reconciling edit, create) — the dispatcher gates at
  cycle entry, but the gate can close mid-cycle (a restore marker appearing,
  the file going corrupt). The check sits before the create barrier is
  recorded, so a refused create leaves no barrier behind. Deletions are not
  gated: deleting removes content, it cannot leak an identifier.
- `tombstone-gate` is a non-blocking park reason (added to
  `REVIEW_GATE_NON_BLOCKING`): the publish was refused before any Discord
  call, so nothing is uncertain — and the refusal is transient by design (the
  purge completes, the gate reopens), so it must not leave a sticky review
  block behind. A parked `tombstone-gate` job stays visible in `/status`
  until an admin operation resolves it, but never blocks automatic creates.
- Why no hash inversion is needed: the purge scrubs the data at the source,
  and dispatch always regenerates payloads from current DB state — a job
  dispatched after a purge can only publish scrubbed data. The gate exists to
  cover the window where a purge is mid-flight.

### Interrupted-purge recovery — `resumeUnfinished()` (P1-33/34)

- The tombstone entry IS the purge state (no new table). Entry written
  first; each step idempotent; completion requires a zero verification AND
  the entry marked completed.
- On startup, and before any dispatch for the affected guild (via the
  dispatcher's gated resume), unfinished entries resume. While in-progress,
  the identifier is treated as deleted for dispatch. The reply is sent only
  after verified completion; if the process died before the reply, re-running
  the purge command resumes/completes idempotently and then confirms.
- Resume recovers the raw identifier by enumeration (D-P1-39): every value
  in the identifier-bearing columns, plus every 16–20-digit substring of
  every digit run in the JSON/text fields, hashed against the tombstone. The
  enumeration covers exactly the fields the verification search covers, so
  "no candidate matches" is equivalent to "nothing left to purge" — and in
  that case the entry is completed with a `resume-no-candidate` step.
  Completion is recorded in the audit log (tombstone hash only).

### Restore gate — `reapplyAfterRestore()` (P1-25)

- Marker mechanism (D-P1-40): `restore-pending.json` in the data directory,
  created by the operator as part of the restore procedure in
  `docs/backup-and-restore.md`. On startup, when the marker stands, the bot
  re-applies tombstones (resumes unfinished entries, then re-runs completed
  entries whose identifier is recoverable from the restored database — data
  came back with the restore) BEFORE login/`markReady`, and clears the marker
  only on success. A restore-gate failure is fatal: the bot refuses to start
  (throw → shutdown cleanup → non-zero exit), because publishing over
  unrestored data would undo deletions. Publishing is refused while the
  marker stands.
- A completed entry with a non-zero verification re-opens and re-runs — the
  internal execute short-circuits as already-completed only when verification
  is zero.

### Backup expiration by age (P1-26)

- `computeAgeOut`: the newest backup that could contain the identifier ages
  out 7 days after it was taken, under normal rotation (D-P1-41). Assured
  only when the newest backup is < 48 h old (backups demonstrably still
  running); older means rotation may be stalled, and the purge reply says the
  date is NOT assured instead of promising it. No local backups means nothing
  local to age out. `listBackups` is now exported from `src/core/backup.ts`
  for this (and for the monthly verification).

### Host log files (P1-11, P1-26)

- Checked first: the bot writes NO log files — logs go to stdout via pino;
  only `health.json`, `backup-status.json`, and probe files are written
  (D-P1-44). So there is nothing to redact, and the purge reply and the
  privacy statement say so honestly: Docker-captured logs and off-host backup
  copies are outside the bot's control and are never promised as deleted.

### Retention pruning — `src/modules/privacy/retention.ts` (P1-14)

- Daily non-critical scheduler job (`retention-pruning`): audit log at
  `audit_retention_days` (default 90, clamped 30–365; an invalid stored value
  falls back to 90 with a warning, never to a fail-open zero),
  `processed_events` at 30 days, stream records at 12 months by
  `COALESCE(ended_at, started_at)` (a stream with no end uses its start).
  No stream rows exist in Phase 1 — the prune is written now so Phase 2/3
  only add rows, not a new job; children cascade via `ON DELETE CASCADE`.
- Pruning is deliberately separate from the purge service: a purge is an
  on-demand, owner-invoked deletion of one identifier; this is time-based,
  whole-table hygiene. The audit prune is the second sanctioned exception to
  the audit log's append-only norm (the first is the purge anonymization —
  both documented in the audit repository header).

### Privacy statement (P1-10)

- `docs/privacy.md` rewritten in plain language: what is stored, why, how
  long, who can see it, no member message content read/stored, nothing
  sold/shared, how to request deletion including the backup age-out window
  and the honest limits. Written by a delegated subagent; no other repo file
  touched, no commit, no push.
- **Public GitHub Pages site (D-P1-07): NOT created — the GitHub connector
  cannot create repositories.** Verified by the subagent: `create_repository`
  fails 404 for `orgs/CodexElite` (a personal account, not an org) and 403
  `Resource not accessible by integration` for `POST /user/repos` (the GitHub
  App token cannot create repositories). There is also no connector tool to
  enable Pages. The exact `index.md` content and the precise owner steps are
  in the subagent's report (create public repo `gremlinbot-privacy` under
  CodexElite, add `index.md`, enable Pages from main, verify the expected
  URL `https://codexelite.github.io/gremlinbot-privacy/`, set
  `privacy_statement_url` to it, link it in the Developer Portal). The
  statement was NOT put in the private repo, and the private repository was
  NOT exposed. `/privacy` was verified to link a configured URL (test with
  the expected URL as the fixture value); the URL itself is unset until the
  owner publishes the site.

### `/status` (P1-12)

- New `tombstones` section: key state (`ok` / `MISSING` / `INVALID` /
  `LOST` / `loss acknowledged`), file state (`ok` / `none yet` /
  `CORRUPT`), unfinished purge count, unverifiable count, and a
  `RESTORE PENDING` line. A missing key or a standing marker is shown
  honestly here instead of a silent publishing stall.

## Decisions (D-P1-36 – D-P1-45)

- **D-P1-36 — Key scheme.** Current + retired keys + explicit loss
  acknowledgement; key version = first 8 hex of SHA-256(key). Rationale:
  rotation without re-derivation (raw identifiers are gone); fingerprints
  are safe to store and log; loss acknowledgement is explicit and never
  deletes old entries.
- **D-P1-37 — Tombstone file.** Beside the DB, 0600, atomic temp + fsync +
  rename; never in backups, never overwritten by a restore. Rationale: the
  file survives restore by construction, and it IS the purge state (P1-33).
- **D-P1-38 — Confirmation design.** Preview (counts + code) then a second
  invocation with the matching code. Rationale: the code is a typo guard
  bound to the target, not a secret; the owner tier is the authentication.
- **D-P1-39 — Restore identifier recovery by enumeration.** Candidates from
  the restored DB, hashed against the tombstones. Rationale: tombstones store
  hashes only, so the identifier must be re-derived; the enumeration covers
  exactly the verification fields.
- **D-P1-40 — Restore marker.** `restore-pending.json`, created by the
  operator, cleared only after successful re-application; gate failure is
  fatal. Rationale: the bot enforces the gate itself — the runbook alone is
  not a control.
- **D-P1-41 — Age-out computation.** Newest backup mtime + 7 days; assured
  only when the newest backup is < 48 h old. Rationale: the date must come
  from the actual backup files, and a stalled rotation must be stated
  plainly.
- **D-P1-42 — Dispatch gate.** Purges through the dispatcher's executor;
  dispatcher gates poll/tick/admin facades; lifecycle re-checks before each
  publish; `tombstone-gate` is non-blocking. Rationale: defence in depth with
  no sticky failure — a transient refusal must not block recovery.
- **D-P1-43 — Guild purge scope.** All guild rows except `instance_lock`;
  live message deleted best-effort, manual deletion reported on failure.
  Rationale: the lock is publisher state, not guild data; a Discord failure
  must not fail the authoritative DB deletion.
- **D-P1-44 — Log files.** The bot writes no log files (stdout only); the
  honest limits are disclosed, not papered over. Rationale: never claim
  redaction of files the bot never writes.
- **D-P1-45 — Retention.** Daily non-critical job; audit 90 d (configurable
  30–365, invalid → 90 + warn); processed events 30 d; streams 12 mo.
  Rationale: time-based hygiene is separate from on-demand purge; an invalid
  setting must never silently widen or narrow the window.

## Repository additions (purge steps)

- `AuditRepository`: `anonymizeActor`, `scrubDetail`, `pruneOlderThan`
  (sanctioned exceptions to the append-only norm, documented in the header).
- `SettingsRepository`: `countNaming`, `anonymizeUpdatedBy`, `scrubValues`
  (scrub preserves `updated_by` — that column is `anonymizeUpdatedBy`'s job).
- `ScheduleInstancesRepository`: `countNaming`, `anonymizeCreatedBy`,
  `scrubNotes`.
- `OutboxRepository`: `countNaming`, `listNaming`, `scrubPayload`,
  `cancelJob` (non-terminal states only; a `dispatching` job cancelled here
  is a stale claim by construction — purges run through the executor).
- `DashboardStateRepository`: `deleteGuild`.
- Shared helpers: `src/db/json-scrub.ts` (`scrubIdentifier`,
  `containsIdentifier`, `hasExactIdentifierLeaf`, `escapeLike`);
  `src/core/constants.ts` (`ANONYMIZED_ACTOR = 'deleted-user'`).
- Guild-wide deletes run as direct SQL in the purge service (one
  cross-table maintenance operation; four of the ten tables have no
  repository), documented there. Person-purge steps go through the
  repositories.

## Tests (mocked/fake only, no live Discord)

New files: `test/unit/tombstones.test.ts` (13 tests),
`test/unit/purge-service.test.ts` (15 tests), `test/unit/retention.test.ts`
(6 tests). Extended: `test/unit/dashboard-lifecycle.test.ts` (+4 gate /
`deleteMessageById` tests), `test/integration/dashboard-dispatcher.test.ts`
(+3 gate / serialization tests), `test/integration/admin-commands.test.ts`
(+5 `/owner purge` router tests + 1 `/privacy` URL test),
`test/unit/discord-client.test.ts` (+4 `/status` tombstone tests),
`test/integration/backup.test.ts` + harness fixtures (tombstone field).

Coverage includes: the R2-006 deletion drill (seed → preview → wrong-code
refusal → purge → zero verification → tombstone file hash-only → completion
audit hash-only → idempotent re-run); per-table counts; anonymization vs
outright deletion; person-only vs shared outbox jobs; malformed identifiers;
empty purges; interrupted-purge resume after a simulated restart (fresh store

- fresh service on the same directory); resume with no candidate; failed
  entry resumable by re-running the command; restore re-application
  (re-seeded data re-purged); enumeration from every covered field including a
  substring inside a longer digit run; guild purge (all tables zero except the
  one completion audit entry; live message deleted; manual-deletion reporting;
  disabled gate); key rotation (retired key verifies, lost key unverifiable
  until acknowledged); missing/short key fail-closed; corrupt file fail-closed;
  restore marker blocks publishing; age-out computation (assured, stalled, no
  backups, non-backup files ignored); retention pruning incl. stream cascade
  and the 12-month start-fallback; dispatcher poll/tick refusal + resume;
  `runExclusive` serialization; `/owner` tier denial + audit; `/privacy` URL
  linking; `/status` tombstone lines.

**Full suite: 471 tests passing (was 420; +51), 27 files.**
`npx tsc --noEmit`, `npx eslint src test`, `npx prettier --check .`,
`npm run build` — all clean. Migration 001 and `docs/schema.md` untouched
(verified via `git status`/`git diff`).

## Files changed

- New: `src/core/tombstones.ts`, `src/core/constants.ts`,
  `src/db/json-scrub.ts`, `src/modules/privacy/purge-service.ts`,
  `src/modules/privacy/retention.ts`, `src/modules/privacy/index.ts`,
  `src/modules/admin/purge-commands.ts`, `test/unit/tombstones.test.ts`,
  `test/unit/purge-service.test.ts`, `test/unit/retention.test.ts`,
  `docs/phase-1-slice-5.md` (this file).
- Modified: `.env.example`, `src/config/env.ts`, `src/core/backup.ts`
  (`listBackups` exported), `src/db/repositories/` (audit, settings,
  schedule-instances, outbox, dashboard-state),
  `src/modules/dashboard/dispatcher.ts`, `src/modules/dashboard/lifecycle.ts`,
  `src/modules/admin/commands.ts`, `src/discord/client.ts`,
  `src/discord/commands/index.ts`, `src/index.ts`, `docs/privacy.md`,
  `docs/backup-and-restore.md`, `docs/acceptance-matrix.md`, test harnesses
  (`test/helpers.ts`, lifecycle/dispatcher/admin-commands/discord-client/
  backup tests).
- The plan's traceability-table rows were NOT edited.

## Honest flags / open items

- **No live Discord verification — Slice 6.** Every Discord interaction
  here is through the fake gateway. The real gateway's REST calls, the
  `/owner purge` deferral timing, and the restore-gate behaviour on the
  deployment are all Slice 6 (test guild) work.
- **Owner must generate the real `DELETION_TOMBSTONE_KEY` on his PC**
  (`openssl rand -hex 32`) and set it in the deployment environment before
  the bot can publish or purge. Without it the bot starts degraded:
  publishing refused, `/status` says why. The key must never go in the repo
  or chat. Rotation and loss-recovery procedures are in
  `docs/backup-and-restore.md`.
- **Owner must create the public `gremlinbot-privacy` Pages repo** (the
  connector cannot create repositories) and set `privacy_statement_url` to
  the published URL, plus link it in the Discord Developer Portal. The exact
  content and steps are in the Slice 5 privacy subagent report; the expected
  URL is `https://codexelite.github.io/gremlinbot-privacy/` (unverified —
  the repo does not exist yet).
- **Executor `stop()` timing test:** no change. The pre-existing flake noted
  in Slice 4 (one failure under full-suite load) did not recur in Slice 5
  runs.
- **A parked `tombstone-gate` job** stays visible in `/status` (needsReview)
  until a delivered admin operation resolves it. It never blocks automatic
  creates (non-blocking reason), but the count is noise until then — accepted
  as consistent with `not-configured` parks.
- **Guild purge deletes the `guild_purge_enabled` setting itself**, so the
  gate is off again after a guild purge until the owner re-enables it during
  re-setup. Intended: a fresh setup should not inherit a live purge switch.

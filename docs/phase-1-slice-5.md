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
  identifiers, which are deleted. If every key is lost, publishing
  stays refused while any entry is unverifiable — acknowledgement
  does NOT re-open it (owner decision D-P1-55, Dec 2, 2026,
  superseding the Slice 5 behaviour); old entries are kept but
  marked unverifiable, never deleted, never re-verified.
- Fail-closed (F-3): a missing, short, or lost key (acknowledged or
  not — D-P1-55), a corrupt file, an unfinished purge, or a standing
  restore marker all make `canPublish()` false. The bot still starts and answers `/status` — it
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
  deletes old entries. (Superseded in part by D-P1-55, Dec 2, 2026:
  acknowledgement no longer re-opens publishing — it is a marker
  only, and publishing stays refused while any entry is
  unverifiable.)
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

## Corrective review — Issue #12 (P1-R20–P1-R24)

Rune reviewed Slice 5 at `a9b85c1` (CI #33 green) and opened Issue #12:
deletion durability, key rotation, backup safety. All five findings
were addressed; no previously approved privacy or security guarantee
was weakened — where a fix touched an approved behaviour (the
confirmation code), the change is recorded as a decision below, and
the preview-first requirement is intact.

### P1-R20 — key rotation and resumed-purge identity

The resumed purge recomputed the tombstone hash under the CURRENT
key, so an unfinished entry created under a retired key could never
complete, and a guild entry under an old key was skipped or
mismatched the same way. A tombstone's identity is now its STORED
hash, never a hash recomputed under the current key (D-P1-47):
resume, re-apply, and execute resolve an existing entry by verifying
the identifier against stored entries with ANY loaded key (current +
retired), via `TombstoneStore.findEntryForIdentifier` /
`isVerifiable`. While an unverifiable unfinished entry exists, no new
purge starts (`assertNoUnverifiableUnfinished` → `TombstoneKeyError`);
the owner restores the retired key or acknowledges the loss
explicitly. A missing key is never interpreted as "no candidate" and
an entry is never marked complete on that basis; a restore does not
clear its marker while any entry is unverifiable
(`reapplyAfterRestore` fails fast). Acknowledgement never completes an
unverifiable purge — acknowledgement is not proof.

> **Correction (D-P1-55, Dec 2, 2026):** the sentence above originally
> said acknowledging a loss re-opened publishing. That was the Slice 5
> behaviour, and it is superseded: the owner decided publishing stays
> refused while any entry is unverifiable, acknowledged or not.
> `DELETION_TOMBSTONE_KEYS_LOST=acknowledged` is now a marker only
> (visible in /status as `lost-acknowledged`); publishing resumes only
> when the keys are recovered. (Correction, Issue #12 follow-up:
> this note originally also named a deliberate owner reset as a way
> back — that was never authorized. D-P1-55 authorized fail closed,
> NOT a destructive reset; there is no reset procedure, and any
> other recovery requires a separate explicit owner authorization,
> which has not been granted. The code, the runbook, and the privacy
> statement were updated with it — see the third Issue #12
> corrective section below.)

### P1-R21 — durable persistence verification

`writeEntry`'s reread was cache-only, the cache mutated before save,
`readFile` validated the envelope only, and a corrupt store could be
overwritten. Now (D-P1-49): entries are fully validated on read
(`validateTombstoneEntry` / `validateTombstoneFile` — full shape, not
just envelope); `save()` writes temp + fsync + rename + dir fsync,
then re-reads the live file from disk, validates it, and deep-compares
it with the intended payload (`stableStringify`, sorted keys) — a
mismatch or any failure throws and the cache is untouched; writes
refuse while the store is corrupt (`assertWritable`). A `TombstoneFs`
interface (defaults to node:fs) lets tests inject disk failures. The
missing-ledger case is handled by a durable sentinel (D-P1-48):
`deletion-tombstones.established` is created after the first verified
write; a file missing while the sentinel stands is corruption/loss,
not an empty store — fail closed. A pre-sentinel deployment with an
existing file is treated as established, and the sentinel is created
on the next write. The backup side consults the same rule:
`tombstoneLedgerState` returns `unknown` (defer) for a missing file
with a standing sentinel.

### P1-R22 — deletion coverage

Person verification omitted schedule titles/categories and template
fields. A single shared field list, `PERSON_COVERAGE`, now drives
both verification and restore enumeration (D-P1-50): audit_log
(actor_id + detail), settings (updated_by + value), schedule_slots
(title + category), schedule_instances (created_by + title + category

- note), streams (title), stream_category_history (category_name),
  outbox_jobs (payload). Pure ID-reference columns are deliberately NOT
  covered (publications channel/message IDs, `streams.twitch_stream_id`,
  `processed_events.event_id`, …) — they name other objects, not the
  person, and scrubbing them would corrupt non-person records. Rendered
  content IS covered. Completion-audit ordering is now verify → write
  completion audit → re-verify → mark completed (D-P1-51): the
  completion audit actor is anonymized (`deleted-user`) when the actor
  IS the target (self-purge); the guild completion actor is always
  `system`; if the re-verification fails, the just-written audit row is
  deleted — it must never exist for an incomplete purge. The person
  dashboard refresh is best-effort and the reply now says whether it
  was queued and that the live message still shows the pre-purge render
  until the next dispatch — it never implies external deletion is
  complete. The guild manual-delete location is now persisted durably
  on the tombstone entry (D-P1-52), retried on resume/re-run, and
  cleared once deleted — fixing the Slice 5 comment/code mismatch (the
  comment claimed it was recorded when it was not). Found during this
  work: the already-completed early return in `executeGuildInternal`
  never retried an outstanding manual delete, so a re-run silently left
  the live message on Discord; the retry now runs on the
  already-completed path too, and `reapplyAfterRestore` no longer skips
  a completed guild entry with an outstanding manual delete.

### P1-R23 — backup expiration assurances

`listBackups` caught errors as empty and `computeAgeOut` claimed
"assured, no backups" on an unreadable directory. `listBackups` now
returns a discriminated `BackupInventory` (`ok` / `unknown`): a
missing directory is empty, any other read failure is `unknown`,
never empty (D-P1-53). Age-out is assured only when the inventory is
known AND the newest backup is <48 h old AND (when a status dir is
given) the backup job's own status record shows a recent successful
run (`readBackupJobHealth`); recent mtime alone is not proof. Actual
expiry is verified, not just dated: the purge records the pre-purge
backup snapshot on the entry (`backupsAtPurge`), and
`verifyBackupExpiry` / `PurgeService.checkBackupExpiry` report
`verified` (every recorded file gone), `pending` (files still
present), or `unknown` (no snapshot recorded, or inventory
unreadable) — never "verified" on an absence of evidence. An empty
snapshot (no backups existed at purge time) is vacuously verified;
only an absent snapshot (a pre-R23 entry) is unknown. Backup/purge
coordination: `runBackup` defers — new failure reason codes
`purge-in-progress` / `tombstone-unreadable` — while an unfinished
tombstone entry exists or the ledger is unreadable, so a backup taken
mid-purge can never capture pre-purge data; the deferral is a failure
outcome (the operator's scheduler retries it) and previous verified
backups are untouched. Rotation deletes nothing on an unknown
inventory.

### P1-R24 — guild completion record, gate recheck, confirmation code

The guild completion audit is now documented as the single permitted
anonymous completion record: exactly one row, actor `system`, hash
only, never the guild ID or any identifier; it is deduped by hash, so
a repeated purge or a restore re-purge never writes a second one. A
repeated guild purge is idempotent (already-completed, nothing further
removed, tombstone persists); a restore re-purges restored guild rows
before publishing resumes. The dispatcher re-checks the publish gate
inside the executor turn immediately before the lifecycle publish call
in `dispatchJob` and in `tick()` (D-P1-54) — in addition to the
cycle-entry check and the lifecycle's own per-publish checks (the
executor holds the lock across awaits, so a purge cannot interleave
mid-cycle; the dispatcher re-check makes the guarantee explicit and
reviewer-visible). The confirmation code is no longer the permanent
first-8-hex of the tombstone hash (D-P1-46): codes are random 8-hex
from `crypto.randomBytes`, single-use, 15-minute TTL, durably stored
in `purge-confirmations.json` beside the database (0600, atomic
writes); preview issues, execute consumes atomically; re-preview
invalidates the prior code for that hash; a restart does not resurrect
a used or expired code. The preview-first requirement is intact
(preview with per-table counts + code, then execute with the matching
code). Every execute consumes a fresh code, including one that turns
out to be already completed — the idempotent re-run goes through a
fresh preview like any other execute. Found during this work: the
guild handler previewed unconditionally even on the execute
invocation, which re-issued the code and invalidated the one being
presented; the execute path now checks the gate directly
(`guildPurgeEnabled()`) without previewing, and a disabled preview
issues no code.

### Decisions (D-P1-46 – D-P1-54)

- **D-P1-46 — Confirmation codes:** single-use, 15-minute TTL, random
  8 hex from `crypto.randomBytes`, durably stored in
  `purge-confirmations.json` (0600, atomic writes) beside the DB.
  Preview issues, execute consumes atomically; re-preview invalidates
  the prior code; restart does not resurrect a used/expired code.
  Preview-first preserved.
- **D-P1-47 — Entry identity across rotation:** a tombstone's identity
  is its STORED hash, never recomputed under the current key.
  Resume/re-apply/execute verify against stored entries with any
  loaded key (current + retired). Unverifiable unfinished entries
  block new purges. (Superseded in part by D-P1-55: there is no
  acknowledged-loss bypass at all — acknowledgement is a marker
  only, and publishing stays refused while any entry is
  unverifiable.)
- **D-P1-48 — Missing-ledger sentinel:** `deletion-tombstones.established`,
  created on first verified write. File missing while the sentinel
  stands = corrupt/lost, fail closed. No sentinel = never established
  = empty store.
- **D-P1-49 — Durable persistence verification:** full entry
  validation on read; cache mutates only after a successful save +
  disk readback (stable-stringify comparison); writes refuse while
  corrupt; `save()` normalizes through a JSON round-trip; injectable
  `TombstoneFs` for failure simulation.
- **D-P1-50 — Deletion coverage:** one shared `PERSON_COVERAGE` field
  list drives verification and restore enumeration. Rendered
  identifiers covered; pure ID-reference columns deliberately not.
- **D-P1-51 — Completion-audit ordering:** verify → write completion
  audit (actor anonymized on self-purge; guild always `system`) →
  re-verify → mark completed. A failed re-verification deletes the
  just-written audit row.
- **D-P1-52 — Guild manual-delete location:** persisted durably on the
  tombstone entry, retried on resume/re-run (including the
  already-completed path), cleared once deleted.
- **D-P1-53 — Backup expiration:** discriminated unknown-vs-empty
  inventory; age-out assured only on known inventory + fresh newest
  backup + healthy backup-job status; actual expiry verified against
  the recorded snapshot; `runBackup` defers while a purge is
  unfinished or the ledger is unreadable; rotation skips on unknown
  inventory.
- **D-P1-54 — Gate recheck inside the executor:** the dispatcher
  re-checks `canPublish()` immediately before the lifecycle publish
  call in `dispatchJob` and `tick()`, inside the executor turn.

### Tests (Issue #12; mocked/fake only, no live Discord)

- **Confirmation codes** (`test/unit/confirmation-codes.test.ts`,
  new, 9 tests): random 8-hex with 15-minute expiry, single-use,
  wrong code does not consume, expired code fails, re-issue
  invalidates, per-hash independence, corrupt file fails closed and
  recovers on next issue, persistence across restart, used records
  pruned (file never names an identifier).
- **Tombstone persistence** (`test/unit/tombstones.test.ts`, +6):
  missing file with sentinel = lost ledger (corrupt, publishing
  refused, writes refused); missing file without sentinel = empty;
  malformed entry (not just envelope) = corrupt; corrupt store
  refuses every write (file bytes untouched); injected write failure
  throws with cache and file unmutated; lying disk (readback
  mismatch) fails the write.
- **Key rotation and loss** (`test/unit/purge-service.test.ts`, +3):
  purge started under key A completes after rotation to B with A
  retired (same hash, same entry, original key version); missing key
  fails closed (resume fails `tombstone-key-unavailable`, entry stays
  in-progress, restore marker stands, data still present);
  acknowledged loss re-opens publishing but never completes an
  unverifiable purge.
- **Deletion coverage** (+3): every rendered field seeded and purged
  to zero (templates, instances, streams, categories), with the
  scrubbed values asserted in place; enumeration parity (restore
  re-application finds the identifier in every covered field and
  re-purges to zero); self-purge completion audit anonymized and
  verified after writing.
- **Guild manual-delete durability** (+1): location persisted across
  a simulated restart (fresh store + service, same directory) and
  retried + cleared on re-run through the already-completed path.
- **Backup expiration** (+3): unknown vs empty inventory; actual
  expiry verification (pending → verified, undefined snapshot
  unknown, empty snapshot verified, unreadable directory unknown);
  pre-purge snapshot recorded on the entry and checked via
  `checkBackupExpiry`.
- **Repeated guild purge and restore** (+2): re-run completes again
  without duplicating the single anonymous completion record; a
  restore re-purges guild rows before publishing resumes.
- **Gate recheck** (`test/integration/dashboard-dispatcher.test.ts`,
  +2): a gate that closes between the cycle-entry check and the
  publish is caught by the in-executor recheck (poll parks
  `tombstone-gate`, no send/edit); same for the tick.
- **Backup/purge coordination** (`test/integration/backup.test.ts`,
  +2): `runBackup` defers with `purge-in-progress` while a purge is
  unfinished (no backup file, then succeeds once the purge
  completes); defers with `tombstone-unreadable` for a corrupt or
  lost ledger.
- **Updated existing tests:** the drill test's confirmation-code
  assertion (random, not hash-derived), the steps list (now includes
  `slots` and `streams`), the age-out shape (`inventory` +
  `snapshot`), and the idempotent re-run (fresh preview first, since
  every execute consumes a code). The admin guild test exercises the
  execute-without-preview path.

### Gates after the corrective commit

**Full suite: 502 tests passing (was 471; +31), 28 files.**
`npx tsc --noEmit`, `npx eslint src test`, `npx prettier --check .`,
`npm run build` — all clean. Migration 001 and `docs/schema.md`
untouched (verified via `git status`/`git diff`).

### Files changed (Issue #12 corrective)

- New: `src/core/confirmation-codes.ts`,
  `test/unit/confirmation-codes.test.ts`.
- Modified: `src/core/tombstones.ts` (validation, readback, sentinel,
  identity-preserving lookup, `tombstoneLedgerState` sentinel check,
  `manualDelete`/`backupsAtPurge` entry fields),
  `src/core/backup.ts` (`BackupInventory`, `readBackupJobHealth`,
  deferral, rotation skip on unknown inventory),
  `src/db/repositories/schedule-slots-repository.ts`
  (`countNaming`, `scrubContent`),
  `src/db/repositories/schedule-instances-repository.ts`
  (`countNaming` extended, `scrubTitles`),
  `src/modules/privacy/purge-service.ts` (coverage list, identity
  preservation, completion-audit ordering, manual-delete persistence
  - already-completed retry, age-out/expiry verification,
    confirmation-code store, `guildPurgeEnabled()`),
    `src/modules/dashboard/dispatcher.ts` (in-executor gate recheck),
    `src/modules/admin/purge-commands.ts` (execute-without-preview guild
    path, age-out unknown wording, refresh-queued wording, code-expiry
    wording), `src/index.ts` (new `slots`/`codes`/`backupStatusDir`
    wiring), `docs/privacy.md`, `docs/backup-and-restore.md`, this file.
- Tests: `test/unit/purge-service.test.ts`, `test/unit/tombstones.test.ts`,
  `test/integration/dashboard-dispatcher.test.ts`,
  `test/integration/backup.test.ts`,
  `test/integration/admin-commands.test.ts` (harness deps only).
- The plan's traceability-table rows were NOT edited.

### Notes and corrections made during this work

- **Preview-count naming (Slice 5 shape, unchanged):** the person
  preview counts every instance row naming the identifier under
  `instancesAnonymized`, including rows whose title/category/note
  will be scrubbed rather than anonymized; the scrub/anonymize split
  appears only in the execute result. The total is right; the label
  is imprecise. Left as approved — changing the preview shape is a
  product-owner decision, not a corrective-review fix. Flagged here
  for Rune / the owner.
- **Two latent bugs found and fixed while testing:** (1) the
  `schedule-slots`/`schedule-instances` LIKE escape literal was
  double-escaped in the first implementation (`'\\\\'` in source =
  two backslashes at runtime; SQLite requires exactly one) — the
  admin preview threw `ESCAPE expression must be a single
character`; fixed to the single-backslash form used by the other
  repositories. (2) `tombstoneLedgerState` treated a missing file as
  "no ledger" without checking the sentinel, so a lost ledger would
  have let a backup proceed — now returns `unknown` when the
  sentinel stands.
- **A guild purge's already-completed path is unreachable through the
  owner command after a purge** (the `guild_purge_enabled` setting is
  itself a guild row, so the gate cannot be on while zero rows
  remain); it is reachable through the system paths (resume/reapply)
  that bypass the gate, and through a re-enabled gate. The
  manual-delete retry on that path is tested with a stubbed gate.

## Corrective follow-up — Issue #12 (Rune review of 788f056)

Rune reviewed corrective commit `788f056` and verified CI run #34
(run 47028922021). The expanded deletion coverage, retired-key
identity handling, completion-audit verification, and
confirmation-code improvements were acknowledged. Four findings
remained blocking; Slice 6 stays on hold until this round is
accepted.

### R23 — cross-process backup/purge serialization

**Finding.** The backup ledger check is a TOCTOU preflight, not
serialization: an external backup can pass the check before a purge
starts, snapshot pre-purge rows, and publish after the purge's
inventory capture. The purge's completion snapshot could likewise
miss a backup that renames into place after it.

**Fix (D-P1-56).** A shared cross-process exclusion lock, reusing
the kernel-`flock` pattern the OS publisher lock proved in Phase 0
(P0-R19/P0-R22) — one primitive, two locks. New
`src/core/file-lock.ts` exports `tryFlockFd(fd)` (spawnSync
`flock -n 3` on the caller's own open fd; spawn errors fail
closed) and a `FileLock` class (open `'a+'`, non-blocking acquire,
close to release; the file is created once and never unlinked, so
every process contends on the same stable inode). The OS publisher
lock now calls `tryFlockFd` too; its behaviour is unchanged
(existing os-lock tests pass unmodified).

The lock file is `backup-purge.lock` beside the database (the data
dir — the same path for the bot's backup and the purge service,
which takes it from the tombstone store's dir). The bot's own
`runBackup` holds it from before `VACUUM INTO` through the final
rename, then releases it before rotation (rotation only deletes
already-finalized files, and a purge snapshotting after the
release either sees the new file or sees it gone — both correct).
A purge holds the same lock from before its entry is written
through its completion snapshot. Whoever takes it first wins; the
other defers or fails closed:

- Backup finds the lock held → re-reads the ledger for the
  specific reason (`purge-in-progress` / `tombstone-unreadable`,
  else new reason code `backup-in-progress`) and defers as a
  failure outcome, so the operator's scheduler retries it.
- Purge finds the lock held → returns a failed `PurgeResult`
  with error `backup-in-progress`, having deleted nothing and
  written no entry; the next run retries and snapshots whatever
  landed meanwhile.

Why the lock closes the race the ledger check cannot: a backup
snapshotting pre-purge rows either lands before the purge's lock
(the file is in the purge's snapshot) or after it (post-purge
data, no identifier). The ledger check stays as a cheap early
deferral with a specific reason — it is explicitly documented as
NOT the serialization.

External backups are covered by the same kernel lock, not by
trust: the runbook (`docs/backup-and-restore.md`) now documents
the protocol — any live-database reader (volume snapshot, direct
`VACUUM INTO`, `sqlite3` backup) must run inside
`flock -x <data-dir>/backup-purge.lock -c '<command>'`. Copying
already-finalized files out of `/backups` needs no lock (a file is
immutable after its rename). The lock is advisory, so a process
that ignores the protocol can still read the database — the
runbook says so plainly.

### R23 — predicted date vs verified expiry

**Finding.** `computeAgeOut` returned `assured = fresh &&
jobHealthy` for a nonempty inventory, conflating a prediction
with verification.

**Fix (D-P1-57).** The fields are split and renamed:
`AgeOutInfo.assured` → `predictionAssured`, and the tombstone
entry's `ageOutAssured` → `predictionAssured` (old files still
validate — the field is now an ignored extra under the
forward-compat rule). `predictionAssured` means only "the
prediction is well-founded" (newest backup fresh, job healthy).
The verified state comes only from `verifyBackupExpiry` against
the recorded pre-purge snapshot, unchanged. Every reply and doc
now says "predicted age-out date": `formatAgeOut` always uses
"predicted", including the assured branch ("That is a prediction,
not a verification — the monthly check confirms the recorded
files are actually gone"), and `docs/privacy.md` and the runbook
use the same wording.

### R21 — ambiguous tombstone persistence failures

**Finding.** A save can fail at readback/sentinel creation AFTER
the rename, while the old cache/fileState remains publishable —
but the disk is NOT necessarily unchanged, as the error claimed.
The sentinel's directory was never fsynced, and a pre-sentinel
ledger (file exists, so `ledgerEstablished` is true) skipped
sentinel creation entirely.

**Fix (D-P1-58).** A degraded latch on `TombstoneStore`:

- `save()` now distinguishes failure steps. A failure BEFORE the
  rename leaves the live file untouched, so the error may honestly
  say the previous ledger is unchanged and the store does NOT
  latch. A failure AT readback or sentinel creation happens after
  the rename, so the error no longer claims the ledger is
  unchanged: the store latches degraded, refuses further writes
  (`assertWritable`) and publishing (`canPublish`), and waits for
  verified recovery.
- `attemptRecovery()` re-reads the file from disk and validates
  it. It succeeds only when the disk matches the intended write
  (`lastIntended` — the write landed, only the verification
  failed) or the in-memory cache (the write did not land — the
  pre-save state is intact, including a `missing` disk against an
  empty cache for a first write that never landed). Any third
  state stays degraded. On success it adopts the disk state,
  ensures the sentinel when a ledger exists, and clears the
  latch. A restart is itself a verified recovery: the constructor
  re-reads and adopts a valid file, and a corrupt one stays
  corrupt.
- The sentinel's directory is fsynced strictly
  (`ensureSentinel` → `fsyncDir`, throwing on failure): the
  sentinel's durability is the directory entry, not just the file
  bytes. The tombstone file's own directory fsync stays
  best-effort, as before.
- Sentinel migration: the constructor creates the sentinel after
  a verified load when it is missing (pre-sentinel deployments);
  a failed migration latches degraded instead of running without
  one. `save()` calls the same `ensureSentinel()` unconditionally
  after a verified write.
- The dispatcher attempts recovery inside `ensurePublishable`'s
  existing one-minute throttle, before the resume attempt — a
  transiently ambiguous save recovers on the next cycle with no
  operator action and no restart.
- `/status` gains a `degraded` field, rendered as `DEGRADED —
tombstone persistence unverified, publishing refused until the
ledger is verified`.

### R24 — authorization recheck inside the executor

**Finding.** `executeGuild` checks the gate and consumes the code
BEFORE waiting for the executor, but `executeGuildInternal` did
not recheck the gate — the gate can close while the command
waits.

**Fix (D-P1-59).** `executeGuildInternal` rechecks
`isGuildPurgeEnabled()` at its start, inside the command's
exclusive executor turn; a gate that closed while waiting refuses
the purge with nothing deleted (the already-consumed code is
spent; the owner re-previews). The system paths are now an
explicit recovery entry point, `executeGuildRecovery()`: it
records a `recovery-bypass` step on the tombstone entry (when one
exists) and logs the bypass, then runs the same core with the gate
skipped — never an implicit skip. No `audit_log` row is written
for the bypass (the guild purge deletes audit rows, and
`verifyGuildCompletion` requires exactly one audit row, the
anonymous completion record). `resumeUnfinished` and
`reapplyAfterRestore` call `executeGuildRecovery()`.

### R20 — fail-closed key loss (owner decision D-P1-55)

Rune's remaining R20 point — acknowledged loss still permitted
publishing with unverifiable completed entries, with no explicit
owner approval for that deviation — was put to the Product Owner,
who decided (Dec 2, 2026): **KEEP PUBLISHING REFUSED if all
tombstone keys are lost.** Recorded as D-P1-55. `canPublish()`
now returns false for the `lost-acknowledged` key state; the
`DELETION_TOMBSTONE_KEYS_LOST=acknowledged` env var is only a
marker the owner set (visible in /status as acknowledged), and
publishing stays refused while any entry is unverifiable. The
runbook documents recovery honestly: publishing resumes only when
the keys are recovered (e.g. from the owner's secure copy of the
deployment env); if the keys are truly unrecoverable, publishing
stays refused — there is no reset procedure (see the correction in
the third Issue #12 corrective section below). This supersedes the Slice 5 D-P1-36 behaviour where
acknowledgement re-opened publishing; the D-P1-36 and D-P1-47
decision entries and the P1-R20 paragraph above carry
supersession notes. The fail-closed parts that needed no owner
decision (missing/unverifiable key never completes an entry,
restore marker stands, resume fails closed) were already in the
first Issue #12 corrective and still hold. Regression tests:
acknowledged loss still refuses publishing; /status shows the
acknowledged state; purge still fails closed.

### Decisions (D-P1-55 – D-P1-59)

- **D-P1-55 (owner, Dec 2, 2026) — keep publishing refused on
  key loss.** Acknowledgement is a marker only; publishing
  resumes only on key recovery. No destructive reset is authorized:
  if the keys are truly unrecoverable, publishing stays refused,
  and any other recovery requires a separate explicit owner
  authorization, which has not been granted. Supersedes D-P1-36.
  (Correction, Issue #12 follow-up: the original entry named a
  documented owner reset as the fallback — that language is
  withdrawn; see the third Issue #12 corrective section.)
- **D-P1-56 — cross-process backup/purge exclusion.** One shared
  kernel-flock lock file beside the database, held across the
  backup snapshot-through-rename window and the purge
  entry-through-completion-snapshot window; external backups take
  the same lock per the runbook. The ledger check is an early
  deferral, not the serialization.
- **D-P1-57 — predicted vs verified expiry.** `assured` is
  renamed `predictionAssured` (prediction well-founded, not data
  gone); verified expiry comes only from `verifyBackupExpiry`
  against the recorded snapshot; replies always say "predicted".
- **D-P1-58 — degraded latch + verified recovery.** An ambiguous
  persistence failure latches the store degraded (no writes, no
  publishing) until `attemptRecovery()` proves the disk matches
  the intended or the pre-save state; sentinel directory fsync is
  strict; pre-sentinel ledgers get their sentinel on load.
- **D-P1-59 — guild-purge gate recheck + explicit recovery
  bypass.** The gate is rechecked inside the executor turn; system
  resume/reapply use the explicit, step-recorded
  `executeGuildRecovery()` path.

### Tests (Issue #12 follow-up; mocked/fake only, no live Discord)

- `test/unit/file-lock.test.ts` (new, 6 tests): acquire/release
  with the file surviving, same-process contention, re-entrant
  acquire, release-without-acquire, a second PROCESS holding the
  lock (child `flock`, killed as a process group — killing only
  the `flock` parent leaves its `sleep` child holding the
  inherited fd), `tryFlockFd` held/free.
- `test/unit/tombstones.test.ts` (+5, and two extended):
  pre-rename failure does NOT latch; lying-disk readback failure
  latches degraded and refuses further writes; sentinel failure
  latches and recovery adopts the intended write; a silently
  no-op rename latches and recovery adopts the pre-save state;
  recovery stays degraded on a third disk state; pre-sentinel
  ledger migration on load (and a later loss reads as loss, not
  emptiness); failed sentinel migration on load latches degraded.
  The lying-disk fake was fixed in passing: it referenced an
  unimported `nodeWriteFileSync`, so the original test was
  accidentally exercising the pre-rename path, not the readback
  path — it now genuinely writes `'{}'` to the temp file.
- `test/integration/backup.test.ts` (+3): a child holding the
  exclusion lock with a clean ledger defers the backup with
  `backup-in-progress` and no file, then the same run succeeds
  after release; sequential backups succeed and the lock file
  stays; a failed run (integrity) releases the lock.
- `test/unit/purge-service.test.ts` (+4): backup-first
  interleaving — a child-held lock refuses the person purge with
  `backup-in-progress`, nothing deleted, no entry written, and
  the retry's completion snapshot includes a backup file that
  landed during the refused window; purge-first interleaving — a
  guild purge paused at the async dashboard delete holds the
  lock (a fresh `FileLock` cannot acquire it) and releases it on
  completion; gate closes while the command waits → refused with
  nothing deleted and no entry; recovery path with the gate off
  completes and records the `recovery-bypass` step.
- `test/integration/dashboard-dispatcher.test.ts` (+1): a
  latched-degraded store recovers inside `ensurePublishable`'s
  throttle and the pending job dispatches in the same cycle.
- `test/unit/discord-client.test.ts` (+1): `/status` renders the
  DEGRADED line.
- `test/integration/admin-commands.test.ts` (+1): the purge
  completion reply states the backup age-out as a prediction
  ("predicted to age out on …", "That is a prediction, not a
  verification").

### Gates after the follow-up commit

- `npm test`: **29 files, 523 tests, all passing** (was 28 files /
  502 tests; +21).
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean. Three consecutive green
  full-suite runs after the final edits.
- **Correction to the flake note below (parent review):** the
  single-test failure the agent recorded as unreproduced (1 failed /
  522 passed) was reproduced on the parent's first full-suite run
  and identified: the dispatcher `stop()` drain test in
  `test/integration/dashboard-dispatcher.test.ts`. The edit was
  delayed with a fixed 50 ms sleep while the test asserted stop()
  had not resolved after two fixed sleeps (10 ms + 20 ms) — a
  wall-clock assumption. Under full-suite load the test's sleeps
  consumed more wall time than the edit's 50 ms, so the edit
  finished and stop() resolved before the assertion. The test is now
  gate-based (the edit waits on a gate the test controls; stop()
  cannot resolve until the gate resolves), the same pattern as the
  Issue #11 executor drain fix. No executor or dispatcher behaviour
  changed. The three green runs above are after this fix. (The
  agent did not capture which test failed in its run, so identity
  with that run is inferred from the identical 1/522 signature, not
  proven — but the mechanism and the fix are established by the
  reproduction.)
- Migration 001 and `docs/schema.md` untouched; no schema change,
  no Phase 2 work, no production deployment.

### Files changed (Issue #12 follow-up)

- `src/core/file-lock.ts` (new) — shared `tryFlockFd` +
  `FileLock` + `BACKUP_PURGE_LOCK_FILENAME`.
- `src/core/os-lock.ts` — `acquire()` uses `tryFlockFd`
  (behaviour unchanged).
- `src/core/tombstones.ts` — degraded latch, `attemptRecovery()`,
  `ensureSentinel()` + strict directory fsync, sentinel migration
  on load, `canPublish()` refuses degraded, `ageOutAssured` →
  `predictionAssured`.
- `src/core/backup.ts` — exclusion lock across
  snapshot-through-rename, `backup-in-progress` reason, release
  before rotation + on every failure path.
- `src/modules/privacy/purge-service.ts` — exclusion lock in
  both purge cores, `AgeOutInfo.assured` →
  `predictionAssured`, guild gate recheck +
  `executeGuildRecovery()`, both purge bodies split into
  lock-acquiring wrappers + locked work methods (the moved bodies
  keep their indentation so the diff stays reviewable).
- `src/modules/admin/purge-commands.ts` — `formatAgeOut` always
  says "predicted".
- `src/modules/dashboard/dispatcher.ts` — verified recovery
  attempt inside `ensurePublishable`'s throttle.
- `src/discord/client.ts`, `src/index.ts` — `/status`
  `degraded` field.
- `docs/phase-1-slice-5.md` — this section; D-P1-55 recorded in
  the key-scheme bullet, D-P1-36, D-P1-47, and the P1-R20
  paragraph above (supersession notes).
- `docs/backup-and-restore.md` — lock protocol for external
  backups; D-P1-55 recovery (fail closed; no reset procedure).
- `docs/privacy.md` — key-loss paragraph (D-P1-55); age-out
  wording is now "predicted".
- `.env.example` — acknowledgement comment (D-P1-55).
- Tests: `test/helpers.ts` (`holdLockFromChild` /
  `waitUntilLockHeld` / `releaseLockChild`), plus the seven test
  files listed above.

## Corrective follow-up — Issue #12 (Rune review of 7cf9a95)

Rune reviewed follow-up commit `7cf9a95` and verified CI run #35
(run 47074263715). The shared kernel lock, guild gate recheck,
prediction wording, and acknowledged-loss runtime gate were accepted
in principle. Four narrow corrections remained; Slice 6 stays on hold
until this round is accepted.

### (1) D-P1-55 authorized fail closed, NOT a destructive reset (D-P1-60)

**Finding.** The runbook carried an executable ledger/sentinel
deletion procedure as the way back from total key loss, and
env/slice language treated a reset as approved. The owner
authorized fail closed — publishing stays refused — not a
destructive reset.

**Fix (D-P1-60).** The reset procedure is removed, not rewritten:
the runbook no longer contains any instruction to delete
`deletion-tombstones.json` or `deletion-tombstones.established`,
and the env comment, the privacy statement, the tombstone module
header, and the D-P1-55 decision entry no longer treat a reset as
approved. What stands: publishing resumes only when the keys are
recovered from the owner's secure copy; if they are truly
unrecoverable, publishing stays refused; any other recovery
requires a separate explicit owner authorization, which has not
been granted. No old-backup resurrection: a restore re-applies the
tombstones through the restore gate, and no backup contains the
ledger — an old backup must never be used to bring back deleted
data.

**Code check (by inspection, recorded here because a grep-level
assertion alone would not prove it).** No code path deletes the
ledger or the sentinel. The complete inventory of deletion calls
in the tombstone/backup/purge code:

- `src/core/tombstones.ts` `clearRestoreMarker()` — deletes only
  `restore-pending.json`, the restore gate marker, and only after
  tombstones were successfully re-applied. It is the gate, not the
  ledger.
- `src/core/tombstones.ts` `save()` pre-rename cleanup — deletes
  only the temp file `${filePath}.tmp-${pid}` on a pre-rename
  failure. The live ledger is untouched on that path.
- `src/core/backup.ts` staging cleanup, preflight probe removal,
  and rotation — delete staging/probe files and old finalized
  backup files in the backup directory. None touches the data
  volume's ledger or sentinel.
- There is no `unlinkSync` anywhere in `src/`, no
  `removeEntry`/`deleteEntry` API on the tombstone store, and no
  reset command, script, or helper.

### (2) Backup rechecks the ledger after acquiring the lock (D-P1-61)

**Finding.** The early clean check followed by a purge crash (or
failure) releasing the lock leaves an unfinished ledger, and the
backup then snapshots anyway: the lock excludes a live purge, but
not a dead one that already wrote its entry.

**Fix (D-P1-61).** `runBackup` re-reads the tombstone ledger state
after acquiring the backup/purge lock and before the `VACUUM INTO`
snapshot. An unfinished or unknown ledger releases the lock and
defers with the same reasons as the early check
(`purge-in-progress` / `tombstone-unreadable`). The early check
stays as a cheap preflight with a specific reason; the lock is the
serialization; the recheck closes the crash window between them.
`BackupOptions` gains a test-only `onBeforeLock` hook, invoked
after the early check and preflight and immediately before lock
acquisition, so a test can simulate a purge crashing in exactly
that window. Production callers never set it.

**Test.** `test/integration/backup.test.ts`: clean ledger at the
early check → the hook writes an unfinished entry (the crashed
purge) → the backup defers `purge-in-progress` with no snapshot
file → completing the purge lets the same run succeed. The
interleaving is deterministic: the hook runs inside `runBackup`,
so no wall-clock timing is involved.

### (3) Tombstone rename directory fsync is strict, not best-effort (D-P1-62)

**Finding.** The directory fsync after the rename was swallowed as
best-effort, which is unsafe for durable intent before a database
mutation: the rename gives atomicity, only a successful fsync
gives durability. `ensureSentinel` returned early when the file
existed, even after a prior directory-fsync failure, so recovery
could clear the latch without ever proving the entry durable.

**Fix (D-P1-62).** The directory fsync in `save()` is now strict:
it runs in its own step after the rename, and a failure latches
degraded exactly like a readback failure — the error no longer
claims the ledger is unchanged, and `lastIntended` stays set so
recovery can tell the intended write from the pre-save state.
`ensureSentinel` now verifies the sentinel (readable JSON, version
1; a torn or foreign file is rewritten, not trusted) and fsyncs
the directory strictly on EVERY call, including when the file
already exists — so a prior creation whose directory fsync failed
is retried, and `attemptRecovery()` retries it before clearing
the latch (it calls `ensureSentinel` when the on-disk file is
valid). The constructor migration path gets the same retry: a
pre-sentinel ledger whose sentinel creation fails its directory
fsync latches degraded instead of running without one. Comments
that conflated atomicity (rename) with durability (fsync) are
corrected in `fsyncDir`, `save()`, and the degraded-latch field
comment: the tombstone must be durable BEFORE the database
mutation that deletes rows.

**Tests.** `test/unit/tombstones.test.ts`, new describe "tombstone
directory fsync is strict", four tests, all deterministic (a fake
fs fails directory fsync on the Nth call; file fsyncs are never
affected):

- Ledger directory fsync fails after the rename → latches
  degraded, error names the directory fsync and never claims the
  ledger is unchanged, the renamed file on disk holds the entry
  (proving the failure was post-rename and ambiguous), recovery
  adopts the intended write and the store is writable again.
- Sentinel directory fsync fails (second directory fsync in the
  save) → latches with a sentinel error, the sentinel file exists
  but unproven; recovery retries the fsync for the existing
  sentinel and clears the latch.
- Pre-sentinel ledger migration with a failing directory fsync →
  latches on load; recovery retries the fsync and clears it.
- Directory fsync that keeps failing → the save latches and
  recovery stays degraded.

### (4) Runbook ledger recovery requires a separately protected copy (D-P1-63)

**Finding.** The runbook said to restore a corrupt or truncated
ledger from the newest verified backup, despite database backups
excluding the ledger — the instruction could not have worked, and
following it would have replaced the ledger with nothing.

**Fix (D-P1-63).** Ledger recovery requires a separately
protected, verified copy of the ledger — `deletion-tombstones.json`
together with `deletion-tombstones.established` — kept outside the
database backups (for example, copied to the same protected
off-host location as the backups, but as its own files), refreshed
after every purge and at the monthly verification. Recovery is:
stop the bot, copy the protected ledger file AND the sentinel into
the data volume, start the bot (it validates the file on load with
full entry validation), and confirm the copy covers the latest
purge by comparing the newest entry's timestamps against the last
purge. A copy that predates the last purge is missing newer
entries and must NOT be used — the deletions it lacks would read
as "never happened". If no protected copy exists, or the only copy
is stale, fail closed: do not restore from a database backup (it
has no ledger), do not delete the ledger or the sentinel, do not
hand-edit entries, and do not restore an old backup to bring back
deleted data. Publishing stays refused while the ledger is corrupt
or lost. The monthly verification now refreshes the protected copy.

### Decisions (D-P1-60 – D-P1-63)

- **D-P1-60 — no destructive reset.** D-P1-55 authorized fail
  closed, not a reset. No procedure deletes the ledger or
  sentinel; keys unrecoverable means publishing stays refused;
  any other recovery needs a separate explicit owner
  authorization, which has not been granted; no old-backup
  resurrection.
- **D-P1-61 — backup post-lock ledger recheck.** After acquiring
  the exclusion lock and before the snapshot, re-read the ledger;
  unfinished or unknown defers with `purge-in-progress` /
  `tombstone-unreadable`. Test-only `onBeforeLock` hook simulates
  the purge crash in the window.
- **D-P1-62 — strict directory fsync.** Rename is atomicity,
  fsync is durability; a directory-fsync failure after the rename
  latches degraded. `ensureSentinel` verifies the sentinel and
  retries the directory fsync on every call; recovery retries it
  before clearing the latch.
- **D-P1-63 — ledger recovery from a separately protected copy
  only.** A database backup never restores the ledger. The copy
  must be verified and must cover the latest purge (no missing
  newer entries); otherwise fail closed.

### Gates after the follow-up commit

- `npm test`: **29 files, 528 tests, all passing** (was 29 files /
  523 tests; +5).
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean.
- Migration 001 and `docs/schema.md` untouched; no schema change,
  no Phase 2 work, no production deployment.

### Files changed (Issue #12 second follow-up)

- `src/core/tombstones.ts` — strict post-rename directory fsync
  in `save()`; `ensureSentinel` verifies the sentinel and fsyncs
  the directory strictly on every call; atomicity/durability
  comments corrected; D-P1-55 header language (no reset).
- `src/core/backup.ts` — `BackupOptions.onBeforeLock` test hook;
  post-lock ledger recheck before the snapshot.
- `docs/backup-and-restore.md` — reset procedure removed (D-P1-60);
  ledger recovery from a separately protected copy (D-P1-63);
  post-lock recheck in the coordination section; monthly
  verification refreshes the protected ledger copy.
- `docs/privacy.md` — key-loss paragraph (no reset, no
  old-backup resurrection).
- `.env.example` — acknowledgement comment (no reset).
- `docs/phase-1-slice-5.md` — this section; D-P1-55 language
  corrected in the correction note, the P1-R20 paragraph, and the
  D-P1-55 decision entry (supersession notes, not silent rewrites).
- Tests: `test/unit/tombstones.test.ts` (+4 directory-fsync
  tests), `test/integration/backup.test.ts` (+1 post-lock recheck
  interleaving test).

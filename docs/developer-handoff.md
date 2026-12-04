# Developer Handoff — GremlinBot, end of Phase 1

**Audience:** the incoming developer (Codex), taking over development
responsibility after formal Phase 1 acceptance. **Status:** Phase 1
live acceptance is complete (26 of 26 gate checks, Dec 3, 2026,
baseline `b936cff`); formal Phase 1 acceptance and baseline tagging
are **pending independent QA review and Product Owner approval** of the final commit. This
document is current as of that final commit. **Phase 2
implementation and production deployment remain unauthorized** — do
not start them on the strength of this handoff.

Read this together with `AGENTS.md` (the engineering standards and
constraints that bind every change), `docs/phase-1-report.md` (the
final report: what shipped, gate status, outstanding issues), and
`docs/phase-1-plan.md` (the approved plan, decisions D-P1-01–D-P1-14
and §9). The specification baseline is Spec v0.2 + Addendum R2, with
the approved P0-R22 kernel-lock deviation (`docs/lock-deviation.md`).

## 1. What Phase 1 is

A working schedule and dashboard, end to end, in a single test
guild, on a single host:

- **Schedule services and admin commands** — recurring weekly slots
  and concrete instances (add, move, tentative, rest, cancel, list),
  materialization 4 weeks ahead, rolling weekly.
- **The persistent Components V2 dashboard** — one message per guild,
  edited in place, self-healing if deleted, hash-based change
  detection so a render that changes nothing volatile triggers no
  edit.
- **Dashboard-edit dispatch** — a Phase 1-scoped dispatcher for
  `dashboard-edit` outbox jobs only (R2-007 coalescing, payload
  regenerated at dispatch, per-guild edit serialization F-5).
- **Configuration commands** — `/config view / set` over the
  settings registry, effective immediately, with per-setting
  authorization.
- **Privacy and deletion** — the plain-language privacy statement,
  per-person purge and full guild purge covering database rows,
  pending jobs, logs, and backups via keyed-HMAC tombstones
  (R2-006, F-2, F-3), and retention pruning.
- **Acceptance materials** — `test/acceptance.md` (the completed
  manual checklist), `docs/operator-setup.md` (operator setup),
  `docs/phase-1-report.md` (final report).

What Phase 1 is **not**: there is no EventSub, no Twitch token
lifecycle, no Helix calls, no go-live announcement, no recap, no
general outbox dispatcher, and no production deployment. The
dashboard's live-now block stays empty in Phase 1 — that is
expected, not a failure. `src/twitch/` and
`src/modules/publications/` are placeholder stubs that throw until
their phase; do not build in them without authorization.

## 2. Architecture

### Boot sequence (`src/index.ts`)

Env → database + migration → settings → tombstone store → OS publisher lock →
instance lock → health/scheduler → Discord client → schedule
service → dashboard lifecycle → dispatcher → purge service →
restore gate and interrupted-purge recovery → scheduler jobs
(heartbeat, health-signal, schedule-materialization daily,
os-lock-heartbeat, dashboard-dispatch every 2 s, dashboard-tick
every 5 min) → startup materialization (non-fatal) → command
registration → `client.login()` → `dispatcher.start()` +
`markReady()` + reattach (non-fatal, warn) → "Saber Lounge Bot
started". Shutdown is ordered (dispatcher → scheduler → client →
instance lock → OS lock → database), each step awaited and
individually guarded, via `ShutdownManager` created at the top of
`main()`.

A restore marker requires successful reapplication of every tombstone
before login; failure is fatal and the marker remains. Without a marker,
unfinished purges resume before login; failures leave publishing refused
in degraded mode. Never bypass these gates.

Why this order matters: the locks are acquired before anything can
publish, and the dispatcher only becomes ready after login, so no
dashboard edit can race a lock that is not yet held. The reattach
after login is what recovers the dashboard after a restart (P1-18).

### Modules

- `src/config/` — validated env loading and the settings registry
  (30 keys). `SettingsService` is the **single write path** for
  settings; every key carries a tier (owner-only or moderator),
  no default, fail-closed. `setWithRenderEnqueue` makes a set, its
  audit entry, and its dashboard-edit enqueue one transaction
  (D-P1-26). Strict per-key validation lives in
  `src/config/settings-validation.ts`. Rejected writes are audited
  without values.
- `src/core/` — the shared machinery: `clock.ts` (injected `Clock`,
  `systemClock`); `instance-lock.ts` (DB epoch fencing:
  acquire/heartbeat/verify/markLost/release, per-process UUID,
  ownership epoch); `os-lock.ts` + `file-lock.ts` (kernel `flock`
  bound to the bot's own open file description — see §2.1);
  `scheduler.ts` (interval jobs; timers are `unref()`d, so a
  leaked interval cannot keep a worker alive); `payload-hash.ts`
  (canonical hash; `VOLATILE_PAYLOAD_KEYS` excludes volatile
  fields); `errors.ts` (`AppError` with code + detail);
  `logger.ts` (structured JSON with secret redaction);
  `tombstones.ts` (deletion ledger — see §2.3);
  `confirmation-codes.ts` (random single-use 15-minute purge
  codes); `backup.ts` (WAL-safe backup — see §2.4);
  `event-bus.ts` (no publisher exists for stream events until
  Phase 2).
- `src/db/` — connection (WAL, FK on), `migrations/001_initial.ts`
  (the frozen schema — exactly 13 tables, see §5), repositories
  (one per aggregate; the outbox repository owns claim/complete
  with epoch-fenced conditional updates).
- `src/discord/` — `client.ts` (Guilds intent only, guild-scoped
  `/status`, server-side admin gate, `rest: { retries: 0 }` for
  dashboard operations — single-attempt by design);
  `commands/index.ts` (SlashCommandBuilder definitions);
  `components/index.ts` (Components V2 builders and constants);
  `gateway.ts` (`DashboardGateway` — raw REST via `client.rest`,
  so the builder's raw `allowed_mentions` JSON is preserved).
- `src/modules/schedule/` — `schedule-service.ts` (materialization
  4 weeks ahead; add/move/tentative/rest/cancel/list;
  moderator-or-above enforced in the service layer with audited
  denials; every mutation in one transaction with an audit entry
  and a dashboard-edit enqueue); `local-time.ts` (Intl-only
  timezone math); `validation.ts` (zod schemas).
- `src/modules/dashboard/` — `payload.ts` (pure builder +
  `hashFetchedDashboard` + `normalizeFetchedComponent` — see the
  Issue #14 lesson in §6); `identity.ts` (a dashboard message is
  identified by author + channel + V2 container + fixed `Dashboard`
  marker — the mutable branding title is NOT part of identity);
  `lifecycle.ts` (ensure/reattach/edit/recover/create/change
  channel/rebuild); `dispatcher.ts` (poll every 2 s, 5-minute
  tick, readiness gate, stuck-job visibility); `executor.ts`
  (`LifecycleExecutor` — a promise-mutex with direct ownership
  transfer, serializing all dashboard operations per guild, F-5).
- `src/modules/admin/` — `commands.ts` (router + handlers: tier
  gate → validation → state change; authorization before
  validation; every reply ephemeral with
  `allowedMentions: { parse: [] }`); `tiers.ts` (tier resolution);
  `purge-commands.ts` (purge preview/confirm replies).
- `src/modules/privacy/` — `purge-service.ts` (per-person and
  guild purge); `retention.ts` (daily pruning);
  `src/core/tombstones.ts` (the ledger); `src/db/json-scrub.ts`.
- `src/scripts/` — `backup.ts` (`npm run backup`), healthcheck.

### 2.1 The two locks — do not conflate them

There are two different single-instance mechanisms, and they solve
different problems:

- **OS publisher lock** (`src/core/os-lock.ts`, kernel `flock` on
  the bot's own open file description, lock file created once and
  never unlinked/renamed). It excludes a second bot process on the
  same host. A suspended live holder **cannot** be taken over —
  that is the approved P0-R22 deviation from literal R2-001
  stale-takeover; operator recovery is proven termination only
  (`docs/lock-deviation.md`). Both locks depend on Linux kernel
  `flock` (util-linux), which is why the acceptance runtime is
  Docker Linux only — native `npm start` on Windows cannot hold
  either lock.
- **DB instance lock** (`src/core/instance-lock.ts`, one row in
  `instance_lock`, ownership epoch). It fences dispatch: every
  claim/complete is a conditional update requiring the claiming
  epoch to equal the current epoch AND the claimer to be the
  current owner; a zero-row update is a loss signal that takes the
  terminal loss path. The epoch is verified immediately before
  each Discord call.

### 2.2 Dispatcher and lifecycle — the rules that keep one dashboard

- One pending `dashboard-edit` job per guild at most (schema
  unique partial index `uq_outbox_one_pending_dashboard`);
  enqueueing supersedes in the same transaction (R2-007). The
  dispatcher regenerates the payload from current DB state at
  dispatch — it never sends the stored payload. Hash-equal means
  the job completes as delivered with no Discord call.
- The 5-minute tick regenerates for time-window rollover; the
  hash check suppresses no-op edits (criterion 11). The 10-second
  bound on schedule edits is met by the immediate enqueue path,
  not the tick (D-P1-02).
- The **review gate** is durable and outbox-backed: a parked job
  whose reason is unknown blocks creates (fail-closed); only
  `not-configured`, `invalid-channel-id`, and `tombstone-gate`
  are non-blocking. It is checked in `recoverAndCreate` only
  before `createFresh` — never before edits or adopts. Admin
  retry (`changeChannel`/`rebuild`) bypasses it, and a delivered
  admin operation clears stale needs-review jobs.
- **Durable recovery intent** is recorded as review barriers
  (`create-in-progress`, `rebuild-delete-in-progress`,
  `change-channel-delete-in-progress`) before any destructive
  step, so a crash mid-create cannot leave a second dashboard
  behind on restart.
- **Replacement requires confirmed deletion or authoritative
  absence** before creation (fetch 10008, or a completed search
  finding no candidate). A failed or ambiguous deletion, or an
  inconclusive absence check, parks needs_review with the old
  identity retained and the setting unchanged. A wrong-channel
  stored message is never treated as missing. An ambiguous edit
  outcome (timeout/network after send) parks needs_review and is
  never blindly retried — the plan promises at-most-one-visible
  change, not exactly-once (D-P1-11).
- **D-P1-14 (owner-approved):** an explicit channel change may
  delete every positively identified dashboard copy in the old
  channel, each deletion confirmed, with the complete old-channel
  search finishing before the first deletion. Recovery adopt still
  never deletes on a guess.
- Fetched-hash compare: `hashFetchedDashboard` hashes the fetched
  message's stable children (last-updated footer excluded, marker
  included) and compares against `built.hash`. The fetched hash —
  not the stored hash — drives the no-op decision. See §6 for why
  the fetched side must be normalized.

### 2.3 Deletion and tombstones — the privacy core

- Purge order is tombstone-first: the tombstone entry is written
  and verified **before** any row is deleted. Each purge step is
  its own transaction and idempotent; the purge is only reported
  complete after a post-purge verification returns zero.
- The tombstone file (`deletion-tombstones.json`, beside the
  database, mode 0600, atomic temp+fsync+rename, never in a backup
  payload, never overwritten by a restore) stores **keyed-HMAC
  hashes only** — never the raw identifier. A bare hash of a
  Discord snowflake is enumerable, so the HMAC key is what makes
  the deletion verifiable after the identifier is gone.
- Key scheme (D-P1-36/D-P1-04): `DELETION_TOMBSTONE_KEY` (current,
  ≥ 32 chars) + `DELETION_TOMBSTONE_RETIRED_KEYS` (verify-only) +
  `DELETION_TOMBSTONE_KEYS_LOST=acknowledged` (a marker only).
  Key version is the first 8 hex of SHA-256(key). Missing/short
  key, corrupt file, unfinished purge, or a standing restore
  marker all make `canPublish()` false; the bot still starts
  degraded and answers `/status`.
- **Fail closed on loss of any required key (D-P1-55, owner decision).**
  Acknowledged loss never re-opens publishing. There is **no**
  destructive-reset procedure (D-P1-60 removed it): no code path
  deletes the ledger or the sentinel, and any other recovery
  needs a separate explicit owner authorization that has not been
  granted.
- Coverage is one shared list, `PERSON_COVERAGE`, driving both
  verification and restore enumeration: audit actor/detail,
  settings updated_by/value, slots title/category, instances
  created_by/title/category/note, streams title,
  stream_category_history category_name, outbox payload. Shared
  operational records keep their shape with attribution
  anonymized to `deleted-user` (D-P1-03, F-2); rows that ARE the
  person's data are deleted outright. Person-only outbox jobs are
  cancelled; shared jobs are scrubbed.
- Confirmation codes are random 8-hex from `crypto.randomBytes`,
  single-use, 15-minute TTL, durably stored in
  `purge-confirmations.json` (0600, atomic writes). The preview
  carries counts + code + predicted age-out — **no** full hash;
  the full `Tombstone:` hash is the completion receipt.
- Purges serialize through the dispatcher's executor; the
  dispatcher gates poll/tick/admin facades on `canPublish()`, and
  the lifecycle re-checks immediately before each publish.
- The restore gate: the operator creates `restore-pending.json`
  before starting the bot against a restored database; startup
  re-applies every tombstone before login and clears the marker
  only on success. A gate failure is fatal (refuses to start).
  **Never delete the marker by hand.**
- Backup expiry is predicted vs verified (D-P1-57): the purge
  reply's predicted age-out date is well-founded only when the
  backup inventory is readable and backups are running normally.
  `verifyBackupExpiry` checks the exact recorded files
  (`backupsAtPurge`) against the inventory; an unreadable
  inventory is `unknown`, never empty. Never delete backup files
  to make a check pass.
- The degraded latch (D-P1-58): an ambiguous post-rename
  persistence failure latches degraded — `/status` reports it,
  publishing is refused, no further purge can start. Recovery is
  verified re-read, never hand-editing or deleting the file.
- Ledger recovery (D-P1-63) requires a **separately protected,
  verified** copy (ledger + sentinel, kept outside DB backups,
  refreshed after every purge): completeness/freshness must be
  verified against independent evidence (a trusted manifest with
  digests and a complete entry inventory, or an equivalent
  verified record) **before** installing or starting. A database
  backup can never restore the ledger. See
  `docs/backup-and-restore.md` for the full procedure.
- The bot writes **no log files** (stdout via pino only). Docker-
  captured logs and off-host backups are outside the bot's
  control and are never promised as deleted — the privacy
  statement says so honestly (`docs/privacy.md`).

### 2.4 Backups

- `npm run backup` (`src/core/backup.ts`): preflight (directory
  writable + free space ≥ 2× DB+WAL, 10 MiB floor, fail-closed),
  `VACUUM INTO` a staging file, integrity check, rotation (last 7
  nightly), outcome written to `backup-status.json` **beside the
  database** (P0-R23). A raw copy of a live WAL database is never
  acceptable — committed data may live only in the `-wal` file.
- Backup and purge are serialized by a shared kernel `flock` on
  `backup-purge.lock` beside the database (D-P1-56): the backup
  holds it from snapshot through rename; a purge holds it from
  before its tombstone entry is written through its completion
  snapshot. After acquiring the lock, the backup re-reads the
  ledger state before snapshotting (D-P1-61) — a purge that
  crashed after the early check leaves an unfinished ledger, and
  the backup defers instead. **Any external live-database reader
  must take the same lock** (`flock -x <data-dir>/backup-purge.lock
-c '<command>'`); copying already-finalized backup files needs
  no lock.
- The nightly job is invoked externally (host cron / systemd
  timer / one-off container). There is no in-bot backup scheduler
  and no backup-trigger slash command in Phase 1.

## 3. Repository structure

```
saber-lounge-bot/
├── AGENTS.md                  # engineering standards (read first, with this file)
├── README.md                  # stack, setup, commands, Docker, layout
├── docker-compose.yml         # one service; named volumes gremlinbot_bot-data / gremlinbot_bot-backups
├── Dockerfile                 # multi-stage; runtime is slim, non-root, production deps + dist/
├── .github/workflows/ci.yml   # lint, typecheck, tests, audit, licence inventory, Docker build
├── .env.example               # variable NAMES only, never values
├── src/
│   ├── index.ts               # boot + shutdown wiring
│   ├── config/                # env loading, settings registry + validation
│   ├── core/                  # clock, locks, scheduler, hash, errors, logger,
│   │                          # tombstones, confirmation codes, backup, health
│   ├── db/                    # connection, migrations/001_initial.ts, repositories/
│   ├── discord/               # client, commands/, components/, gateway
│   ├── modules/
│   │   ├── schedule/          # schedule service, timezone math, validation
│   │   ├── dashboard/         # payload, identity, lifecycle, dispatcher, executor
│   │   ├── admin/             # command router/handlers, tiers, purge commands
│   │   ├── privacy/           # purge service, retention
│   │   └── publications/      # Phases 2–3 placeholder — do not build in Phase 1
│   ├── twitch/                # Phase 2 stubs only — throw until Phase 2
│   └── scripts/               # backup, healthcheck
├── test/
│   ├── acceptance.md          # the completed Phase 1 manual checklist (26 + 3 + 5)
│   ├── helpers.ts             # createTestDb, testLogger, FIXTURES (invented IDs)
│   ├── fakes/                 # FakeDashboardGateway (see §6)
│   ├── unit/                  # unit tests
│   ├── integration/           # integration tests (incl. migration, backup, dispatcher)
│   └── recovery/              # race-window and health recovery tests
└── docs/
    ├── phase-1-report.md      # final Phase 1 report
    ├── phase-1-plan.md        # approved plan (traceability, decisions, gate)
    ├── phase-1-slice-*.md     # per-slice completion records
    ├── schema.md              # frozen authoritative schema (migration 001 source of truth)
    ├── acceptance-matrix.md   # criteria → gate → test mapping
    ├── backlog.md             # F-1–F-6, phase gates, open decisions
    ├── privacy.md             # plain-language privacy statement
    ├── backup-and-restore.md  # backup/restore/key runbook (procedure wins for backups)
    ├── operator-setup.md      # operator setup for the PO's PC
    ├── lock-deviation.md      # P0-R22 kernel-lock deviation
    ├── developer-handoff.md   # this file
    └── phase-0-report.md      # Phase 0 implementation summary
```

Spec PDFs live outside the repo, in the goal folder
(`~/workspace/goals/rebuild-the-saber-lounge-community/files/`).

## 4. Security invariants

These are not suggestions. A change that breaks one needs an owner
decision recorded as D-P1-xx **before** it lands (see `AGENTS.md`).

- **Fail closed, everywhere.** Missing/invalid settings, missing
  tombstone key, corrupt ledger, unfinished purge, standing
  restore marker, unreadable backup inventory, ambiguous edit
  outcome — all refuse or park needs_review rather than proceed
  on an assumption. Unknown = blocking.
- **Authorization is server-side, on every invocation.** Tier
  resolution: guild owner → owner; holding `admin_role_id` OR
  `moderator_role_id` → moderator; everyone else → member
  (D-P1-15). No Discord permission grants a tier;
  `privileged_role_ids` grants nothing. No Discord-level default
  member permissions are set (D-P1-19), so commands are visible
  and the bot denies in-handler with an ephemeral reply; denials
  are audited as `commands.denied` with actor ID + command +
  timestamp only. Authorization runs **before** validation in all
  mutating paths. A null guild owner ID resolves to member before
  role checks. A foreign guild is denied first.
- **Settings are the single write path.** `SettingsService.set`
  (and `setWithRenderEnqueue`) is the only way settings change;
  per-key authorization and strict validation live there, not in
  command handlers. Rejected writes are audited without values.
- **No secrets in the repo, logs, or Discord output.** `.env` is
  git-ignored; `.env.example` lists names only. The logger
  redacts secrets (patterns + field paths). Audit `detail` JSON
  never carries a requested/secret value. Tombstone entries carry
  HMAC hashes, never raw identifiers. Purge replies carry hash +
  counts only. The real `DELETION_TOMBSTONE_KEY` is generated by
  the owner on their own PC and must never appear in the repo,
  chat, logs, or Discord.
- **Allowed mentions are explicit on every outbound message.**
  Default parses none; `@everyone`/`@here` never. The dashboard
  builder emits `allowed_mentions: { parse: [] }` as raw REST
  JSON, and the gateway preserves it by using `client.rest`
  directly.
- **Minimal intents.** Guilds only; no Message Content intent.
  The bot does not read ordinary member messages, voice, or DMs.
- **All admin replies are ephemeral**, bounded to 2000 UTF-16
  units (`truncateLines` drops whole lines first). A failed
  `deferReply` aborts before dispatch — no mutation without a
  valid acknowledgement.
- **No exactly-once promise.** Ambiguous outcomes park
  needs_review; never blindly retry a Discord mutation.
- **The deletion record is indestructible by design.** No code
  path deletes the tombstone ledger or its sentinel (verified by
  inspection — see D-P1-60 in `docs/phase-1-slice-5.md`). Do not
  add one.

## 5. The frozen schema

Migration 001 is exactly 13 tables: `settings`,
`schedule_slots`, `schedule_instances`, `streams`,
`stream_category_history`, `stream_viewer_samples`,
`publications`, `dashboard_state`, `outbox_jobs`,
`instance_lock`, `processed_events`, `audit_log`,
`twitch_tokens`. `docs/schema.md` is the authoritative source;
migration 001 is generated from it and is forward-only — **never
edit migration 001**. A genuinely missing column goes through
`docs/schema.md` plus a new numbered migration with reviewer
notice (D-P1-06). Key rules the tests enforce exhaustively
(`test/integration/migration.test.ts`): the `schedule_slots`
weekday CHECK (0–6, 0 = Sunday), `schedule_instances` origin and
status CHECKs, the partial unique index
`uq_schedule_instances_slot_start`, the outbox unique partial
index `uq_outbox_one_pending_dashboard` (at most one pending
dashboard-edit job per guild), and the actor/author columns for
deletion (`settings.updated_by`, `schedule_instances.created_by`,
`audit_log.actor_id`).

Settings values are stored as raw strings. `schedule_slots` has
no `guild_id` and no `created_by` column (single-guild MVP).
`dashboard_state` is keyed by `guild_id`; its `upsert` uses
COALESCE semantics — explicit `null` does not clear a field; only
`clearMessage` clears message/hash/timestamp.

## 6. Testing — and the Issue #14 lesson

- **Suite:** `npm test` (Vitest) — 30 files, 544 tests at the
  Phase 1 baseline. `test/unit/` (pure logic, repositories,
  services), `test/integration/` (command → job → dispatch →
  recovery, migration, backup, locks), `test/recovery/`
  (race-window, health). External services are never called in
  automated tests — Discord and Twitch are mocked from recorded
  payload shapes; fixtures use invented IDs and titles only
  (Spec §9).
- **Gates before any review submission:** `npm test`,
  `npx tsc --noEmit`, `npx eslint src test`,
  `npx prettier --check .`, `npm run build` — all clean. Vitest
  does **not** typecheck; a suite can pass while `tsc` fails.
  TypeScript runs with `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes` — guard every index/destructure
  and never pass explicit `undefined` to an optional property
  unless it is typed `| undefined`.
- **Clock injection.** Time-dependent logic never reads the wall
  clock directly — a clock is injected (Spec §9). Tests use a
  fixed clock (the lifecycle/dispatcher harnesses fix "now" at
  Mon Dec 7, 2026 noon EST).
- **The Issue #14 lesson — test against the real response shape,
  not the outbound echo.** Live B5 failed because
  `FakeDashboardGateway` returned exactly what was sent, so the
  fetched-hash compare was only ever exercised against the
  outbound shape — while Discord's real GET response adds a
  sequential `id` to every component and may materialise
  `disabled: false` / `spoiler: false` defaults the builder
  omits. The fix (`normalizeFetchedComponent`, D-P1-64) normalises
  the fetched side to the outbound semantic shape before hashing,
  keeping `true` values and unknown fields, with drops scoped to
  actual component fields (an emoji object's `id` is semantic).
  The fake now has a `discordShapedResponses` flag +
  `toDiscordResponseShape` that models Discord's enrichment on
  reads. **Any new test that touches fetched Discord payloads
  must enable Discord-shaped responses; a test that only ever
  sees the outbound echo proves nothing about the live compare.**
  Regression coverage lives in
  `test/unit/dashboard-reconciliation.test.ts` (16 tests,
  including 12 consecutive idle ticks with zero edits).
- **Timing tests are gate-based, never fixed sleeps.** Three
  sleep-based tests have flaked under full-suite load and been
  rewritten to wait for their condition (executor `stop()` drain,
  dispatcher `stop()` drain, scheduler flake in P0-R23). If a
  timing test flakes, investigate mechanistically — condition
  waiting, not longer sleeps — and record it rather than
  dismissing it.
- **A bug found manually gets a failing automated test before
  the fix, where the layer allows it.** Negative controls are
  standard practice here: run the new tests with the fix stashed
  and confirm they fail (Issue #14: 8 of 11 failed stashed;
  follow-up: exactly the 3 new-behaviour tests failed stashed).
- **Fake tokens in tests** are written as `'x'.repeat(59)`,
  never as a quoted token-looking literal (runtime redaction once
  broke a test file on disk).

## 7. Deployment

- **Docker Linux runtime only** for any acceptance or live run.
  The OS publisher lock and the backup/purge exclusion lock both
  depend on Linux kernel `flock` (util-linux); native
  `npm start` on Windows cannot hold either lock and is not an
  accepted runtime. Docker Desktop on Windows runs Linux
  containers, so the Docker path works on a Windows PC. Native
  start remains a development path only.
- **Update sequence:** `docker compose down` (without `-v`,
  never `down -v` — it deletes the data and backup volumes
  `gremlinbot_bot-data` / `gremlinbot_bot-backups`) then
  `docker compose up --build -d`. Compose project name is pinned
  to `gremlinbot`.
- **Env:** `DISCORD_TOKEN` (new GremlinBot application — never
  the SaberLoungeGremlin token), `DISCORD_CLIENT_ID`,
  `DISCORD_GUILD_ID`, `DATABASE_PATH`, `DELETION_TOMBSTONE_KEY`
  (generated on the operator's machine with
  `openssl rand -hex 32`), `BACKUP_DIR`. Twitch variables stay
  commented out in Phase 1. `.env` is git-ignored and must never
  be committed.
- **First-run configuration** is via `/config set` in Discord
  (`dashboard_channel_id`, `admin_role_id`,
  `moderator_role_id`, `timezone`, `branding_name`,
  `branding_color`); settings take effect immediately, without a
  restart (criterion 6). Full procedure:
  `docs/operator-setup.md`.
- **Command registration** is automatic at startup: all commands
  are registered guild-scoped to `DISCORD_GUILD_ID` on every
  start (one PUT).
- **CI:** `.github/workflows/ci.yml` — checkout@v5,
  setup-node@v5, Node 24; steps lint, typecheck, tests, audit,
  licence inventory, Docker build. **Workflow files are
  PO-controlled** (see `AGENTS.md`): do not modify
  `.github/workflows/*` without explicit Product Owner approval,
  and do not attempt to bypass that control. CI status is read
  from the Actions tab / commit page, never assumed from a local
  run. Note: `npm audit` cannot run in the sandbox (registry 403
  `policy_denied`); the audit gate is observed in CI only.
- **Healthy startup:** `Saber Lounge Bot started`, no fatal
  lines, `/status` answers `Discord: connected`,
  `Instance lock: owned`, `Tombstone key: ok`, real last
  dashboard update, `Dashboard jobs: 0 pending · 0 need review ·
0 dead`. A missing tombstone key logs fatal and the bot starts
  degraded — fix the key and restart; do not ignore it.

## 8. Recovery procedures

Full procedures live in `docs/backup-and-restore.md` (the runbook
wins for backups) and `docs/operator-setup.md`. The short version:

- **Restore a backup:** stop the bot; copy the backup file into
  the data volume as `saber-lounge.db`; remove stale `-wal`/`-shm`
  files; `PRAGMA integrity_check` must return `ok`; create
  `restore-pending.json` beside the database **before** starting;
  start and verify the log line `tombstones re-applied after
restore; restore marker cleared` and a healthy `/status`.
  Restoring loses schedule changes made after that backup — re-add
  them afterwards. If the bot refuses to start after a restore,
  **do not delete the marker by hand** — read the fatal log line
  (usually the tombstone key), fix the cause, and start again.
- **Ledger recovery:** only from a separately protected verified
  copy (ledger + sentinel), verified against independent evidence
  before installing or starting (D-P1-63). Never from a database
  backup. If the protected copy or evidence is missing, stale, or
  unverifiable, keep the bot stopped and fail closed.
- **Key loss:** recover the keys from the owner's secure copy —
  that is the only way publishing resumes (D-P1-55).
  Acknowledgement (`DELETION_TOMBSTONE_KEYS_LOST=acknowledged`)
  only records that the loss is known. If the keys are truly
  unrecoverable, publishing stays refused; there is no reset
  procedure.
- **DEGRADED latch:** investigate the tombstone file; never
  hand-edit entries and never delete the file to clear the latch.
  A restart attempts verified recovery on its own.
- **Second-instance refusal:** the kernel publisher lock refusing
  a second start is correct behaviour. Find and stop the other
  process; do not delete the lock file.
- **Interrupted purge:** the purge is resumable and idempotent
  via its tombstone entry; re-run it (it needs a fresh
  confirmation code each time). Dispatch treats an in-progress
  tombstone as a deletion, so nothing publishes past it.

## 9. Review process — how work gets accepted here

- **Gate pattern:** documentation/spec approved before code; each
  slice reported back and independently reviewed (Rune) before
  the next starts. Review findings are dispositioned in the slice
  record and the Phase 1 report, like-for-like — a finding is
  never silently dropped.
- **Owner decisions** are recorded as D-P1-xx in
  `docs/phase-1-plan.md` §5/§9 and in the relevant slice record.
  If a fix would alter plan-approved behaviour — including
  replacing a regression test's expectation — stop and get the
  owner's decision first, then record it before/with the change.
- **Never weaken an approved privacy or security guarantee**
  without explicit Product Owner authorization.
- **Correct earlier over-claims plainly** rather than burying
  them (this project has done so for the P0-R10/P0-R17 reports,
  the Issue 4 flake misattribution, the 55830d2 recovery-adopt
  claim, the Issue #11 suite-run count, and the CI run #42 "hang"
  misreport — a stale browser log view; the run was green all
  along).
- **Phase 2 and production deployment remain unauthorized.**
  Anything Twitch-shaped (EventSub, token lifecycle, Helix,
  announcements, recaps, the general outbox dispatcher) is
  refused at the slice boundary and recorded. Phase 2 development
  transitions to Codex following formal Phase 1 acceptance — with
  its own explicit authorization, which has not been granted yet.

## 10. Decisions index (D-P1-01–D-P1-65)

The authoritative records are `docs/phase-1-plan.md` §5/§9 and the
slice records. This index is a map, not a substitute.

| Range           | Subject                                                                                                                                                                                                                                                                                 | Where recorded            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| D-P1-01         | Dashboard-only dispatcher (general dispatcher stays Phase 2)                                                                                                                                                                                                                            | plan §5                   |
| D-P1-02         | Refresh triggers: immediate enqueue + 5-minute tick                                                                                                                                                                                                                                     | plan §5                   |
| D-P1-03         | Anonymize attribution, delete subject rows (owner-approved)                                                                                                                                                                                                                             | plan §5/§9                |
| D-P1-04         | Keyed HMAC tombstones, fail-closed (owner-approved)                                                                                                                                                                                                                                     | plan §5/§9                |
| D-P1-05         | `/owner` in Phase 1 is purge only (owner-approved)                                                                                                                                                                                                                                      | plan §5/§9                |
| D-P1-06         | No new migration                                                                                                                                                                                                                                                                        | plan §5                   |
| D-P1-07         | Privacy statement on a separate public GitHub Pages site (owner-approved)                                                                                                                                                                                                               | plan §5/§9                |
| D-P1-08         | Multi-guild out of scope                                                                                                                                                                                                                                                                | plan §5                   |
| D-P1-09         | DST gap/fold and timezone changes                                                                                                                                                                                                                                                       | plan §5                   |
| D-P1-10         | Crash-create recovery is dashboard-bounded                                                                                                                                                                                                                                              | plan §5                   |
| D-P1-11         | No exactly-once (at-most-one-visible-change)                                                                                                                                                                                                                                            | plan §5                   |
| D-P1-12         | Dashboard uniqueness (identity = author + channel + container + marker)                                                                                                                                                                                                                 | plan §5                   |
| D-P1-13         | Interrupted-purge recovery via tombstone state                                                                                                                                                                                                                                          | plan §5                   |
| D-P1-14         | Channel change may delete all identified old-channel copies (owner-approved)                                                                                                                                                                                                            | plan §5/§9                |
| D-P1-15–D-P1-25 | Slice 4: tier mapping, channel move via facade, strict validation, ephemeral replies, no Discord-level default permissions, `/schedule` options, `/dashboard refresh` facade, `/privacy` moderator-tier, late-bound admin context, one registration PUT (D-P1-21 superseded by D-P1-26) | `docs/phase-1-slice-4.md` |
| D-P1-26         | Atomic set + audit + render enqueue (owner-approved, supersedes D-P1-21)                                                                                                                                                                                                                | slice-4 record            |
| D-P1-27         | Refresh never bypasses the review gate for creates; partial-move reporting                                                                                                                                                                                                              | slice-4 record            |
| D-P1-28         | Defer ephemeral after authorization, before dispatch                                                                                                                                                                                                                                    | slice-4 record            |
| D-P1-29         | 2000 UTF-16 reply bound on one path                                                                                                                                                                                                                                                     | slice-4 record            |
| D-P1-30         | Fail closed on guild and member                                                                                                                                                                                                                                                         | slice-4 record            |
| D-P1-31         | Strict validation in the shared service                                                                                                                                                                                                                                                 | slice-4 record            |
| D-P1-32         | Failed defer aborts before dispatch; execution vs transport errors separated                                                                                                                                                                                                            | slice-4 record            |
| D-P1-33         | Line-budget truncation (`truncateLines`)                                                                                                                                                                                                                                                | slice-4 record            |
| D-P1-34         | Absent member resolves to member                                                                                                                                                                                                                                                        | slice-4 record            |
| D-P1-35         | Value type-guarded after authorization before validation                                                                                                                                                                                                                                | slice-4 record            |
| D-P1-36–D-P1-45 | Slice 5: key scheme, tombstone file, confirmation design, restore enumeration, restore marker, age-out computation, dispatch gate, guild purge scope, no log files, retention                                                                                                           | `docs/phase-1-slice-5.md` |
| D-P1-46–D-P1-54 | Issue #12: random single-use codes, entry identity across rotation, missing-ledger sentinel, persistence verification, shared `PERSON_COVERAGE`, completion-audit ordering, guild manual-delete location, backup expiration, gate recheck inside the executor                           | slice-5 record            |
| D-P1-55         | Keep publishing refused on loss of any required key (owner decision; acknowledgement is a marker only)                                                                                                                                                                                            | slice-5 record            |
| D-P1-56         | Shared kernel-flock backup/purge exclusion lock                                                                                                                                                                                                                                         | slice-5 record            |
| D-P1-57         | Predicted vs verified expiry split                                                                                                                                                                                                                                                      | slice-5 record            |
| D-P1-58         | Degraded latch + verified recovery                                                                                                                                                                                                                                                      | slice-5 record            |
| D-P1-59         | Guild-purge gate recheck + explicit recovery                                                                                                                                                                                                                                            | slice-5 record            |
| D-P1-60         | No destructive reset (D-P1-55 authorized fail closed, not a reset)                                                                                                                                                                                                                      | slice-5 record            |
| D-P1-61         | Backup rechecks the ledger after acquiring the lock                                                                                                                                                                                                                                     | slice-5 record            |
| D-P1-62         | Strict tombstone directory fsync                                                                                                                                                                                                                                                        | slice-5 record            |
| D-P1-63         | Ledger recovery from a separately protected verified copy only                                                                                                                                                                                                                          | slice-5 record            |
| D-P1-64         | Normalise fetched components to the outbound semantic shape before hashing                                                                                                                                                                                                              | `docs/phase-1-slice-6.md` |
| D-P1-65         | An adopt no-op does not advance `lastRenderedAt`                                                                                                                                                                                                                                        | `docs/phase-1-slice-6.md` |

## 11. Known limitations and outstanding owner steps

- **Backup inventory procedure passed (F2); actual expiration unverified.** The monthly
  verification has not confirmed that the backups recorded on the
  drill tombstone entry have actually aged out. Local recovery
  copies and the updated manifest are verified; independent
  protected storage has not been independently verified by QA.
- **Independent protected storage unverified by QA (F3
  partial).** The separately protected ledger copy is current
  locally, but no independent QA verification of the protected
  store has happened. Until it does, ledger recovery is
  documented but not independently proven.
- **Tombstone key status is operator evidence, not an assertion.**
  `/status` reported key/file OK during the live run; it is not
  asserted that this is the production key or that a secure owner
  copy exists. The owner must confirm the key and its secure copy.
- **`gremlinbot-privacy` Pages site not created.** The public
  GitHub Pages site holding only the privacy statement still
  needs creating by the owner (the connector cannot create
  repositories); then `privacy_statement_url` via `/config set`
  and the Developer Portal link. Until then `/privacy` honestly
  reports the URL as unset.
- **Monthly backup verification routine** is an operator routine,
  not one-time setup — Part F is its first run, and F2/F3 above
  show it is not yet fully proven.
- **Schedule times and weekly-focus text** to confirm when the
  schedule is first loaded (Spec §12); the Mon/Wed/Fri pattern
  and 19:00 times used in tests are fixtures, not decisions.
- **Issues #14 and #15 are closed.** Issue #17 reconciles the final
  documentation. Formal acceptance and tagging require Product Owner
  approval after QA. Issue #16 is deferred; no public release authorized.
- **Live guild purge was not run** as part of acceptance (it
  deletes all guild configuration and the dashboard; the automated
  suite covers it). It may be run afterwards only as a deliberate,
  separately authorized step, with full re-setup afterwards.
- **The bot writes no log files** (stdout only); Docker-captured
  logs and off-host backups are outside its control and never
  promised as deleted.
- **Known test-suite note:** three sleep-based timing tests have
  flaked under full-suite load and been rewritten gate-based. If
  another timing test flakes, investigate mechanistically rather
  than dismissing it.

## 12. Where to read what

- Start here and in `AGENTS.md`, then `docs/phase-1-report.md`
  (§2 per-slice summaries, §4 gate, §5 outstanding issues, §6
  deviations with the why, §7 live results).
- The why behind any design choice: the slice records
  (`docs/phase-1-slice-1.md` … `docs/phase-1-slice-6.md`) and
  the plan (§5 decisions, §9 owner decisions). If a decision's
  reasoning is not in those files, that is a documentation gap —
  record it rather than guessing.
- Operational procedures: `docs/operator-setup.md` (first run),
  `docs/backup-and-restore.md` (backups, restore, keys — the
  runbook wins where documents disagree on backups).
- The privacy story: `docs/privacy.md`.

External live WAL-safe snapshots must hold `backup-purge.lock` throughout,
or all writers must be stopped. The pre-restore safety copy and temporary
snapshots are sensitive; securely remove them when no longer required under
retention policy. Keep the protected ledger and independent evidence current.

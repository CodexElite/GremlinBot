# Phase 0 Implementation Report — Saber Lounge Bot (Skeleton)

**Date:** November 30, 2026 · **Phase:** 0 — Skeleton only
**Baseline:** Specification v0.2 + Addendum R2 (approved); Product Owner
authorization: NEW Discord bot application, Phases 0–1 only, maintain
SaberLoungeGremlin during development. Phase 2 and post-MVP unauthorized.
**Repository:** `CodexElite/GremlinBot` (private) — Phase 0 skeleton pushed
Nov 30, 2026, commit `956629b` ("Adding Stuff"), verified against local
commit `16b82e9`. Local repo remains at `~/workspace/saber-lounge-bot/`.
Spec PDFs were not moved — they remain in the goal files folder.

## What was built

- Repo + TypeScript strict tooling (TS 5.9.3), ESLint 9 + Prettier, Vitest 5,
  `tsx` dev runner, compiled `dist/` output. All versions pinned in
  `package.json` / `package-lock.json`.
- Frozen authoritative schema (`docs/schema.md`) + migration 001 covering
  exactly the 13 tables in Addendum §A3, with the R2-003 resolutions applied
  (no `schedule_overrides`, no `streams.categories` JSON, no
  `streams.announcement_message_id` / `recap_message_id`,
  `streams.is_recovered` boolean default false, `schedule_instances` with
  origin/status/`moved_from_instance_id`, uniqueness on (slot, scheduled
  start) for template instances, publications unique (type, stream) and
  `idempotency_key`, `outbox_jobs` with claiming epoch, `instance_lock` with
  owner/epoch/heartbeat).
- Settings registry (`src/config/settings.ts`, 28 keys) with per-setting
  owner-only / moderator policy, no default, fail-closed startup validation,
  enforcement in `SettingsService` as the single write path. Owner-only keys
  include role IDs, mention allowlist, audit retention, backup/restore,
  token/credential flags, instance control, guild purge. Rejected writes are
  audited (actor ID, key, timestamp only — never the value).
- Instance lock (R2-001): DB epoch fencing, conditional acquisition/takeover
  in one transaction, 15s heartbeat, ownership verified immediately before
  each dispatch, terminal loss (no auto re-acquire), monotonic vs wall-clock
  resume detection. Supplemented with an OS-level exclusive publisher lock
  (final criterion F-1): atomic exclusive-create lock file held for the
  process lifetime, stale cleanup by dead-pid probe. The dispatch race is
  documented in code (`RACE NOTE` in `instance-lock.ts`) and tested — the
  verify-then-dispatch window is narrowed, not eliminated; reconciliation
  (Phase 2) is the correctness mechanism.
- Validated env loading (fail-fast, plain-language errors), structured JSON
  logging (pino) with secret redaction by pattern and field, graceful
  shutdown on SIGTERM/SIGINT.
- Discord: minimal intents (Guilds only), guild-scoped `/status` only
  (admin-gated server-side), honestly reporting EventSub as
  `not_implemented`, last dashboard update / last event as none yet. No
  dashboard, announce, recap, schedule, or config commands in Phase 0.
- Twitch: placeholder stubs only (`eventsub.ts`, `helix.ts`, `auth.ts`) —
  no EventSub implementation, no network calls, no tokens.
- Docker: multi-stage Dockerfile (build compiles TS + native module;
  runtime slim, non-root, prod deps + dist only), `docker-compose.yml`
  (one service, named data volume, dedicated backup volume at `/backups`,
  `restart: unless-stopped`), measurable HEALTHCHECK per R2-008 (health
  signal file ≤15s, fail if >30s stale or DB/lock fails; 30s/5s/3/40s).
- CI: `.github/workflows/ci.yml` (install from lockfile, lint, typecheck,
  tests, npm audit gate, licence inventory, Docker build).
- Backlog + acceptance matrix (`docs/backlog.md`, `docs/acceptance-matrix.md`)
  recording the six final-review criteria (F-1–F-6) with phase gates and
  test names. Privacy statement is a marked DRAFT placeholder (Phase 1
  deliverable).

## Test results

**Attribution (P0-R05):** the local test results in this section are
developer-reported — run by Strider (lead developer) in the build
environment on Nov 30, 2026, and re-run after the Phase 0 corrective
actions (see "Corrective actions" below). They were not independently
executed by the reviewer. The CI, Docker, and live `/status` results
below them are independently observed — CI from the GitHub Actions run
on commit `956629b`, and Docker / `/status` from the Product Owner's
live deployment on his PC, both reported with screenshots.

Single command: `npm test` — **9 test files, 46 tests, 46 passed, 0 failed.**
(After corrective actions P0-R01–R05: 9 test files, 50 tests, 50 passed.
After corrective actions P0-R10–R16: 11 test files, 78 tests, 78 passed.
After corrective actions P0-R17–R18 (Issue 2): 12 test files, 84 tests,
84 passed. After corrective actions P0-R19 (Issue 3): 12 test files,
87 tests, 87 passed — see "Corrective actions".)

- Unit: env validation, settings policy enforcement, payload-hash
  (volatile-excluded), log redaction (incl. encryption-key fields,
  trace logging, Error message/stack preservation — P0-R15),
  scheduler sync/async failure handling (P0-R13), `/status`
  authorization + denial logging (P0-R12), Discord reconnect/resume
  transitions (P0-R14), shutdown manager idempotence / best-effort
  cleanup / critical exit code (P0-R18).
- Integration: migration 001 on empty DB, schema conformance vs frozen
  definition (exact 13-table match), instance-lock acquisition/takeover/
  epoch fencing (incl. terminal-loss guard, atomic epoch read, clean
  release — P0-R11), OS-lock exclusivity via kernel flock bound to the
  bot's own open file description (P0-R19 — supersedes the P0-R17
  detached-helper design, which the Issue 3 reviewer showed left a
  helper-death ownership window, and the P0-R10 heartbeat/rename-claim
  design before it).
- Recovery: dispatch race window, resumed-process detection, health
  evaluation (stale / DB-fail / lock-lost / fatal).

Other checks (all run locally, Nov 30, 2026):

- `npm run build` — pass (exit 0). `npm run typecheck` — pass.
- `npm run lint` — pass (exit 0). `npm run format` (Prettier check) — pass.
- Fail-fast smoke: `node dist/index.js` with no env exits 1 with a
  plain-language ConfigError naming the missing variables.
- Healthcheck script: fresh signal exits 0; 60s-stale signal exits 1 with
  "health signal stale".
- Backup script: WAL-safe backup (VACUUM INTO) of a migrated DB verified —
  restored copy `PRAGMA integrity_check` = ok, 14 user tables (13 frozen +
  `schema_migrations`).
- Licence inventory (`docs/licences.md`): 239 packages; MIT 167,
  Apache-2.0 26, ISC 25, BSD 7+3, MPL-2.0 2, Python-2.0 1 (`argparse`,
  transitive, permissive), BlueOak 3, CC-BY-3.0 1, CC0-1.0 1, 0BSD 1,
  UNLICENSED 1 (this project itself). No GPL/AGPL copyleft. MPL-2.0 is
  file-scoped copyleft on two transitive dependencies, not modified by this
  project — flagged for owner awareness per Spec §7.

## Outstanding issues

1. ~~**Docker runtime NOT verified here**~~ — **Verified Nov 30, 2026 on
   Joshua's PC:** `docker compose ps` showed `gremlinbot-bot-1` Up, healthy.
   **Corrected startup failure sequence (P0-R05 — the earlier version of
   this report misstated it):** the first boot failed because the optional
   Phase 2+ variables `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`,
   `TWITCH_BROADCASTER_ID`, and `TOKEN_ENCRYPTION_KEY` were present in
   `.env` as empty assignments, and empty optional values failed
   validation. Commenting those variables out resolved that failure. A
   subsequent startup then failed because the Product Owner's Discord
   credentials had not yet been saved to `.env`. After those credentials
   were restored and saved, `docker compose up --force-recreate` brought
   the container up cleanly — migration `001_initial` applied, instance
   lock acquired, `/status` registered guild-scoped, Discord client ready.
   The fail-fast `ConfigError` behaviour itself worked as designed; the
   defect was that empty optional variables were treated as present
   values, fixed by P0-R01.
2. ~~**Live Discord login NOT verified**~~ — **Verified Nov 30, 2026,
   22:30 EST in the "Saber Testing" guild:** `/status` answered by
   `SaberLoungeGremlin#3075` (ephemeral) — "Saber Lounge Bot — status
   (Phase 0 skeleton)", Uptime: 30s, Discord: connected, EventSub:
   `not_implemented` (Phase 2), Instance lock: owned (epoch 1), Last
   dashboard update: none yet, Last event received: none yet.
3. ~~**CI run NOT verified**~~ — **Verified Nov 30, 2026:** GitHub Actions
   `build-and-test` succeeded in 56s on commit `956629b` — install from
   lockfile, lint, typecheck, tests, dependency audit gate, licence
   inventory, and Docker image build all passed. One non-blocking warning:
   `actions/checkout@v4` and `actions/setup-node@v4` target deprecated
   Node.js 20 and were forced to run on Node.js 24. **Corrective action
   P0-R04 upgrades both to v5. Corrected CI verification (P0-R16):**
   GitHub Actions run
   [46570977136](https://github.com/CodexElite/GremlinBot/actions/runs/46570977136)
   on baseline `b0261e13` ("Phase 0 Revision", P0-R01–R05) succeeded,
   including the dependency audit gate and Docker build, per the
   independent reviewer's Issue 1. A green CI run on the P0-R10–R16
   corrective commit is still to be confirmed after push.
4. **`npm audit` could not run in this environment** — the sandbox registry
   policy returns 403 (`policy_denied`) for the audit endpoint. The audit
   gate has now been observed passing in CI (see item 3).
5. ESLint 9.39.5 is the last 9.x line and npm flags it deprecated; it was
   chosen because typescript-eslint 8.74 requires ESLint 9 (ESLint 10 is
   incompatible). Revisit when typescript-eslint supports ESLint 10.
6. The OS publisher lock is single-host by design; cross-host coordination
   remains the DB epoch fencing's job (documented in `os-lock.ts`).
7. Two deprecation warnings observed in the live run (non-blocking, logged
   by discord.js / Node): the `ready` event has been renamed to
   `clientReady`, and supplying `"ephemeral"` for interaction response
   options is deprecated in favour of flags. **Fixed by corrective action
   P0-R03** (`Events.ClientReady` in both `src/discord/client.ts` and
   `src/index.ts`; `flags: MessageFlags.Ephemeral` in all three
   `interaction.reply` calls). Live re-verification that the warnings no
   longer appear is still to be confirmed after the corrected build is
   deployed on the Product Owner's PC.

## Deviations from the approved specification

None material. **Three** deliberate, documented implementation choices within
the spec's latitude (P0-R05 correction — the earlier version of this report
said "two" while listing three):

- SQLite driver: `better-sqlite3` 13.2.0 (maintained, synchronous API, used
  for the WAL-safe backup path) rather than `node:sqlite`.
- TypeScript 5.9.3 pinned for toolchain stability with typescript-eslint
  8.74. (P0-R05 correction — the earlier version said "instead of the
  newest 7.x line". That reference was inaccurate: there is no stable
  TypeScript 7.x release line; 5.9.3 was the current stable release at
  the time of writing, and the native TypeScript 7 port was still in
  development, not a released stable line.)
- The outbox dashboard unique index is scoped to the single-guild MVP
  (documented in the migration and schema: multi-guild would need a
  `guild_id` column).
- **Kernel publisher lock vs literal R2-001 stale takeover (P0-R22,
  owner decision pending):** the P0-R19 flock denies takeover of a
  suspended live holder, which the literal R2-001.2/1.7 resumed-owner
  test requires. Documented in full in `docs/lock-deviation.md` —
  availability tradeoff, operator recovery (proven termination only),
  shared stable inode assumption, and a proposed revised acceptance
  test. The lock is not weakened to satisfy the old test literally.
  This is a deviation from the addendum's letter, not from its intent
  (at most one publisher). **Approved by the Product Owner, Dec 2, 2026.**

## Corrective actions — Independent Technical Review, Nov 30, 2026

Disposition from Rune (independent technical reviewer): functional exit
criteria passed; formal Phase 0 closure pending the corrective actions
below. Scope was limited to Phase 0 corrective actions, maintenance,
documentation, and verification — no Phase 1 work, no schema changes,
no new commands, no Twitch functionality.

- **P0-R01 (required before closure) — Optional environment variables.**
  `.env.example` now comments out `TWITCH_CLIENT_ID`,
  `TWITCH_CLIENT_SECRET`, `TWITCH_BROADCASTER_ID`, and
  `TOKEN_ENCRYPTION_KEY` by default, with required vs optional clearly
  separated; README now distinguishes required (Discord, Phase 0) from
  optional (Twitch / encryption key, Phase 2+ only). `loadEnv` now
  normalizes an empty optional value to unset, so a Discord-only
  configuration with empty optional assignments starts; required
  validation is unchanged — an empty `DISCORD_TOKEN` still fails, and a
  short non-empty encryption key still fails. Regression coverage added
  in `test/unit/env.test.ts` (4 new tests: Discord-only with optionals
  absent, empty optionals treated as unset, empty `DISCORD_TOKEN` still
  rejected, short non-empty key still rejected). No Twitch functionality
  introduced; no live Twitch credentials required.
- **P0-R02 (low) — Docker Compose project naming.** `docker-compose.yml`
  now pins `name: gremlinbot` — the same name Docker already derived for
  the existing deployment — so the existing container
  (`gremlinbot-bot-1`) and volumes (`gremlinbot_bot-data`,
  `gremlinbot_bot-backups`) are reused, not orphaned. Update procedure
  documented in README and in the Compose file: `docker compose down`
  (without `-v`), then `docker compose up --build -d`. Never `down -v`.
- **P0-R03 (low) — Discord.js deprecations.** `ready` replaced with
  `Events.ClientReady` in `src/discord/client.ts` and `src/index.ts`;
  `ephemeral: true` replaced with `flags: MessageFlags.Ephemeral` in
  all three `interaction.reply` calls in `src/discord/client.ts`.
  `/status` behaviour and server-side authorization enforcement are
  unchanged.
- **P0-R04 (low) — GitHub Actions maintenance.**
  `actions/checkout@v4` → `@v5` and `actions/setup-node@v4` → `@v5` in
  `.github/workflows/ci.yml`. No other dependency upgrades. A green CI
  run on the corrective commit is to be confirmed after push.
- **P0-R05 (required before closure) — Report corrections.** This report
  now: corrects the startup failure sequence (item 1 above); corrects
  "two" deliberate choices to three; corrects the TypeScript 7.x
  reference (see "Deviations"); distinguishes developer-reported local
  test results from independently observed CI / Docker / `/status`
  verification (see "Test results"); and records these corrective
  actions with their commit reference below.

**Corrective-action verification (developer-reported, run locally
Nov 30, 2026):** `npm test` — 9 test files, 50 tests, 50 passed
(46 before, +4 P0-R01 regression tests). `npm run build`, `npm run
typecheck`, `npm run lint`, `npm run format` — all pass. `npm audit`
could not be run in this environment (sandbox registry returns 403
`policy_denied`); the audit gate is observed in CI instead. Licence
inventory was re-generated in CI; see the CI run on the corrective
commit.

**Corrective commit:** `c2d3505db2e2c666464cedcb994b9c9b55000acc`
("Phase 0 corrective actions P0-R01–P0-R05", local `master`).
This report file itself was updated in that commit; the final review
commit is the one named in the corrective-action summary accompanying
this report.

## Corrective actions — Issue 1 (P0-R10–P0-R16), Nov 30, 2026

Independent Technical Review Issue 1 (GitHub issue #1, reviewer Rune,
baseline `b0261e13`): P0-R01–R05 verified in source; corrected CI run
46570977136 succeeded. Functional exit criteria passed; formal closure
on hold pending the actions below. Scope was Phase 0 corrective work
only — no schema changes, no new commands, no Twitch functionality,
no Phase 1 work. No workflow files were changed in this round, so no
GitHub Workflows permission is needed for the push.

- **P0-R10 (high / blocking) — OS publisher lock exclusivity.**
  `src/core/os-lock.ts` rewritten: stale recovery no longer unlinks a
  file in place. Staleness is now heartbeat-first (a recent
  `heartbeatAt` means held, an old one means stale, whatever the pid
  probe says — pid numbers are namespaced in Docker, so the probe is
  unreliable across namespaces/shared storage; it is only a fallback
  for old-format files with no heartbeat). A stale file is removed
  only via an atomic rename to a unique claim path (one winner), then
  verified by inode + contents against the probed snapshot, re-checked
  for staleness, and only then deleted; a mismatch is restored if the
  lock path is free or left orphaned and fails closed. `probePid`
  distinguishes ESRCH (dead) from EPERM (alive, no permission) and
  other errors (unknown → held). The holder refreshes `heartbeatAt`
  every 15s (`os-lock-heartbeat` job in `src/index.ts`). The code no
  longer claims atomic file creation alone guarantees stale-recovery
  exclusivity; DB epoch fencing remains authoritative for dispatch.
  Regression coverage in `test/integration/os-lock.test.ts`: concurrent
  stale recovery with 8 spawned processes using the actual
  implementation (exactly one acquires, 7 refused, winner's file not
  unlinked), heartbeat-recent vs heartbeat-old, heartbeat refresh,
  corrupt file fail-closed, probePid live vs dead.
- **P0-R11 (medium) — Terminal ownership loss.** `acquire()` now
  refuses re-acquisition after terminal loss (lost-state guard, first
  check), and the acquired epoch is read inside the same transaction
  as the conditional UPDATE, so a takeover between UPDATE and SELECT
  cannot return a wrong epoch. `release()` always clears local
  ownership state (`epoch`, monotonic/wall timestamps), so `isOwner`,
  `heartbeat()` and `verifyOwnership()` are all false after release;
  the `lost` flag is preserved. Tests: lost instance cannot
  re-acquire after the lock frees, release clears state and a
  released (not lost) instance may acquire again, epoch matches the
  DB row.
- **P0-R12 (medium) — Unauthorized command auditing.** The denial
  branch in `handleStatus` (`src/discord/client.ts`) now actually
  logs, via the injected logger: actor ID, command name and timestamp
  only — no status content, no other user/guild detail. Direct handler
  tests in `test/unit/discord-client.test.ts` cover owner,
  Administrator, ManageGuild, ordinary member and non-guild contexts,
  asserting ephemeral denial and no status disclosure for the denied
  cases. No permissions were weakened to force a live test; the live
  ordinary-member check remains a Product Owner step (see below).
- **P0-R13 (medium) — Scheduler exceptions.** `src/core/scheduler.ts`
  now evaluates `job.run()` inside a promise chain, so synchronous
  throws are caught exactly like async rejections (previously
  `Promise.resolve(job.run())` let sync throws escape). Jobs may be
  marked `critical`; a critical failure is reported once to an
  `onCriticalFailure` callback. In `src/index.ts` the heartbeat job
  is critical and its failure shuts the bot down terminally — a bot
  that cannot prove ownership must not keep publishing. Tests cover
  sync throw, async rejection, critical-once reporting, non-critical
  non-reporting, and a surviving job after another fails.
- **P0-R14 (medium) — Discord reconnection state.** `createDiscordClient`
  now registers `ClientReady` with `on` (not `once`) plus
  `ShardReady`, `ShardResume`, `ShardReconnecting` and
  `ShardDisconnect`, and calls `onDiscordConnected` /
  `onDiscordDisconnected` callbacks. `src/index.ts` uses those
  callbacks (instead of its own one-off ready/disconnect listeners)
  to set `discordConnected` and rewrite health on every transition,
  so a successful gateway resume/reconnect restores `/status` and
  health reporting. Tests emit the real client events in sequence
  (ready → disconnect → resume → reconnecting → ready → ready) and
  assert the connected flag and callback order.
- **P0-R15 (medium) — Logging redaction.** `src/core/logger.ts`:
  encryption-key fields are now explicitly covered (`token_encryption_key`,
  `tokenEncryptionKey`, `encryption_key`, `encryptionKey`, `apiKey`,
  plus `TOKEN_ENCRYPTION_KEY=…` text), in `redactValue`,
  `redactText` and the pino redact paths. `trace` is now wrapped by
  the scrubber like every other level (it previously bypassed it).
  `redactValue` on an `Error` now preserves the sanitized message
  and stack instead of returning an empty object (message/stack are
  non-enumerable). No actual credential exposure was observed.
  Tests cover all of the above, including a `trace` log captured to
  a stream.
- **P0-R16 (low) — Documentation synchronization.** This report and
  `docs/acceptance-matrix.md` now distinguish the three Docker
  verification layers: (a) original live verification Nov 30, 2026
  on the Product Owner's PC, (b) corrected CI verification (run
  46570977136 on `b0261e13`), and (c) pending corrected runtime
  checks on the Product Owner's PC. Criterion 5, R2-008, F-1 and the
  resilience matrix are updated for P0-R10–R14.

**Corrective-action verification (developer-reported, run locally
Nov 30, 2026):** `npm test` — 11 test files, 78 tests, 78 passed
(50 after P0-R01–R05, +28 for P0-R10–R16). `npm run build`, `npm run
typecheck`, `npm run lint`, `npm run format` — all pass (see
"Corrective commit" below for the exact results). `npm audit`
could not be run in this environment (sandbox registry returns 403
`policy_denied`); the audit gate is observed in CI instead.

**Corrective commit:** `3b0d2ca` (local `master`, full SHA to be
recorded in the follow-up commit below). No workflow files were
changed in this round; the push is a doc/source-only snapshot, which
the Muse GitHub App can push (Contents write verified by the Nov 30
probe), unlike the earlier workflow-containing pushes that failed
403 for the missing Workflows permission. Pushed to GitHub main as
`dcffa42` by Muse. **CI evidence (Issue 2):** GitHub Actions run
[46572529328](https://github.com/CodexElite/GremlinBot/actions/runs/46572529328)
on `dcffa42` passed, per the independent reviewer's Issue 2.

## Corrective actions — Issue 2 (P0-R17–R18), Nov 30, 2026

Independent Technical Review Issue 2 (GitHub issue #2, reviewer Rune,
baseline `dcffa42`; CI run 46572529328 passed). R11, R12, R14, R15
and R16 substantive changes observed in source; R13 scheduler catch
corrected but integration remained incomplete. Issue 1 remains open
pending resolution. Scope was Phase 0 corrective work only — no schema
changes, no new commands, no Twitch functionality, no Phase 1 work.
No workflow files changed in this round.

**Correction to the P0-R10 claim (P0-R17, stated plainly):** the
P0-R10 fix was NOT sufficient, and this report no longer claims it
fixed OS-lock exclusivity. The Issue 2 reviewer showed the
heartbeat/rename-claim design was still nonexclusive: a live
suspended holder has a stale heartbeat, so a contender could take
over while it was alive; the old holder kept its fd and kept writing
its heartbeat to the unlinked/renamed inode with `isHeld` still true,
so with different databases both could publish; a delayed contender
could rename a replacement live lock before checking its inode, and
`existsSync` + rename restoration can overwrite a new holder on
POSIX. The P0-R10 section above is retained as history, not as a
claim that the race was fixed.

- **P0-R17 (high / blocking) — OS lock remains nonexclusive,
  redesigned with kernel flock.** `src/core/os-lock.ts` rewritten:
  the lock is now a real kernel-held exclusive `flock(2)` on a stable
  shared inode, via the `flock` command (util-linux / busybox), held
  by a helper process for as long as the bot holds it. The lock file
  is created once and NEVER unlinked, renamed, or recreated, so no
  contender can unlink or rename a replacement live lock and there
  is no mismatch-restoration race. A suspended holder still holds
  its flock, so no takeover while it is alive, suspended or not —
  there is no stale timeout and elapsed heartbeat is never proof of
  death. When the holder dies (clean exit, crash, or SIGKILL) the
  kernel releases the flock; the helper also watches the bot pid
  (`kill -0` every 1s) and exits within ~1s if the bot dies, so
  recovery after death/restart needs no operator action and no file
  surgery. Operator recovery for a live-but-hung holder is explicit
  and fail-closed: terminate the holder process (proven termination),
  only then does the kernel release the flock. DB epoch fencing is
  preserved and remains authoritative for dispatch when processes
  share a database; the OS lock is the additional guard for
  processes that somehow use different databases. The helper runs
  in its own process group and `release()` kills the whole group —
  killing only the `flock` process would leave its `sh` child
  holding the lock via the inherited fd. Liveness probes are
  synchronous and zombie-aware (`/proc/<pid>/stat` state `Z` is
  dead): `helper.exitCode` and `kill(pid, 0)` alone are unreliable
  while the event loop is blocked in `Atomics.wait`, because an
  unreaped child is a zombie and `kill(pid, 0)` succeeds on zombies.
  If `flock` is unavailable, `acquire()` throws and the bot refuses
  to start (fail closed). Platform/storage limits are documented in
  the source header: Linux with `flock` only (Docker runtime image
  now installs `util-linux` — see Dockerfile), advisory lock, lock
  storage must support `flock(2)` (local filesystems and Docker
  named volumes on the local driver do; NFS may not — verify before
  using it). Tests in `test/integration/os-lock.test.ts` (8 tests,
  all using the actual implementation in spawned processes, run
  with plain `node --import tsx` so the spawned pid IS the holder —
  the tsx binary is a shell wrapper whose pid is not the holder):
  first/second holder, release/re-acquire on the same inode,
  leftover dead-pid file does not block, heartbeat is informational
  only, live SIGSTOP holder cannot be taken over, SIGKILL releases
  the lock, separate DBs cannot both publish, 8-process concurrent
  acquisition with exactly one winner and no claim/handshake strays
  (the test now asserts the stray-file absence it previously only
  commented on).
- **P0-R18 (medium) — Critical shutdown integration.**
  New `src/core/lifecycle.ts` `ShutdownManager`, created at the top
  of `main()` in `src/index.ts` BEFORE any timer is registered and
  before any awaited login, closing over `let` bindings for the
  objects assigned later. Shutdown state is therefore always
  initialized when a timer callback fires — no temporal dead zone.
  Signal handlers are registered early too. A critical shutdown
  marks ownership lost (`markLost`), so fatal health is written and
  the exit code is 1; a critical shutdown also exits 1 even when
  ownership was never acquired (e.g. fatal startup error), which
  the old code did not guarantee. Every cleanup step is
  individually guarded, so one throwing step cannot skip the rest
  or the process exit. `getStatus` / `writeHealth` report
  `lockOwned: false`, `discordConnected: false`, and fatal health
  while shutting down, so the bot never reports healthy ownership
  during shutdown. The OS heartbeat job is now `critical: true`
  and throws on failure (previously it only warned), so a failed OS
  heartbeat shuts down terminally through the same path. The
  startup-failure catch now runs the shutdown manager's
  best-effort cleanup instead of only closing the DB. Tests in
  `test/unit/lifecycle.test.ts` (8 tests): idempotence, critical
  marks lost + exit 1, critical exit 1 with no lock acquired,
  non-critical exit 0/1 by lost state, best-effort cleanup across
  throwing steps, failing markLost/health does not block cleanup
  or exit.

**Corrective-action verification (developer-reported, run locally
Nov 30, 2026):** `npm test` — 12 test files, 84 tests, 84 passed
(78 after P0-R10–R16, +6 net: +8 new lifecycle tests, os-lock suite
rewritten from 10 tests to 8 for the flock design). `npm run build`, `npm run
typecheck`, `npm run lint`, `npm run format` — all pass. `npm audit`
could not be run in this environment (sandbox registry returns 403
`policy_denied`); the audit gate is observed in CI instead.

**Corrective commit:** `b08814d` (local `master`, full SHA to be
recorded in the follow-up commit below). No workflow files were
changed in this round. Pushed to GitHub main as `d1d1cbc` by Muse.
**CI evidence (Issue 3):** GitHub Actions run
[46574167389](https://github.com/CodexElite/GremlinBot/actions/runs/46574167389)
on `d1d1cbc` passed, per the independent reviewer's Issue 3.

## Corrective actions — Issue 3 (P0-R19), Nov 30, 2026

Independent Technical Review Issue 3 (GitHub issue #3, reviewer Rune,
baseline `d1d1cbc`; CI run 46574167389 passed). P0-R18 shutdown
changes accepted at source level; P0-R17 kernel approach correct but
lifetime binding incomplete. Issues 1 and 2 remain open. Scope was
Phase 0 corrective work only — no schema changes, no new commands, no
Twitch functionality, no Phase 1 work. No workflow files changed in
this round.

**Correction to the P0-R17 claim (P0-R19, stated plainly):** the
P0-R17 helper design was NOT sufficient, and this report no longer
claims it fixed OS-lock exclusivity. The Issue 3 reviewer showed the
lock's lifetime was bound to the detached helper, not to the bot: if
the helper group died while the bot remained alive — including while
the bot was suspended, when it could not run its 15-second heartbeat
to notice — the kernel released the lock and another bot using a
different DB could acquire it, and the original bot could resume
before its heartbeat detected the loss. PID liveness is not proof of
lock ownership. The P0-R17 section above is retained as history, not
as a claim that the race was fixed.

- **P0-R19 (high / blocking) — Bind the kernel publisher lock to
  the bot's lifetime.** `src/core/os-lock.ts` rewritten again:
  `acquire()` opens the lock file once (`'a+'`) and runs `flock -n 3`
  in fd mode with the already-open fd passed to the child as fd 3
  (`spawnSync` stdio). `flock(2)` locks are associated with the open
  file description, not with the process that called flock: the child
  locks the shared description and exits without unlocking, and the
  parent retains the same open file description — so the lock stays
  held by the bot's own fd until the bot closes it or dies. Verified
  empirically before implementing (and covered by tests): after the
  `spawnSync` returns, a second flock fails; closing the bot fd
  releases it; a contending `flock -n 3` returns status 1. There is
  no detached watchdog, no handshake file, no PID polling, and no
  process group to kill — there is no helper whose death can create
  an ownership window. A suspended holder still holds its flock
  (the fd is open in the suspended process). When the holder dies
  (clean exit, crash, or SIGKILL) the kernel closes its fds and
  releases the flock; recovery after death/restart needs no operator
  action. Operator recovery for a live-but-hung holder is explicit
  and fail-closed: terminate the holder process (proven
  termination), only then does the kernel release the flock. The
  lock file is created once and NEVER unlinked, renamed, or
  recreated, so its inode is stable. Spawn errors are handled from
  the `spawnSync` result, fail closed: a missing `flock` binary is
  `result.error` with code `ENOENT` (spawn does not throw
  synchronously for it), and `acquire()` throws a clear error so
  the bot refuses to start instead of running without a publisher
  lock. DB epoch fencing is preserved and remains authoritative for
  dispatch when processes share a database. Platform/storage limits
  are documented in the source header: Linux with `flock` only
  (Docker runtime image installs `util-linux`), advisory lock, lock
  storage must support `flock(2)` — local filesystems and Docker
  named volumes on the local driver do (a shared Docker volume is
  the supported deployment: both containers share the same host
  kernel and filesystem, so the flock is enforced by that kernel
  across containers); NFS may not, verify before using it.
  Tests in `test/integration/os-lock.test.ts` (11 tests, all using
  the actual implementation in spawned processes, run with plain
  `node --import tsx` so the spawned pid IS the holder): first/
  second holder, release/re-acquire on the same inode (inode
  asserted stable), leftover dead-pid file does not block, heartbeat
  informational only, `flockAvailable()`, live SIGSTOP holder cannot
  be taken over, SIGKILL releases the lock immediately (no helper
  or heartbeat involved), no helper-dependent ownership window
  (asserts no `flock` process exists for the lock path while the
  owner holds it, and a contender still cannot acquire), separate
  DBs cannot both publish, unavailable flock fails closed (child
  run with a PATH containing no `flock` exits 1 with "flock command
  not found", and a fresh process can then acquire), 8-process
  concurrent acquisition with exactly one winner and no strays.
  Shared Docker volume behavior is not directly executable in the
  developer environment (no Docker here); it is a corrected-runtime
  check for the Product Owner, and the mechanism is the same one
  the same-inode/same-kernel tests cover — two processes on one
  host sharing one lock file.

**Corrective-action verification (developer-reported, run locally
Nov 30, 2026):** `npm test` — 12 test files, 87 tests, 87 passed
(84 after P0-R17–R18, +3 for P0-R19). `npm run build`, `npm run
typecheck`, `npm run lint`, `npm run format` — all pass. `npm audit`
could not be run in this environment (sandbox registry returns 403
`policy_denied`); the audit gate is observed in CI instead.

**Corrective commit:** `23cabed` (local `master`, full SHA to be
recorded in the follow-up commit below). No workflow files were
changed in this round; the CI run on that commit is to be confirmed
after push.

**Outstanding verification (reviewer):**

- Independent verification of server-side administrator authorization
  for `/status` — see "Non-administrator /status test" below, for the
  Product Owner to perform.
- Independent source-level review of security controls and specification
  conformance — sanitized source archive to be submitted with this
  report (see the corrective-action summary).

## Corrective actions — Issue 4 (P0-R20–R22), Dec 2, 2026

Independent Technical Review Issue 4 (GitHub issue #4, reviewer Rune,
baseline `17f4384`; static review only, no independent execution of new
tests). Issues 1, 2 and 3 remain open. Scope was Phase 0 corrective
work only — no schema changes, no new commands, no Twitch
functionality, no Phase 1 work. Migration 001 was not edited. No
workflow files changed in this round.

- **P0-R20 (medium) — Exhaustive schema conformance.**
  `test/integration/migration.test.ts` now asserts the frozen definition
  exactly for all 13 tables: every column (name, type, nullability,
  default, PK position), every CHECK (asserted against the stored table
  SQL, since CHECKs are invisible to `PRAGMA table_info`), every index
  including SQLite autoindexes and partial-index predicates, and every
  foreign key (table, column, target, `ON DELETE`). The expected schema
  is written by hand from `docs/schema.md` and does not import the
  migration. Migration bookkeeping is accounted for explicitly:
  `schema_migrations` has the exact shape and one row (version 1,
  `001_initial`, real timestamp), and `sqlite_sequence` (created by
  AUTOINCREMENT) is identified as SQLite bookkeeping, not a schema
  table. The old publications test repeated the same idempotency key
  when testing (type, stream) uniqueness, so the UNIQUE violation
  could have come from either constraint; it is now two tests — same
  (type, stream) with distinct keys (partial index only), and same key
  with a different type and NULL stream (idempotency_key only).
- **P0-R21 (medium) — Backup preflight and status.** New
  `src/core/backup.ts`; `src/scripts/backup.ts` is now a thin CLI
  wrapper around it. Preflight verifies writability AND free space
  before writing: at least twice the database + WAL size, with a 10
  MiB floor, fail-closed when free space cannot be determined
  (`statfsSync`). Every run persists a nonsecret outcome to
  `backup-status.json` in the backup directory (filename and reason
  codes only, no absolute paths) and logs fatal on failure; the bot
  reads that file on each `/status` call and reports the last backup
  (`none yet` / `ok (<file>)` / `FAILED at <time> (<reason>)`). A
  failed run removes its staging file and preserves the previous
  verified backup; rotation (last 7) runs only after a successful
  integrity check. Tests in `test/integration/backup.test.ts` (16
  tests): preflight pass / unwritable destination / insufficient space
  / statfs failure / required-space rule; successful WAL-safe backup
  with row counts matching the source; restore into a clean directory
  (the Spec §9 restore drill in test form); integrity failure and
  preflight failure both preserving the previous backup; rotation
  keeping the last 7; status round-trip and corrupt/missing status
  returning null; `/status` backup line for none / success / failure.
  `docs/backup-and-restore.md` documents the volume persistence test,
  the restore procedure (including the R2-006 tombstone re-application
  step), and the confirmed phase boundaries: scheduling is an
  operator/host concern (no in-bot backup scheduler), there is no
  restore command in the bot, and pre-migration backups / rollback
  rehearsal are deploy procedures (Spec §10).
- **P0-R22 (documentation / owner decision) — Kernel lock deviation.**
  `docs/lock-deviation.md` records the deliberate difference between
  R2-001's literal stale-takeover requirement and the P0-R19 flock:
  a suspended live holder keeps its lock, so takeover is denied until
  the holder dies or is terminated. The document states the
  availability tradeoff (automatic failover after a hang is lost; two
  publishers are impossible by construction), operator recovery
  (proven termination only — never delete/rename the lock file), the
  shared stable inode assumption (same host kernel / Docker named
  volume on the local driver; NFS unverified), and a proposed revised
  acceptance test (paused owner denies contender; death permits
  acquisition; resumed owner cannot publish after epoch loss), each
  leg already covered by existing tests. DB epoch fencing is retained
  unchanged. **Owner approval: APPROVED by the Product Owner, Dec 2, 2026.** The lock is not weakened to satisfy the old test literally.

**Corrective-action verification (developer-reported, run locally
Dec 2, 2026):** `npm test` — 13 test files, 106 tests, 106 passed
(87 after P0-R19, +3 for P0-R20, +16 for P0-R21). `npm run build`,
`npm run typecheck`, `npm run lint`, `npm run format` — all pass.
`npm audit` could not be run in this environment (sandbox registry
returns 403 `policy_denied`); the audit gate is observed in CI instead.

**Corrective commit:** `d36a539` (GitHub main, full SHA
`d36a539a908449c57bcfb334aa112323bad9dd37`). No workflow files were
changed in this round; the CI run on that commit is to be confirmed
after push.

**Outstanding verification (reviewer / Product Owner):**

- ~~Owner decision on the P0-R22 kernel-lock deviation~~ — **Approved
  Dec 2, 2026** (deviation and revised acceptance test accepted).
- Independent source-level review of the corrective package —
  sanitized source archive to be submitted with this report (see the
  corrective-action summary).
- Corrected runtime re-check of the P0-R19 build on the Product Owner's
  PC (criterion 7), now including a `/status` run showing the new
  "Last backup" line.

## Corrective actions — Issue 5 (P0-R23), Dec 2, 2026

Independent Technical Review Issue 5 (GitHub issue #5, reviewer Rune,
baseline `d36a539`; static review only, no independent execution of new
tests). Issues 1–4 remain open. Scope was Phase 0 corrective work only
— no schema changes, no new commands, no Twitch functionality, no
Phase 1 work. Migration 001 was not edited. No workflow files changed
in this round.

- **P0-R23 (medium) — Backup failure reporting must survive
  destination failure.** The P0-R21 status file lived in the backup
  directory, so an unwritable/full destination could prevent the
  failure from being recorded and `/status` would keep showing the old
  success — contrary to R2-008.3. The status file now lives beside the
  database on the application's data volume (`backupStatusDir()`:
  `dirname(DATABASE_PATH)`), which is writable whenever the bot itself
  can run. Reading it returns a discriminated result — `ok`,
  `never-run`, `corrupt`, `unavailable` — and `/status` reports each
  as what it is, never as a success. `runBackup` was restructured to a
  single exit: every failure path assigns the outcome and falls through
  to one status write that no open or cleanup error can bypass. A
  missing source database is a recorded failure
  (`source-db-missing`) — the job never opens a missing path, because
  better-sqlite3 would silently create an empty database and the job
  would then "back up" nothing. A source that cannot be opened is
  `source-db-open-failed`. Staging cleanup is best effort
  (`removeQuietly`) and can never throw past the reporting; rotation
  cleanup failure is logged as a warning without failing an otherwise
  good backup. Tests in `test/integration/backup.test.ts` (7 new):
  destination failure with an independently writable status path,
  previous success replaced by failure, source open failure, missing
  source DB with no empty file created, rename failure still reporting,
  and the never-run / corrupt / unavailable reads with their `/status`
  lines. `docs/backup-and-restore.md` records the migration note: the
  P0-R21 `backup-status.json` in `/backups` is inert after upgrade and
  can be deleted; the first run repopulates the new location.
- **Lock-deviation wording corrections (P0-R23).**
  `docs/lock-deviation.md` implied a dispatcher already exists ("the
  dispatcher still verifies ownership…", "pre-dispatch check") and
  that a dead process resumes ("the owner was dead, not merely
  suspended"). Corrected: Phase 0 has no dispatcher — R2-001.4 is a
  requirement on the future Phase 2 dispatcher, and the fencing is
  proven by simulated tests that drive `InstanceLock` directly with a
  fake claimed job (no Discord call happens; proving the future
  dispatcher's integration is Phase 2 work). A dead process never
  resumes; the resumed owner is always a process that was suspended.
  A new section states the two mechanisms separately: kernel flock
  release (fd closes on death/exit — immediate, kernel-enforced) vs DB
  stale timeout (60s heartbeat staleness permits a DB-row takeover —
  a database rule, not a lock release). A suspended holder sits in a
  split state (flock held, heartbeat stale), which is exactly the
  two-publisher window the deviation refuses to create.
- **Flake investigation (P0-R23).** The Issue 4 summary misattributed
  the disclosed flake to the os-lock concurrent-acquisition test — the
  failing test in that run was never identified, and that attribution
  was a guess. This round reproduced a failure in
  `test/unit/scheduler.test.ts` ("catches an asynchronous rejection"):
  the tests slept a fixed 30–40 ms with a 5 ms interval and asserted a
  tick had fired, but under CPU contention (13 vitest workers on a
  small machine) the worker thread can be starved long enough that no
  interval callback runs before the sleep resolves and `stop()` clears
  the timers. The mechanism is fixed, not the symptom: the scheduler
  tests now wait for the asserted condition with a 2 s deadline
  (`waitFor`), the os-lock concurrent test now waits for 7 children to
  exit refused (however long their tsx startup takes) instead of
  killing survivors after a fixed 5 s, and the logger trace-flush test
  waits for its output instead of sleeping a fixed 50 ms. The os-lock
  concurrent test was NOT proven to be the flaky one — it was fixed
  anyway as the same timing class, and that is stated here rather than
  claimed as a reproduction.

**Corrective-action verification (developer-reported, run locally
Dec 2, 2026):** `npm test` — 13 test files, 113 tests, 113 passed
(106 after P0-R22, +7 for P0-R23; the scheduler/logger/os-lock changes
are test-only and add no new tests). `npm run build`, `npm run
typecheck`, `npm run lint`, `npm run format` — all pass. `npm audit`
could not be run in this environment (sandbox registry returns 403
`policy_denied`); the audit gate is observed in CI instead. Flake
reproduction before the fix: 2 failures across 6 full-suite runs (one
scheduler async-rejection failure identified; one earlier failure
unidentified). After the fix: 4 consecutive full-suite runs, 113/113
each, no failures.

**Corrective commit:** `bfd30e8` (GitHub main, full SHA
`bfd30e8618c4c54a6b4be4bf41b5282afe4ea021`). No workflow files were
changed in this round; the CI run on that commit is to be confirmed
after push.

**Outstanding verification (reviewer / Product Owner):**

- Independent source-level review of the corrective package —
  sanitized source archive to be submitted with this report (see the
  corrective-action summary).
- Corrected runtime re-check of the P0-R19 build on the Product Owner's
  PC (criterion 7), now including a `/status` run showing the new
  "Last backup" line and a backup run populating the status beside the
  database.

## Non-administrator /status test — instructions for the Product Owner

Purpose: confirm, without weakening any server permissions, that a
member who is not the guild owner and has neither Administrator nor
ManageGuild is refused `/status` server-side (the command's
`ManageGuild` default permission only hides it in the client; the
server-side check in `canUseStatus` is the control).

1. In the "Saber Testing" guild, pick a test account / alt, or ask a
   trusted member who has no Administrator or ManageGuild role, to try
   `/status` in `#general`. Do not grant them any new role, and do not
   change any existing role permissions.
2. Expected result: they receive only "You are not authorized to use
   /status." as an ephemeral reply, and no status text is shown.
3. Expected result for you (guild owner / admin): `/status` still shows
   the full status, ephemeral, as before.
4. If the non-admin account sees the status text, or the admin account
   is refused, stop and report it — do not change permissions to work
   around it.
5. No bot restart, token change, or permission change is needed for
   this test.

## Phase 0 exit check — verdict

**PASSED — Nov 30, 2026.** The exit check as written — "`docker compose up`
brings up a bot that answers /status, and CI is green on the skeleton" —
is now satisfied in full:

- CI green on the skeleton (56s, commit `956629b`, all steps passed).
- `docker compose up` on Joshua's PC brought up a healthy container that
  logged in as `SaberLoungeGremlin#3075` and answered `/status` in the
  "Saber Testing" guild with the expected Phase 0 values.

The skeleton builds, lints, typechecks, and passes all 87 tests locally
after the corrective actions (46 before), and the schema/registry/
locking/health pieces are implemented and tested. No Phase 1 work was
started.

**Formal closure:** functional exit criteria passed, per the independent
reviewer's disposition. Formal Phase 0 closure remains pending: a green
CI run on the P0-R17–R18 corrective commit, live re-verification on
the Product Owner's PC that the `ready` / `ephemeral` deprecation
warnings no longer appear, the non-administrator `/status` test above,
and the independent source-level review of the sanitized archive
(Issues 1, 2 and 3 all remain open pending that review). Phase 1
remains on hold pending that review and explicit Product Owner
approval.

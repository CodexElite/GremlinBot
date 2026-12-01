# Phase 0 Implementation Report — Saber Lounge Bot (Skeleton)

**Date:** November 30, 2026 · **Phase:** 0 — Skeleton only
**Baseline:** Specification v0.2 + Addendum R2 (approved); Product Owner
authorization: NEW Discord bot application, Phases 0–1 only, maintain
SaberLoungeGremlin during development. Phase 2 and post-MVP unauthorized.
**Repository:** `~/workspace/saber-lounge-bot/` (local git only; no remote,
no push). Spec PDFs were not moved — they remain in the goal files folder.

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

Single command: `npm test` — **9 test files, 46 tests, 46 passed, 0 failed.**

- Unit: env validation, settings policy enforcement, payload-hash
  (volatile-excluded), log redaction.
- Integration: migration 001 on empty DB, schema conformance vs frozen
  definition (exact 13-table match), instance-lock acquisition/takeover/
  epoch fencing, OS-lock exclusivity (incl. spawned-process check and
  stale-file cleanup).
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

1. **Docker runtime NOT verified here** — this VM has no Docker installed.
   `docker compose up` bringing up a bot that answers `/status` (the Phase 0
   exit check) must be run on Joshua's PC. Dockerfile and compose file were
   verified by inspection + YAML parse only.
2. **Live Discord login NOT verified** — no test bot token was requested or
   used (per authorization constraints). `/status` in a test guild is pending
   Joshua's test application/token setup.
3. **CI run NOT verified** — CI is GitHub-hosted; no remote exists yet. The
   workflow file parses and its steps mirror the locally-green commands.
4. **`npm audit` could not run in this environment** — the sandbox registry
   policy returns 403 (`policy_denied`) for the audit endpoint. The audit
   gate exists in CI and must be observed there.
5. ESLint 9.39.5 is the last 9.x line and npm flags it deprecated; it was
   chosen because typescript-eslint 8.74 requires ESLint 9 (ESLint 10 is
   incompatible). Revisit when typescript-eslint supports ESLint 10.
6. The OS publisher lock is single-host by design; cross-host coordination
   remains the DB epoch fencing's job (documented in `os-lock.ts`).

## Deviations from the approved specification

None material. Two deliberate, documented implementation choices within the
spec's latitude:

- SQLite driver: `better-sqlite3` 13.2.0 (maintained, synchronous API, used
  for the WAL-safe backup path) rather than `node:sqlite`.
- TypeScript 5.9.3 pinned instead of the newest 7.x line, for toolchain
  stability with typescript-eslint 8.74.
- The outbox dashboard unique index is scoped to the single-guild MVP
  (documented in the migration and schema: multi-guild would need a
  `guild_id` column).

## Phase 0 exit check — verdict

**NOT YET PASSED as a whole.** The skeleton builds, lints, typechecks, and
passes all 46 tests locally, and the schema/registry/locking/health pieces
are implemented and tested. But the exit check as written — "`docker compose
up` brings up a bot that answers /status, and CI is green on the skeleton" —
requires Docker runtime and a live test-guild login, neither of which could
be run in this environment. Those two items must be verified on Joshua's PC
(and in CI once a remote exists) before Phase 0 is declared complete and
Phase 1 begins. No Phase 1 work was started.

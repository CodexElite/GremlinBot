# Phase 1 — Slice 1 Report: Schedule Domain

**Status: complete.** Plan `docs/phase-1-plan.md` §4 Slice 1 exit conditions met.
No schema change (migration 001 untouched — all tables existed). No Phase 2
functionality. No production deployment.

## What was built

- `src/core/clock.ts` — injected `Clock` interface (`systemClock` in production;
  tests pass a fixed clock). Time-dependent logic never reads the wall clock
  directly (Spec §9).
- `src/modules/schedule/local-time.ts` — timezone-aware wall-clock math using
  only `Intl` (no new dependency). Fixed-point offset iteration resolves a
  wall time; gap times shift forward by the gap (shifted flag returned);
  fold times resolve to the first occurrence. Week keys/bounds in the guild
  timezone for the one-instance-per-week rule.
- `src/modules/schedule/validation.ts` — zod schemas for slot/instance/move/
  rest-day/timezone input (weekday 0–6 with 0 = Sunday, HH:MM 24-hour, title
  1–100 chars, category ≤ 100, note ≤ 500). Failures are `ValidationError`
  with plain-language messages.
- Repositories (DB access only through repositories, Spec §4):
  `schedule-slots-repository.ts`, `schedule-instances-repository.ts`
  (incl. `createIfAbsent` on the unique partial index for idempotent
  materialization), `dashboard-state-repository.ts` (get/upsert; lifecycle
  is Slice 3), `outbox-repository.ts` (dashboard-edit only: supersede +
  insert in the caller's transaction, R2-007).
- `src/modules/schedule/schedule-service.ts` — `ScheduleService`:
  template create/list/disable; materialization 4 weeks ahead; instance
  add / move (cancel original + linked moved instance, never edits a time
  in place) / tentative / rest / cancel / list; rest-day creation for a
  slot occurrence. Every mutation takes an actor, enforces moderator tier
  or above in the service layer (P1-28), audits the change, and runs in
  ONE transaction with its dashboard-edit outbox job (P1-20). The guild
  timezone is read fresh on every call (criterion 6). A timezone change
  never moves existing instances and never creates a second instance for
  a week that already has one (P1-29).
- Wiring in `src/index.ts`: a daily `schedule-materialization` job
  (non-critical — a failure logs and retries next tick) plus one run at
  startup (failure logged, not fatal).

## Specified behaviours (for reviewer confirmation)

1. **Disabling a template leaves already-materialized future instances
   untouched.** They are concrete broadcasts; silently cancelling them
   would be a surprise. Materialization skips disabled slots, so no new
   instances appear; a moderator cancels the existing ones individually.
2. **Materialization cadence is daily + at startup**, not weekly. The
   plan's "rolling weekly" window is preserved (4 weeks ahead); a daily
   run keeps it at a full 4 weeks instead of letting it decay to 3.
   The job is idempotent and enqueues a dashboard-edit job only when it
   created at least one instance.
3. **A rest day for an already-rest occurrence is a no-op** (no audit
   entry, no dashboard job — nothing changed).

## Tests

- `test/unit/local-time.test.ts` — winter/summer offsets, gap shift
  (2026-03-08 02:30 → 03:30 EDT, shifted, 60 min), fold first occurrence
  (2026-11-01 01:30 → 05:30 UTC), next-occurrence edges, week keys,
  invalid timezone.
- `test/unit/schedule-service.test.ts` — template validation, service-layer
  authorization (member denied + audited, nothing changed), materialization
  (12 instances for Mon/Wed/Fri, idempotent re-run, roll-forward),
  outbox coalescing (successive mutations → one pending job, older
  superseded), add/move/collision/transition rules, rest days (incl.
  beyond the window and suppression on re-materialization), DST gap/fold,
  timezone change (existing instances untouched, no duplicate week, new
  weeks in Chicago time), fail-closed on an invalid stored timezone,
  dashboard-state repository surface.

## Gates

- `npm test`: **15 files, 150 tests, all passing** (was 113; +37 new).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`, `npm run build`:
  all clean.
- Migration 001 untouched; `test/integration/migration.test.ts` still green
  (frozen schema unchanged).

## Open items / not in this slice

- Dashboard rendering (Slice 2), lifecycle + dispatcher (Slice 3), admin
  commands (Slice 4), privacy + deletion (Slice 5), acceptance (Slice 6).
- The `DELETION_TOMBSTONE_KEY` env var and the public GitHub Pages privacy
  site are Slice 5 items; nothing in Slice 1 needs them.
- Schedule times + weekly-focus confirmation from the Product Owner are
  still needed when the schedule is first loaded (Spec §12 #6); the
  Mon/Wed/Fri 19:00 pattern used in tests is a fixture, not a decision.

## Corrective review — Issue #7 (P1-R05–P1-R07)

Rune's independent review of `d8775b0` found three findings, all
addressed in the corrective commit (no schema change, no scope
expansion, Slice 2 still on hold).

### P1-R05 — fold resolution returned the second occurrence in positive-offset zones

The fixed-point offset iteration converged on whichever fold candidate
the guess instant happened to land on. For Europe/London 2026-10-25
01:30 it returned 01:30 UTC (the second occurrence, GMT) instead of
00:30 UTC (the first, BST). Replaced with enumeration: the resolver
samples the distinct UTC offsets around the requested time (±48h, so
both sides of any single transition are seen), builds one candidate
per offset, keeps the candidates whose formatted wall time matches,
and returns the EARLIEST. Gap handling uses the same sampled offsets
(the gap is their spread). New tests: London fold + gap, Lord Howe
fold + 30-minute gap, Kathmandu fixed +05:45. The New York tests are
unchanged and still pass.

### P1-R06 — occurrence identity was the local week of the start, not the occurrence

`weekAlreadyCovered` counted any non-cancelled instance with the
slot's ID in the current-timezone week. Two failures: (1) a moved
instance sitting in its destination week suppressed that week's
regular occurrence; (2) a cancelled occurrence lost coverage when a
timezone change moved its start (a cancelled Monday in New York
re-materialized as a Chicago-time copy). Replaced with occurrence
identity, using existing fields only (no schema change): the
repository's new `findRecurringNear` returns the origin-'recurring'
instance for the slot whose start is within ±72h of the recalculated
start, closest first, in ANY status. The bound is sound: the same
occurrence under a timezone change can differ by at most the spread
between IANA offsets (26h), while adjacent occurrences are ~7 days
apart. A cancelled occurrence stays cancelled, a rest occurrence
stays rest, and a moved instance never counts toward its destination
week — it belongs to its originating week, represented by its
cancelled original (found by the window match). `createRestDay` uses
the same lookup, so a rest day is never created twice for one
occurrence after a timezone change. `findBySlotAndStart`,
`listBySlotInRange`, and the local-time `weekBoundsUtcMs` helper were
removed as dead code. A chained-moves test also caught a lineage bug:
a re-move overwrote `original_start_utc` with the intermediate
start; it now carries the ROOT original's start forward
(`original.original_start_utc ?? original.scheduled_start_utc`).
New tests: cross-week move, chained moves (lineage + suppression),
cancel + timezone change (no resurrection), rest + timezone change
(no duplicate), week-boundary shift (New York → Auckland, no
resurrection).

### P1-R07 — authorization ran after validation and dereferenced a missing actor

Four mutating methods validated input before authorizing, so an
invalid request from an unauthorized actor produced a validation
error and no denial audit. Authorization now runs FIRST in every
mutating method, and `requireModerator` validates the actor at
runtime: it accepts `unknown`, requires BOTH a string id and a
recognised tier (a valid tier with no id is still malformed — it
passed the tier check and then failed the audit insert), and audits
denials privacy-safely (actor ID only when it is a string, otherwise
'unknown'; the malformed value is never logged). The method
signatures take `unknown` and the assertion narrows it for the
caller. Materialization is unchanged: it stays a system job with no
actor. New tests: member + invalid input → denial (not validation),
valid actor + invalid input → validation, eight absent/malformed
actor shapes → denial with the expected audited actor IDs.

### Materialization horizon + collision policy (reviewed, not changed)

- **Horizon:** now + 28×24h as a fixed UTC instant (the plan's "4
  weeks ahead" read as a UTC bound). Across DST the window in local
  terms is 28 days ± 1 hour; an occurrence within an hour of the
  boundary waits for the next rolling run, which self-heals within a
  day. Tested: an Apr 5 occurrence 30 minutes past the horizon is
  created by the next day's run. Documented in the code at the
  horizon computation.
- **Collisions:** materialization is idempotent and never errors on a
  collision (occurrence-identity skip + `createIfAbsent` on the
  unique partial index as backstop). Add/move reject an exact-instant
  collision with any LIVE (non-cancelled) instance. Cancelled
  instances do not collide. Rest instances DO collide: a rest day is
  a deliberate no-stream marker, so a broadcast is refused onto it
  rather than silently overriding it. Tested.

## Gates after the corrective commit

- `npm test`: **15 files, 166 tests, all passing** (was 150; +16 new:
  5 local-time, 5 occurrence-identity, 4 authorization, 2
  horizon/collision).
- CI: run 46963642319 green for corrective commit `f6cdd18`
  (independently verified by Rune; recorded per Issue #13).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.

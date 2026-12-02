# Saber Lounge Bot — Phase 1 Implementation Plan

**Status:** Plan for independent reviewer inspection. Prepared Dec 2, 2026.
**Baseline:** Specification v0.2, Addendum R2, and the approved P0-R22
kernel-lock deviation. This plan changes none of those documents: where
this plan and the baseline disagree, the baseline prevails and the plan is
wrong. Reviewer comments are dispositioned in the Phase 1 report, like
review findings.
**Authorization:** Phase 0 formally accepted by the Product Owner and the
independent technical reviewer (Issues #1–#5 closed). Phase 1 development
is authorized under Spec v0.2, Addendum R2, and the approved P0-R22
deviation. The existing review and acceptance process remains in effect:
at the end of Phase 1 a report is submitted for independent technical
review, and Phase 2 does not start until that review clears and the
Product Owner approves.

## 1. What Phase 1 ships

A working schedule and dashboard, end to end, in the test guild:

- **Schedule services and admin commands** — recurring weekly slots and
  concrete instances (add, move, tentative, rest, cancel, list), with
  materialization 4 weeks ahead, rolling weekly.
- **The persistent Components V2 dashboard** — one message per guild,
  edited in place, self-healing if deleted, with hash-based change
  detection so a render that changes nothing volatile triggers no edit.
- **Dashboard-edit dispatch** — a Phase 1-scoped dispatcher for
  `dashboard-edit` outbox jobs only (R2-007 coalescing, payload
  regenerated at dispatch, per-guild edit serialization F-5).
- **Configuration commands** — `/config view / set` over the Phase 0
  settings registry, effective immediately, with per-setting
  authorization enforced.
- **Privacy and deletion** — the published privacy statement
  (`docs/privacy.md`), per-person purge and full guild purge covering
  database rows, pending jobs, logs, and backups via tombstones
  (R2-006, F-2, F-3), and retention pruning.
- **Acceptance evidence** — criteria 1, 5 (full admin suite), 6, and 11
  passing in the test guild, plus the Phase 1-gated R2/F items, CI green,
  and a Phase 1 report for independent review.

## 2. Starting point — what Phase 0 already provides

Phase 1 builds on the accepted skeleton; nothing below is rebuilt:

- Frozen schema (13 tables) + migration 001 — every table Phase 1 needs
  already exists (`schedule_slots`, `schedule_instances`,
  `dashboard_state`, `outbox_jobs`, `publications`, `audit_log`,
  `settings`, `instance_lock`). **No new migration is planned.**
- Settings registry (28 keys) with per-setting authorization and a
  single write path (R2-002); `SettingsService` is the only writer.
- DB epoch fencing + kernel publisher lock (R2-001, approved P0-R22
  deviation); scheduler with critical-job handling (P0-R13); lifecycle /
  shutdown manager (P0-R18); structured logging with redaction (P0-R15).
- Payload-hash helper (volatile-excluded) with tests; `/status` with the
  last-backup line; backup script with preflight + durable status
  (P0-R21, P0-R23); health signal + Docker HEALTHCHECK (R2-008); CI
  (lint, typecheck, tests, audit gate, licence inventory, Docker build).
- Placeholders marking the Phase 1 surface: `src/modules/dashboard/`,
  `src/modules/admin/`, `src/discord/components/`,
  `src/discord/commands/`; `docs/privacy.md` is a draft placeholder.

## 3. Requirements traceability

Every Phase 1 requirement, its source, the work slice that builds it
(§4), and the test that proves it (§7). "Gate" is the phase exit check
it feeds.

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Source                                               | Slice          | Test                                                                                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-01 | A schedule edit through an admin command updates the existing dashboard message in place — no new message — within 10 s                                                                                                                                                                                                                                                                                                                                                          | Spec §1 crit. 1; §11 Phase 1 exit                    | 3, 4           | Integration (mocked Discord): command → job → edit, timed; manual in test guild                                                             |
| P1-02 | No admin command runs for a member without the admin/moderator tier; every attempt is logged (actor ID, command, timestamp only)                                                                                                                                                                                                                                                                                                                                                 | Spec §1 crit. 5; §3; §7                              | 4              | Unit + integration: owner / moderator / member / non-guild; denial log asserted                                                             |
| P1-03 | Changing dashboard channel, announcements channel, branding colour, or timezone through configuration takes effect without a code change                                                                                                                                                                                                                                                                                                                                         | Spec §1 crit. 6; §5                                  | 4              | Integration: `/config set` then render reflects the new value                                                                               |
| P1-04 | A dashboard render whose only change is the last-updated timestamp triggers no Discord edit                                                                                                                                                                                                                                                                                                                                                                                      | Spec §1 crit. 11; §5 dashboard_state; D6             | 2, 3           | Unit (hash) + integration (no edit call on volatile-only render)                                                                            |
| P1-05 | Schedule model: recurring slots (template) + concrete instances; materialization 4 weeks ahead, rolling weekly; move never edits a time in place (cancel original + linked moved instance); tentative and rest-day statuses                                                                                                                                                                                                                                                      | Spec §5                                              | 1              | Unit: materialization, move linkage, DST edges, idempotent re-materialization                                                               |
| P1-06 | Command set: `/schedule template add/list/disable`, `/schedule add/move/tentative/rest/cancel/list`; `/dashboard refresh/rebuild`; `/config view/set`; `/privacy` (statement link)                                                                                                                                                                                                                                                                                               | Spec §3 command table; §5; §7                        | 4              | Integration per command; validation + ephemeral-error cases                                                                                 |
| P1-07 | Dashboard: Components V2 only (container/sections/buttons, no legacy embed); sections top to bottom — branding header + weekly focus (optional), live-now block (only while live), upcoming 7 days, reserved support/countdown slot, Twitch/VOD buttons, last-updated footer; exactly one message per guild; channel/message IDs persisted; deleted message recreated on next render and the self-healing logged                                                                 | Spec §3                                              | 2, 3           | Contract (Components V2 rules); integration (post/edit/recreate, self-healing)                                                              |
| P1-08 | Dashboard jobs coalesce: at most one pending `dashboard-edit` job per guild (schema-enforced); a new job supersedes the old; the dispatcher regenerates the payload from current DB state at dispatch and applies the hash check — a hash-equal job completes as delivered with no Discord call; a change during dispatch enqueues exactly one follow-up                                                                                                                         | Addendum A7, R2-007.1–.3                             | 3              | Integration: three rapid changes → one edit from final state; change-during-dispatch → one follow-up, no stale payload sent                 |
| P1-09 | Dashboard edits are serialized per guild so they cannot complete out of order                                                                                                                                                                                                                                                                                                                                                                                                    | Final review F-5                                     | 3              | Integration: concurrent edits complete in enqueue order; no interleaving                                                                    |
| P1-10 | Privacy statement in `docs/privacy.md`, published at a stable URL, linked in the Developer Portal and from a bot command; states what is stored, why, how long, who can see it, that no member message content is read/stored, that nothing is sold/shared, and how to request deletion — including the backup age-out window                                                                                                                                                    | Spec §7; R2-006.1                                    | 5              | Reviewer read-through; `/privacy` returns the URL; Portal link is a PO step                                                                 |
| P1-11 | Deletion covers all four places: database rows (per table counts), pending/held outbox jobs (cancel person-only jobs, scrub shared payloads, never publish a deleted identifier after purge), host log files (redact or remove; off-host copies named honestly), backups (age out in 7 days; tombstone re-applied on every restore before publishing resumes). Completion is verified by a post-purge search returning zero; the reply states counts and the backup age-out date | Addendum A6, R2-006.1–.3; Spec §7; §9 deletion drill | 5              | Integration: seeded identifier in tables + job + log; purge; search returns zero; restore from pre-purge backup re-purges before publishing |
| P1-12 | Deletion tombstones are keyed HMACs (F-3 strengthening of A6's hash-only file), owner-only, removable once every backup containing the identifier has aged out; deletion coordinates with active dispatch; backup expiration is verified, not assumed                                                                                                                                                                                                                            | Final review F-3; Addendum A6                        | 5              | Unit (tombstone create/verify, key rotation note); integration (purge during dispatch; restore drill)                                       |
| P1-13 | Shared operational records keep their shape on deletion by anonymizing attribution fields (`settings.updated_by`, `schedule_instances.created_by`, `audit_log.actor_id`) instead of deleting the rows                                                                                                                                                                                                                                                                            | Final review F-2                                     | 5              | Integration: purge anonymizes attribution; post-purge search for the identifier returns zero                                                |
| P1-14 | Retention pruning runs on schedule: audit log 90 days (owner-configurable 30–365), `processed_events` 30 days, stream data 12 months (no stream rows exist in Phase 1 — the job is written for audit now, extended when Phase 2/3 create stream data)                                                                                                                                                                                                                            | Spec §5, §7                                          | 5              | Integration: seeded old rows pruned; retention setting honoured                                                                             |
| P1-15 | Every outbound Discord message sets `allowed_mentions` explicitly; default parses no mentions; `@everyone`/`@here` never allowed in any message                                                                                                                                                                                                                                                                                                                                  | Spec §7                                              | 2, 3           | Contract: dashboard payload carries the explicit mention policy                                                                             |
| P1-16 | No Message Content intent (Guilds only); no member message content read, stored, or analysed in the MVP                                                                                                                                                                                                                                                                                                                                                                          | Spec §6, §7                                          | — (reaffirmed) | No new intent requested; command handlers use interaction data only                                                                         |
| P1-17 | `/status` reports the real last dashboard update and surfaces stuck dashboard jobs (dead / needs_review) to admins instead of silently queuing them                                                                                                                                                                                                                                                                                                                              | Spec §3 (dead-letter visibility); §1 health          | 3              | Integration: failed dashboard job visible in `/status`                                                                                      |
| P1-18 | Restart reattaches to the same dashboard message (no new post) and restores the last rendered state from the database                                                                                                                                                                                                                                                                                                                                                            | Spec §1 crit. 4 (dashboard half); §3                 | 3              | Recovery: restart with a stored dashboard_state → reattach, no duplicate message                                                            |

## 4. Proposed work sequence

Six slices, in dependency order. Each slice ends with its own tests
passing and a short note in the Phase 1 report; a slice is not "done"
until its slice tests and the checks in §6 for that slice pass. A single
developer works them sequentially; Slice 5 needs only Slice 1's
repositories, so its design work may overlap Slices 2–4, but its
implementation lands after Slice 4 (it purges audit rows the commands
create).

**Slice 1 — Schedule domain (no Discord).**
Repositories for `schedule_slots`, `schedule_instances`,
`dashboard_state`, `outbox_jobs` (dashboard-edit only for now), plus a
`ScheduleService`: template CRUD, materialization (4 weeks ahead,
rolling weekly, idempotent — the unique partial index on
`(slot_id, scheduled_start_utc)` makes re-runs safe), instance
operations (add / move / tentative / rest / cancel / list) with the
move-never-edits-in-place rule, validation (weekday 0–6, `HH:MM`,
title/category length limits, Discord limits), and an injected clock
so every time-dependent test is deterministic. Exit: P1-05 unit tests
green, including DST edges in the configured timezone.

**Slice 2 — Dashboard render (pure, no Discord calls).**
Payload builder: from current DB state (instances for the next 7 days,
focus text, branding, links) to a canonical payload + hash, reusing the
Phase 0 payload-hash helper (volatile fields excluded). Components V2
builders in `src/discord/components/` (container, sections, buttons)
with the explicit `allowed_mentions` policy (P1-15). Exit: P1-04 and
P1-07 contract tests green; no Discord API called in this slice.

**Slice 3 — Dashboard lifecycle + dashboard-edit dispatch.**
Message lifecycle: post on first build, edit in place, recreate + log
if the stored message was deleted, persist channel/message IDs and
hash in `dashboard_state`. Dashboard-edit outbox jobs: enqueue on
schedule/config change, R2-007 coalescing (schema-enforced single
pending job), regenerate-at-dispatch, follow-up job on change-during-
dispatch, per-guild serialization (F-5). A dispatcher scoped to
`dashboard-edit` jobs only (see decision D-P1-01): it polls every 2 s
and is also woken immediately on enqueue, so criterion 1's 10 s bound
is met with margin. A periodic tick (proposed 5 min) regenerates for
time-window rollover; the hash check suppresses no-op edits. `/status`
gains the real last-dashboard-update and stuck-job visibility (P1-17).
Restart reattach (P1-18). Exit: P1-01, P1-04, P1-07, P1-08, P1-09,
P1-17, P1-18 integration/recovery tests green.

**Slice 4 — Admin commands.**
`/schedule` (all subcommands), `/dashboard refresh / rebuild`,
`/config view / set`, `/privacy`. Guild-scoped registration (as in
Phase 0). Every command: server-side tier check on every invocation
(owner-only vs moderator per the registry and Spec §7), schema
validation before any state change, ephemeral error replies (never a
stack trace), audit-log entries for every invocation that changes
state, and denial logging for unauthorized attempts (P1-02). Exit:
P1-02, P1-03, P1-06 integration tests green; criterion 1 end-to-end
(command → job → edit, mocked Discord, timed).

**Slice 5 — Privacy and deletion.**
`docs/privacy.md` rewritten from the placeholder (P1-10). Per-person
purge and full guild purge commands (`/owner purge …`, owner-only):
database rows, pending/held jobs, host logs, tombstone file (P1-11,
P1-12, P1-13). Tombstone re-application as a mandatory restore step
(runbook update in `docs/backup-and-restore.md`). Retention pruning
jobs (P1-14). Exit: R2-006 deletion drill green (seed → purge → zero
search → restore → re-purge before publishing), F-2/F-3 tests green,
privacy statement reviewed.

**Slice 6 — Phase 1 acceptance.**
`test/acceptance.md` checklist for criteria 1, 5, 6, 11 and the
Phase 1-gated R2/F items; manual run in the test guild on the PO's PC
(live dashboard, schedule edit → in-place update within 10 s,
non-admin denial, config change without restart, restart reattach).
Phase 1 report (implementation summary, test results, outstanding
issues, deviations) submitted for independent technical review. Exit:
the Phase 1 gate in §6.

## 5. Design decisions proposed for reviewer / owner confirmation

These are proposals, not decisions. Each names what the plan assumes;
Rune may correct any of them, and a correction is dispositioned in the
Phase 1 report like a review finding.

- **D-P1-01 — Dashboard-only dispatcher.** Phase 1 builds a dispatcher
  scoped to `dashboard-edit` jobs only. The general transactional
  outbox dispatcher (announce/recap kinds, channel-search
  reconciliation, R2-005) remains Phase 2. Rationale: criterion 1
  needs prompt dashboard dispatch, and R2-007's rules are
  dashboard-specific; building the general dispatcher now would be
  Phase 2 work under a Phase 1 name.
- **D-P1-02 — Refresh triggers.** Immediate enqueue on change (wakes
  the dispatcher) plus a 5-minute periodic tick for window rollover.
  The 10-second bound is met by the enqueue path, not the tick.
- **D-P1-03 — Anonymize, don't delete, attribution.** F-2 and R2-006
  pull in different directions: R2-006 says purge rows naming the
  identifier; F-2 says anonymize attribution where appropriate. The
  plan resolves it as: `audit_log.actor_id`,
  `settings.updated_by`, and `schedule_instances.created_by` are
  replaced with a `deleted-user` marker (the row and its operational
  meaning survive; the identifier does not). The post-purge search
  (R2-006.2) then returns zero rows naming the identifier. Needs
  reviewer confirmation that anonymization satisfies "purge" for
  actor/attribution columns.
- **D-P1-04 — Keyed HMAC tombstones.** A6 says the tombstone file
  stores "the identifier's hash"; F-3 requires keyed HMACs. A bare
  hash of a Discord snowflake is enumerable (anyone can hash candidate
  IDs and compare), so the plan uses HMAC with a dedicated
  environment key (proposed name: `DELETION_TOMBSTONE_KEY`, owner-only,
  never in the repo or logs). If the reviewer or owner prefers the
  literal A6 bare hash, the plan changes — the key is a one-line
  decision, not a redesign.
- **D-P1-05 — `/owner` in Phase 1 is purge only.** The Spec §3
  `/owner` surface (tokens, mentions, backup, purge) is mostly
  Phase 2: token actions need the Phase 2 token lifecycle, mention
  allowlists gate Phase 2 announcements. Phase 1 ships `/owner purge`
  (per-person + guild) only; the rest stays unimplemented until its
  phase.
- **D-P1-06 — No new migration.** All Phase 1 tables exist in
  migration 001. If implementation reveals a genuinely missing column,
  it goes through `docs/schema.md` plus a new numbered migration with
  reviewer notice — never by editing migration 001.
- **D-P1-07 — Privacy statement URL.** Spec §7 requires a stable
  public URL. Proposed: the statement is published from the
  repository (e.g. the rendered `docs/privacy.md` on GitHub) and the
  URL is recorded in the Developer Portal by the owner. PO to confirm
  the host.
- **D-P1-08 — Multi-guild is out of scope.** R2-007's uniqueness rule
  is per-kind, single-guild MVP. The code is written per-guild
  (F-5 serialization is keyed by guild) so a second guild later is a
  config change, not a redesign — but nothing in Phase 1 is tested
  with two guilds.

## 6. Acceptance criteria — the Phase 1 gate

Phase 1 is complete when all of the following hold. The roadmap exit
check (§11: criteria 1 and 6 pass in the test guild) is necessary but
not sufficient — the Phase 1-gated R2/F items are part of the gate.

1. Criteria 1, 5 (full admin suite), 6, and 11 pass in the test guild
   (manual checklist `test/acceptance.md`, Slice 6).
2. R2-006 deletion drill passes (P1-11), including the restore
   re-application leg.
3. R2-007 coalescing tests pass (P1-08); F-5 serialization passes
   (P1-09); F-2/F-3 deletion tests pass (P1-12, P1-13).
4. `npm test` green locally (one command) and CI green on the Phase 1
   baseline, including the audit gate and Docker build.
5. `npm run build`, `typecheck`, `lint`, `format` all pass.
6. No secret in repo, database plaintext, logs, or Discord output
   (criterion 8, re-verified for the new code paths).
7. Restart reattach verified (P1-18) and the corrected-runtime
   dashboard check done on the PO's PC (never `docker compose down -v`).
8. Phase 1 report submitted for independent technical review; reviewer
   findings dispositioned; Product Owner approves the report. Phase 2
   does not start before this.

## 7. Testing strategy

Per Spec §9: every criterion has at least one automated test or one
scripted manual check. External services are never called in automated
tests — Discord and Twitch are mocked from recorded payload shapes.
Fixtures use invented IDs and titles; no real tokens, member IDs from
the live server, or copied message content from any other community.

| Layer             | Covers in Phase 1                                                                                                                                                                         | Tooling                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Unit              | Schedule resolution (slots + instances, timezone/DST edges), move/tentative/rest semantics, input validators, payload-hash change detection, tombstone create/verify, pruning selection   | Vitest; injected clock — time-dependent logic never reads the wall clock directly |
| Integration       | Command → instance → job → dispatch → edit end to end against an in-memory SQLite DB with a mocked Discord client; R2-007 coalescing; F-5 serialization; deletion drill; restart reattach | Vitest                                                                            |
| Contract          | Components V2 payloads validate against Discord's component rules (limits, required fields, button URLs, `IS_COMPONENTS_V2` flag, explicit `allowed_mentions`)                            | Vitest, recorded fixtures                                                         |
| Recovery          | Dashboard message deleted → recreated; bot killed mid-dispatch → job retried once, exactly one edit; concurrent instances (existing Phase 0 coverage, re-run)                             | Vitest recovery suite                                                             |
| Manual acceptance | Criteria 1, 5, 6, 11 + restart reattach in the private test guild; non-admin denial; config change without restart                                                                        | `test/acceptance.md` checklist (new, Slice 6)                                     |

**Test discipline (carried from Phase 0, including the P0-R23 lesson):**
a bug found in manual testing gets a failing automated test before it
gets a fix, where the layer allows it. Timing-sensitive tests wait for
their asserted condition with a deadline — never a fixed sleep and a
hope (the scheduler-test flake in Issue 5 was exactly that failure
mode). The full suite must pass locally with one command (`npm test`)
before any deployment, and CI runs on every push.

## 8. Scope guard — explicitly NOT in Phase 1

- **Phase 2:** EventSub WebSocket, user-token lifecycle (authorize /
  refresh / validate / revoke), Helix calls, idempotency ledger use,
  the general outbox dispatcher and channel-search reconciliation
  (R2-005), go-live announcements, `/announce`, live dashboard state,
  startup reconciliation (F-4). The dashboard's live-now block is
  built in Slice 2 but stays empty until Phase 2 supplies live state —
  it is not wired to anything in Phase 1.
- **Phase 3:** recap publication, VOD lookup, `/recap repost`.
- **Post-MVP:** additional publications, daily posts, community
  engagement, wellness check-ins, support/subathon tracking.
- **Schema changes:** migration 001 is frozen; no new migration is
  planned (D-P1-06).
- **Deployment:** no production deployment, no VPS changes, no
  Raspberry Pi deployment. Phase 1 acceptance runs in the test guild
  on the PO's PC, as in Phase 0.
- **Workflow files:** no changes to `.github/workflows/` (PO-controlled,
  as established in Phase 0).

## 9. Open decisions needed from the Product Owner (Spec §12)

Needed before or during Phase 1; defaults ship where the spec names
one, and everything is restylable through configuration afterwards.

1. **Channels and roles** — dashboard channel, announcements channel
   (Phase 2 use, but configured now), admin/moderator role IDs. Supplied
   as configuration, never code.
2. **Schedule confirmation** — recurring pattern (assumed Mon / Wed /
   Fri from earlier discussion) with times, and the weekly-focus text,
   when the schedule is first loaded.
3. **Branding** — dashboard title, colour, footer text, publication
   masthead name. Defaults ship in Slice 2 and are restyled through
   `/config set`.
4. **Privacy statement host** (D-P1-07) — where the stable public URL
   points.
5. **Tombstone key** (D-P1-04) — confirm the dedicated HMAC key (or
   direct the literal A6 bare hash).

## 10. Risks and mitigations

| Risk                                                               | Mitigation                                                                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Components V2 payload rejected by Discord (limits, flags, nesting) | Contract tests against Discord's component rules with recorded fixtures; builders isolated in `src/discord/components/` so a fix touches one place            |
| Dashboard edit races under rapid schedule changes                  | R2-007 coalescing + F-5 per-guild serialization, both covered by integration tests that enqueue concurrent edits                                              |
| Interaction 3-second deadline on slow commands                     | Defer ephemeral replies first, do the work, then follow up; command handlers never block on Discord calls                                                     |
| DST / timezone errors in materialization                           | Injected clock + explicit DST-edge unit tests; all times stored UTC, displayed in the configured timezone                                                     |
| Deletion missing a copy of an identifier (logs, backups)           | R2-006 four-place checklist enforced by the deletion drill test; tombstone re-application on restore; honest disclosure for anything that cannot be rewritten |
| Scope creep into Phase 2 (announcements, tokens)                   | Slice boundaries in §4; the dashboard-only dispatcher decision (D-P1-01); anything Twitch-shaped is refused at the slice boundary and recorded in the report  |

---

_Plan prepared by Strider, Dec 2, 2026. Baseline: Spec v0.2, Addendum R2,
approved P0-R22 deviation. Phase 0 accepted; Issues #1–#5 closed._

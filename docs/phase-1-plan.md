# Saber Lounge Bot — Phase 1 Implementation Plan

**Status:** Plan for independent reviewer inspection. Prepared Dec 2, 2026;
**revised Dec 2, 2026 in response to Issue 6 (P1-R01–P1-R04).**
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
Product Owner approves. **Owner decisions approved Dec 2, 2026:**
(1) anonymize shared operational attribution, delete personal subject
records; (2) privacy statement on a separate public GitHub Pages site
with no exposure of the private application repository; (3) `/owner`
limited to purge functionality in Phase 1; (4) dedicated, versioned
HMAC tombstone key with fail-closed behaviour. Recorded in §5
(D-P1-03, D-P1-04, D-P1-05, D-P1-07), §9, and the acceptance matrix.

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

| ID    | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Source                                                                         | Slice          | Test                                                                                                                                                                                                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-01 | A schedule edit through an admin command updates the existing dashboard message in place — no new message — within 10 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Spec §1 crit. 1; §11 Phase 1 exit                                              | 3, 4           | Integration (mocked Discord): command → job → edit, timed; manual in test guild                                                                                                                                                                                                                    |
| P1-02 | No admin command runs for a member without the admin/moderator tier; every attempt is logged (actor ID, command, timestamp only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Spec §1 crit. 5; §3; §7                                                        | 4              | Unit + integration: owner / moderator / member / non-guild; denial log asserted                                                                                                                                                                                                                    |
| P1-03 | Changing dashboard channel, announcements channel, branding colour, or timezone through configuration takes effect without a code change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Spec §1 crit. 6; §5                                                            | 4              | Integration: `/config set` then render reflects the new value                                                                                                                                                                                                                                      |
| P1-04 | A dashboard render whose only change is the last-updated timestamp triggers no Discord edit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Spec §1 crit. 11; §5 dashboard_state; D6                                       | 2, 3           | Unit (hash) + integration (no edit call on volatile-only render)                                                                                                                                                                                                                                   |
| P1-05 | Schedule model: recurring slots (template) + concrete instances; materialization 4 weeks ahead, rolling weekly; move never edits a time in place (cancel original + linked moved instance); tentative and rest-day statuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Spec §5                                                                        | 1              | Unit: materialization, move linkage, DST edges, idempotent re-materialization                                                                                                                                                                                                                      |
| P1-06 | Command set: `/schedule template add/list/disable`, `/schedule add/move/tentative/rest/cancel/list`; `/dashboard refresh/rebuild`; `/config view/set`; `/privacy` (statement link)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Spec §3 command table; §5; §7                                                  | 4              | Integration per command; validation + ephemeral-error cases                                                                                                                                                                                                                                        |
| P1-07 | Dashboard: Components V2 only (container/sections/buttons, no legacy embed); sections top to bottom — branding header + weekly focus (optional), live-now block (only while live), upcoming 7 days, reserved support/countdown slot, Twitch/VOD buttons, last-updated footer; exactly one message per guild; channel/message IDs persisted; deleted message recreated on next render and the self-healing logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Spec §3                                                                        | 2, 3           | Contract (Components V2 rules); integration (post/edit/recreate, self-healing)                                                                                                                                                                                                                     |
| P1-08 | Dashboard jobs coalesce: at most one pending `dashboard-edit` job per guild (schema-enforced); a new job supersedes the old; the dispatcher regenerates the payload from current DB state at dispatch and applies the hash check — a hash-equal job completes as delivered with no Discord call; a change during dispatch enqueues exactly one follow-up                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Addendum A7, R2-007.1–.3                                                       | 3              | Integration: three rapid changes → one edit from final state; change-during-dispatch → one follow-up, no stale payload sent                                                                                                                                                                        |
| P1-09 | Dashboard edits are serialized per guild so they cannot complete out of order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Final review F-5                                                               | 3              | Integration: concurrent edits complete in enqueue order; no interleaving                                                                                                                                                                                                                           |
| P1-10 | Privacy statement in `docs/privacy.md`, published at a stable URL, linked in the Developer Portal and from a bot command; states what is stored, why, how long, who can see it, that no member message content is read/stored, that nothing is sold/shared, and how to request deletion — including the backup age-out window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Spec §7; R2-006.1                                                              | 5              | Reviewer read-through; `/privacy` returns the URL; Portal link is a PO step                                                                                                                                                                                                                        |
| P1-11 | Deletion covers all four places: database rows (per table counts), pending/held outbox jobs (cancel person-only jobs, scrub shared payloads, never publish a deleted identifier after purge), host log files (redact or remove; off-host copies named honestly), backups (age out in 7 days; tombstone re-applied on every restore before publishing resumes). Completion is verified by a post-purge search returning zero; the reply states counts and the backup age-out date                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Addendum A6, R2-006.1–.3; Spec §7; §9 deletion drill                           | 5              | Integration: seeded identifier in tables + job + log; purge; search returns zero; restore from pre-purge backup re-purges before publishing                                                                                                                                                        |
| P1-12 | Deletion tombstones are keyed HMACs (F-3 strengthening of A6's hash-only file), owner-only, removable once every backup containing the identifier has aged out; deletion coordinates with active dispatch; backup expiration is verified, not assumed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Final review F-3; Addendum A6                                                  | 5              | Unit (tombstone create/verify, key rotation note); integration (purge during dispatch; restore drill)                                                                                                                                                                                              |
| P1-13 | Shared operational records keep their shape on deletion by anonymizing attribution fields (`settings.updated_by`, `schedule_instances.created_by`, `audit_log.actor_id`) instead of deleting the rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Final review F-2                                                               | 5              | Integration: purge anonymizes attribution; post-purge search for the identifier returns zero                                                                                                                                                                                                       |
| P1-14 | Retention pruning runs on schedule: audit log 90 days (owner-configurable 30–365), `processed_events` 30 days, stream data 12 months (no stream rows exist in Phase 1 — the job is written for audit now, extended when Phase 2/3 create stream data)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Spec §5, §7                                                                    | 5              | Integration: seeded old rows pruned; retention setting honoured                                                                                                                                                                                                                                    |
| P1-15 | Explicit `allowed_mentions` on every outbound Discord message — SUPERSEDED by P1-30 (P1-R04 strengthening: ephemeral replies, error replies, and follow-ups included, not only dashboard payloads)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Spec §7                                                                        | 2, 3           | See P1-30                                                                                                                                                                                                                                                                                          |
| P1-16 | No Message Content intent (Guilds only); no member message content read, stored, or analysed in the MVP                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Spec §6, §7                                                                    | — (reaffirmed) | No new intent requested; command handlers use interaction data only                                                                                                                                                                                                                                |
| P1-17 | `/status` reports the real last dashboard update and surfaces stuck dashboard jobs (dead / needs_review) to admins instead of silently queuing them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Spec §3 (dead-letter visibility); §1 health                                    | 3              | Integration: failed dashboard job visible in `/status`                                                                                                                                                                                                                                             |
| P1-18 | Restart reattaches to the same dashboard message (no new post) and restores the last rendered state from the database                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Spec §1 crit. 4 (dashboard half); §3                                           | 3              | Recovery: restart with a stored dashboard_state → reattach, no duplicate message                                                                                                                                                                                                                   |
| P1-19 | Every outbound dashboard operation and every job completion verifies ownership: the dispatcher checks the DB epoch immediately before each Discord call (R2-001.4) and marks a job delivered only by a conditional update (claiming epoch = current epoch, owner = self) — a process that lost ownership cannot complete a job it did not send                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Addendum A1, R2-001.4; approved P0-R22 deviation; Issue 6 P1-R01               | 3              | Integration: epoch loss between claim and dispatch → no Discord call; loss between dispatch and mark-delivered → job not marked delivered by the non-owner                                                                                                                                         |
| P1-20 | Schedule/config mutation and dashboard-job enqueue happen in one SQLite transaction; if the transaction cannot cover both, the periodic tick is the demonstrably recoverable fallback (it re-derives from DB state) — the 10 s bound is met by the transactional path, not the tick                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Spec §3 "persist first"; Issue 6 P1-R01                                        | 1, 3, 4        | Integration: crash between mutation and enqueue simulated by dropping the job row → next tick still renders the change; transactional path tested by asserting job + mutation commit/roll back together                                                                                            |
| P1-21 | Crash after Discord accepts a dashboard create but before the message ID is persisted never creates a blind duplicate: bounded dashboard-specific recovery (search the dashboard channel for a bot-authored dashboard message, adopt it; zero found → create; more than one → adopt the newest and park needs_review) runs at startup and before any create. The search must COMPLETE authoritatively: a failed or incomplete search parks needs_review and creates nothing. This is NOT the Phase 2 general reconciliation (no cross-channel search, no publication recovery)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Issue 6 P1-R01; Rune review at 48d980f                                         | 3              | Recovery: kill between create-accept and ID persist (mocked) → restart adopts the created message, exactly one dashboard exists; failed recovery search → no create, needs_review                                                                                                                  |
| P1-22 | Exactly one active dashboard per guild: replacement (channel change or rebuild) requires CONFIRMED deletion of the old message or authoritative absence before any new message is created. Confirmed deletion = the delete call succeeds; authoritative absence = a fetch of the stored message ID returns Unknown Message (10008), or a completed search of the message's channel finds no candidate. A failed or ambiguous deletion, or an inconclusive absence check, parks needs_review WITHOUT creating and retains the old channel/message identity (dashboard_state unchanged; the old dashboard stays active). A channel change whose old-message deletion fails also leaves the channel setting unchanged (the command fails closed). The hash check gates EDITS only — it never suppresses missing-message recovery, channel changes, or rebuilds                                                                                                                                                                                                                                                                                                                                                                                             | Spec §3; Issue 6 P1-R01; Rune review at 48d980f                                | 3, 4           | Integration (negative): deletion error/timeout → no create, needs_review, old message still active, setting unchanged; fetch 404 → create proceeds; rebuild with deletion failure → old message remains, no duplicate                                                                              |
| P1-23 | No exactly-once promise for HTTP edits: an edit whose outcome is ambiguous (timeout / network error after the request was sent) parks the job as needs_review and surfaces it in /status; it is never blindly retried. The guarantee offered is at-most-one-visible-change plus no duplicate message, via the single-message + hash-check design                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Issue 6 P1-R01                                                                 | 3              | Integration: mocked ambiguous edit outcome → job needs_review, no retry, visible in /status                                                                                                                                                                                                        |
| P1-24 | Purge coordinates with active dispatch and backup creation: the tombstone is durably written BEFORE any row is purged; dispatch completion re-checks tombstones before publishing; a purge waits for / blocks in-flight dashboard dispatch for the guild (per-guild serialization, F-5) rather than racing it; a backup that started before the tombstone was written is covered because the tombstone is re-applied on every restore                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Addendum A6, R2-006; Issue 6 P1-R02                                            | 5              | Integration: purge during dispatch → no post-purge publication of the identifier; purge during backup → restore re-applies tombstone                                                                                                                                                               |
| P1-25 | Tombstones are durable outside the restored DB and outside backups (separate owner-only file on the data volume, never inside a backup payload, never overwritten by a restore); the dedicated HMAC key is fail-closed (missing/wrong key → purge and publishing refuse, logged + in /status); keys are versioned (current key creates, current + retired keys verify) with a written rotation/recovery procedure; a restore is gated — tombstones are re-applied before publishing resumes, including for a guild purge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Addendum A6, R2-006.3; final review F-3; Issue 6 P1-R02                        | 5              | Unit (key missing/wrong → fail-closed); integration (restore gate: publishing blocked until re-application; guild-purge tombstone re-applied)                                                                                                                                                      |
| P1-26 | Backup expiration is verified by AGE, not count alone: the purge reply states the age-out date from the timestamps of the backup files that could contain the identifier, and states plainly when it is not yet assured (no successful backup in >48 h, or rotation stalled). Off-host backup copies and Docker-captured logs are disclosed as outside the bot's control and are never promised as deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Spec §7, §10; Addendum A6; Issue 6 P1-R02                                      | 5              | Integration: purge reply age-out date from file timestamps; staleness flag when the newest backup is old; runbook monthly verification                                                                                                                                                             |
| P1-27 | The purge search covers every identifier-bearing field, including `audit_log.detail` JSON, `settings.value` JSON, `schedule_instances.note`, and outbox payloads — not just the actor/attribution columns. The purge audit entry, log line, and reply to the requester never contain the raw identifier (tombstone hash + counts only), so the purge cannot reintroduce the target ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Addendum A6, R2-006; Issue 6 P1-R02                                            | 5              | Integration: identifier seeded in detail/value/note/payload → purge removes or scrubs all; purge audit/log/reply contain no raw identifier                                                                                                                                                         |
| P1-28 | Authorization is enforced in the service layer, not only at the command handler: `SettingsService` and `ScheduleService` take the actor + tier and fail closed without an authorized actor, so no direct service call can bypass the tier check (R2-002 single write path)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Addendum A2, R2-002; Issue 6 P1-R04                                            | 1, 4           | Unit: direct service call with no/insufficient actor → rejected + audited; command tests assert the same through the handler                                                                                                                                                                       |
| P1-29 | DST and timezone behaviour is specified: a local time that does not exist (spring-forward gap) shifts forward by the gap and the instance note records the shift; a local time that occurs twice (fall-back fold) uses the first occurrence. Changing the timezone setting never moves existing instances (UTC is fixed) and never creates a second instance for a week that already has one — one instance per slot per calendar week in the guild timezone, enforced in the service                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Spec §5, §9 (DST edges); Issue 6 P1-R04                                        | 1              | Unit: gap shift + note, fold first occurrence, timezone change leaves existing instances untouched and creates no duplicate week instance                                                                                                                                                          |
| P1-30 | Explicit `allowed_mentions` on EVERY outbound message, including ephemeral replies, error replies, and follow-ups — not only dashboard payloads; default parses no mentions; `@everyone`/`@here` never allowed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Spec §7; Issue 6 P1-R04                                                        | 2, 3, 4        | Contract: every send path (dashboard, replies, errors) carries the explicit mention policy                                                                                                                                                                                                         |
| P1-31 | Dashboard identity rule: the stored message ID in `dashboard_state` (guild_id PK — at most one stored dashboard per guild by construction) is authoritative whenever present and verified. Recovery identification, used only when the stored ID is missing or stale, is a STABLE identity independent of mutable branding: a message is this guild's dashboard iff it is (a) authored by the bot, (b) in the searched channel, (c) carries a Components V2 container, (d) contains the fixed, non-configurable dashboard marker — a footer text display with the exact constant content `Dashboard`, emitted by the payload builder, never derived from settings, covered by contract tests. The earlier title-based test is WITHDRAWN: the dashboard title is a moderator-settable branding value and cannot identify the message. In Phase 1 the bot posts no other Components V2 messages, so the rule is sufficient on the recovery path                                                                                                                                                                                                                                                                                                           | Spec §3; Issue 6 P1-R01; Rune review at 48d980f                                | 2, 3           | Unit: identity rule against fixture messages (wrong author / wrong channel / non-V2 / missing marker / changed title all decided correctly); integration: stored ID present → search never consulted; title changed since posting → message still found                                            |
| P1-32 | Uniqueness enforcement: reattach fetches the stored message by ID. If it is found in a channel other than the configured one, it is NOT treated as missing: the old channel/message identity is retained (dashboard_state unchanged), the bot keeps operating on the message in its actual channel, and the mismatch is parked as needs_review with the details in /status — no new message is created. The only path that moves a dashboard is the channel-change procedure (confirm-delete in the old channel, then create in the new one). Recovery: zero candidates → create (only after the search completes authoritatively); exactly one → adopt, then perform exactly one reconciling edit so the stored hash and the live message agree from then on (the bot has no trustworthy last-sent hash for an adopted message); more than one → adopt the newest and park needs_review, never auto-delete on a guess. Only the explicit `/dashboard rebuild` deletes the stored message AND any other bot-authored dashboard-shaped messages found in the channel by the same search, and only after each deletion is confirmed (P1-22). A pending outbox job never edits a stale ID: payloads are regenerated at dispatch from the current stored ID | Spec §3; Issue 6 P1-R01; Rune review at 48d980f                                | 3, 4           | Integration (negative): wrong-channel stored message → no create, needs_review, existing message still edited; two candidates → newest adopted, needs_review, both messages still present; rebuild with a deletion failure → old message remains, no duplicate; failed recovery search → no create |
| P1-33 | Purge is a durable, resumable, idempotent multi-step procedure whose state lives in the tombstone file — no new database table and no schema change. The tombstone entry is written first with status in-progress, the steps completed, and counts so far; each step is idempotent (deleting already-deleted rows, scrubbing already-scrubbed payloads, re-checking logs are no-ops). The purge is complete only when the post-purge verification search (R2-006.2) returns zero AND the entry is marked completed. On startup, and before any dispatch for the affected guild, the bot checks for in-progress tombstone entries and resumes them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Addendum A6, R2-006.2; Issue 6 interrupted-purge clarification                 | 5              | Integration: crash simulated at each step boundary (after tombstone, after rows, after jobs, after logs) → restart resumes and converges to zero-search + completed; re-running a completed purge is a no-op that returns the same counts                                                          |
| P1-34 | While a tombstone entry is in-progress, the identifier is treated as deleted for dispatch: dispatch completion re-checks tombstones (including in-progress ones) and refuses to publish the identifier, and per-guild purge/dispatch serialization blocks new dispatch for the guild until the purge completes or is resumed. The purge reply is sent only after completion is verified; if the process died before the reply, the owner re-runs the purge command idempotently — it resumes/completes and then sends the confirmation (counts + age-out date). Completion is recorded in the audit log (tombstone hash only) so the owner can confirm without re-running                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Addendum A6, R2-006; final review F-3; Issue 6 interrupted-purge clarification | 5              | Integration: purge interrupted after rows deleted but before jobs scrubbed → no post-interruption publication of the identifier; resume scrubs jobs before dispatch resumes; reply sent only after verification                                                                                    |

Note: D-P1-14 (owner-approved Dec 2, 2026) amends P1-32 above —
an explicit channel change may likewise delete all positively
identified old-channel copies, each deletion confirmed, with the
complete old-channel search finishing before the first deletion.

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
with the explicit `allowed_mentions` policy (P1-15). The payload
always ends with the fixed, non-configurable dashboard marker — a
footer text display with the exact constant content `Dashboard`,
emitted by the builder, never derived from settings — so the recovery
identity (P1-31) does not depend on any mutable branding value.
Exit: P1-04 and P1-07 contract tests green, including the marker
presence test; no Discord API called in this slice.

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
Restart reattach (P1-18).

Dispatch safety rules (P1-R01 — the dispatcher applies the accepted
kernel lock + DB epoch fencing to every outbound operation, not only
to Phase 2 dispatch):

- **Verify before every call, and before completing.** The dispatcher
  verifies epoch ownership immediately before each Discord call
  (R2-001.4) and marks a job delivered only by a conditional update
  (claiming epoch = current epoch AND owner = self). A process that
  lost ownership between claim and dispatch makes no call; one that
  lost it between dispatch and completion cannot mark the job
  delivered (P1-19). The conditional update affecting zero rows is
  itself the loss signal, and the process then follows the terminal
  loss path (stop publishing, log both epochs).
- **Atomic mutation + enqueue.** A schedule/config mutation and its
  dashboard-edit job are written in one SQLite transaction (Spec §3
  "persist first"). If the transaction fails, nothing is enqueued and
  the command reports failure; the periodic tick is the demonstrably
  recoverable fallback — it re-derives from DB state — not the primary
  path (P1-20).
- **Crash-after-create recovery, bounded and dashboard-specific.**
  If the process dies after Discord accepts a dashboard create but
  before the message ID is persisted, the next startup (and any later
  create attempt) first searches the dashboard channel for a
  bot-authored dashboard message (identity rule P1-31: author +
  channel + V2 container + fixed marker — never the mutable title):
  zero found → create, but ONLY after the search completes
  authoritatively — a failed or incomplete search parks needs_review
  and creates nothing; exactly one → adopt it (persist its ID);
  more than one → adopt the newest and park the job as needs_review,
  surfaced in /status — never a blind second create, never an
  auto-delete on a guess (P1-21). This is bounded to one channel and
  one message shape; it is NOT the Phase 2 general reconciliation (no
  cross-channel search, no publication recovery).
- **One active dashboard — replacement requires confirmed deletion
  or authoritative absence (P1-22, Rune review at 48d980f).** A
  channel change or a rebuild creates the replacement ONLY after the
  old message is confirmed deleted (delete call succeeds) or
  authoritatively absent (fetch by ID returns Unknown Message 10008,
  or a completed search of the message's channel finds no candidate).
  A failed or ambiguous deletion, or an inconclusive absence check,
  parks needs_review WITHOUT creating and retains the old
  channel/message identity — `dashboard_state` unchanged, the old
  dashboard stays active. A channel change whose old-message deletion
  fails also leaves the channel setting unchanged (the command fails
  closed). The hash check gates EDITS only — it never suppresses
  missing-message recovery, channel changes, or rebuilds (P1-22).
- **Dashboard uniqueness, specified (P1-31, P1-32; corrected per
  Rune review at 48d980f).** The stored message ID is authoritative
  whenever present and verified; the channel search is a recovery
  path only, and it identifies a dashboard by author + channel +
  Components V2 container + the fixed, non-configurable marker — the
  mutable branding title is NOT part of the identity (the earlier
  title-based test is withdrawn). Reattach fetches the stored message
  by ID: if it is in a channel other than the configured one, it is
  NOT treated as missing — the old identity is retained, the bot
  keeps operating on the message in its actual channel, and the
  mismatch is parked as needs_review. Recovery adopts exactly one
  candidate (or creates, only after an authoritative search),
  performs one reconciling edit on adoption so the stored hash and
  the live message agree, and parks ambiguity as needs_review instead
  of deleting on a guess. Only the explicit `/dashboard rebuild`
  deletes the stored message and any other bot-authored
  dashboard-shaped messages in the channel — each deletion confirmed
  before the replacement is created — so exactly one remains. A
  pending job never edits a stale ID: payloads are regenerated at
  dispatch from the current stored ID.
- **No exactly-once promise.** An edit whose outcome is ambiguous
  (timeout / network error after the request was sent) parks the job
  as needs_review, visible in /status, and is never blindly retried.
  What the design guarantees is at-most-one-visible-change plus no
  duplicate message, via the single-message + hash-check design
  (P1-23). Undispatched claims (a job claimed, then its process dies
  before dispatching) return to pending on restart by the same bounded
  recovery: the payload is regenerated and the hash check decides
  whether an edit is even needed, so re-dispatch cannot duplicate
  anything visible.

Exit: P1-01, P1-04, P1-07, P1-08, P1-09, P1-17, P1-18, P1-19, P1-20,
P1-21, P1-22, P1-23, P1-31, P1-32 integration/recovery tests green.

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
purge and full guild purge commands (`/owner purge …`, owner-only),
built to the coordination rules below — a purge is a procedure with an
order, not a single DELETE.

- **Order of operations.** The tombstone is durably written and
  verified BEFORE any row is purged. Only then are rows, jobs, and log
  entries handled. A purge that fails partway reports exactly what was
  and was not removed; it never reports completion it did not achieve
  (P1-24).
- **Coordination with dispatch.** A purge waits for / blocks in-flight
  dashboard dispatch for the guild (per-guild serialization, F-5)
  rather than racing it, and every dispatch completion re-checks the
  tombstones before publishing — so no in-flight job can publish a
  deleted identifier after the purge (P1-24). Pending, dispatching,
  needs_review, and dead jobs are all covered: person-only jobs are
  cancelled; shared jobs have their payloads scrubbed of the
  identifier before they may dispatch (P1-11).
- **Coverage of identifier-bearing fields.** The purge search covers
  every field that can name the identifier, not just the attribution
  columns: `audit_log.actor_id` AND `audit_log.detail` JSON,
  `settings.updated_by` AND `settings.value` JSON,
  `schedule_instances.created_by` AND `schedule_instances.note`, and
  outbox payloads (P1-27). The purge audit entry, log line, and reply
  to the requester contain the tombstone hash and counts only — never
  the raw identifier — so the purge cannot reintroduce the target ID
  (P1-27).
- **Attribution vs deletion — APPROVED by the Product Owner Dec 2,
  2026 (D-P1-03).** Attribution columns (`audit_log.actor_id`,
  `settings.updated_by`, `schedule_instances.created_by`) are
  anonymized with a `deleted-user` marker (F-2: the shared
  operational record keeps its shape; the identifier does not). Rows
  that ARE the person's data — person-only outbox jobs, and any row
  naming the identifier as subject rather than as actor — are deleted
  outright. The post-purge search (R2-006.2) must return zero rows
  naming the identifier under either treatment. The owner explicitly
  approved anonymization for attribution, resolving the tension with
  R2-006's literal word "purge" for the actor columns; the deviation
  is recorded here and in the acceptance matrix (R2-006 row), not
  assumed.
- **Interrupted-purge recovery (P1-33, P1-34).** The purge is a
  durable, resumable, idempotent procedure, not a single operation:
  its state is the tombstone entry itself (status in-progress,
  steps completed, counts so far — stored in the tombstone file, so
  no new table and no schema change). The entry is written first;
  each step is idempotent; completion requires the verification
  search to return zero AND the entry to be marked completed. On
  startup, and before any dispatch for the affected guild, the bot
  resumes any in-progress entries. While an entry is in-progress the
  identifier is treated as deleted for dispatch (completion
  re-checks tombstones, including in-progress ones; per-guild
  serialization blocks new dispatch until the purge completes or is
  resumed), so a purge interrupted after rows were deleted but before
  jobs were scrubbed cannot let a pending job publish the identifier.
  The reply is sent only after completion is verified; if the process
  died before the reply, the owner re-runs the purge command
  idempotently and receives the confirmation then. Completion is
  recorded in the audit log (tombstone hash only). The same mechanism
  covers an interrupted guild purge (tombstone entry for the guild;
  resume deletes the remaining guild rows; dispatch for that guild
  blocked until completion).
- **Tombstone durability and keys.** The tombstone file lives
  separately from the database and from backups — a small owner-only
  file on the data volume, never inside a backup payload, never
  overwritten by a restore — so it survives a restore by construction
  (P1-25). The HMAC key is dedicated (D-P1-04) and fail-closed: a
  missing or wrong key makes the purge command and all publishing
  refuse, with a fatal log line and a /status state — never silent
  publishing past unverifiable tombstones. Keys are versioned
  (current key creates, current + retired keys verify) and the
  rotation/recovery procedure is written in the runbook: rotate by
  adding a new current key and keeping the old one for verification
  (tombstones cannot be re-derived without the raw identifiers, which
  are deleted). If all keys are lost, publishing stays refused until
  the owner explicitly re-authorizes with the risk stated — there is
  no silent fallback (P1-25).
- **Restore gate.** A restore is gated: after the database is
  restored, tombstones are re-applied BEFORE the bot is allowed to
  publish again, including for a guild purge (a guild-purge tombstone
  re-purges the restored guild rows). The gate is enforced both in
  the runbook and in the bot: on startup after a restore marker is
  present, the bot re-applies tombstones and clears the marker only
  after — publishing is refused while the marker stands (P1-25).
- **Backup expiration, verified by age.** The purge reply states the
  age-out date computed from the timestamps of the backup files that
  could contain the identifier — not from the rotation count, which
  alone cannot guarantee seven calendar days if backups stop. If no
  successful backup has run in >48 h or rotation is stalled, the reply
  states plainly that the age-out date is not yet assured. The runbook
  gains a monthly verification (list backup files, confirm the oldest
  is < 8 days old) (P1-26).
- **Honest limits.** Off-host backup copies (Spec §10: backups are
  copied off the VPS host) age out under the operator's off-host
  retention, not the bot's rotation; Docker-captured logs (`docker
logs` / json-file driver) cannot be rewritten by the bot — only the
  bot's own host log files can. Both limits are disclosed in the
  privacy statement and in the purge reply; the statement promises
  only what the procedure does (P1-26).
- **Retention pruning jobs (P1-14).** Audit log 90 days
  (owner-configurable 30–365), `processed_events` 30 days, stream data
  12 months (no stream rows exist in Phase 1 — the job is written for
  audit now, extended when Phase 2/3 create stream data).

Exit: R2-006 deletion drill green (seed → purge → zero search →
restore → re-purge before publishing), including the crash/restart and
purge/dispatch/backup race cases and the interrupted-purge resume
cases (P1-33, P1-34); F-2/F-3 tests green; privacy statement reviewed.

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
- **D-P1-03 — Anonymize attribution, delete subject rows —
  APPROVED by the Product Owner Dec 2, 2026.** F-2 and R2-006 pulled
  in different directions: R2-006's word for `audit_log` actor entries
  is "purge"; F-2 says anonymize attribution fields where appropriate.
  The owner approved: attribution columns (`audit_log.actor_id`,
  `settings.updated_by`, `schedule_instances.created_by`) are replaced
  with a `deleted-user` marker, while rows that ARE the person's data
  — person-only outbox jobs, and any row naming the identifier as
  subject rather than as actor — are deleted outright. The post-purge
  search (R2-006.2) returns zero rows naming the identifier under
  either treatment. This is a recorded deviation from R2-006's literal
  wording for the actor columns, approved by the owner, and noted in
  the acceptance matrix (R2-006 row).
- **D-P1-04 — Keyed HMAC tombstones, fail-closed — APPROVED by the
  Product Owner Dec 2, 2026.** A6 says the tombstone file stores "the
  identifier's hash"; F-3 requires keyed HMACs. A bare hash of a
  Discord snowflake is enumerable (anyone can hash candidate IDs and
  compare), so the plan uses HMAC with a dedicated environment key
  (proposed name: `DELETION_TOMBSTONE_KEY`, owner-only, never in the
  repo or logs). Key handling (P1-R02): missing or wrong key → purge
  and publishing refuse (fail-closed, fatal log + /status state); keys
  are versioned — the current key creates tombstones, current +
  retired keys verify them — and rotation adds a new current key while
  keeping the old one for verification, because tombstones cannot be
  re-derived without the raw identifiers, which are deleted. If all
  keys are lost, publishing stays refused until the owner explicitly
  re-authorizes with the risk stated. The owner approved the dedicated
  versioned key and the fail-closed posture.
- **D-P1-05 — `/owner` in Phase 1 is purge only — APPROVED by the
  Product Owner Dec 2, 2026.** The Spec §3 `/owner` surface (tokens,
  mentions, backup, purge) is mostly Phase 2: token actions need the
  Phase 2 token lifecycle, mention allowlists gate Phase 2
  announcements. Phase 1 ships `/owner purge` (per-person + guild)
  only; the rest stays unimplemented until its phase. The full clause
  analysis is in the Appendix; the owner confirmed the deferral is
  scoping, not deviation.
- **D-P1-06 — No new migration.** All Phase 1 tables exist in
  migration 001. If implementation reveals a genuinely missing column,
  it goes through `docs/schema.md` plus a new numbered migration with
  reviewer notice — never by editing migration 001.
- **D-P1-07 — Privacy statement URL — APPROVED by the Product Owner
  Dec 2, 2026.** The earlier proposal (serve it from the repository)
  is withdrawn: the source repository is private, so it cannot serve a
  public statement, and exposing the repo to do so is refused. The
  owner approved a separate public GitHub Pages site holding only the
  statement — no source, no repo access. The site is created in
  Slice 5 and the plan verifies unauthenticated access to the URL, the
  `/privacy` command link, and the Developer Portal link before the
  gate.
- **D-P1-09 — DST gap/fold and timezone changes (P1-R04).** A local
  time that does not exist (spring-forward gap) shifts forward by the
  gap and the instance note records the shift; a local time that
  occurs twice (fall-back fold) uses the first occurrence. Changing
  the timezone setting never moves existing instances (their UTC times
  are fixed) and never creates a second instance for a week that
  already has one — one instance per slot per calendar week in the
  guild timezone, enforced in the service. Specified here for reviewer
  confirmation; the behaviour is technical, not an owner call.
- **D-P1-10 — Crash-create recovery is dashboard-bounded (P1-R01).**
  The recovery in P1-21 searches one channel for a bot-authored
  dashboard message and adopts it. It is deliberately not the Phase 2
  general reconciliation: no cross-channel search, no publication
  recovery, no Helix. If the search is ambiguous (more than one
  candidate), the newest is adopted and the job parks as needs_review
  — the bot never auto-deletes a message on a guess. If the search
  itself fails or is incomplete, the bot parks needs_review and
  creates nothing (corrected per Rune review at 48d980f).
- **D-P1-11 — No exactly-once (P1-R01).** The plan does not promise
  exactly-once HTTP edits: an ambiguous edit outcome parks the job as
  needs_review. The offered guarantee is at-most-one-visible-change
  plus no duplicate message. Any reviewer or owner reading of the plan
  as promising exactly-once is a misreading to correct, not a
  requirement to meet.
- **D-P1-12 — Dashboard uniqueness (Issue 6 clarification;
  corrected per Rune review at 48d980f).** The stored message ID in
  `dashboard_state` is authoritative; the channel search is a recovery
  path only, and it identifies a dashboard by author + channel +
  Components V2 container + the fixed, non-configurable marker
  (P1-31) — the mutable branding title is NOT part of the identity;
  the earlier title-based test is withdrawn. Replacement requires
  confirmed deletion or authoritative absence before creation
  (P1-22); a failed/ambiguous deletion or an inconclusive absence
  check parks needs_review without creating and retains the old
  identity. A wrong-channel stored message is never treated as
  missing (P1-32). Specified here for reviewer confirmation at final
  plan acceptance.
- **D-P1-13 — Interrupted-purge recovery (Issue 6 clarification).**
  The purge's durable state is its tombstone entry (in-progress,
  steps, counts); the procedure is resumable and idempotent, and
  dispatch treats an in-progress tombstone as a deletion (P1-33,
  P1-34). No new table, no schema change: the state lives in the
  tombstone file. Specified here for reviewer confirmation at final
  plan acceptance.
- **D-P1-14 — Explicit channel change may delete all positively
  identified old-channel copies — APPROVED by the Product Owner
  Dec 2, 2026 (Issue #9, Rune review of 55830d2).** Extends
  D-P1-12 / P1-32: the approved plan reserved multi-candidate
  deletion for explicit rebuild, but the owner now approves the
  same treatment for an explicit channel change — it may delete
  every positively identified (author + channel + V2 container +
  fixed marker, P1-31) dashboard copy in the old channel, each
  deletion confirmed (10008 = already gone), before the setting
  moves. Two conditions from that review: (1) the complete
  old-channel search finishes BEFORE the first deletion, so a
  known incomplete or failed search never costs the active
  dashboard; (2) genuinely ambiguous cases — unreadable history,
  a failed or incomplete search, a deletion that fails
  ambiguously — still fail closed with the setting unchanged.
  Recovery adopt still never deletes on a guess (P1-32).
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
   3a. P1-R01 dispatch-safety tests pass: epoch loss mid-claim and
   mid-completion (P1-19), atomic mutation + enqueue with tick
   fallback (P1-20), crash-create recovery with exactly one dashboard
   (P1-21), single-dashboard invariant across channel change and
   rebuild (P1-22), ambiguous edit parked as needs_review with no
   blind retry (P1-23).
   3b. P1-R02 deletion tests pass: purge/dispatch and purge/backup races
   (P1-24), tombstone durability + fail-closed key handling + restore
   gate including guild purge (P1-25), age-based backup expiration
   verification (P1-26), full identifier-field coverage with no raw
   identifier in the purge audit/log/reply (P1-27).
   3c. Owner decisions 1–5 in §9 are recorded as approved Dec 2, 2026
   (anonymization, privacy host, /owner scoping, tombstone key,
   channel-change multi-copy deletion).
   3d. Dashboard-uniqueness tests pass (P1-31, P1-32), including the
   negative acceptance tests: deletion error/timeout → no create,
   needs_review, old message still active, channel setting unchanged;
   failed/incomplete recovery search → no create; wrong-channel stored
   message → no create, needs_review, existing message still edited;
   rebuild with a deletion failure → old message remains, no
   duplicate; title changed since posting → message still found by
   the stable marker.
   3e. Interrupted-purge recovery tests pass (P1-33, P1-34): crash at
   each step boundary resumes and converges; no post-interruption
   publication of the identifier; reply sent only after verification.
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

| Layer               | Covers in Phase 1                                                                                                                                                                                                                                                                                                                                                                                                             | Tooling                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Unit                | Schedule resolution (slots + instances, timezone/DST edges), move/tentative/rest semantics, input validators, payload-hash change detection, tombstone create/verify, pruning selection                                                                                                                                                                                                                                       | Vitest; injected clock — time-dependent logic never reads the wall clock directly |
| Integration         | Command → instance → job → dispatch → edit end to end against an in-memory SQLite DB with a mocked Discord client; R2-007 coalescing; F-5 serialization; deletion drill; restart reattach                                                                                                                                                                                                                                     | Vitest                                                                            |
| Contract            | Components V2 payloads validate against Discord's component rules (limits, required fields, button URLs, `IS_COMPONENTS_V2` flag, explicit `allowed_mentions`)                                                                                                                                                                                                                                                                | Vitest, recorded fixtures                                                         |
| Recovery            | Dashboard message deleted → recreated; bot killed mid-dispatch → job retried once, exactly one edit; concurrent instances (existing Phase 0 coverage, re-run); crash after dashboard create-accept before ID persist → restart adopts the created message (P1-21); epoch loss mid-batch and mid-completion (P1-19); undispatched claim returns to pending on restart; ambiguous edit outcome → needs_review, no retry (P1-23) | Vitest recovery suite                                                             |
| Negative acceptance | Replacement without confirmed deletion or authoritative absence is refused: deletion error/timeout, ambiguous deletion, inconclusive absence check, failed/incomplete recovery search, wrong-channel stored message — in every case no new message is created, needs_review is parked, and the old channel/message identity is retained (P1-21, P1-22, P1-31, P1-32)                                                          | Vitest integration + recovery suite                                               |
| Deletion races      | Purge during active dispatch; purge during backup creation; crash/restart mid-purge (tombstone written first, so a re-run completes it); restore from a pre-purge backup with the restore gate (P1-24–P1-27); crash at each purge step boundary → resume converges, no post-interruption publication, reply only after verification (P1-33, P1-34)                                                                            | Vitest integration + recovery suite                                               |
| Manual acceptance   | Criteria 1, 5, 6, 11 + restart reattach in the private test guild; non-admin denial; config change without restart                                                                                                                                                                                                                                                                                                            | `test/acceptance.md` checklist (new, Slice 6)                                     |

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
- **The bounded dashboard recovery (P1-21) is not the Phase 2 general
  reconciliation.** It searches one channel for one message shape and
  adopts it. Channel-search reconciliation for publications, Helix
  recovery, and the R2-005 bounded search stay Phase 2.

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
4. **Anonymization vs deletion — decision 1 — APPROVED Dec 2, 2026.**
   The owner confirmed that anonymizing attribution columns (`audit_log.actor_id`,
   `settings.updated_by`, `schedule_instances.created_by`) with a
   `deleted-user` marker governs those columns under F-2, while rows
   that ARE the person's data are deleted outright — or direct literal
   deletion of the audit rows per R2-006's wording. Recommended:
   anonymize attribution, delete subject rows.
5. **Privacy statement host — decision 2 — APPROVED Dec 2, 2026.**
   The owner approved a separate public GitHub Pages site holding
   only the statement (no source, no repo access). The site is
   created in Slice 5; the URL is verified for unauthenticated
   access before the gate.
6. **Tombstone key — APPROVED Dec 2, 2026.** The owner approved the
   dedicated, versioned HMAC key with fail-closed behaviour (D-P1-04).
   Key loss means publishing stays refused until the owner
   re-authorizes.
7. **`/owner` scoping — decision 3 — APPROVED Dec 2, 2026.** The
   owner confirmed the deferral analysis in the Appendix is scoping,
   not deviation: `/owner` in Phase 1 is purge only; token, mention,
   backup-trigger, and instance-control subcommands wait for the
   phases whose features they govern (Phase 2 for tokens/mentions).
8. **Channel change may delete all identified old-channel copies —
   decision 5 — APPROVED Dec 2, 2026 (D-P1-14).** The owner
   approved extending the rebuild-only multi-candidate deletion
   rule to an explicit channel change: it may delete every
   positively identified dashboard copy in the old channel, each
   deletion confirmed, with the complete old-channel search
   finishing before the first deletion. Ambiguous cases still fail
   closed with the setting unchanged.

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

## Appendix — Command inventory vs v0.2 and R2 phase gates (P1-R04)

Reconciliation of the Spec §3 command table against the actual phase
gates. "Gate" is the phase that owns the command; "Clause" is the exact
source. Nothing here is assumed: where a command waits for a later
phase, the clause that puts it there is named, and where the plan
defers part of a command family, that deferral is recorded for the
owner to confirm (§9, decision 3) rather than treated as settled.

| Command                                                                                | Phase 1?                       | Clause                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/status`                                                                              | Done (Phase 0)                 | Spec §11 Phase 0 exit: bot answers `/status`                                                                                                                                            |
| `/schedule template add/list/disable`, `/schedule add/move/tentative/rest/cancel/list` | Yes — Slice 4                  | Spec §3 command table; §5 scheduling model; §11 Phase 1 "admin schedule commands"                                                                                                       |
| `/dashboard refresh/rebuild`                                                           | Yes — Slice 4                  | Spec §3 command table; §11 Phase 1 "Components V2 dashboard with persistent message lifecycle"                                                                                          |
| `/config view/set`                                                                     | Yes — Slice 4                  | Spec §3 command table; §5 configuration model; §1 crit. 6 (Phase 1 gate)                                                                                                                |
| `/privacy` (statement link)                                                            | Yes — Slice 4                  | Spec §7: statement "linked … from a bot command"                                                                                                                                        |
| `/owner purge` (per-person + guild)                                                    | Yes — Slice 5                  | Spec §3 command table ("/owner … purge"); §7 deletion procedure; Addendum A6, R2-006 (Phase 1 gate)                                                                                     |
| `/owner` token actions                                                                 | No — Phase 2                   | Spec §6 token lifecycle is Phase 2 work (§11 Phase 2 "user-token lifecycle"); §7 owner-only coverage lists token actions but assigns no phase — the phase comes from §6/§11             |
| `/owner` mention allowlist                                                             | No — Phase 2                   | §7 mentions govern go-live announcements; announcements are Phase 2 (§11). The allowlist has nothing to gate in Phase 1                                                                 |
| `/owner` backup / restore trigger                                                      | No — not a Phase 1 requirement | R2-008 is Phase 0 (done: external script + status); v0.2 names no backup-trigger command for any phase. Backup/restore remain operator procedures (§10), not slash commands, in Phase 1 |
| `/owner` instance control                                                              | No — Phase 0 done              | R2-001 + F-1 implemented in Phase 0 (lock + fencing); no command surface is specified for it in Phase 1                                                                                 |
| `/owner` audit/retention settings                                                      | Via `/config set`              | `audit_retention_days` is an owner-only key in the registry (R2-002); `/config set` enforces the owner-only policy, so no separate `/owner` subcommand is needed in Phase 1             |
| `/announce`                                                                            | No — Phase 2                   | Spec §3: "Post a manual announcement through the publication framework"; the publication framework (outbox dispatcher, R2-005) is Phase 2 (§11)                                         |
| `/recap repost`                                                                        | No — Phase 3                   | Spec §3; §11 Phase 3 "recap publication …, /recap repost"                                                                                                                               |

Acceptance-matrix reconciliation (P1-R04): the matrix criterion 5 row
previously read "full admin command suite is Phase 1". That is
corrected to name the Phase 1 set explicitly — `/schedule`,
`/dashboard`, `/config`, `/privacy`, `/owner purge` — with `/announce`
and `/recap repost` gated to Phases 2/3 and the remaining `/owner`
subcommands gated as the table above records. R2-002 is recorded in
the plan as P1-28 (authorization enforced in the service layer, not
only at the command handler). R2-001 dispatch-loss tests are recorded
as P1-19/P1-23 with recovery-suite coverage. DST gap/fold behaviour
and the timezone-change rule are specified as P1-29.

---

_Plan prepared by Strider, Dec 2, 2026; revised Dec 2, 2026 for Issue 6 (P1-R01–P1-R04); further revised Dec 2, 2026 — owner decisions 1–4 approved, dashboard-uniqueness (P1-31, P1-32) and interrupted-purge recovery (P1-33, P1-34) clarifications added; further revised Dec 2, 2026 for Rune's review at 48d980f — P1-R01 remains open: confirmed-deletion/authoritative-absence rule, stable marker identity, negative acceptance tests._ Baseline: Spec v0.2, Addendum R2, approved P0-R22 deviation. Phase 0 accepted; Issues #1–#5 closed.\_

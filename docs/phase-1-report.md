# Phase 1 Report — final for independent review

**Status: FINAL FOR REVIEW.** The live acceptance run
(`test/acceptance.md`) has concluded successfully in the test guild:
26 of 26 gate checks passed on the live baseline `b936cff`, and the
restore leg (E3–E5) and the corrected-runtime checks passed. This
report records the completed results, the failures that were found
and corrected along the way, and the items that remain outstanding.
It is **not** a claim of formal Phase 1 acceptance: Issues #14 and
#15 remain open, and formal acceptance and baseline tagging are
pending Rune's independent review of this final commit.

**Baseline:** Specification v0.2, Addendum R2, approved P0-R22
kernel-lock deviation. **Authorization:** Phase 0 formally accepted
Dec 2, 2026 (Issues #1–#5 closed); Phase 1 development authorized
under the same baseline; Slice 6 released under the existing Phase 1
authorization. Phase 2 and production deployment remain unauthorized.

**Code baseline:** remote main head `7dbdfd7` (report CI-record
correction; live baseline `b936cff` — the Issue #14 corrective
`148656a` plus its follow-up `b936cff`, on the accepted runtime
`9b4935c` + Rune's docs-only correction `4d37942`). The final
documentation commit sits on top of `b936cff`; it was not itself
the live baseline. Automated suite **30 files, 544 tests, all
passing**; CI runs #41–#44 green (see §3).

## 1. What Phase 1 shipped

A working schedule and dashboard, end to end, in the test guild:

- **Schedule services and admin commands** — recurring weekly slots
  and concrete instances (add, move, tentative, rest, cancel, list),
  materialization 4 weeks ahead, rolling weekly.
- **The persistent Components V2 dashboard** — one message per guild,
  edited in place, self-healing if deleted, hash-based change
  detection so a render that changes nothing volatile triggers no edit.
- **Dashboard-edit dispatch** — a Phase 1-scoped dispatcher for
  `dashboard-edit` outbox jobs only (R2-007 coalescing, payload
  regenerated at dispatch, per-guild edit serialization F-5).
- **Configuration commands** — `/config view / set` over the settings
  registry, effective immediately, with per-setting authorization.
- **Privacy and deletion** — the plain-language privacy statement,
  per-person purge and full guild purge covering database rows,
  pending jobs, logs, and backups via keyed-HMAC tombstones (R2-006,
  F-2, F-3), and retention pruning.
- **Acceptance materials** — `test/acceptance.md` (manual checklist:
  26 numbered acceptance checks + 3 monthly-verification checks +
  5 prerequisites), `docs/operator-setup.md` (operator setup), this
  report, `docs/developer-handoff.md` (developer handoff for the
  incoming Codex developer), and repository `AGENTS.md`
  (engineering standards and development constraints).

## 2. Implementation summary per slice

All commits below are the remote main SHAs as reviewed; test counts
are the final counts recorded in each slice record after its
corrective rounds.

### Slice 1 — Schedule domain (accepted, Issue #7 closed)

- **Delivered:** injected clock; timezone math; zod validation
  (weekday 0–6, `HH:MM`, title/category/note limits, IANA timezone);
  repositories for slots, instances, dashboard state, and the
  dashboard-edit outbox; `ScheduleService` (materialization 4 weeks
  ahead; add/move/tentative/rest/cancel/list; moderator-or-above
  enforced in the service layer with audited denials; every mutation
  in one transaction with an audit entry and a dashboard-edit enqueue).
- **Commits:** `d8775b0`, corrective `f6cdd18` (local-time resolver
  rewritten to enumerate distinct UTC offsets and return the earliest
  matching candidate; occurrence identity replaces local-week
  coverage; authorization before validation; runtime actor
  validation).
- **Tests:** 15 files, 166 tests. CI run 46963642319 green
  (corrective `f6cdd18`, independently verified by Rune; recorded
  per Issue #13).
- **Record:** `docs/phase-1-slice-1.md`.

### Slice 2 — Dashboard render (accepted, Issue #8 closed)

- **Delivered:** Components V2 builders and constants (fixed
  `Dashboard` marker, `allowed_mentions: { parse: [] }`, V2 flags,
  default branding); pure payload builder (`buildDashboardPayload`,
  upcoming-week rendering, link parsing with diagnostics, UTF-16 /
  code-point-safe truncation, fetched-hash compare, create nonce);
  one registry addition (`twitch_channel_url`, no schema change).
- **Commits:** `4fd043b`, correctives `8871382`, `77b31d8` (bounded
  rendering with a fair-share truncation indicator; lenient optional
  link parsing with diagnostics; CR/LF normalization).
- **Tests:** 16 files, 209 tests. CI runs #21 (46967091594) and #22
  (46971851872) green.
- **Record:** `docs/phase-1-slice-2.md`.

### Slice 3 — Dashboard lifecycle + dashboard-edit dispatch (accepted, Issue #9 closed)

- **Delivered:** outbox claim/complete with epoch-fenced conditional
  updates; dashboard identity (author + channel + V2 container +
  fixed marker); raw-REST gateway (single-attempt calls, safe error
  codes); lifecycle (ensure/reattach/edit/recover/create/change
  channel/rebuild) with the review gate, durable recovery-intent
  barriers, fetched-hash compare, create nonce, destination
  permissions, and confirmed-deletion rules; dispatcher (poll every
  2 s, 5-minute tick, readiness gate, serialized executor, stuck-job
  visibility in `/status`).
- **Commits:** `73692d1`, correctives `5a075ce0`, `d5b95bc`,
  `55830d2`, `4630213` (executor direct ownership transfer, review
  gate, search-before-delete ordering, owner decision D-P1-14:
  explicit channel change may delete every positively identified
  old-channel copy, each deletion confirmed).
- **Tests:** 22 files, 329 tests. CI runs #24 (46979184776), #25
  (46982614297), #28 (47011756511), #29 (47013689527) green.
- **Record:** `docs/phase-1-slice-3.md`.

### Slice 4 — Admin commands (accepted, Issue #11 closed)

- **Delivered:** `/schedule` (all subcommands), `/dashboard
refresh/rebuild`, `/config view/set`, `/privacy`; one guild-scoped
  registration PUT; router + handlers (tier gate, then validation,
  then state change; authorization before validation; every reply
  ephemeral with `allowedMentions: { parse: [] }`; denials audited as
  `commands.denied`); dispatcher `refresh` facade; one registry key
  (`privacy_statement_url`).
- **Commits:** `cf84353`, correctives `cbcc8d1`, `ebc5511`
  (D-P1-26: atomic set+audit+enqueue; D-P1-27 partial-move reporting;
  D-P1-28 defer-before-slow-work; D-P1-29 2000-unit reply budget;
  D-P1-30 fail-closed tier resolution; D-P1-32 failed defer aborts
  before dispatch; D-P1-33 line-budget truncation; D-P1-34 absent
  member resolves to member; D-P1-35 value type-guarded after
  authorization).
- **Tests:** 24 files, 420 tests. CI runs #30 (47016512264), #31
  (47019740353), #32 (47021380467) green.
- **Record:** `docs/phase-1-slice-4.md`.

### Slice 5 — Privacy and deletion (accepted, Issue #12 closed)

- **Delivered:** owner-only `deletion-tombstones.json` beside the
  database (mode 0600, atomic temp+fsync+rename, never in a backup
  payload, never overwritten by a restore; keyed-HMAC entries, never
  the raw identifier); `/owner purge user` and `/owner purge guild`
  (owner-only; guild purge also gated by `guild_purge_enabled`;
  tombstone written and verified before any row is purged; each step
  its own transaction, idempotent; verification must return zero
  before completion is reported; attribution anonymized with
  `deleted-user`; person-only jobs cancelled, shared jobs scrubbed);
  daily retention pruning; random single-use 15-minute confirmation
  codes in `purge-confirmations.json`; plain-language privacy
  statement; runbook updates; `/status` tombstone section.
- **Commits:** `a9b85c1` (CI #33, 47024929261), corrective `788f056`
  (CI #34, 47028922021; P1-R20–P1-R24: stored-hash identity across
  key rotation, disk-readback persistence verification,
  missing-ledger sentinel, shared `PERSON_COVERAGE`, keyed-HMAC
  tombstones with versioned keys, backup-expiry verification against
  the recorded pre-purge snapshot, random confirmation codes),
  follow-up `7cf9a95` (CI #35, 47074263715; shared kernel-flock
  backup/purge exclusion lock, predicted-vs-verified age-out,
  degraded latch on ambiguous persistence, guild gate recheck inside
  the executor, owner decision D-P1-55: acknowledged key loss does
  NOT re-open publishing), second follow-up `9b4935c` (CI #36,
  47189269586; D-P1-60 removes the destructive-reset procedure,
  D-P1-61 backup rechecks the ledger after acquiring the lock,
  D-P1-62 strict tombstone directory fsync with recovery retry,
  D-P1-63 ledger recovery requires a separately protected verified
  copy), docs-only correction `4d37942` by Rune (CI #37 green;
  ledger recovery verifies completeness/freshness against
  independent evidence BEFORE installing/starting; timestamp alone
  is not proof).
- **Tests:** 29 files, 528 tests (471 at delivery, 502 after the
  corrective, 523 after the follow-up, 528 after the second
  follow-up).
- **Record:** `docs/phase-1-slice-5.md`.

### Slice 6 — Phase 1 acceptance (complete; formal acceptance pending review)

- **Delivered:** `test/acceptance.md`, `docs/operator-setup.md`,
  this final report, `docs/phase-1-slice-6.md`, plus the
  finalization round: `docs/developer-handoff.md` (developer
  handoff for the incoming Codex developer) and `AGENTS.md` at the
  repository root (engineering standards and development
  constraints).
- **Issue #13 corrective (closed Dec 3, 2026):** checklist
  corrections in `e520151` (E1 ordering + independent backup
  verification, B3 replacement ID, F2 pending-expiry reporting, D5
  aligned with `PERSON_COVERAGE` + WAL-safe copy, Docker Linux
  runtime only, C1 platform-vs-handler denial evidence, B2 date
  window, Slice 1 CI evidence `f6cdd18` run 46963642319, count
  reconciled to 26 gate checks + 3 monthly + 5 prerequisites). CI
  run #39 green.
- **Issue #14 — live B5 failure and corrective (open, pending
  Rune's review of the final commit):** B5 FAILED on `d24816a` —
  every 5-minute tick PATCHed an unchanged dashboard because
  Discord's GET response adds sequential component `id`s the
  fetched-hash compare did not normalise away. Fixed by
  normalising fetched components to the outbound semantic shape
  (D-P1-64) and by not advancing `lastRenderedAt` on an adopt
  no-op (D-P1-65); 11 new regression tests including 12 idle ticks
  with zero edits (commit `148656a`, CI run #41 green). Rune's
  follow-up review (comment 7395533732) accepted the primary
  correction and raised one remaining semantic-hash concern — the
  outer container's `spoiler: true` was ignored by the hash, and
  normalisation was not scoped to actual component fields —
  addressed in the follow-up (outer `spoiler: true` now differs;
  drops scoped to component nodes; 5 more regression tests;
  commit `b936cff`, CI run #42 green). **The strengthened B5 live
  retest passed on the corrected baseline `b936cff`** (15 idle
  minutes, three ticks, no spurious edit) per the Product Owner
  directive, Dec 3, 2026. The original failure is preserved in
  §7 and in `docs/phase-1-slice-6.md`: a corrected failure is not
  a first-attempt pass.
- **Issue #15 — acceptance checklist reconciliation (open, pending
  Rune's review of the final commit):** the live deletion drill ran
  on `b936cff` (D1–D3, D5). D5 passes on operator evidence — all
  zero across all 13 checklist fields on a fresh WAL-safe
  post-purge snapshot; `/status` healthy (tombstone key/file OK,
  zero unfinished purges, zero pending/review/dead jobs, no
  diagnostics); dashboard timestamp unchanged. D4 FAILED as written
  (the broadcast remains visible) and D2's expectation was wrong
  (no hash in the preview) — both are reconciled in
  `test/acceptance.md` as checklist errors, not runtime defects:
  the hash is the completion receipt (`describeResult`; the normal
  preview branch carries counts + code + predicted age-out), and
  the drill entry is a shared schedule record preserved per
  D-P1-03 with the identifier only in a never-rendered private
  note. D5's and E5's "or use the E1 backup file" query-source
  options are removed — the E1 file predates the purge and still
  holds the seed, so it would return 1 on a correct purge (D5's
  removal is flagged as an additional same-class correction beyond
  the named D2/D4/E5 scope). The reconciliation commit `560a21a`
  is green on CI run #43. **The restore leg has now run: E3–E5
  passed** (see §7) — the earlier "suspended before E3" line is
  superseded history, kept in the checklist and in
  `docs/phase-1-slice-6.md`.
- **Live run complete (Dec 3, 2026, baseline `b936cff`):** 26 of 26
  gate checks passed; Part F recorded separately (F1 passed, F2
  pending — backup expiration unverified, F3 partial —
  independent protected storage not independently verified by
  QA). Full results in §7 and `test/acceptance.md`.
- **Record:** `docs/phase-1-slice-6.md`.

## 3. Automated test results

| Check                                                   | Result                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm test` (local, full suite)                          | 30 files, 544 tests, all passing                                                                                                                                                                                                                                                     |
| `npx tsc --noEmit`                                      | Clean                                                                                                                                                                                                                                                                                |
| `npx eslint src test`                                   | Clean                                                                                                                                                                                                                                                                                |
| `npx prettier --check .`                                | Clean                                                                                                                                                                                                                                                                                |
| `npm run build`                                         | Clean                                                                                                                                                                                                                                                                                |
| CI (code baseline `9b4935c`)                            | Run #36 (47189269586) green, 1m 16s                                                                                                                                                                                                                                                  |
| CI (docs-only `4d37942`)                                | Run #37 green, verified by Rune                                                                                                                                                                                                                                                      |
| CI (Issue #14 corrective `148656a`)                     | Run #41 (47226050610) green, 1m 15s                                                                                                                                                                                                                                                  |
| CI (Issue #14 follow-up)                                | Run #42 (47228924194) green, 1m 20s — 30 files / 544 tests, 0 failed. Correction: an earlier browser check reported the run stuck in Tests for 18+ min; the full job log shows it completed at 6:38 PM EST, 2 min after trigger — the log view was stale and there was no stall.     |
| CI (Issue #15 reconciliation `560a21a`)                 | Run #43 (47241248272) green, 1m 22s — 30 files / 544 tests, 0 failed (Vitest Test Report summary; the job-log viewer did not render the step list in the check). Trigger delayed by the GitHub Actions incident that began 8:00 PM EST.                                              |
| CI (report CI-record correction `7dbdfd7`)              | Run #44 (47242735953) green, 4m 38s total (build-and-test job 4m 35s) — 30 files / 544 tests, 0 failed (Vitest Test Report summary; the job-log viewer did not render the step list in the check). Slow to start and slow through Tests (4m 13s) during the GitHub Actions incident. |
| Migration 001, `docs/schema.md`, `docs/phase-1-plan.md` | Untouched by Phase 1 work                                                                                                                                                                                                                                                            |

External services are never called in automated tests — Discord and
Twitch are mocked from recorded payload shapes, and fixtures use
invented IDs and titles only (Spec §9).

## 4. Phase 1 gate (§6) — status

| Gate item                                                                       | Status                                               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Criteria 1, 5 (full admin suite), 6, 11 pass in the test guild               | **Automated: pass. Live: pass (retest)**             | Integration tests (command → job → dispatch → edit, timed; tier/denial; config render; hash no-op). Live: B5 FAILED on `d24816a` (Issue #14, P1-R25 — every tick PATCHed an unchanged dashboard); corrected by `148656a` (D-P1-64/D-P1-65, CI #41) and `b936cff` (CI #42); the strengthened live retest passed on `b936cff` (15 idle minutes, three ticks, no spurious edit) per the Product Owner directive, Dec 3, 2026. Parts B–C passed on the same run. The original failure is preserved in §7 — a corrected failure, not a first-attempt pass.                                                                                                                                        |
| 2. R2-006 deletion drill passes, including the restore re-application leg       | **Automated: pass. Live: pass**                      | Integration/recovery: seed → purge → zero search → restore → re-purge before publishing. Live (`b936cff`): D1–D3 ran, D5 passes on operator evidence (all zero across 13 fields on a fresh WAL-safe snapshot); D4 failed as written (broadcast remains) and is reconciled — the checklist, not the runtime, was wrong (shared entry preserved per D-P1-03, note never rendered); D2 corrected (hash is the completion receipt, not in the preview). **E3–E5 passed Dec 3, 2026:** the pre-purge backup was restored, the tombstone was automatically re-applied, the restore marker was cleared, and the D5 query returned zero across all 13 fields; the shared broadcast remained visible. |
| 3. R2-007 coalescing; F-5 serialization; F-2/F-3 deletion                       | **Pass**                                             | Integration tests (P1-08, P1-09, P1-12, P1-13).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 3a. P1-R01 dispatch safety (P1-19–P1-23)                                        | **Pass**                                             | Epoch loss mid-claim/mid-completion; atomic mutation + enqueue with tick fallback; crash-create recovery with exactly one dashboard; single-dashboard invariant; ambiguous edit parked as needs_review.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 3b. P1-R02 deletion (P1-24–P1-27)                                               | **Pass**                                             | Purge/dispatch and purge/backup races; tombstone durability + fail-closed keys + restore gate incl. guild purge; age-based backup expiration; full identifier-field coverage with no raw identifier in purge audit/log/reply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3c. Owner decisions 1–5 recorded as approved Dec 2, 2026                        | **Pass**                                             | Anonymization (D-P1-03), privacy host (D-P1-04), `/owner` purge-only (D-P1-05), tombstone key (D-P1-07), channel-change multi-copy deletion (D-P1-14).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 3d. Dashboard uniqueness (P1-31, P1-32) incl. negative tests                    | **Pass**                                             | Deletion error/timeout → no create, needs_review, old message active, setting unchanged; failed/incomplete search → no create; wrong-channel stored message → no create, needs_review; rebuild with deletion failure → old message remains; title changed → still found by stable marker.                                                                                                                                                                                                                                                                                                                                                                                                    |
| 3e. Interrupted-purge recovery (P1-33, P1-34)                                   | **Pass**                                             | Crash at each step boundary resumes and converges; no post-interruption publication; reply only after verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 4. `npm test` green locally and CI green                                        | **Pass**                                             | 30 files / 544 tests locally; CI #36 green on the code baseline, #37 on the docs-only correction, #38 on Slice 6 preparation, #39 on the Issue #13 corrective, #41 on the Issue #14 corrective `148656a`, #42 on the follow-up `b936cff`, #43 on the Issue #15 reconciliation `560a21a`, #44 on the report correction `7dbdfd7`.                                                                                                                                                                                                                                                                                                                                                             |
| 5. Build, typecheck, lint, format                                               | **Pass**                                             | All clean at the baseline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 6. No secret in repo, DB plaintext, logs, or Discord output                     | **Pass**                                             | Logger redaction tests; `.env.example` names only; re-verified for the new code paths in each slice review.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 7. Restart reattach (P1-18) + corrected-runtime dashboard check                 | **Automated: pass. Live: pass**                      | Recovery tests: restart reattaches, no duplicate. Live: Parts B6 and G passed on `b936cff` (restart reattach, no duplicate; container persistence — ownership epoch 10, zero dashboard job failures, healthy deletion records, all three backups preserved).                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 8. Report submitted for independent review; findings dispositioned; PO approves | **Submitted for review — formal acceptance pending** | This document. Issues #14 and #15 remain open pending Rune's independent review of the final commit; formal Phase 1 acceptance and baseline tagging are pending that review. Phase 2 does not start before this item clears.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 5. Outstanding issues

- **Backup expiration remains pending (F2).** The monthly
  verification has not confirmed that the backups recorded on the
  drill tombstone entry (`backupsAtPurge`) have actually aged out:
  local recovery copies and the updated manifest have been
  verified, but independent protected storage has NOT been
  independently verified by QA. Until that verification happens,
  the purge reply's predicted age-out date is a prediction, not a
  verified fact — and the checklist records F2 as pending, not
  passed. This is the one Part F item that gates nothing in the
  live run but must not be read as done.
- **Independent protected storage unverified by QA (F3 partial).**
  The separately protected ledger copy (ledger +
  `deletion-tombstones.established`, kept outside the database
  backups) is current locally and its manifest is updated, but no
  independent QA verification of the protected store has happened.
  Ledger recovery (D-P1-63) depends on that copy being verified
  against independent evidence before installing or starting, so
  until QA verifies it, the recovery path is documented but not
  independently proven. Recorded as partial, not passed.
- **Real `DELETION_TOMBSTONE_KEY` — status is operator evidence,
  not an assertion.** During the live run `/status` reported the
  tombstone key and file as OK, which is recorded here as
  operator-reported evidence that a key was in place for the run.
  It is NOT asserted that this is the production key, or that a
  secure owner copy of it exists: the key is generated and held by
  the owner on the operator's own PC (`openssl rand -hex 32`),
  never in chat or the repo, and without it the bot starts
  degraded (publishing refused). The owner must confirm the key
  and its secure copy as part of the handoff.
- **`gremlinbot-privacy` Pages site not yet created.** The GitHub
  connector cannot create repositories, so the owner creates the
  public repo, adds the statement as `index.md`, enables Pages from
  `main`, then sets `privacy_statement_url` via `/config set` and
  links it in the Developer Portal. Until then `/privacy` honestly
  reports the URL as unset (check C5 passed on that honest
  reporting).
- **Monthly backup verification routine.** The runbook check
  (newest backup < 48 h, oldest < 8 days, recorded pre-purge files
  actually gone) and the separately protected ledger copy (ledger
  - sentinel, refreshed after every purge) are operator routines,
    not one-time setup — Part F of the acceptance checklist is the
    first run of the procedure, and F2/F3 above show it is not yet
    fully proven.
- **Schedule times and weekly-focus text** to confirm when the
  schedule is first loaded (Spec §12); the Mon/Wed/Fri pattern and
  19:00 times used in tests are fixtures, not decisions.

### Closed during finalization (kept here so the history is not lost)

- **B5 live failure (Issue #14, P1-R25).** B5 FAILED on `d24816a`:
  the dashboard's last-updated timestamp advanced every 5 minutes
  during an idle period. Root cause established and fixed
  (Discord-assigned component `id`s in GET responses broke the
  fetched-hash compare; see `docs/phase-1-slice-6.md`); 16
  regression tests pass locally. The strengthened live retest
  passed on the corrected baseline `b936cff` per the Product Owner
  directive, Dec 3, 2026. Issue #14 itself stays OPEN until Rune
  closes it.
- **Restore leg (E3–E5).** Live acceptance was suspended before E3
  until Rune reviewed the Issue #15 reconciliation; E3–E5 have now
  run and passed (see §7). Issue #15 itself stays OPEN until Rune
  closes it.
- **Owner prerequisite — corrective commit pulled clean
  (completed).** The owner synchronized the local repository to
  corrective commit `148656a` with a clean pull (per Rune's comment
  7395533732 and the Product Owner's message). The earlier note that
  redeployment was held pending the follow-up review is superseded:
  the container was redeployed to `b936cff` for the live acceptance
  run, which concluded successfully.

## 6. Deviations (with the why)

- **P0-R22 — kernel-lock deviation (approved Dec 2, 2026).** The
  kernel flock denies takeover of a suspended live holder, so the
  literal R2-001 stale-takeover test cannot pass as written.
  Weakening the lock to satisfy the old test would re-open the
  ownership race the lock exists to close; operator recovery is
  proven termination only. Documented in
  `docs/lock-deviation.md`.
- **D-P1-14 — channel change may delete all identified old-channel
  copies (approved Dec 2, 2026).** An explicit channel change is an
  operator decision to move, so deleting every positively identified
  dashboard copy in the old channel — each deletion confirmed, with
  the complete old-channel search finishing before the first
  deletion — is the operator's intent, not a guess. Genuinely
  ambiguous cases still fail closed with the setting unchanged, and
  recovery adoption still never deletes on a guess.
- **D-P1-26 — atomic set+audit+enqueue (owner decision Dec 2,
  2026).** A config change that commits without its audit entry or
  its dashboard-edit job would leave the dashboard stale with no
  record of why; making set, audit, and enqueue one transaction
  means a failure rolls all three back, and the 5-minute tick is
  the demonstrably recoverable fallback.
- **D-P1-55 / D-P1-60 — fail closed on total key loss; no
  destructive reset (owner decision Dec 2, 2026; corrected per
  Rune's review of `7cf9a95`).** D-P1-55 authorized fail closed,
  not a reset: acknowledged loss is a marker only and publishing
  stays refused. The reset procedure briefly documented in the
  runbook went further than the owner authorized, so D-P1-60
  removed it entirely. There is no approved way to destroy the
  deletion record; any other recovery needs a separate explicit
  owner authorization, which has not been granted.
- **D-P1-03 — anonymize attribution, delete subject rows (approved
  Dec 2, 2026).** Shared operational records keep their shape so
  the audit trail stays usable; rows that ARE the person's data are
  deleted outright. This resolves the tension with R2-006's literal
  "purge" for the actor columns, recorded rather than assumed.
- **D-P1-61 — backup rechecks the ledger after acquiring the lock.**
  The early ledger check is a preflight, and the lock is the
  serialization — but neither covers a purge that started after the
  check and crashed before the lock was taken. Re-reading after the
  lock closes that window.
- **D-P1-62 — strict directory fsync.** A rename gives atomicity,
  not durability; a tombstone must be durable before the database
  mutation that deletes rows, so a directory-fsync failure latches
  degraded instead of being swallowed as best-effort.
- **D-P1-63 — ledger recovery from a separately protected copy
  only.** A database backup never contains the ledger, so the old
  runbook instruction to restore it from the newest verified backup
  was impossible. Recovery needs a protected copy verified against
  independent evidence, with no missing newer entries, or it fails
  closed.

## 7. Live acceptance results

**COMPLETE — Dec 3, 2026, operator: Product Owner, baseline:
`b936cff`.** 26 of 26 gate checks passed; Part F recorded
separately (F1 passed, F2 pending, F3 partial). Full per-check
results are in `test/acceptance.md`. Per-check detail for checks
A1–A2, B1–B4, B6–B7, C1–C5, E2, F1, and G1 is operator-held and not
retained in this record — those checks are recorded as passed on
the Product Owner's aggregate statement that live acceptance
concluded successfully; no times, IDs, filenames, or readings are
invented for them here.

| Part                                                | Result                          | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A — Healthy startup                                 | Pass (2/2)                      | Operator evidence (aggregate Product Owner statement, Dec 3, 2026); per-check detail operator-held.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| B — Dashboard (criteria 1, 6, 11; P1-18)            | Pass (7/7)                      | B5 FAILED on `d24816a` (Issue #14): during an idle period the dashboard's last-updated timestamp advanced every 5 minutes (21:05:46Z → 21:23:16Z → 22:58:16Z — 19 five-minute ticks) and Discord showed an "(edited)" marker, with no schedule/config changes. Corrected by `148656a` (D-P1-64/D-P1-65, CI #41) and `b936cff` (CI #42); the strengthened retest passed on `b936cff` (15 idle minutes, three ticks, no spurious edit). A corrected failure, not a first-attempt pass. Other B checks passed on operator evidence (aggregate).                                                 |
| C — Admin command suite (criterion 5)               | Pass (5/5)                      | Operator evidence (aggregate). C5: the privacy URL is unset (Pages site pending), honestly reported — an owner step, not a failure of the command.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D — Live deletion drill (R2-006, P1-11)             | Pass (5/5, reconciled)          | D1 seeded the synthetic identifier in a private note; E1's pre-purge backup independently returned 1 match. D2's preview reported 1 affected row with a 15-minute confirmation code and no hash. D3 completed with `instancesScrubbed: 1` and zero matches, the hash on the completion reply. D4 FAILED as written (the broadcast remains visible) and is reconciled — the checklist, not the runtime, was wrong (shared entry preserved per D-P1-03, note never rendered). D5 passes on operator evidence: all zero across all 13 checklist fields on a fresh WAL-safe post-purge snapshot. |
| E — Backup / restore validation                     | Pass (5/5)                      | E1 backup taken after D1 and independently verified to contain the seed (count ≥ 1). E3: the pre-purge backup was restored successfully, the integrity check returned ok, and the restore marker was created before startup. E4: the deletion tombstone was automatically re-applied and the restore marker cleared. E5: the D5 query on a fresh WAL-safe copy of the restored database returned zero identifier matches across all 13 fields. The shared broadcast remained visible.                                                                                                        |
| F — Monthly backup verification                     | F1 pass; F2 pending; F3 partial | F1 passed on operator evidence (aggregate). F2 pending: backup expiration unverified — local recovery copies and the updated manifest have been verified, but independent protected storage has not been independently verified by QA. F3 partial: local copies and manifest verified; independent protected storage unverified by QA.                                                                                                                                                                                                                                                       |
| G — Corrected-runtime dashboard check (gate item 7) | Pass (2/2)                      | G2: ownership epoch 10, zero dashboard job failures, healthy deletion records, all three backups preserved. G1 passed on operator evidence (aggregate).                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## 8. Reviewer findings

Issues #6–#13 are closed. Two issues remain open, and both stay
open until Rune closes them after reviewing this final commit:

- **Issue #14 (open) — live B5 failure, P1-R25.** Corrective
  delivered at `148656a` (CI #41 green) and follow-up at `b936cff`
  (CI #42 green); the strengthened live retest passed on `b936cff`.
  Awaiting Rune's review of the final commit and his decision to
  close.
- **Issue #15 (open) — D2/D4/E5 checklist reconciliation.**
  Reconciliation delivered at `560a21a` (CI #43 green); the
  restore leg (E3–E5) has since run and passed. Awaiting Rune's
  review of the final commit and his decision to close.

Formal Phase 1 acceptance and baseline tagging are PENDING Rune's
independent review of this final commit. Nothing in this report
claims them. Phase 2 implementation and production deployment
remain unauthorized.

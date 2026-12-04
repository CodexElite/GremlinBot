# Phase 1 Report — DRAFT for independent review

**Status: DRAFT.** This report is not final: the live acceptance run
(`test/acceptance.md`) has not happened yet, so every live item below
is marked PENDING. Nothing in this report claims the live run passed.
It becomes final only after the operator runs the checklist in the
test guild on the Product Owner's PC and the results are recorded
here, with reviewer findings dispositioned.

**Baseline:** Specification v0.2, Addendum R2, approved P0-R22
kernel-lock deviation. **Authorization:** Phase 0 formally accepted
Dec 2, 2026 (Issues #1–#5 closed); Phase 1 development authorized
under the same baseline; Slice 6 released under the existing Phase 1
authorization. Phase 2 and production deployment remain unauthorized.

**Code baseline:** remote main head `d24816a` (live baseline: Slice 6
preparation `a683a64` + Issue #13 corrective `e520151` + Rune's
docs-only correction `4d37942`, CI run #37 green; the live container
runs `d24816a`). Issue #14 corrective on top of it (see §5):
automated suite **30 files, 539 tests, all passing**; CI evidence
for the corrective pending.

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
  report.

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

### Slice 6 — Phase 1 acceptance (this slice, in progress)

- **Delivered:** `test/acceptance.md`, `docs/operator-setup.md`,
  this draft report, `docs/phase-1-slice-6.md`.
- **Issue #13 corrective (closed Dec 3, 2026):** checklist
  corrections in `e520151` (E1 ordering + independent backup
  verification, B3 replacement ID, F2 pending-expiry reporting, D5
  aligned with `PERSON_COVERAGE` + WAL-safe copy, Docker Linux
  runtime only, C1 platform-vs-handler denial evidence, B2 date
  window, Slice 1 CI evidence `f6cdd18` run 46963642319, count
  reconciled to 26 gate checks + 3 monthly + 5 prerequisites). CI
  run #39 green. Live execution remains held until the corrected
  checklist is accepted — and is now also held at B5 (see §5).
- **Issue #14 corrective (P1-R25, open):** live B5 failed on
  `d24816a` — every 5-minute tick PATCHed an unchanged dashboard
  because Discord's GET response adds sequential component `id`s
  the fetched-hash compare did not normalise away. Fixed by
  normalising fetched components to the outbound semantic shape
  (D-P1-64) and by not advancing `lastRenderedAt` on an adopt
  no-op (D-P1-65); 11 new regression tests including 12 idle ticks
  with zero edits. CI run #41 (47226050610) green for corrective
  commit `148656a`. Rune's follow-up review (comment 7395533732)
  accepted the primary correction and raised one remaining
  semantic-hash concern — the outer container's `spoiler: true`
  was ignored by the hash, and normalisation was not scoped to
  actual component fields — addressed in the follow-up round
  (outer `spoiler: true` now differs; drops scoped to component
  nodes; 5 more regression tests). Recorded in
  `docs/phase-1-slice-6.md`. B5 stays FAILED until the live retest
  passes on the corrected baseline.
- **Issue #15 — acceptance checklist reconciliation (open):** the
  live deletion drill ran on `b936cff` (D1–D3, D5). D5 passes on
  operator evidence — all zero across all 13 checklist fields on a
  fresh WAL-safe post-purge snapshot; `/status` healthy (tombstone
  key/file OK, zero unfinished purges, zero pending/review/dead jobs,
  no diagnostics); dashboard timestamp unchanged. D4 FAILED as written
  (the broadcast remains visible) and D2's expectation was wrong (no
  hash in the preview) — both are reconciled in
  `test/acceptance.md` as checklist errors, not runtime defects: the
  hash is the completion receipt (`describeResult`; the normal preview
  branch carries counts + code + predicted age-out), and the drill
  entry is a shared schedule record preserved per D-P1-03 with the
  identifier only in a never-rendered private note. D5's and E5's "or
  use the E1 backup file" query-source options are removed — the E1
  file predates the purge and still holds the seed, so it would return
  1 on a correct purge (D5's removal is flagged as an additional
  same-class correction beyond the named D2/D4/E5 scope). Live
  acceptance is suspended before E3 — no restore until Rune reviews
  the reconciliation.
- **Not done here:** the live run itself, on the PO's PC — this slice
  prepares it; the report is a draft until the run completes.
- **Record:** `docs/phase-1-slice-6.md`.

## 3. Automated test results

| Check                                                   | Result                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test` (local, full suite)                          | 30 files, 544 tests, all passing                                                                                                                                                                                                                                                                                          |
| `npx tsc --noEmit`                                      | Clean                                                                                                                                                                                                                                                                                                                     |
| `npx eslint src test`                                   | Clean                                                                                                                                                                                                                                                                                                                     |
| `npx prettier --check .`                                | Clean                                                                                                                                                                                                                                                                                                                     |
| `npm run build`                                         | Clean                                                                                                                                                                                                                                                                                                                     |
| CI (code baseline `9b4935c`)                            | Run #36 (47189269586) green, 1m 16s                                                                                                                                                                                                                                                                                       |
| CI (docs-only `4d37942`)                                | Run #37 green, verified by Rune                                                                                                                                                                                                                                                                                           |
| CI (Issue #14 corrective `148656a`)                     | Run #41 (47226050610) green, 1m 15s                                                                                                                                                                                                                                                                                       |
| CI (Issue #14 follow-up)                                | Run #42 (47228924194) HUNG in the Tests step (18+ min, log ends at outbox-repository.test.ts, 14 files / 404 tests shown, 0 failures, no error summary); Lint and Typecheck passed. Local suite passes (30 files / 544 tests). Investigation found no code hazard (runner-side stall suspected); owner re-run outstanding |
| Migration 001, `docs/schema.md`, `docs/phase-1-plan.md` | Untouched by Phase 1 work                                                                                                                                                                                                                                                                                                 |

External services are never called in automated tests — Discord and
Twitch are mocked from recorded payload shapes, and fixtures use
invented IDs and titles only (Spec §9).

## 4. Phase 1 gate (§6) — status

| Gate item                                                                       | Status                                                                    | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Criteria 1, 5 (full admin suite), 6, 11 pass in the test guild               | **Automated: pass. Live: B5 FAILED**                                      | Integration tests (command → job → dispatch → edit, timed; tier/denial; config render; hash no-op). Live: B5 failed on `d24816a` (Issue #14, P1-R25 — every tick PATCHed an unchanged dashboard); corrective delivered with 16 regression tests (11 + 5 follow-up), live retest pending on the corrected baseline. Other live checks in `test/acceptance.md` Parts B–C not yet run.                                                                                                                                                                    |
| 2. R2-006 deletion drill passes, including the restore re-application leg       | **Automated: pass. Live: partial — D5 pass, D4 reconciled, restore held** | Integration/recovery: seed → purge → zero search → restore → re-purge before publishing. Live (Issue #15, `b936cff`): D1–D3 ran, D5 passes on operator evidence (all zero across 13 fields on a fresh WAL-safe snapshot); D4 failed as written (broadcast remains) and is reconciled — the checklist, not the runtime, was wrong (shared entry preserved per D-P1-03, note never rendered); D2 corrected (hash is the completion receipt, not in the preview). Live acceptance suspended before E3 — no restore until Rune reviews the reconciliation. |
| 3. R2-007 coalescing; F-5 serialization; F-2/F-3 deletion                       | **Pass**                                                                  | Integration tests (P1-08, P1-09, P1-12, P1-13).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 3a. P1-R01 dispatch safety (P1-19–P1-23)                                        | **Pass**                                                                  | Epoch loss mid-claim/mid-completion; atomic mutation + enqueue with tick fallback; crash-create recovery with exactly one dashboard; single-dashboard invariant; ambiguous edit parked as needs_review.                                                                                                                                                                                                                                                                                                                                                |
| 3b. P1-R02 deletion (P1-24–P1-27)                                               | **Pass**                                                                  | Purge/dispatch and purge/backup races; tombstone durability + fail-closed keys + restore gate incl. guild purge; age-based backup expiration; full identifier-field coverage with no raw identifier in purge audit/log/reply.                                                                                                                                                                                                                                                                                                                          |
| 3c. Owner decisions 1–5 recorded as approved Dec 2, 2026                        | **Pass**                                                                  | Anonymization (D-P1-03), privacy host (D-P1-04), `/owner` purge-only (D-P1-05), tombstone key (D-P1-07), channel-change multi-copy deletion (D-P1-14).                                                                                                                                                                                                                                                                                                                                                                                                 |
| 3d. Dashboard uniqueness (P1-31, P1-32) incl. negative tests                    | **Pass**                                                                  | Deletion error/timeout → no create, needs_review, old message active, setting unchanged; failed/incomplete search → no create; wrong-channel stored message → no create, needs_review; rebuild with deletion failure → old message remains; title changed → still found by stable marker.                                                                                                                                                                                                                                                              |
| 3e. Interrupted-purge recovery (P1-33, P1-34)                                   | **Pass**                                                                  | Crash at each step boundary resumes and converges; no post-interruption publication; reply only after verification.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 4. `npm test` green locally and CI green                                        | **Local: pass. CI: pending**                                              | 30 files / 544 tests; CI #36 green on the code baseline, #37 on the docs-only correction, #38 on Slice 6 preparation, #39 on the Issue #13 corrective, #41 green on the Issue #14 corrective `148656a`. CI for the Issue #14 follow-up pending.                                                                                                                                                                                                                                                                                                        |
| 5. Build, typecheck, lint, format                                               | **Pass**                                                                  | All clean at the baseline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 6. No secret in repo, DB plaintext, logs, or Discord output                     | **Pass**                                                                  | Logger redaction tests; `.env.example` names only; re-verified for the new code paths in each slice review.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 7. Restart reattach (P1-18) + corrected-runtime dashboard check                 | **Automated: pass. Live: PENDING**                                        | Recovery tests: restart reattaches, no duplicate. Live: `test/acceptance.md` Parts B6 and G, not yet run.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 8. Report submitted for independent review; findings dispositioned; PO approves | **DRAFT — pending**                                                       | This document. Reviewer findings and PO approval outstanding. Phase 2 does not start before this item clears.                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## 5. Outstanding issues

- **Live acceptance run not done — and B5 FAILED on the live
  baseline.** `test/acceptance.md` Parts A–G await the operator
  run in the test guild on the PO's PC. B5 (Redundant Edit
  Prevention, criterion 11) already ran once and FAILED on
  `d24816a`: the dashboard's last-updated timestamp advanced every
  5 minutes during an idle period (Issue #14, P1-R25). Root cause
  established and fixed (Discord-assigned component `id`s in GET
  responses broke the fetched-hash compare; see
  `docs/phase-1-slice-6.md`); 11 regression tests pass locally.
  The live retest (strengthened B5: 15 idle minutes, three ticks)
  must run on the corrected baseline after a redeploy — the running
  container is still on `d24816a`. Until the retest passes, gate
  item 1 is FAILED, not merely pending, and this report is a draft.
- **Owner pulled the corrective commit clean; rebuild held pending
  review (completed, verifiable).** The owner synchronized the
  local repository to corrective commit `148656a` with a clean pull
  (per Rune's comment 7395533732 and the Product Owner's message);
  redeployment is held until the Issue #14 follow-up is accepted.
  This is the only owner prerequisite completed by this round —
  the real tombstone key, the Pages site, `privacy_statement_url`,
  and the monthly verification below remain outstanding.
- **Real `DELETION_TOMBSTONE_KEY` not yet generated.** Owner step on
  the operator's own PC (`openssl rand -hex 32`), never in chat or
  the repo. Without it the bot starts degraded (publishing refused).
- **`gremlinbot-privacy` Pages site not yet created.** The GitHub
  connector cannot create repositories, so the owner creates the
  public repo, adds the statement as `index.md`, enables Pages from
  `main`, then sets `privacy_statement_url` via `/config set` and
  links it in the Developer Portal. Until then `/privacy` honestly
  reports the URL as unset.
- **Monthly backup verification + protected ledger copy.** The
  runbook check (newest backup < 48 h, oldest < 8 days, recorded
  pre-purge files actually gone) and the separately protected ledger
  copy (ledger + sentinel, refreshed after every purge) are operator
  routines, not one-time setup — the first run is Part F of the
  acceptance checklist.
- **Schedule times and weekly-focus text** to confirm when the
  schedule is first loaded (Spec §12); the Mon/Wed/Fri pattern and
  19:00 times used in tests are fixtures, not decisions.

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

**PENDING — with one failure recorded.** The live run has not
happened as a whole. B5 already ran once and FAILED on baseline
`d24816a` (Issue #14): during an idle period the dashboard's
last-updated timestamp advanced every 5 minutes and Discord showed
an "(edited)" marker, with no schedule/config changes. The
corrective is delivered (root cause, fix, and 16 regression tests —
11 + 5 follow-up — in `docs/phase-1-slice-6.md`); the strengthened B5 retest (15 idle
minutes, three ticks, on the corrected baseline after a redeploy)
is outstanding. Parts D–E ran partially on `b936cff` (Issue #15):
D1 seeded the synthetic identifier in a private note; E1's pre-purge
backup independently returned 1 match; D2's preview reported 1
affected row with a 15-minute confirmation code and no hash; D3
completed with `instancesScrubbed: 1` and zero matches, the hash on
the completion reply; D5 passes on operator evidence (all zero across
13 fields on a fresh WAL-safe snapshot). D4 failed as written and is
reconciled (see §5) — the entry remains visible because the identifier
was never rendered and the shared entry is preserved by policy. E3–E5
have NOT run: live acceptance is suspended before E3 until Rune
reviews the reconciliation. Results for the remaining parts go here when
`test/acceptance.md` is run in the test guild — one row per part
(A–G) with the operator, date, baseline commit, and any failures —
and this report is then finalized for independent review. Do not
treat this section as passed until it is filled in from the run.

## 8. Reviewer findings

None yet on this report (it is a draft). Findings from the slice
reviews that shaped Phase 1 are recorded in the slice records
(`docs/phase-1-slice-1.md` … `docs/phase-1-slice-6.md`) and in
Issues #6–#13 (all closed) and Issue #14 (open — live B5 failure,
P1-R25; corrective delivered at `148656a`, CI #41 green, follow-up
round on the outer-spoiler/scoping concern in review; live retest
pending; Phase 1 acceptance suspended at B5). Issue #15 (open — D2/D4/E5
checklist reconciliation; D5 passes on operator evidence; live
acceptance suspended before E3 pending Rune's review).

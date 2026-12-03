# Phase 1 — Slice 6: Phase 1 Acceptance

**Status:** Preparation complete; the live run is pending. Issue #12
is formally closed and Slice 5 passed its source and CI review gate;
Slice 6 is released under the existing Phase 1 authorization. Phase 2
and production deployment remain unauthorized.

## Scope

Slice 6 prepares the Phase 1 acceptance run and the draft Phase 1
report. It does not run the live checks itself and it does not change
any runtime code: the live run happens in the test guild on the
Product Owner's PC, because only the operator's machine has the test
guild, the bot token, and the tombstone key. A bug found in manual
preparation would get a failing automated test before a fix, per the
plan's test discipline — no such defect was found in this slice.

## Deliverables

- **`test/acceptance.md`** — the manual checklist for the Phase 1
  gate items that can only be proven live: criteria 1, 5, 6, 11
  (dashboard in-place updates within 10 s, full admin suite,
  config without restart, no edit on a volatile-only render),
  restart reattach (P1-18), the corrected-runtime dashboard check,
  the live deletion drill (R2-006, P1-11), backup/restore
  validation, and the monthly backup verification with the
  protected ledger-copy refresh. Each check is a concrete step with
  an observable pass condition and a place to record the result.
  Count, reconciled (Issue #13): **26 numbered acceptance checks
  (Parts A–E and G) + 3 monthly-verification checks (Part F, a
  procedure run, not a gate check) + 5 prerequisite checkboxes.**
  The live guild purge is explicitly NOT required for the gate: it
  deletes all guild configuration and the dashboard, and the
  automated suite already covers it.
- **`docs/operator-setup.md`** — operator setup for the PO's PC:
  prerequisites, the new bot application and invite, `.env`
  (including tombstone-key generation on the operator's own machine),
  first-run configuration via `/config set`, start/stop and healthy
  startup, and the hard rules (never `docker compose down -v`,
  never two instances, keys never in Discord or chat).
- **`docs/phase-1-report.md`** — DRAFT Phase 1 report for
  independent review: per-slice implementation summary with
  commits, test counts, and CI runs; automated test results; the
  §6 gate with each item's status (automated items evidenced, live
  items marked PENDING); outstanding issues; deviations with the
  why for each; and a "Live acceptance results" section left
  explicitly PENDING.
- **This record** (`docs/phase-1-slice-6.md`).

## What is intentionally NOT done here

- **The live run itself.** `test/acceptance.md` Parts A–G run on the
  PO's PC in the test guild. Until they run, gate items 1, 2, and 7
  are PENDING and the Phase 1 report is a draft.
- **The owner steps.** Real `DELETION_TOMBSTONE_KEY` generation, the
  `gremlinbot-privacy` Pages site plus `privacy_statement_url` and
  the Developer Portal link, and the monthly backup verification
  routine are operator work, recorded in the report's outstanding
  issues.
- **Any Phase 2 work.** EventSub, go-live announcements, tokens,
  recaps, and production deployment are out of scope and remain
  unauthorized.

## Handoff to the operator

1. Follow `docs/operator-setup.md` (prerequisites → application →
   `.env` → first-run `/config set` → start → healthy startup).
2. Work `test/acceptance.md` Parts A–G in order, with the one
   deliberate exception in the checklist: the deletion drill seeds
   (D1), then takes and verifies the pre-drill backup (E1), then
   returns to Part D for the purge (D2/D3), and finishes with the
   restore (E3–E5). The backup must be taken after the seed exists
   and verified to contain it — otherwise the restore checks are
   false positives. Do not skip E1's verification step.
3. If a check fails, record the exact command and the exact observed
   outcome (and, for a deletion/backup failure, the reply or log
   line verbatim) and stop at the abort condition — do not work
   around it. A failed check is a finding for the report, not a
   reason to improvise.
4. When the run is complete, fill in the "Live acceptance results"
   section of `docs/phase-1-report.md` from the checklist, mark the
   report final, and submit it for independent review. Phase 2 does
   not start until that review clears and the Product Owner approves.

## Corrective review — Issue #13 (checklist corrections before live execution)

Rune reviewed the Slice 6 preparation at `a683a64`, verified CI run
#38, and opened Issue #13 with ten corrections to the acceptance
materials. No runtime code changed and no scope expanded: this is a
documentation/checklist corrective only, and live execution remains
held until the corrected checklist is accepted. Each correction below
names why it matters, not just what changed.

1. **Restore-drill ordering + independent backup verification (the
   most important).** The pre-drill backup (E1) now explicitly occurs
   AFTER the D1 seeding and BEFORE the D2/D3 purge, and E1 gains a
   verification step: the operator copies the new backup file to a
   temporary file and queries it for the synthetic fixture
   identifier, passing only when the seed is found. Why: as written,
   the backup could be taken before the seed existed, so the backup
   would not contain the identifier and E4/E5 would pass vacuously —
   a restore that resurrects nothing because the backup never held
   the data. That is a false positive, not a pass, and the checklist
   now says so plainly: if the verification is skipped or fails,
   E4/E5 cannot pass. The prerequisites line and the Part D header
   state the new order (D1 → E1 → D2/D3 → E3–E5).
2. **B3 move creates a replacement ID.** `/schedule move` cancels the
   original instance and creates a linked moved instance with a new
   ID, so tentative/rest/cancel run against the replacement ID
   captured from a fresh `/schedule list` after the move — not the
   original ID, which names a cancelled instance.
3. **F2 fresh purge backups are expected to remain.** F2 now verifies
   the backup inventory and reports pending expiry (which recorded
   files remain, with predicted age-out dates) and passes on a
   correct inventory plus that report — not on immediate absence,
   which a fresh purge cannot satisfy (files age out over 7 days).
   It states explicitly: never delete backup files to make this
   check pass.
4. **D5 aligned with the shared identifier coverage.** The D5 query
   now covers every field in `PERSON_COVERAGE` (audit actor/detail,
   settings updated_by/value, slots title/category, instances
   note/title/category/created_by, streams title, category history,
   category_name, outbox payload) — the previous query omitted slots
   title/category, instances category, streams title, and category
   history. The purge reply's own verified-zero statement remains
   the primary pass condition; D5 is the independent cross-check.
   The WAL-safe copy method is specified (`.backup`, or a stopped-bot
   copy including `-wal`/`-shm`, or the E1 backup file) — a raw `cp`
   of a live WAL database is not acceptable, because a torn copy can
   report zeros that prove nothing.
5. **Docker Linux runtime only.** The acceptance run starts and stops
   via `docker compose` only. Why: the OS publisher lock and the
   backup/purge exclusion lock both depend on Linux kernel `flock`
   (util-linux), which Windows native does not provide — a native
   `npm start` on Windows cannot hold either lock, so the locks
   would silently not serialize. Docker Desktop on Windows runs
   Linux containers, so the Docker path works on the operator's PC.
   The native path is kept only as a development path; it is not an
   acceptance runtime.
6. **C1 denial evidence.** C1 now records all four pieces of
   evidence: the command was visible to the member-tier account, what
   the client showed when invoked, the bot's exact reply, and the log
   line — and it distinguishes a platform denial (Discord hides or
   blocks the command) from a handler denial (the bot's own tier
   gate replying ephemerally). The expected outcome is the handler
   denial: no Discord-level default member permissions are set (per
   D-P1-19), so the command is visible and the bot denies in-handler.
7. **B2 date inside the display window.** B2 (and D1, which has the
   same visibility requirement) now use a date 2–5 days out — inside
   the today + 6 days display window, where a date 7 days out can
   fall outside it — and check `/schedule list` first to avoid
   colliding with an existing entry.
8. **Unsupported claim removed.** The checklist no longer says the
   invented identifier "belongs to nobody" — that was unsupported.
   It is called a synthetic fixture identifier, invented for this
   drill, and nothing more is claimed about it.
9. **Slice 1 corrective CI evidence recorded.** Rune supplied the run
   the Slice 1 record lacked: corrective commit `f6cdd18`, CI run
   46963642319 (previously independently verified). Recorded in
   `docs/phase-1-report.md` (closing the gap) and in
   `docs/phase-1-slice-1.md`'s gates section (the source record).
   The run ID was verified to appear nowhere contradictory before
   writing it.
10. **Check count reconciled.** The preparation claimed "29 checks";
    the file has 29 numbered rows, of which Part F (3 rows) is the
    monthly verification procedure run once to prove it — not a gate
    check — leaving 26 numbered acceptance-gate checks (Parts A–E,
    G), plus 5 prerequisite checkboxes. Every count claim now states
    the breakdown by category — "26 numbered acceptance checks + 3
    monthly-verification checks + 5 prerequisites" — never a bare
    "29 checks" that conflates the categories. The checks were not
    renumbered.

## Gates

- `npm test`: **29 files, 528 tests, all passing** (code unchanged
  by this slice — docs only). Note, honestly: the first full-suite
  run in this corrective round showed one single-test failure
  (1 failed / 527 passed) whose test was not captured in the output
  tail; it did not reproduce in the three consecutive runs after it,
  and no test reads any file this round changed, so it cannot be
  caused by this corrective. It matches the known timing-flake class
  under full-suite load (see the Issue #11 and Issue #12 follow-up
  drain-test flakes) — recorded here rather than dismissed.
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean.
- Migration 001, `docs/schema.md`, and `docs/phase-1-plan.md`
  untouched; no schema change, no Phase 2 work, no production
  deployment.

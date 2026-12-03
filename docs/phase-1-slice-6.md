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
2. Work `test/acceptance.md` Parts A–G in order, in the test guild,
   recording each result. Do not skip the pre-drill backup (Part E,
   step E1) — Part D depends on it, and Part E's restore leg
   depends on the backup existing before the drill.
3. If a check fails, record the exact command and the exact observed
   outcome (and, for a deletion/backup failure, the reply or log
   line verbatim) and stop at the abort condition — do not work
   around it. A failed check is a finding for the report, not a
   reason to improvise.
4. When the run is complete, fill in the "Live acceptance results"
   section of `docs/phase-1-report.md` from the checklist, mark the
   report final, and submit it for independent review. Phase 2 does
   not start until that review clears and the Product Owner approves.

## Gates

- `npm test`: **29 files, 528 tests, all passing** (code unchanged
  by this slice — docs only).
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean.
- Migration 001, `docs/schema.md`, and `docs/phase-1-plan.md`
  untouched; no schema change, no Phase 2 work, no production
  deployment.

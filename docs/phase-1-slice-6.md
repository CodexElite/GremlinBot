# Phase 1 — Slice 6: Phase 1 Acceptance

**Status:** Live run complete (Dec 3, 2026, baseline `b936cff`);
formal acceptance pending QA review and Product Owner approval.
Preparation was complete before the run; Issue #12 is formally
closed and Slice 5 passed its source and CI review gate; Slice 6
is released under the existing Phase 1 authorization. Phase 2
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

## Corrective — Issue #14 (P1-R25: live B5 failure, redundant edits)

Rune opened Issue #14 after a confirmed failure of live acceptance
test B5 (Redundant Edit Prevention) on baseline `d24816a`. Phase 1
acceptance is suspended at B5 until this corrective is accepted and
the live retest passes. No schema change, no Phase 2 work.

### Live evidence (Issue #14; comments 7394971819 / 7395057529)

- Baseline `d24816a` (docs-only atop the accepted runtime), Docker
  Linux test guild, Dec 3, 2026. B4 branding restored; the dashboard
  itself works — creation, schedule mutations, tentative/rest/cancel,
  dynamic branding all function, and the original message is intact.
- `/status` last dashboard update advanced 21:05:46.647Z →
  21:23:16.721Z → 22:58:16.739Z during an extended idle period with
  no operator intervention, no schedule/config changes, and no
  refresh. Epoch stable at 5; 0 pending/review/dead jobs; no
  diagnostics; no runtime errors.
- 22:58:16.739 − 21:23:16.721 = exactly 95 minutes + 18 ms = 19
  five-minute intervals — the tick grid. The 21:05:46 value predates
  the idle period (the B4 branding-restore edit); the idle advances
  sit exactly on 5-minute multiples.
- The live Discord dashboard shows a "(edited)" marker and "Last
  updated 35 seconds ago" despite unchanged schedule and branding.
- Docker logs over ~3 h show startup, the initial create-gate
  resolution, one shard reconnect/resume, and no errors — and no
  explicit periodic edit logs (the tick logs nothing on a no-op, and
  an edit inside `ensureDashboard` is not itself a log line).

### Root cause — proven, not hypothesized (D-P1-64)

Discord's GET-message response returns every component with a
Discord-assigned sequential `id`. The component reference
(docs.discord.com/developers/components/reference) states the `id`
"is generated sequentially if left empty", and the discord.js guide
states Discord auto-populates the `id` of components that don't have
one "sequentially starting from `1`". The bot never sends an `id` —
the discord.js builders emit none, as the outbound JSON printed
during this investigation shows (container `{type: 17,
accent_color, components}`, text displays `{type: 10, content}`,
action row `{type: 1, components}`, button `{type: 2, style, label,
url}` — no `id` anywhere).

`payloadHash`/`canonicalize` sorts keys but drops nothing, and `id`
is not in `VOLATILE_PAYLOAD_KEYS`, so `hashFetchedDashboard` on a
real Discord response could never equal `built.hash`. Every
5-minute tick therefore took the mismatch branch in
`reattachToStored`, called `editInPlace`, issued a real PATCH, and
`persistState` advanced `lastRenderedAt` — exactly the live
symptom. Reproduction (standalone script, deleted after use — the
numbers are the evidence): built hash
`5a9384b3…`; fetched hash of the outbound echo (what the fake
gateway returns) `5a9384b3…` (equal); fetched hash with
Discord-assigned ids `c0490d42…` (different); fetched hash with ids
plus the materialised defaults `50825dc2…` (different again). The
real reattach path, with fetches modelled on Discord's response,
created once and then PATCHed on every +5-minute cycle, advancing
`lastRenderedAt` by exactly 5 minutes each time.

The exact differing fields, for the four component types the
dashboard uses (per the Discord component reference):

- `id` on every component (container, text displays, action row,
  buttons) — certain; the reference documents it and the guide
  documents the sequential auto-population.
- `disabled: false` on buttons and `spoiler: false` on the
  container — documented defaults the builder omits. Whether a GET
  response materialises them is not documented, so they are a
  second, independent diff _if_ materialised (the ids+defaults
  hash above differs from the ids-only hash, proving the point).
  The fix handles both cases, so the root cause does not depend on
  which one Discord materialises.

Why the fake gateway missed it: `FakeDashboardGateway` returned
EXACTLY what was sent — the outbound shape. `hashFetchedDashboard`
of the outbound shape equals `built.hash` by construction, so the
compare was only ever exercised against the outbound shape, never
against a Discord response. Every lifecycle test that asserted a
no-op was asserting it against the echo.

The three cases the issue names, distinguished:

- (a) Real payload changes — none in the live evidence (no
  schedule/config changes, no refresh). The compare is the gate,
  and a real change still edits; covered by the regression tests.
- (b) Unnecessary PATCH — this is what happened. The tick calls
  `ensureDashboard`, which fetches the stored message and compares
  the live hash; the mismatch called `editInPlace`, a real PATCH.
  The "(edited)" marker and the 5-minute-multiple advances confirm
  actual PATCHes, not bookkeeping.
- (c) Timestamp-only bookkeeping — the reattach no-op path writes
  no state, and every `lastRenderedAt` advance in the tick path
  follows a successful Discord mutation. Exactly one
  write-without-edit exists: the adopt no-op in `recoverAndCreate`
  (`persistState` with `lastRenderedAt` after adopting a matching
  live message). It fires once per recovery, only when the stored
  message is gone — it cannot produce repeated 5-minute advances
  with an intact stored message, and the live message remained
  intact. It is fixed as a secondary change below, so the
  invariant holds on every path.

### Fix (D-P1-64, D-P1-65)

- **D-P1-64 — normalise fetched components to the outbound
  semantic shape before hashing.** New
  `normalizeFetchedComponent` in `src/modules/dashboard/payload.ts`,
  applied inside `hashFetchedDashboard`: recursively strips `id`
  everywhere, and drops `disabled` / `spoiler` when exactly `false`
  (their documented defaults, equivalent to absent — the builder
  never emits them). A `true` value is KEPT: a disabled button or a
  spoilered container is a real semantic difference from the
  intended payload (the bot never sets either), so it must still
  trigger an edit. Unknown fields are kept, not dropped — only the
  documented response-only fields are stripped, so a future
  semantic difference cannot be normalised away silently. The null
  conditions are unchanged (no components array, no type-17
  container, fewer than 2 children, last child not the marker →
  null, "cannot verify" → edit, never assume a match). The stored
  `last_payload_hash` semantics do not change (still the hash of the
  intended stable payload). Epoch verification before every Discord
  call, the review gate, and the ambiguous-edit rule (P1-23: park
  needs_review, no blind retry) are untouched; the fetched compare
  remains the live-verification gate.
- **D-P1-65 — an adopt no-op does not advance the edit
  timestamp.** `recoverAndCreate`'s matching-adopt path now
  persists channel, message, and hash, but not `lastRenderedAt`
  (upsert COALESCE keeps the stored value, which may be null after
  a crash-create adopt). `lastRenderedAt` is "last successful
  dashboard edit" (P1-R25 wording; `/status` "Last dashboard
  update"), and an adopt that needed no edit is not an edit. The
  field is display-only (`/status`), so nothing else depends on
  the advance.
- Why normalise the fetched side instead of sending explicit ids:
  Discord's assignment order is an implementation detail, and the
  bot would have to track the ids it sent; normalising the
  comparison to the outbound semantic shape is the smaller change
  and keeps the hash a pure function of content. If Discord adds a
  new response-only field later, the compare fails closed (a
  spurious edit, not a missed change) — the safe direction.
- Fake gateway: `discordShapedResponses` flag +
  `toDiscordResponseShape` (sequential ids depth-first,
  `disabled: false` on buttons, `spoiler: false` on containers).
  Reads (fetch, search) are enriched when the flag is on; sends
  and edits still store the outbound shape, like the real API.
  Default off, so existing tests keep their echo semantics;
  reconciliation tests must enable it — the echo is what hid this
  bug.

### Regression tests

New `test/unit/dashboard-reconciliation.test.ts` (11 tests):

- Fetched-hash unit tests on realistic Discord response shapes
  (ids; ids + materialised defaults): unchanged payload hashes
  equal; a genuinely different live message still differs; a
  `disabled: true` button inside the hashed children still
  differs; unverifiable messages still return null; the normaliser
  strips ids and false defaults but keeps true ones.
- Repeated idle cycles: 12 consecutive lifecycle cycles at +5
  minutes (an hour of idle) — zero edits, `lastRenderedAt`
  unchanged after the first settled state; the same 12 cycles
  through the real `dispatcher.tick()`.
- Legitimate changes still publish: a branding change and a
  schedule change after idle ticks each edit exactly once and
  advance the timestamp; the following idle tick is a no-op again.
- A genuinely different live message still edits (the compare is
  not "always match"); an adopt of a matching Discord-shaped
  message records identity and hash without advancing
  `lastRenderedAt`.
- Negative control: with the fix stashed, 8 of the 11 new tests
  fail — the tests catch the bug, not the fix.

### Gates after the corrective

- `npm test`: **30 files, 539 tests, all passing** (was 29 files /
  528 tests; +11) — two consecutive green full-suite runs.
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean.
- Migration 001, `docs/schema.md`, and `docs/phase-1-plan.md`
  untouched; no schema change, no Phase 2 work, no production
  deployment.

### Files changed (Issue #14 corrective)

- `src/modules/dashboard/payload.ts` — `normalizeFetchedComponent`
  - use in `hashFetchedDashboard` (D-P1-64).
- `src/modules/dashboard/lifecycle.ts` — adopt no-op no longer
  advances `lastRenderedAt` (D-P1-65).
- `test/fakes/dashboard-gateway.ts` — `discordShapedResponses`
  flag + `toDiscordResponseShape`.
- `test/unit/dashboard-reconciliation.test.ts` (new) — 11 tests.
- `test/acceptance.md` — B5 strengthened (below).
- `docs/phase-1-report.md` — gate table (B5 FAILED until the live
  retest passes), outstanding issues, §7.
- `docs/phase-1-slice-6.md` — this section.

### Live retest instructions (for the operator)

The running container is on baseline `d24816a` — the fix is NOT in
it. B5 stays FAILED until this retest passes on the corrected
baseline; Issue #14 stays open for Rune's review.

1. **Redeploy the corrected baseline on the PO's PC.** Pull the
   corrective commit, then `docker compose down` (without `-v`,
   never `down -v`) and `docker compose up --build -d`. Confirm a
   clean start in the logs and that `/status` answers and the
   dashboard reattaches to the same message (no duplicate).
2. **Re-run B5 as strengthened** (`test/acceptance.md`): record
   `/status` last-dashboard-update and the message's edited state;
   wait past at least three 5-minute ticks (15 minutes) with no
   changes; check `/status` last-dashboard-update has NOT advanced
   and Discord shows no new "(edited)" marker. Then make ONE
   legitimate change (e.g. `/schedule add`) and confirm it
   publishes exactly once (one edit, timestamp advances once).
   Wait one more tick and confirm no further edit.
3. **Record the result** in the checklist (B5 pass/fail, times,
   baseline commit) and in `docs/phase-1-report.md` §7. A single
   spurious edit during the idle wait is a B5 failure — do not
   mark it passed.

### Follow-up — Issue #14 (Rune review of 148656a, comment 7395533732)

Rune independently reviewed corrective commit `148656a` and
verified CI run #41 (47226050610) green. The primary correction
(D-P1-64/D-P1-65) is satisfactory. One remaining semantic-hash
concern stayed open, in two parts. No runtime behaviour besides
the fetched-hash comparison changes in this round; the live retest
instructions above are unchanged, and redeployment remains held
pending this review.

#### 1. Outer container `spoiler: true` was ignored by the hash

**Concern.** `hashFetchedDashboard` projects the fetched container
to `{ accent_color, components: stable }` — the container's own
`spoiler` field never enters the hash. A fetched message whose
outer container is spoilered (`spoiler: true`) would still hash
equal to the built payload, even though the normalisation contract
says a `true` value is a real semantic difference. The existing
regression tested a NESTED spoiler normalisation
(`normalizeFetchedComponent` on a nested type-17 node), not the
actual outer container hash.

**Verification first.** The builder never sets `spoiler` on the
container: `buildDashboardPayload` builds it with `new
ContainerBuilder().setAccentColor(accentColor)` and nothing else,
and a search of `src/` finds `spoiler` only in the normaliser
itself. The built hash is therefore `payloadHash({ accent_color,
components: stable })` with no spoiler key. So the correct shape
is asymmetric: include `spoiler` in the FETCHED projection only
when it is `true`; `false`/absent stay equivalent to the built
payload. Changing the built hash instead would have changed
`last_payload_hash` semantics and the create nonce (which derives
from `built.hash`) for no benefit.

**Fix.** `hashFetchedDashboard` now builds the projection as
`{ accent_color, components: stable }` and adds `spoiler: true`
only when `container['spoiler'] === true`. Fetched `spoiler:
true` now hashes different from the intended payload; `false`
and absent hash equal.

#### 2. Normalisation scoped to actual component fields

**Concern.** The D-P1-64 `normalizeFetchedComponent` recursively
stripped `id` from EVERY nested object and dropped
`disabled: false` / `spoiler: false` wherever they appeared. A
nested `id` or default field could be semantic somewhere it is
not a Discord-assigned component id or a component default — the
concrete case is an emoji object, whose `id` names a custom emoji.

**Fix.** Drops are now gated on the node being normalised: `id`
is stripped only on nodes that ARE components (a numeric `type`,
the component discriminator); `disabled: false` is dropped only
on buttons (type 2); `spoiler: false` only on containers (type
17). A non-component record keeps every field, so a semantic
difference there fails closed as a spurious edit instead of being
normalised away. Recursion into nested component trees
(`components` arrays, accessories) stays; the gating is on the
node itself. The fake's `toDiscordResponseShape` was verified
(not assumed) to be consistent with the scoped rule: it assigns
`id` only when the node has a numeric `type`, `disabled: false`
only on type 2, and `spoiler: false` only on type 17.

#### Regression tests (5 new; 16 in the file)

In `test/unit/dashboard-reconciliation.test.ts`, all exercised
through `hashFetchedDashboard` on realistic Discord-shaped
fetched messages (not just the normaliser in isolation):

- Outer container `spoiler: true` differs from the intended
  payload.
- Outer container `spoiler: false` hashes equal (with the
  materialised-`false` precondition asserted).
- Outer container with no `spoiler` field hashes equal.
- A button emoji object's `id` is kept (semantic), while the
  button's own `id` and `disabled: false` are still dropped.
- A non-component record keeps `id`, `disabled: false`, and
  `spoiler: false` untouched.

Negative control (verified by running the file with
`src/modules/dashboard/payload.ts` stashed): exactly the three
tests that assert the NEW behaviour fail without the fix
(outer-spoiler-true differs; emoji `id` kept; non-component
fields kept), while the two equivalence tests (spoiler `false` /
absent) pass either way — they guard the other direction.

#### Gates after the follow-up

- `npm test`: **30 files, 544 tests, all passing** (was 30 files /
  539 tests; +5).
- `npx tsc --noEmit`, `npx eslint src test`, `npx prettier
--check .`, `npm run build`: all clean.
- Migration 001, `docs/schema.md`, and `docs/phase-1-plan.md`
  untouched; no schema change, no Phase 2 work, no production
  deployment. B5 stays FAILED and Issue #14 stays open until the
  live retest passes. (Superseded Dec 3, 2026 — see Finalization:
  the retest passed on `b936cff`. Issue #14 stays open until Rune
  closes it.)

#### Files changed (Issue #14 follow-up)

- `src/modules/dashboard/payload.ts` — outer `spoiler: true`
  in the fetched-hash projection; normaliser drops scoped to
  component nodes.
- `test/unit/dashboard-reconciliation.test.ts` — 5 new tests.
- `docs/phase-1-report.md` — CI #41 recorded for `148656a`;
  completed owner prerequisite (owner pulled `148656a` clean;
  rebuild held); test count 544.
- `docs/phase-1-slice-6.md` — this section.

## Issue #15 — acceptance checklist reconciliation (D2/D4/E5)

Live acceptance on `b936cff` ran D1–D3 and D5 (Issue #15, created
2026-12-04T00:54:00Z). The checklist expected three things the
approved implementation does not do; all three are checklist errors,
not runtime defects. No runtime code changed in this round — the
checklist and the report were corrected, and the original
observations are preserved here and in `test/acceptance.md`.

### Preserved live observations (operator-reported, not independently verified)

- D1 seeded the synthetic identifier `999988887777666555` in the
  private note of a schedule entry titled "Acceptance Drill
  Broadcast"; E1's pre-purge backup independently returned 1 match
  for the identifier.
- D2 preview reported 1 affected row and a 15-minute confirmation
  code; no tombstone hash in the preview.
- D3 completed: `instancesScrubbed: 1`, zero matches, the tombstone
  hash on the completion reply.
- `/status`: tombstone key/file OK, zero unfinished purges, zero
  pending/review/dead jobs, no diagnostics; dashboard timestamp
  unchanged; shared broadcast preserved.
- D5 passed on operator evidence: all zero across all 13 checklist
  fields on a fresh WAL-safe post-purge snapshot.
- D4 FAILED as written: the broadcast remains visible on the
  dashboard.

### D2 — the tombstone hash is the completion receipt, not a preview field

Determination: D2 as written was wrong. The approved preview shape
is counts + confirmation code (slice-5 record, D-P1-38: "preview
first (per-table counts + confirmation code = first 8 hex of the
tombstone hash)"; plan P1-11: the reply states counts and the backup
age-out date). In `src/modules/admin/purge-commands.ts` the normal
preview branch (`handleOwnerPurgeUser`, total > 0) returns counts,
the code, the predicted age-out, and the limits note — no
`Tombstone:` line; the two edge branches (already-completed,
total 0) do carry it, which is where D2's expectation came from.
The completion reply (`describeResult`) starts with
`Tombstone: <64-hex hash>`. The automated test
(`test/integration/admin-commands.test.ts`, "previews, then deletes
on confirmation with the matching code") asserts the preview
matches `/Deletion preview/` and `/Confirmation code: [0-9a-f]{8}/`
and asserts `/Tombstone: [0-9a-f]{64}/` on completion only. The
live preview (1 affected row, 15-minute code, no hash) is exactly
the approved behaviour. Correction: D2 now expects counts +
predicted age-out + single-use 15-minute code, notes the code is
the first 8 hex of the hash, and states the full hash appears on
completion; D3 now names the `Tombstone:` line explicitly.

### D4 — the shared drill entry stays; the note is scrubbed, not the row

Determination: D4 as written was wrong. The identifier lived only
in a private instance note. Notes are never rendered
(`src/modules/dashboard/payload.ts`, `instanceLine`: time, title,
category, tentative only — "Notes are not rendered"). The purge
Step 4 (`purge-service.ts`) anonymizes `created_by` and scrubs
notes and titles by replacing the identifier with the
`deleted-user` marker; `instancesScrubbed = notesScrubbed +
titlesScrubbed`, so the live `instancesScrubbed: 1` is exactly the
note scrub — the row keeps its shape. The approved policy
(D-P1-03, plan §5, owner-approved Dec 2, 2026) is that shared
operational records keep their shape while the identifier does
not; `docs/privacy.md` states the same for schedule entries. The
dashboard line `19:00 — Acceptance Drill Broadcast` is therefore
byte-identical before and after the purge, the re-render finds no
difference and issues no edit (criterion 11), and the timestamp
does not advance — all as observed. Correction: D4 now expects the
entry to REMAIN with its shared title unchanged and no other entry
changed, with the identifier's removal proven by D5's all-zero
cross-check, not by the dashboard. D4 still asserts something
observable (entry present, title unchanged, nothing else changed,
timestamp unadvanced); it is not weakened into a vacuous check.

### E5 — fresh post-restore snapshot, not the E1 file or the shared title

Determination: E5 as written was wrong in two ways. First, its
dashboard expectation ("the dashboard does not show the drill
entry") repeats D4's error — the shared title remains visible, so
E5 now says so and passes on zero identifiers in the fresh
snapshot. Second, its query-source list ("or the E1 backup file")
cannot evidence the restore gate: the E1 backup predates the purge
and still contains the seed (E1 verified count ≥ 1), so querying
it returns 1 on a correct restore. Correction: E5 requires a
FRESH WAL-safe copy of the RESTORED database (same D5 query, all
zeros) and the E1 option is removed. The same defect applied to
D5's method list ("or use the E1 backup file"), which would return
1 for the instances-note field on a correct purge; D5 is corrected
the same way and flagged here as an additional same-class
correction beyond the named D2/D4/E5 scope, for Rune to strike if
he disagrees. Check count unchanged (no renumbering).

### Status

Live acceptance is suspended before E3 — no restore until Rune
reviews this reconciliation. Issue #15 stays open. B5 stays FAILED
and Issue #14 stays open until the live retest passes; `b936cff`'s
CI evidence is still pending (run #42 hung in the Tests step;
owner re-run outstanding). (Superseded Dec 3, 2026 — see
Finalization: E3–E5 ran and passed; run #42 was green all along —
the "hung" sighting was a stale browser log view, corrected in
`docs/phase-1-report.md` and recorded at `7dbdfd7`, CI run #44
green. Issue #15 is closed.)

#### Files changed (Issue #15 reconciliation)

- `test/acceptance.md` — D2/D3/D4/D5/E5 corrections + Part D/E
  reconciliation notes preserving the original observations.
- `docs/phase-1-report.md` — gate item 2 (live: partial), §3 CI
  #42 hung status, §5 Issue #15 bullet, §7 D–E partial results,
  §8 Issue #15 open.
- `docs/phase-1-slice-6.md` — this section.

## Finalization — live run complete (Dec 3, 2026)

The live acceptance run concluded successfully on the corrected
baseline `b936cff` (operator: Product Owner, Dec 3, 2026):
**26 of 26 gate checks passed**; Part F recorded separately (F1
passed, F2 procedure passed with actual expiry pending, F3 partial). Full per-check results are in
`test/acceptance.md`; the per-part record is in
`docs/phase-1-report.md` §7.

### What the run proved

- **B5 live retest passed.** The strengthened B5 (15 idle minutes,
  three 5-minute ticks, no spurious edit) passed on `b936cff`.
  The original failure is preserved above and in the report: B5
  FAILED on `d24816a` (Issue #14, P1-R25), corrected by `148656a`
  (D-P1-64/D-P1-65, CI #41 green) and `b936cff` (CI #42 green).
  A corrected failure, not a first-attempt pass. Issue #14 stays
  open until Rune closes it.
- **E3–E5 passed.** The pre-purge backup was restored
  successfully, the deletion tombstone was automatically
  re-applied, the restore marker was cleared, and the D5 query
  returned zero identifier matches across all 13 inspected
  database fields. The shared broadcast remained visible. The
  earlier "suspended before E3" lines in this record and in
  `test/acceptance.md` are superseded history, kept for the
  record.
- **G2 passed.** Ownership epoch 10, zero dashboard job failures,
  healthy deletion records, all three backups preserved.
- **D1–D5 and E1 as reconciled (Issue #15).** D5 passed on
  operator evidence (all zero, 13 fields, fresh WAL-safe
  snapshot); D4 failed as written and is reconciled (checklist
  error, not a runtime defect); D2 corrected (hash is the
  completion receipt). The reconciliation commit `560a21a` is
  green on CI run #43. Issue #15 stays open until Rune closes it.

### What is still pending

- **Backup expiration pending (F2 inventory procedure passed).** The recorded pre-purge
  files' actual expiry has not been verified. Local recovery
  copies and the updated manifest have been verified, but
  independent protected storage has not been independently
  verified by QA.
- **Independent protected storage (F3 partial).** Local copies
  and manifest verified; independent protected storage not
  independently verified by QA. Until it is, ledger recovery
  (D-P1-63) is documented but not independently proven.
- **Formal Phase 1 acceptance and baseline tagging** are pending
  independent QA review and Product Owner approval. Issues #14 and
  #15 are closed.
- **Owner steps still outstanding:** confirm the real
  `DELETION_TOMBSTONE_KEY` and its secure copy (live `/status`
  reported key/file OK during the run — operator evidence, not an
  assertion that this is the production key); create the
  `gremlinbot-privacy` Pages site and set
  `privacy_statement_url`; run the monthly backup verification
  routine; confirm schedule times and weekly-focus text (Spec
  §12).

### Finalization deliverables (this round, documentation only)

- `test/acceptance.md` — completed checklist (26/26 gate checks;
  Part F recorded separately).
- `docs/phase-1-report.md` — final for independent review
  (DRAFT status removed; gate items 1, 2, 4, 7, 8 updated; §5
  outstanding issues; §7 live results per part; §8 reviewer
  findings).
- `docs/developer-handoff.md` (new) — architecture, repository
  structure, security invariants, testing, deployment, and
  recovery procedures for the incoming Codex developer.
- `AGENTS.md` at the repository root (new) — engineering
  standards and development constraints for the incoming
  developer.
- This record — this section.

No runtime code, schema, or dependency changed in this round.
CI evidence for the finalization chain: run #41 (47226050610)
`148656a`, run #42 (47228924194) `b936cff`, run #43 (47241248272)
`560a21a`, run #44 (47242735953) `7dbdfd7` — all green, 30 files /
544 tests, 0 failed. Runs #43/#44 were delayed/slowed by the
GitHub Actions incident that began Dec 3, 8:00 PM EST; run #42
was once misreported as hung from a stale browser log view — it
was green all along (1m 20s), and that correction is preserved in
`docs/phase-1-report.md` §3.

## Issue #17 — final documentation reconciliation

CI #45 passed on `4e4e227` (47247048077). The owner published and
configured https://codexelite.github.io/gremlinbot-privacy/ and verified
`/privacy`. F2 inventory procedure passed: all three recorded backups
remain, predicted expiry Dec 9 19:41/19:46 UTC and Dec 11 00:48 UTC;
actual expiry pending. F3 local ledger/sentinel refreshed after restore
under lock, hashes matched, manifest regenerated; independent protected
storage remains unverified. Issues #14 and #15 are closed; earlier open
states above are historical. Issue #16 deferred. Issue #17 changes only
documentation; formal acceptance and tagging require owner approval after
QA. No Phase 2 or production deployment authorization.

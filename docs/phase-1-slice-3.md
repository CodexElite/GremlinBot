# Phase 1 — Slice 3 Report: Dashboard Lifecycle + Dashboard-Edit Dispatch

Slice 3 of the accepted Phase 1 plan (`docs/phase-1-plan.md`): the
persistent dashboard message's lifecycle (post / edit in place /
recreate / reattach / channel change / rebuild) and the
dashboard-edit-only outbox dispatcher. Exit traceability: P1-01,
P1-04, P1-07, P1-08, P1-09, P1-17, P1-18, P1-19, P1-20, P1-21, P1-22,
P1-23, P1-31, P1-32. No schema change (migration 001 untouched); no
Phase 2 work; no production deployment.

## What was built

- `src/discord/gateway.ts` — `DashboardGateway`, the narrow Discord
  port for dashboard operations, plus `DiscordDashboardGateway`, its
  raw-REST implementation (`client.rest`: POST / PATCH / DELETE /
  GET message, paged channel-history GET). Sends go through raw REST,
  not `channel.send()` — the payload builder emits raw REST JSON
  (`allowed_mentions: { parse: [] }`), and passing that through the
  discord.js client would silently drop the mentions policy (Slice 2
  handoff, implemented here). `fetchMessage` returns null on Unknown
  Message (10008) — authoritative absence; every other failure
  throws. `searchChannel` pages newest-first, at most 10 pages × 100
  messages; hitting the cap with a full last page reports
  `complete: false`. `isUnknownMessage` / `describeDiscordError`
  (code + status only, never a body or URL) classify errors.
- `src/modules/dashboard/identity.ts` — the pure P1-31 identity rule
  over raw API message JSON: bot author + channel + Components V2
  container + the fixed marker as the container's LAST child. The
  mutable branding title is NOT part of the identity. `sortCandidatesNewestFirst`
  orders recovery candidates by timestamp.
- `src/modules/dashboard/lifecycle.ts` — `DashboardLifecycle`:
  `ensureDashboard()` (one render cycle), `reattach()` (startup,
  P1-18), `changeChannel()` (P1-22), `rebuild()` (P1-32). The render
  input is assembled from current DB state (settings + schedule +
  injected clock; live state null in Phase 1, VOD null until Phase 2).
  Every outbound call is preceded immediately by an epoch
  verification (P1-19); ownership loss throws `LockLostError`.
- `src/modules/dashboard/dispatcher.ts` — `DashboardDispatcher`:
  claim/dispatch/conditional-complete, 2 s poll + wake on enqueue,
  5-minute tick, per-guild serialization, stale-dispatching reset on
  `start()`, stuck-job counts for /status.
- `src/db/repositories/outbox-repository.ts` — new methods:
  `claimDashboardEdit` (conditional on the job still pending AND the
  claiming epoch still being the current epoch in `instance_lock`),
  `completeDashboardEdit` (conditional on claiming epoch = current
  epoch AND claimer = current owner — the P1-19 completion proof),
  `parkNeedsReview`, `requeueDispatching`, `countByKindAndState`,
  `getById`.
- `src/db/repositories/dashboard-state-repository.ts` —
  `clearMessage()` (rebuild: the stored ID/hash must not outlive a
  confirmed-deleted message).
- `src/discord/client.ts` — /status now reports the real last
  dashboard update (`last_rendered_at` from `dashboard_state`) and a
  `Dashboard jobs: X pending · Y need review · Z dead` line (P1-17).
  The header drops the stale "(Phase 0 skeleton)" tag.
- `src/index.ts` — wiring: the client is created before the dashboard
  objects (the gateway sends through its REST API); lifecycle →
  dispatcher → schedule-service wake callback (the late-bound link in
  that cycle, attached via `setDashboardEditListener`); scheduler
  jobs `dashboard-dispatch` (2 s) and `dashboard-tick` (5 min);
  `dispatcher.start()` resets stale dispatching jobs before the poll
  loop starts; startup `reattach()` after login (non-fatal — the poll
  loop retries).
- `src/modules/schedule/schedule-service.ts` — optional
  `notifyDashboardEdit` dep, called after every dashboard-edit
  enqueue (still inside the mutation transaction; the dispatcher's
  poll yields a microtask first, so it cannot read the outbox until
  that transaction commits).

## Specified behaviours (for reviewer confirmation)

- **Hash gates edits only (P1-04, P1-22).** A hash-equal cycle
  completes as delivered with no Discord edit. The hash never
  suppresses missing-message recovery, channel changes, or rebuilds.
  (The per-cycle fetch is a read, not an edit — it is how the stored
  message's existence is verified.)
- **Recovery is bounded and dashboard-specific (P1-21, D-P1-10).**
  Before any create, the configured channel is searched for a
  bot-authored dashboard message: zero → create; exactly one → adopt
  - one reconciling edit; more than one → adopt the newest + park
    needs_review, never auto-delete on a guess. A failed or incomplete
    search parks needs_review and creates nothing. One channel, one
    message shape — not Phase 2 reconciliation.
- **Replacement needs confirmed deletion or authoritative absence
  (P1-22).** A failed/ambiguous deletion, or an inconclusive absence
  check, parks needs_review WITHOUT creating and retains the old
  identity; a channel change whose deletion fails also leaves the
  channel setting unchanged. Authoritative absence = fetch by ID
  returns 10008, or a completed search finds no candidate.
- **Wrong-channel is never missing (P1-32).** A stored message found
  in another channel keeps being edited in its actual channel, the
  stored identity is retained (`dashboard_state` unchanged), and the
  job parks needs_review. Only the channel-change procedure moves a
  dashboard.
- **No exactly-once (P1-23, D-P1-11).** An ambiguous edit outcome
  parks needs_review and is never blindly retried. The guarantee is
  at-most-one-visible-change plus no duplicate message.
- **Epoch fencing on every operation (P1-19).** Verify before every
  Discord call and before completing; the conditional completion
  reads the CURRENT epoch/owner from `instance_lock` in the UPDATE
  itself, so a zero-row completion is the loss signal and follows
  the terminal loss path (stop publishing, log, shut down).
- **Change-during-dispatch (P1-08).** R2-007 coalescing allows at
  most one pending job; the poll loop drains a follow-up enqueued
  during dispatch in the same cycle. The dispatcher regenerates the
  payload from current DB state at dispatch and never sends the
  stored payload.
- **Channel-change order.** The setting is updated BEFORE the create,
  not after: if the create then fails, the next cycle finds the
  stored message missing and recovers into the new channel (the
  setting already points there) instead of stranding a second
  dashboard in the new channel with state pointing at the old one.
  The setting update and the state write are deliberately not one
  transaction, because the Discord create sits between them.
- **Search bound.** The recovery search caps at 10 pages × 100
  messages (1000). A dedicated dashboard channel is far below this;
  hitting the cap is reported incomplete and parks needs_review
  rather than creating on a guess. The bound is a design choice, not
  a plan requirement — Rune may set a different one.
- **Authorization boundary.** `changeChannel` and `rebuild` validate
  the actor at runtime (moderator or owner, mirroring the schedule
  service; denials audited as `dashboard.denied`). `changeChannel`
  also writes the setting through `SettingsService.set`, which
  enforces the tier a second time. The dispatcher and tick are
  system paths with no actor.
- **Tick behaviour.** The 5-minute tick regenerates from DB state
  with no job (window rollover + the P1-20 fallback for a lost
  enqueue). A tick that hits needs_review audits it
  (`dashboard.tick.needs_review`) and logs; it creates no job, so a
  tick failure is not itself a stuck job in /status — the job path
  covers stuck jobs. A tick never runs concurrently with a dispatch
  (shared cycle guard).

## Tests

- `test/unit/dashboard-identity.test.ts` (9 tests): identity rule —
  correct message, wrong author, wrong channel, no container, no
  marker, marker not last (a footer text reading `Dashboard` is not
  enough), changed title still identified, marker last with a
  same-text footer, newest-first sort.
- `test/unit/outbox-repository.test.ts` (9 tests): claim/complete
  happy path, second claim fails, claim fails after takeover,
  completion fails after takeover and for a wrong claimer,
  completion of an unclaimed job fails, park + park no-op on a
  delivered job, requeue clears the claim, kind/state counts.
- `test/unit/dashboard-lifecycle.test.ts` (22 tests): first post +
  persisted state, hash-equal no-op, schedule change edits in place,
  reattach reuses the stored message, not-configured, deleted stored
  message recreated, edit-404 recreated (message vanishing between
  fetch and edit), crash-after-create adoption + reconciling edit,
  two candidates → newest adopted + needs_review with nothing
  deleted, incomplete/failed search → needs_review with no create,
  wrong-channel edit-in-actual-channel + retained identity,
  ambiguous edit parks and the next cycle succeeds, epoch loss
  throws before any Discord call, channel change happy path /
  deletion failure fails closed / already-deleted proceeds / same
  channel no-op / member denied, rebuild deletes stored + stale
  candidates and posts fresh (a human message survives) / deletion
  failure parks with no create / member denied.
- `test/integration/dashboard-dispatcher.test.ts` (10 tests): poll
  dispatches end to end, hash-equal job completes with no edit,
  change during dispatch drains exactly one follow-up in the same
  cycle, `wake()` dispatches immediately, ambiguous edit parks as
  needs_review, concurrent polls serialize (one edit, max one
  concurrent edit), takeover between dispatch and completion cannot
  mark the job delivered (job stays `dispatching`, loss callback
  fires, dispatcher stops), stale dispatching jobs requeue on start,
  tick regenerates with no job (lost-enqueue fallback), tick with no
  channel configured does not throw.
- `test/unit/discord-client.test.ts` (+2 tests): /status renders the
  real last dashboard update and the stuck-job counts line.
- `test/fakes/dashboard-gateway.ts` — in-memory fake gateway with
  per-operation one-shot failures, search-incomplete mode, and a
  `dashboardMessageShape` seeder. A fetch of an unknown ID returns
  null (10008); a delete/edit of an unknown ID throws a real
  `DiscordAPIError` with code 10008 (constructed with the full
  six-argument constructor this discord.js version requires).

## Gates

- `npm test`: **20 files, 261 tests, all passing** (was 16 files /
  209 tests; +52 new: 9 identity, 9 outbox, 22 lifecycle, 10
  dispatcher, 2 status).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.
- No Discord API call in unit/integration tests (fake gateway
  only). The real gateway (`DiscordDashboardGateway`) is covered by
  mocked-REST unit tests (`test/unit/discord-gateway.test.ts`,
  added in the Issue #9 corrective) — no live Discord call. The
  first live Discord exercise is still the Slice 6 test-guild run.

## Corrective review — Issue #9 (P1-R10–P1-R14)

Rune's Slice 3 source review (commit `73692d1`, CI run #23 green)
found five blocking findings. The corrective commit addresses all
five; no schema change, no Slice 4 work.

The 1,000-message recovery search cap (10 pages × 100) is accepted
by the Product Owner (Dec 2, 2026), provided incomplete searches
remain fail-closed — they do: a capped search parks needs_review
and creates nothing.

### P1-R10 — one shared serialized lifecycle execution boundary

- New `src/modules/dashboard/executor.ts`: `LifecycleExecutor`, a
  promise-mutex with a waiter queue. `run()` serializes (guaranteed
  serialization, not FIFO fairness — documented); `beginStop()` is
  synchronous so it is safe to call from inside a running operation;
  `drain()` waits for the in-flight operation; `stop()` is
  beginStop + drain.
- The dispatcher owns the executor. Startup reattach, poll, tick,
  and admin operations (channel change, rebuild) all run through
  `executor.run` — the lifecycle itself stays executor-unaware.
- Readiness gate: the dispatcher is not ready until `markReady()`
  runs after Discord login. Poll/tick are no-ops before that; admin
  operations return needs-review `'not-ready'`. `dispatcher.start()`
  (stale-job reconciliation) also moved to after login. Scheduler
  registration order in `index.ts` is unchanged — the timers are
  harmless because the dispatcher gates; the reason is documented
  in the code.
- `stop()` drains the in-flight operation before the publisher lock
  is released. The ownership-loss path uses only the synchronous
  `requestStop()` (awaiting the drain from inside a running
  operation would deadlock); the shutdown path's `stop()` drains
  afterwards.

### P1-R11 — stale-job coalescing and bounded poll loop

- `requeueDispatching` is removed. New `reconcileStaleDispatching`
  runs one transaction: if a pending dashboard-edit job exists, all
  dispatching jobs become `'superseded'` (rows preserved); otherwise
  the newest dispatching job returns to pending (claim cleared) and
  older ones are superseded. This cannot violate the unique pending
  index.
- The poll loop bounds no-progress claims: the same job failing to
  claim 3 times in a row (`MAX_NO_PROGRESS_CLAIMS`) ends the cycle
  with a warning. A claim failure first verifies ownership — a loss
  takes the terminal path; a superseded job just re-reads the queue.
- `wake()` now catches its own promise rejection and logs it
  (poll itself never throws; this is defence in depth).

### P1-R12 — recovery, channel change, and the review gate

- Channel change with no stored ID searches the OLD configured
  channel before moving the setting (`clearOldChannel`): zero
  candidates → proceed; one → delete it, then proceed; more than
  one, or an incomplete/failed search → needs_review, setting
  unchanged, no create.
- Rebuild no longer deletes a stored ID blind: it fetches and
  identity-validates the stored message first (null → skip; fetch
  error → `'fetch-failed'`).
- Every fetched message is identity-validated before edit/delete
  (bot author + V2 container + marker last).
- Destination check before any destructive move: `checkChannelAccess`
  requires ViewChannel + ReadMessageHistory + SendMessages, else
  `'destination-unavailable'` with the old dashboard untouched.
- Durable review gate, outbox-backed (no schema change): parked
  jobs carry their reason in the payload JSON. While a blocking
  parked job exists (any reason except `'not-configured'` and
  `'invalid-channel-id'`; unknown reasons block, fail-closed),
  automatic cycles never CREATE. Only an explicit admin operation
  (rebuild / channel change, `adminRetry: true`) bypasses it, and a
  delivered admin operation supersedes the stale parks.

### P1-R13 — ambiguity handling

- Fetched-hash compare: reattach and adopt compare the LIVE
  message's payload hash (`hashFetchedDashboard`) against the
  intended hash — not the stored hash. An applied-but-timed-out
  edit is recognised as a no-op on the next cycle; a genuinely
  failed edit retries. The stored hash is still written as the
  durable record.
- Create nonce: `createDashboardNonce(channelId, hash)` — a
  deterministic per-(channel, payload) value, 25 characters
  (Discord's limit), sent with `enforce_nonce: true`, so a retried
  send returns the original message instead of posting twice.
  Dedup is per-author, hence the channel in the nonce. The nonce
  covers only a few minutes; the recovery search is the backstop.
- Unsafe retries disabled: `createDiscordClient` sets
  `rest: { retries: 0 }` — dashboard operations are single-attempt
  by design; transient failures surface as needs-review and
  reconcile via search/tick. Login fails fast; Docker's restart
  policy covers it. The status-command registration REST keeps its
  defaults (idempotent one-time PUT).
- Epoch per page: `searchChannel` checks `isAlive` before EVERY
  page; a false check throws `LockLostError`. Lifecycle catch
  blocks rethrow lock loss first, so it is never swallowed into
  needs-review.
- Read-history precondition: `assertSearchable` requires
  ReadMessageHistory before any recovery search — a channel that
  returns empty history without it proves nothing
  (`'cannot-read-history'`, zero search calls).

### P1-R14 — fenced writes, diagnostics, safe errors

- State writes are epoch-fenced: `persistState` verifies the epoch
  before upserting; `clearStoredMessage` verifies before clearing;
  channel-change `settings.set` runs with no await between the
  verify and the set. `parkNeedsReview` now requires the claiming
  epoch and claimer and only lands while they are still current.
- Terminal loss checks after the last call: `complete()` verifies
  the epoch for every outcome at the public boundaries
  (`ensureDashboard`, `rebuild`); the dispatcher checks `lock.isLost`
  after `ensureDashboard` in `dispatchJob` and `tick`, and after
  every admin facade call.
- Diagnostics surfaced: `EnsureResult` / `ChangeChannelResult`
  carry optional `diagnostics` (present only when non-empty — this
  keeps the existing exact-shape test assertions passing). The
  dispatcher keeps the latest set (`dispatcher.diagnostics`),
  audits + logs when they CHANGE (not every cycle, to avoid tick
  spam), and `/status` renders them (`BotStatus.dashboardDiagnostics`,
  `Dashboard diagnostics: twitchUrl=invalid-url` or `none`).
  Persisting diagnostics in `dashboard_state` was rejected — it
  would need a schema change.
- Self-healing is audited: `dashboard.self_healed` (actor
  `'system'`) on stored-message-gone and on adopt, with the
  message ID and candidate count.
- `describeDiscordError` never returns a raw `error.message`:
  Discord errors → `Discord API error <code> (HTTP <status>)`;
  Node-style codes → `network error (<CODE>)`; anything else →
  `unknown error`.

### Tests added for Issue #9

- `test/unit/lifecycle-executor.test.ts` (new, 7 tests):
  serialization, queued waits, run-after-stop, stop-drains,
  stop-rejects-queued, beginStop-from-inside-a-run, stop-idle.
- `test/unit/outbox-repository.test.ts` (rewritten park/reconcile
  section): epoch-fenced park with reason, park after takeover,
  stale+pending coalescing, newest-requeue, idempotent reconcile,
  resolve-needs-review.
- `test/unit/dashboard-lifecycle.test.ts` (+11 tests):
  applied-but-timeout → no-op; delayed acceptance → re-edit;
  identity-mismatch (0 edits, 0 deletes); channel change with no
  stored ID (old-channel search + delete; search-incomplete and
  multiple-candidates fail closed); destination without canSend;
  cannot-read-history (0 searches); review gate blocks automatic
  creation until an admin rebuild resolves it; diagnostics on the
  result; self-healing audit row.
- `test/integration/dashboard-dispatcher.test.ts` (+8 tests):
  stale+pending restart; failed claim ends the poll cycle
  (resolves, terminal loss path, dispatcher stopped); overlapping
  poll + channel change serialized (max concurrent gateway calls
  1); stop() drains the in-flight edit; wake after stop is a
  no-op; diagnostics surface on the dispatcher; review gate parks
  the new job via the dispatcher; not-ready poll/admin fail closed.
- `test/unit/discord-gateway.test.ts` (new, 16 tests): the real
  `DiscordDashboardGateway` against a mocked discord.js client —
  send body shape (allowed_mentions, nonce, enforce_nonce),
  fetch 10008 → null vs other errors throw, delete 10008 throws,
  pagination with `before`, the 10-page / 1000-message cap,
  isAlive mid-pagination → LockLostError after 2 pages,
  checkChannelAccess (full, no-send, 10003/50001, non-text,
  no permissionsFor), botUserId when logged out,
  describeDiscordError (code+status, no raw message, safe code).
- `test/unit/discord-client.test.ts` (+2 tests): REST retries is 0;
  diagnostics line renders only when present, never a raw URL.
- `test/unit/dashboard-payload.test.ts` (+5 tests):
  hashFetchedDashboard round-trip, marker-not-last → null, no
  container → null, accent change → different hash, nonce
  (≤25 chars, deterministic, channel- and hash-scoped).
- One existing test changed: the epoch-fencing test now expects
  `'dispatch-lock-lost'` instead of `'complete-epoch-mismatch'`
  — P1-R14's final epoch check in `complete()` fires before the
  conditional completion. The outcome is unchanged (terminal path,
  job stays dispatching, edit went through); the zero-row
  completion signal remains as the backstop and is unit-tested in
  `outbox-repository.test.ts`.
- One fix found while writing the tests: `rebuild`'s
  destination-unavailable early return was built before `built`
  existed and bypassed `complete()` — the payload is now built
  before the destination check and the return is wrapped, so a
  loss there throws terminally like every other early return.

## Gates after the corrective commit

- `npm test`: **22 files, 313 tests, all passing** (was 20 files /
  261 tests; +52 new).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.
- The real gateway is now covered by mocked-REST unit tests
  (`test/unit/discord-gateway.test.ts`); the first live Discord
  exercise is still the Slice 6 test-guild run.

## Corrective follow-up — Issue #9, executor mutual exclusion + durable recovery intent

Rune's follow-up review of the corrective commit `5a075ce0` (CI
run #24 green) found two remaining blocking findings. Both are
addressed here; no schema change, no Slice 4 work.

### Executor mutual exclusion (P1-R10 follow-up)

Rune: the first corrective's executor released `locked=false`
before waking the waiter; a new `run()` arriving in the gap could
acquire, and the resumed waiter then set `locked=true` without
rechecking — two operations overlapping. Mutual exclusion failure,
not merely FIFO fairness.

Fix (`src/modules/dashboard/executor.ts`): ownership is
transferred directly on release. The lock is never set free and
re-acquired — `release()` hands it to the next queued waiter,
which resumes already owning it, so there is no gap for a barging
run to take. Waiters resolve with whether they own the lock:
`true` on a direct transfer, `false` when woken by `beginStop()`
(no ownership — the waiter throws without touching the lock). A
waiter transferred just before a stop was requested releases the
lock and refuses to run. Queued waiters are served in order. The
docstring's old barging caveat is removed — it described the bug,
not a design choice.

Regression tests (`test/unit/lifecycle-executor.test.ts`, +2):
a deterministic barging test (a run arriving between a release
and the waiter's resume must queue behind it — order `['b', 'c']`,
max concurrency 1) and a drain test (`stop()` rejects the queued
waiter and still waits for the in-flight operation).

### Durable recovery intent (P1-R12/R13 follow-up)

Rune: the review gate only queried parked outbox jobs, but
tick/startup/admin failure paths do not park a job — a rebuild
partial deletion or an ambiguous create could therefore leave no
durable gate, including a crash before parking. The nonce is not a
substitute: it changes with the payload and expires within
minutes.

Fix: operation intent is now persisted BEFORE the ambiguous or
destructive external call, using existing storage. New
`OutboxRepository.recordReviewBarrier(guildId, reason, now)` inserts
a `needs_review` dashboard-edit job carrying its reason in
`parkedReason` — the existing review gate reads it with no schema
change, and it never disturbs the pending queue (only `pending`
jobs are subject to the unique pending index). Barriers are
recorded in:

- `createFresh`, reason `'create-in-progress'` — before the send.
- `rebuild`, reason `'rebuild-delete-in-progress'` — before the
  first deletion.
- `changeChannel`, reason `'change-channel-delete-in-progress'` —
  before the deletion phase (after the destination check).

Clearing is verified-resolution-only (new
`clearNeedsReviewByReasons(reasons, now)`, reason-scoped,
superseding rows preserved):

- A create that succeeds clears the create-intent reasons.
- A single-candidate adopt clears them too — the crash-created
  message IS the current dashboard, so the create intent is
  verified resolved. A multiple-candidate adopt does NOT clear
  them (the duplication is unresolved).
- A verified no-op clears them too — the live message matches
  the intended payload, so any outstanding create intent is
  moot. This also covers the crash window between `persistState`
  and the clear.
- Rebuild/change-channel barriers are cleared only by a delivered
  admin operation (`resolveReviewGate`) — an adopt or no-op never
  clears them, because the failed deletion they record is not
  resolved by the dashboard merely existing again.

The create-intent set is `['create-in-progress', 'create-failed',
'review-gate']` — the barrier, a park after an ambiguous create,
and a park recorded when a cycle was blocked by the gate. The
`'review-gate'` park is no longer self-sustaining: it clears when
the underlying create intent is verified resolved, because the
gate is a live query over all blocking reasons — removing a stale
marker cannot unblock anything whose cause persists.

Bug found while writing the tests: `ensureDashboard` passed
`adminRetry` to the direct `recoverAndCreate` call but
`reattachToStored` and `editInPlace` dropped it on their recovery
paths (passing `{}`), so an admin operation's own barrier blocked
its own create — `changeChannel` returned `'review-gate'`
instead of `'changed'`. `adminRetry` is now threaded through
both. (It was latent before the barriers existed: with no parked
jobs, the gate never engaged, so the dropped flag had no effect.)

Tests added (+10):

- `test/unit/outbox-repository.test.ts` (+4): barrier record +
  reason-scoped clear, clearing scoped to listed reasons, barrier
  leaves the pending queue alone, barrier survives stale-dispatching
  reconciliation.
- `test/unit/dashboard-lifecycle.test.ts` (+5): ambiguous create
  on the no-job path leaves a barrier that blocks the next cycle;
  applied-but-timeout create is adopted next cycle and clears the
  barrier (new fake flag `sendAppliesThenFails`); verified no-op
  clears a stale create barrier; rebuild partial deletion leaves a
  barrier that survives adopt and is cleared only by an admin
  rebuild; failed channel-change deletion leaves a barrier that
  blocks automatic creates until the admin retry succeeds.
- `test/integration/dashboard-dispatcher.test.ts` (+1): barrier
  survives restart — a fresh dispatcher with a new lock epoch
  (same DB, same gateway) sees the gate on startup reattach, and
  an admin rebuild resolves it.

Two test bugs found while writing (both in the tests, not the
code): the fake records a send attempt in its call log before the
scripted failure throws, so the failed attempt counts — assertions
now capture the count after the failure and assert no growth; and
the restart test first tried to acquire a second lock while the
first lock's heartbeat was still fresh (correctly refused) — the
old lock is now released first to simulate the old process being
gone.

## Gates after the follow-up commit

- `npm test`: **22 files, 325 tests, all passing** (was 22 files /
  313 tests; +12 new).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.

## Corrective follow-up — Issue #9, channel-change extras cleanup

Remaining edge case after the first follow-up: additional
dashboard copies in the OLD channel during a channel change.

Review of the existing safeguards found two paths that never
cleaned extras:

- **Stored-ID path** (`deleteStoredMessage`): deleted only the
  stored message. Extras can exist beside it — recovery adopts
  the newest copy and parks needs-review, it never deletes the
  rest — so a move left stale dashboards live in the abandoned
  channel, violating "exactly one dashboard per guild" and leaving
  a stale copy for a future change-back to re-adopt.
- **No-stored-ID path** (`clearOldChannel`): more than one
  candidate failed closed with `'multiple-candidates'` and the
  setting unchanged. Every retry hit the same wall, so the move
  was permanently blocked with no in-bot resolution — the only
  fix was a human deleting the extras in Discord.

Fix (`src/modules/dashboard/lifecycle.ts`, new private
`deleteExtraCopies(channelId, excludeMessageId?)`, the same
pattern as rebuild's extras cleanup in P1-32): search the old
channel, delete every bot-authored dashboard-shaped message
found there except the stored ID, each deletion confirmed
(10008 = already gone). Genuinely ambiguous cases still fail
closed with the setting unchanged: cannot-read-history, a failed
or incomplete search, or a deletion that fails ambiguously.
Messages already deleted stay deleted; the next admin retry
cleans the rest. The stored-ID path calls it after the stored
deletion; the no-stored-ID path delegates to it entirely. This
is a resolution, not a relaxation of P1-22: the copies are stale
by definition once the dashboard moves away, and each deletion
is individually confirmed before the setting moves.

CORRECTION (Rune review of 55830d2, comment 7364458931): the
fix above changed approved policy without explicit owner
approval — the plan reserved multi-candidate deletion for
explicit rebuild (P1-32) and required ambiguous channel moves
to fail closed. The owner has now APPROVED the change (Dec 2,
2026; recorded as D-P1-14 in the plan §5 and decision 5 in §9,
and as a note amending P1-32 in §3). The review also required
two corrections, both made in the revision below: (1) the
complete old-channel search must finish BEFORE the first
deletion, so a known incomplete or failed search never costs the
active dashboard; (2) the report's claim that a recovery-adopt
sequence was tested was wrong — the test retried the admin move
directly with no intervening recovery cycle. Under the new
ordering that sequence is moot: a failed search deletes
nothing, so the intervening cycle is a no-op, not an adopt —
and the test now proves exactly that.

Tests (+4 new, 1 updated; `test/unit/dashboard-lifecycle.test.ts`,
new describe "Issue #9 channel-change extras cleanup"):

- No-stored-ID, two copies: updated from fail-closed to both
  deleted and the move proceeding (the old
  `'multiple-candidates'` expectation is superseded by this fix,
  now owner-approved as D-P1-14).
- Stored-ID + extra copy + human message: stored and extra
  deleted, the human message survives, the move proceeds.
- Extras search failure: needs-review `'search-failed'`, setting
  unchanged, NOTHING deleted (search-before-delete, D-P1-14);
  an intervening recovery cycle is a no-op on the still-live
  stored message; the retry completes the move.
- Extras deletion failure (stored already gone): needs-review
  `'delete-failed'`, extra remains, setting unchanged; the retry
  finishes.
- Extras deletion that 404s: treated as already gone, the move
  proceeds (the fake still holds the message after a scripted
  10008, so no old-channel assertion is made there — in
  production a 10008 means it is gone server-side).

Not in scope: rebuild already deletes extras in its own channel
(P1-32); recovery adopt still parks `'multiple-candidates'`
instead of deleting — deleting on a recovery guess stays
forbidden, only explicit admin operations (rebuild, channel
change) delete on search results.

## Gates after the second follow-up commit

- `npm test`: **22 files, 329 tests, all passing** (was 22 files /
  325 tests; +4 new).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.

### Revision — owner decision D-P1-14, search-before-delete, report correction

Rune's review of 55830d2 (Issue #9 comment 7364458931) accepted
the extras defect as addressed and CI #28 as green, but held
Slice 3 on three points, all addressed here:

1. **Owner decision (D-P1-14).** The multi-candidate deletion
   in channel change changed approved policy without explicit
   owner approval. The owner APPROVED it Dec 2, 2026: an
   explicit channel change may delete all positively identified
   old-channel copies. Recorded in `docs/phase-1-plan.md` §5
   (D-P1-14), §9 (decision 5), §6 gate 3c (now decisions 1–5),
   and as a note amending P1-32 in §3. The P1-32 table row
   itself is untouched: editing it would reflow the whole
   traceability table for one sentence.
2. **Search before first deletion.** `deleteExtraCopies` is
   split into `findExtraCopies` (search only, no deletion) and
   `deleteCopies` (delete a collected list, each confirmed).
   The stored-ID path now runs the complete old-channel search
   BEFORE deleting the stored message; a failed or incomplete
   search returns needs-review with nothing deleted and the
   setting unchanged. The no-stored-ID path is unchanged in
   shape (find-then-delete via `deleteExtraCopies`).
3. **Report/test correction.** The 55830d2 summary claimed a
   recovery-adopt sequence was tested; it was not — the test
   retried the admin move directly. Under the new ordering the
   claim is also moot: a failed search deletes nothing, so the
   intervening recovery cycle is a no-op on the still-live stored
   message, and the test now asserts exactly that (no deletes,
   both messages still present, recovery returns no-op, retry
   succeeds). The incorrect "Failure atomicity note" above is
   superseded by this section; the 55830d2 summary comment on
   Issue #9 stands corrected by the follow-up comment below.

## Gates after the revision commit

- `npm test`: **22 files, 329 tests, all passing** (no count
  change; one test rewritten to the new ordering).
- `tsc --noEmit`, `eslint src test`, `prettier --check .`,
  `npm run build`: all clean.
- Migration 001 untouched; frozen schema unchanged.

## Open items / not in this slice

- Slice 4 — admin commands (`/schedule`, `/dashboard`,
  `/config`, `/privacy`, `/owner purge` only). The commands will call
  `changeChannel` and `rebuild` here; after a channel change that
  returns needs-review, the command should enqueue a dashboard-edit
  job (or the admin retries `/dashboard refresh`) so the dispatcher
  retries — the 5-minute tick also heals it.
- Slice 5 — privacy + deletion; Slice 6 — acceptance (manual run in
  the test guild, including the live first-post / edit / restart
  reattach checks).
- The `dead` outbox state is unused by Slice 3 (needs_review is the
  parking state); it is counted in /status for completeness.
- `npm audit` cannot run in the sandbox (registry 403
  `policy_denied`); the audit gate is observed in CI only.

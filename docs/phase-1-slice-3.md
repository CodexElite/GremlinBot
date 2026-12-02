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
- No Discord API call in unit/integration tests (fake gateway only).
  The real gateway (`DiscordDashboardGateway`) is exercised only by
  the production path — its REST calls are covered by code review,
  not by an automated test, and are flagged here honestly: a live
  test-guild run (Slice 6) is the first real Discord exercise.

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

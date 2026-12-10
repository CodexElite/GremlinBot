# Phase 2 Step 3 — Twitch runtime integration

Issue [#41](https://github.com/CodexElite/GremlinBot/issues/41); plan:
[phase-2-step-3-plan.md](phase-2-step-3-plan.md). Dummy credentials and
simulated transports only in development and tests. No live provider
calls, collection activation or deployment is authorized by this work.

## What was wired

- Production adapters behind the existing provider ports
  (`src/twitch/oauth-adapter.ts`, `helix-adapter.ts`,
  `eventsub-adapter.ts`, shared bounded `http-transport.ts`): fixed
  Twitch hosts, no redirect following, 64 KiB response/frame bounds, no
  credential or body logging. OAuth wire fields (`refresh_token`,
  `scope`/`scopes`, `expires_in`) normalize in the adapter with the
  injected clock before unchanged domain validation.
  `RefreshNotConsumed` is raised only when Twitch definitively rejected
  client authentication; an invalid refresh token requires
  reauthorization.
- Two strict default-false environment gates, independent of
  `announcement_collection_enabled`: `TWITCH_RUNTIME_ENABLED` composes
  the runtime; `TWITCH_COLLECTION_ENABLED` separately permits
  subscription, socket and reconciliation work. Absent, empty or
  malformed means disabled and never crashes Discord-only operation.
  Complete configuration with the runtime gate off constructs nothing.
- Composition (`src/twitch/runtime.ts`, wired in `src/index.ts`):
  credential work serializes through the shared executor once per unit;
  the 2-second tick evaluates EventSub deadlines outside the executor
  while background work coalesces. Dashboard live input, `/status` and
  health report real Twitch state when composed. Shutdown closes the
  socket and drains before dispatcher/lock teardown.
- Owner-run CLI (`node dist/scripts/twitch-setup.js
authorize|recover|revoke`): acquires the OS publisher lock, so it
  fails closed while the bot or another setup attempt runs; never
  restarts the bot. Revoke commits the durable block and deletes the
  stored pair first; the in-memory retained pair is used only for the
  provider revoke. Unconfirmed cleanup keeps the block and requires
  the Slice 1 owner-recovery procedure plus a fresh grant via
  `recover`.

## Limitations carried forward

- Premature `sendStarted` correction and Issue #45 retention defects
  remain mandatory before collection activation; both gates stay off.
- Step 1 owner checklist (Pi verification, credential isolation
  canaries, guild permissions, privacy approval, guard verification,
  OAuth reachability) gates any live use.
- Subscription `409` responses fail the session into backoff rather
  than assuming coverage; verify against the live provider during
  separately authorized live verification.
- `subscriptionsCleared` evidence uses a short-lived app access token
  (client credentials, never persisted) to list this client's
  subscriptions after user-token revocation.

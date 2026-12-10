# Phase 2 Step 3 — Twitch runtime integration plan

Issue [#41](https://github.com/CodexElite/GremlinBot/issues/41). Baseline: current
`main` after PR #44 (Step 2 transport) and PR #45 (Step 1 readiness) merges.

## Authorization and boundaries

Rune independently approved the authorization-gate amendment in
[phase-2-plan.md](phase-2-plan.md), and the Product Owner explicitly approved
the amendment and authorized Slice 1 integration development under Issue #41
(recorded on the issue, 2026-12-10). This plan is submitted for Rune's review
before implementation.

Binding throughout: dummy credentials and simulated provider responses only;
vaults dismounted; no real credentials in agent context or automated tests; no
live provider calls, deployment, collection or activation. Live verification
(runtime isolation, browser/S256 compatibility, revocation/subscription
cleanup) remains owner-run under separate explicit authorization. No schema,
dependency or workflow changes; no unrelated refactoring.

## Current state

The Twitch components exist and are tested against simulated providers, but
nothing is composed into the runtime (`src/index.ts` has no Twitch wiring):

| Component                                          | State                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/twitch/auth.ts`                               | OAuth lifecycle (authorize/validate/refresh/revoke, single-flight, guard checks) behind `SimulatedOAuthProvider` (`simulated: true` enforced)                                               |
| `src/twitch/credential-guard.ts`, `token-store.ts` | Grant guard/sentinel, AES-256-GCM token custody, restore token clearing                                                                                                                     |
| `src/twitch/oauth-loopback.ts`                     | Exact redirect `http://localhost:43821/oauth/callback`, 127.0.0.1 bind, hashed single-use state, S256                                                                                       |
| `src/twitch/eventsub.ts`                           | Serialized transport state machine (welcome, directed handoff, keepalive, backoff, subscription types `stream.online`/`stream.offline`/`channel.update`) behind `SimulatedEventSubProvider` |
| `src/twitch/helix.ts`                              | Validated streams/videos reads behind `SimulatedHelixProvider`                                                                                                                              |
| `src/twitch/stream-state.ts`                       | Reconciliation, observed/recovered classification incl. the Issue #26 fix, reservations into the fenced outbox                                                                              |
| `src/twitch/stream-session.ts`                     | Fixture-only composition (`createSimulatedStreamSession`)                                                                                                                                   |
| Dashboard                                          | `DashboardLifecycle` accepts a `live` input; composition does not supply it                                                                                                                 |
| `/status`, health                                  | Twitch fields exist; composition reports `not_implemented`                                                                                                                                  |

## Minimum integration changes

Following the Step 2 pattern: production adapters behind the existing
provider ports, composition gated so a default startup is inert, and every
existing safeguard preserved.

1. **Provider ports.** Rename `SimulatedOAuthProvider` /
   `SimulatedEventSubProvider` / `SimulatedHelixProvider` to transport ports
   and remove the `simulated: true` construction requirement, exactly as
   Step 2 did for announcements. The activation boundary moves to
   composition (below), not to a type flag.
2. **Production adapters** (new files under `src/twitch/`):
   - OAuth HTTP adapter: token exchange/refresh/revoke and validation
     against Twitch's documented endpoints, confidential client, exact
     registered redirect, no additional scopes (validation already requires
     an empty scope set). Responses are returned raw for the existing zod
     validation in `auth.ts`; errors classify conservatively —
     `RefreshNotConsumed` only on definitive provider rejection.
   - Helix HTTP adapter: `GET /helix/streams` and `/helix/videos` scoped to
     the configured broadcaster, bearer token from the existing access
     callback, raw responses for existing validation.
   - EventSub adapter: WebSocket connect to the validated endpoint
     (reconnect URL validation already exists), message/close handlers, and
     subscription creation over Helix with the user token. Rate limits
     surface as the existing `EventSubRateLimited`.
   - All adapters take an injectable transport (fetch/WebSocket factory) so
     tests run against dummy fixtures with no network. No adapter logs
     tokens, codes or response bodies.
3. **Runtime composition** (`src/index.ts`): construct the Twitch session
   only when Twitch configuration is present (client ID/secret, broadcaster
   ID, encryption key, guard files); otherwise Twitch stays disabled and
   Discord/dashboard operation is unchanged. Wire:
   - `permitsTwitch` / `permitted` from ownership, restore/purge gates and
     tombstone publish gate, rechecked after awaits as the components
     already require;
   - the shared serialized executor as the auth/session exclusion boundary;
   - a scheduler poll driving EventSub/session progress with bounded
     transport lifetime, coalesced like the announcement poller;
   - dashboard `live` input from the session read path (disconnected
     session cannot report live);
   - `/status` and health from real auth/EventSub status;
   - shutdown: stop polling, close EventSub, drain through the executor
     before lock release.
   - Collection and announcement settings stay disabled by default;
     stream-state reservations still flow only into the fenced outbox, and
     announcement dispatch remains gated by
     `announcement_collection_enabled`.
4. **Owner setup entry.** A separately invoked setup path (not normal
   startup) for `authorize`/`revoke`, presenting the authorization URL to
   the owner locally. The long-running bot exposes no OAuth listener. The
   exact entry shape (script vs. command) is a review decision; the plan
   proposes an owner-run script beside the existing `src/scripts/` entries,
   sharing composition guards, because credential handling should not ride
   the Discord command surface.

## Safeguards preserved

Grant guard/sentinel verification before any Twitch operation; encrypted
token custody and restore token clearing (P2-D02); revocation block
durability; startup/reconnect reconciliation barrier; privacy generation
fences and provider-text scrubbing; Issue #26 observed-classification
bounds; ownership epoch fencing; P2-D03 late-announcement and mention
policy; P2-D06 dispatch policy. No safeguard is weakened to make wiring
easier; any conflict found during implementation stops for Rune/PO
disposition.

## Carried-forward pre-activation limitations

- **Premature `sendStarted`** (Step 2): mandatory correction before
  collection activation; Step 3 must not enable collection or treat
  reservations as deliverable until it lands.
- **Retention defects** (Issue #45, per Rune): pre-collection obligations —
  retention catch-up at startup and purge not resetting the
  terminal-failure retention clock.
- Step 1 owner checklist items (Pi verification, credential isolation
  canaries, guild permissions, privacy draft approval, guard verification,
  OAuth reachability) remain open and gate live use, not this development.

## Acceptance evidence (dummy-provider tests)

New integration tests with mocked transports in Twitch's actual response
shapes, plus the existing suites unchanged:

- disabled startup: no Twitch configuration → no provider construction, no
  network-shaped calls, dashboard/status honest;
- configured startup: guard-blocked, reauthorize-required and ready states;
- online/offline/channel.update flow into stream state, dashboard live
  input and outbox reservations (dispatch still gated off);
- reconnect: directed handoff, unplanned loss with backoff, reconciliation
  barrier before notifications, recovered classification;
- refresh: single-flight, rotation persisted atomically, definitive
  rejection vs. ambiguous failure handling;
- revoke: durable block before provider call, subscription cleanup
  evidence required, restart does not resurrect the grant;
- failure states: malformed provider payloads never read as offline,
  rate limits honored, timeouts bounded, ownership/privacy loss mid-flight
  fails closed;
- negative controls for new crash-window regressions.

Full local gates (tests, typecheck, lint, Prettier, build) plus CI audit and
Docker evidence, reported with exact results and SHA. CodeRabbit first, Rune
independent QA, PO merge authority. Merge does not authorize activation.

## Open review decisions

1. Setup entry shape: owner-run script (proposed) vs. Discord command.
2. Whether composition requires an explicit enable setting in addition to
   present configuration, mirroring `announcement_collection_enabled`.
3. Poll cadence and transport timeout values for the session scheduler job.

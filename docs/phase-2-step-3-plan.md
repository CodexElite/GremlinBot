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
   - **Wire normalization** (CodeRabbit finding): Twitch's raw field names
     and shapes (`refresh_token`, `scope`/`scopes`, `expires_in`, snake_case
     payloads) are normalized by the adapter into the existing domain shapes
     before domain validation — expiry computed from `expires_in` with the
     injected clock, never wall-clock reads. Domain validation in
     `auth.ts`/`helix.ts`/`stream-state.ts` is unchanged; malformed wire
     payloads fail normalization closed and never reach domain code as
     partial evidence.
3. **Activation gate and runtime composition** (`src/index.ts`): an
   explicit, default-off Twitch activation environment flag (strict boolean
   parsing; absent or malformed means disabled, never a guess), independent
   of `announcement_collection_enabled` and of configuration presence. This
   new configuration is subject to Product Owner approval before
   implementation. Complete dummy or real configuration with the flag off
   constructs no Twitch session and makes no provider-shaped calls. With
   the flag on and configuration present (client ID/secret, broadcaster ID,
   encryption key, guard files), the runtime also requires a Twitch collection
   gate. No Twitch subscription, socket, or reconciliation work may start
   until that gate is open. Keep it closed until all pre-collection
   requirements below are met, including independent review of the revised
   privacy disclosures required by [phase-2-plan.md](phase-2-plan.md).
   Resolve the gate mechanism in decision 2 before implementation starts.
   Wire the session with:
   - `permitsTwitch` / `permitted` from ownership, restore/purge gates and
     tombstone publish gate, rechecked after awaits as the components
     already require;
   - the shared serialized executor as the auth/session exclusion boundary,
     acquired once per unit of work — the executor is non-reentrant, so
     nested acquisition is prohibited by construction and covered by test;
   - a scheduler poll at an initial two-second cadence driving EventSub/session
     progress. Every tick evaluates the welcome, keepalive, and backoff
     deadlines, including while prior background work is pending. Coalesce
     background work without coalescing deadline checks. Keepalive expiry
     enters the existing backoff path. Reuse the existing operation-specific
     deadlines, including provider and reconciliation timeouts;
   - dashboard `live` input from the session read path (disconnected
     session cannot report live);
   - `/status` and health from real auth/EventSub status;
   - shutdown: stop polling, close EventSub, drain through the executor
     before lock release.
   - Announcement dispatch remains separately gated by
     `announcement_collection_enabled`; stream-state reservations flow only
     into the fenced outbox.
4. **Owner-run CLI setup.** `authorize`/`revoke` run only from an owner-run
   CLI beside the existing `src/scripts/` entries — never from the Discord
   command surface, never from normal startup; the long-running bot exposes
   no OAuth listener. The CLI enforces that the bot is stopped and drained
   before touching credentials: it must acquire the existing cross-process
   publisher/deployment exclusion (OS publisher lock and deployment guard)
   and fails closed if the bot holds it, if exclusion cannot be proven, or
   if a concurrent setup attempt is in progress. Setup never restarts the
   bot automatically; restart is a separate owner action. Live setup and
   live revoke each require separate explicit owner authorization beyond
   this plan.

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

- disabled activation (negative control): complete dummy configuration with
  the activation flag off → no session construction, no provider-shaped
  calls, dashboard/status honest; malformed flag values fail closed the
  same way;
- closed Twitch collection gate (negative control): even with activation and
  announcement collection enabled, no subscription, socket, or reconciliation
  work starts;
- configured startup: guard-blocked, reauthorize-required and ready states;
- online/offline/channel.update flow into stream state, dashboard live
  input and outbox reservations (dispatch still gated off);
- reconnect: directed handoff, unplanned loss with backoff, reconciliation
  barrier before notifications, recovered classification;
- scheduler: each tick evaluates welcome, keepalive, and backoff deadlines
  with prior background work held pending; keepalive expiry enters backoff;
- refresh: single-flight, rotation persisted atomically, definitive
  rejection vs. ambiguous failure handling;
- revoke: durable block before provider call, subscription cleanup
  evidence required, restart does not resurrect the grant;
- failure states: malformed provider payloads never read as offline,
  rate limits honored, timeouts bounded, ownership/privacy loss mid-flight
  fails closed;
- Twitch-shaped OAuth fixtures (negative controls): raw wire responses with
  `refresh_token`, `scope`/`scopes` variants and `expires_in` normalize
  correctly under the injected clock; malformed variants fail closed;
- publisher exclusion (negative control): CLI setup fails while the bot
  holds publisher exclusion, without credential mutation or automatic restart;
- concurrent setup: the attempt that acquires exclusion proceeds; the losing
  attempt fails without mutating credentials. Neither attempt automatically
  restarts the bot;
- cancellation: aborted operations leave no partial local subscription or
  reservation state. If the OAuth exchange outcome is unknown, the staged
  local grant stays blocked and no token becomes usable, as in
  [auth.ts](../src/twitch/auth.ts). The owner must verify and resolve the
  provider-side grant using the [Slice 1 recovery procedure](phase-2-slice-1.md#owner-recovery-after-incomplete-provider-cleanup)
  before a separately authorized fresh grant can reopen the local guard;
- negative controls for new crash-window regressions.

Full local gates (tests, typecheck, lint, Prettier, build) plus CI audit and
Docker evidence, reported with exact results and SHA. CodeRabbit first, Rune
independent QA, PO merge authority. Merge does not authorize activation.

## Design decisions

Decisions 1 and 3 reflect Rune's plan QA (2026-12-10) and Product Owner
direction:

1. Setup entry: owner-run CLI only, bot stopped/drained, existing
   cross-process exclusion enforced, no automatic restart.
2. Activation and collection (open): the explicit strict default-false
   activation flag is subject to Product Owner approval. Resolve how the
   Twitch collection gate is opened before implementation starts. The gate
   remains closed until pre-collection requirements are met.
   `announcement_collection_enabled` gates announcement dispatch separately
   and cannot open the Twitch gate. No schema/settings migration.
3. Cadence: initial two-second scheduler tick with coalesced background work
   and deadline checks on every tick; no nested acquisition of the
   non-reentrant shared executor.

Before any live use, verify the existing approved OAuth scope set and the
archive-source disposition recorded in the Phase 2 safeguards, in addition
to the Step 1 owner checklist.

# Phase 2 Step 2 — live Discord announcement transport and recovery

Foundation for [Issue #40](https://github.com/CodexElite/GremlinBot/issues/40), built ahead of Step 1 verification at the Product Owner's direction. **This work does not merge until Issue #39 is verified and merged, and it does not authorize live activation.** `announcement_collection_enabled` stays unset; a default startup sends nothing.

## What was missing

The fenced outbox, dispatcher, P2-D06 retry policy, bounded history search and owner-only under-gate disposition were implemented and tested against a simulated gateway (Slices 3–4, Issue #35). Nothing in production composition constructed the dispatcher, no Discord transport adapter existed, and disposition had no command surface.

## What this adds

- **Transport port.** `SimulatedAnnouncementGateway` becomes `AnnouncementGateway`; the `simulated: true` construction requirement is removed and replaced by the composition gate below. One send call makes at most one POST attempt.
- **Production adapter** (`src/discord/announcement-gateway.ts`). A dedicated REST instance with retries disabled and rate limits rejected, separate from the dashboard client's REST so accepted dashboard rate-limit queueing (P2-D04) is unchanged. Outcome classification is conservative: only a processed rejection proves non-delivery (400/401/403/404 permanent, other 4xx under P2-D06 backoff, 429 with Retry-After); 408/409, 5xx, network failures and aborts are ambiguous and reconcile through history. History reads page 100 at a time with the before-cursor; only a short final page proves exhaustion, and any read failure throws so the dispatcher parks `needs_review`.
- **Composition wiring** (`src/index.ts`). The dispatcher shares the dashboard dispatcher's serialized executor (the purge exclusion boundary), the instance lock, tombstone store, settings and audit. A 2-second scheduler job polls only while Discord is connected **and** `announcement_collection_enabled` is `true` — collection and consumer activation are one owner decision, so safe disabled startup is the default. Ownership loss shuts down terminally, like the dashboard path.
- **Disposition command.** `/announce-review recheck|abandon job:<id>`, moderator-or-owner at the router, with the dispatcher re-enforcing owner-only read-only recheck under a restore/purge hard gate and refusing abandonment of unresolved sends. `/status` now lists parked announcement job IDs (bounded) so the command can address one.

Preserved unchanged: explicit allowed mentions, pinned destination/marker, P2-D06, ownership/privacy fences, no blind retries, no POST under a hard gate, dashboard behaviour, frozen schema, dependencies and workflows.

## Evidence

Mocked REST responses in Discord's actual shape (`test/integration/announcement-transport.test.ts`): send outcome classification; history paging and exhaustion; manual dispatch delivered once with duplicate suppression; automatic stream dispatch with exact marker and mentions policy; ambiguous outcome adopted via exact history match with a single POST; ambiguous outcome parked when history cannot prove the result; dispatch disabled until collection is enabled; `/announce-review recheck` routing through disposition to adoption. Full suite, typecheck, lint, Prettier and build results are recorded in the PR; audit and Docker gates run in CI.

## Limitations

- Activation still requires Issue #39 disposition and explicit Product Owner approval; enabling `announcement_collection_enabled` is that approval's mechanism, not a side effect of merging.
- Automatic reservations still depend on Twitch live wiring, which is a later step; this transport serves manual and already-reserved automatic jobs alike.
- The bot user ID falls back to the configured client ID before login (the application ID is the bot user ID); after login the live user ID is preferred.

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

## Rune QA corrections

Independent QA required six corrections before approval; all are implemented with regression tests:

1. **Destination authentication.** The adapter verifies the pinned channel belongs to the configured guild before any send or history read, failing closed: foreign channel is permanent proven non-delivery, unverifiable channel is P2-D06 proven non-delivery, history reads throw. Verified channels are cached per process (a channel cannot move guilds; a configuration change pins a new ID and is verified separately).
2. **Permission-filtered history.** History access is checked before every page read; without Read Message History the read throws, so a filtered empty page never establishes absence or uniqueness — including a match on a full page followed by an inaccessible page, which parks.
3. **Gate recheck and coalescing.** Polling goes through a single-flight poller; overlapping scheduler ticks coalesce instead of accumulating, and connection + collection are rechecked inside the executor turn, so disabling collection while a poll is queued prevents new claims. Read-only disposition remains available while disabled.
4. **Bounded transport lifetime.** Poll and disposition carry a 60-second abort timeout, which also caps shutdown drain on the shared executor. A timeout proves nothing about delivery and never marks ownership lost; the durable ambiguous claim is preserved.
5. **Interrupted-claim recovery.** `/announce-review recheck` also addresses `dispatching` rows, owner-only and read-only, while collection is disabled or a known hard gate stands: exact evidence is adopted, unresolved evidence parks, abandonment is refused, no POST and no marker clearing. `/status` lists interrupted job IDs.
6. **Unreadable error bodies.** If a 4xx body cannot be parsed, `@discordjs/rest` loses the HTTP status before the adapter sees it; that proven rejection is conservatively treated as ambiguous and reconciles or parks. No status is inferred from generic exceptions.

QA pass 2 corrections: ownership, privacy and current activation/connection are reasserted immediately before the actual POST and before every history request, after preliminary destination/permission awaits, and fence failures propagate rather than being classified as transport outcomes. The history-access check is bounded by the abort deadline (including an uncached channel fetch) and runs on both sides of every page read, so exhaustion requires fresh access evidence; the pagination regression uses genuinely descending IDs and asserts permission-check count and park reason.

## Evidence

Mocked REST responses in Discord's actual shape (`test/integration/announcement-transport.test.ts`): send outcome classification; history paging and exhaustion; manual dispatch delivered once with duplicate suppression; automatic stream dispatch with exact marker and mentions policy; ambiguous outcome adopted via exact history match with a single POST; ambiguous outcome parked when history cannot prove the result; dispatch disabled until collection is enabled; `/announce-review recheck` routing through disposition to adoption. Full suite, typecheck, lint, Prettier and build results are recorded in the PR; audit and Docker gates run in CI.

## Limitations

- **Mandatory pre-activation correction — premature `sendStarted`.** The dispatcher persists `sendStarted: true` in a separate transition before destination verification, the pre-POST fence, and the POST itself. If activation is disabled, the privacy gate closes, or ownership is lost during destination lookup — or the process crashes in that window — the row remains `dispatching` with `sendStarted: true` even though no POST was attempted. The system cannot distinguish that from a crash after a real POST, so absent history parks it as possible late acceptance: it cannot be abandoned, and it can unnecessarily obstruct recovery, purge completion and rollback. This fails closed and Rune's QA accepts it for merging disabled functionality, subject to final Product Owner approval, but it must be corrected before `announcement_collection_enabled` is ever enabled.
  - **Required correction:** record send-start evidence only at the point of no return — immediately before the POST, after destination verification and the fence reassertion (for example, an adapter-invoked callback that persists `sendStarted: true` in a fenced transition at that moment). Fence or verification failures before that point must leave `sendStarted: false` proof intact. Existing fences must not be weakened: a crash or timeout after the POST begins remains ambiguous, with no blind retry or abandonment.
  - **Regression acceptance criteria:** (1) collection disabled, privacy gate closed, or ownership lost during destination lookup leaves a provably unsent row — absent history then permits P2-D06 retry scheduling or owner abandonment, not a possible-late-acceptance park; (2) crash/timeout after POST start still parks on absent history with no duplicate send; (3) exact-match adoption and duplicate suppression are unchanged; (4) after owner disposition, a provably unsent interrupted row no longer blocks purge or rollback.

- Activation still requires Issue #39 disposition and explicit Product Owner approval; enabling `announcement_collection_enabled` is that approval's mechanism, not a side effect of merging.
- Automatic reservations still depend on Twitch live wiring, which is a later step; this transport serves manual and already-reserved automatic jobs alike.
- The bot user ID falls back to the configured client ID before login (the application ID is the bot user ID); after login the live user ID is preferred.
- History access revoked between the access check and the page read can still produce a filtered page; search bounds and exact-match rules limit the consequence to parking or a uniqueness assumption the evidence cannot fully prove.

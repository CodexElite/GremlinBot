# Phase 1 — Slice 4 Report

Administrative commands: `/schedule`, `/dashboard`, `/config`, `/privacy`
(plan P1-02, P1-03, P1-06, P1-28, P1-30; Spec §1 criteria 1, 5, 6, 11;
Spec §3 command table; Spec §7 permission controls).

## What was built

### Command definitions — `src/discord/commands/index.ts` (new content)

- `SCHEDULE_COMMAND`, `DASHBOARD_COMMAND`, `CONFIG_COMMAND`,
  `PRIVACY_COMMAND` as `SlashCommandBuilder`s, exported together as
  `ADMIN_COMMANDS` plus `ADMIN_COMMAND_NAMES` (the set the client
  router matches on).
- `/schedule` has a `template` subcommand group (`add` / `list` /
  `disable`) and subcommands `add` / `move` / `tentative` / `rest` /
  `cancel` / `list`. `/dashboard` has `refresh` / `rebuild`.
  `/config` has `view` (optional key) / `set` (key + value).
  `/privacy` takes no options.
- No Discord-level default member permissions are set (D-P1-19).

### Tier resolution — `src/modules/admin/tiers.ts` (new)

- `resolveActorTier(actor, settings)`: guild owner → `owner`; a member
  holding the configured `admin_role_id` OR `moderator_role_id` →
  `moderator`; everyone else → `member` (D-P1-15).
- `memberRoleIds(interaction)`: reads roles from a cached guild member
  (`roles.cache` collection) or an uncached API member (plain string
  array); anything else yields no roles.
- `actorFromInteraction(interaction)`: the minimal actor identity the
  pure resolver consumes. `tierSatisfies(tier, required)`: owner
  satisfies everything, moderator satisfies moderator and member.

### Handlers and router — `src/modules/admin/commands.ts` (new)

- `handleAdminCommand(interaction, ctx)`: resolves the tier, checks
  the command's required tier, denies with an audit entry when
  insufficient, otherwise dispatches and performs the single
  interaction reply. Every reply is ephemeral with
  `allowedMentions: { parse: [] }` (P1-30, D-P1-18).
- The router maps thrown errors to safe ephemeral replies:
  `NotAuthorizedError` → the denial message (the service already
  audited its own denial); `ValidationError` → its plain-language
  message; `LockLostError` → a generic unavailability message;
  anything else → "Something went wrong. Try again." plus a logged
  error. No reply ever carries a stack trace, a raw error message, or
  a secret value.
- Authorization runs before validation before any state change
  (P1-R07). The handler gate is the command-level check; the service
  layer re-enforces the tier at runtime and audits its own denials
  (P1-28) — a handler that forgot to check would still be stopped by
  the service.
- `/schedule` handlers call the schedule service with the resolved
  `{ id, tier }` actor (input first, actor second, matching the
  service's signatures). Dates are `YYYY-MM-DD` + `HH:MM` in the
  guild timezone, resolved by the existing local-time resolver; a
  DST-gap shift is reported in the reply so the moderator sees the
  actual scheduled time. Broadcasts and templates are addressed by
  the integer IDs printed by the list commands (D-P1-20).
- `/schedule rest` takes either a broadcast id (marks that instance
  rest) or a slot id + date (creates a rest day for the occurrence);
  both forms at once, or neither, is a validation error (D-P1-20).
- `/schedule list` takes an optional `days` (default 7, 1–28) and
  queries the local-calendar window via `upcomingWindowUtcMs` (now
  with an optional `days` parameter, default 7 — existing behaviour
  unchanged). List replies are bounded at 50 lines with an explicit
  "… and N more … not shown" count (the P1-R08 discipline).
- `/dashboard refresh` calls the new `dispatcher.refresh(actor)`
  facade; `/dashboard rebuild` calls the existing `rebuild` facade.
  Results are rendered as plain-language outcomes; needs-review
  outcomes carry only the stable reason code.
- `/config view` lists all 30 registry keys with display values
  (`[hidden]` for sensitive keys, `(not set)` for unset ones), or one
  key. `/config set` validates the value with the strict write-time
  validators (D-P1-17), then:
  - `dashboard_channel_id` → `dispatcher.changeChannel` — the
    dashboard MOVES (D-P1-16): confirmed deletion + extras cleanup
    per D-P1-14 first; the setting changes only on success, so a
    needs-review outcome leaves it untouched and the old dashboard
    stays active.
  - any other render-affecting key (branding name/colour/footer,
    weekly focus, timezone, Twitch URL, support slot) → `settings.set`
    followed by a dashboard-edit enqueue + dispatcher wake (P1-03).
    The set and the enqueue are two sequential writes, not one
    transaction — a crash between them leaves the setting changed
    with no job, and the 5-minute tick is the demonstrably
    recoverable fallback (P1-20, D-P1-21).
  - any other key → `settings.set` only, and the reply names the new
    value unless the key is sensitive.
- `/privacy` replies with the configured `privacy_statement_url` when
  set, else an ephemeral notice that the statement is not published
  yet (D-P1-23).
- `validateConfigValue(key, value)` (exported for tests): strict
  write-time rules the settings service does NOT enforce — Twitch URL
  on `twitch.tv` / `www.twitch.tv` via `parseLinkUrl`; privacy URL
  any HTTPS host; timezone a valid IANA name; branding name / default
  title 1–100 chars; footer / focus / default category ≤500 chars;
  `audit_retention_days` 30–365; `instance_lock_stale_seconds` /
  `backup_retention_count` positive integers; boolean keys only the
  literals `true` / `false`; role-list keys a JSON array of snowflake
  strings; `feature_flags` a JSON object. Errors name the key and the
  rule, never the rejected value — so the render-time lenient path
  never fires in production.

### Registry — `src/config/settings.ts`

- One addition, registry-only, no schema change (same precedent as
  Slice 2's `twitch_channel_url`): `privacy_statement_url`
  (moderator tier, non-sensitive) — the public URL of the privacy
  statement (GitHub Pages site, D-P1-07) linked by `/privacy`.

### Dashboard refresh — `src/modules/dashboard/lifecycle.ts`, `src/modules/dashboard/dispatcher.ts`

- `DashboardLifecycle.refresh(actor)`: authorizes (moderator) and
  delegates to `ensureDashboard({ adminRetry: true })`. It is
  deliberately separate from `reattach` (startup semantics):
  reattach recovers an unknown state after a restart, while refresh
  is an operator's explicit "make it match the database now"
  (D-P1-22).
- `DashboardDispatcher.refresh(actor)`: the same readiness gate,
  executor serialization, diagnostics surfacing, and terminal-loss
  handling as `rebuild`.

### Wiring — `src/discord/client.ts`, `src/index.ts`

- `createDiscordClient` routes `/status` as before and admin command
  names through `handleAdminCommand`. `DiscordBotOptions` gains an
  optional `admin` context; when absent (tests only) admin
  invocations get an ephemeral "not available" reply — never a
  silent hang.
- The admin context is attached to the client options after the
  dispatcher is built (D-P1-24): the gateway needs the client before
  the lifecycle/dispatcher exist, so the context is a late-bound link
  like `setDashboardEditListener`. The client reads it at interaction
  time, before login, so no command can arrive unwired.
- `registerStatusCommand` is now `registerCommands`: one PUT carries
  `/status` plus the whole admin suite, so a partial registration can
  never leave a command unregistered while its handler is live
  (D-P1-25).

### Payload helper — `src/modules/dashboard/payload.ts`

- `upcomingWindowUtcMs(timezone, nowUtcMs, days = 7)`: the optional
  `days` parameter serves `/schedule list`; the default 7-day window
  is unchanged.

## Design decisions

- **D-P1-15 — Tier mapping.** Guild owner → owner; a member holding
  `admin_role_id` OR `moderator_role_id` → moderator; no Discord
  permission (Administrator, Manage Guild, …) grants a tier;
  `privileged_role_ids` is ignored (it has no defined meaning in
  Spec v0.2). Rationale: Spec §7's role table puts both roles in one
  "Admin / Moderator" row limited to routine operations, and reserves
  security configuration for the server owner. The task's first
  sketch (admin role → owner) contradicts §7, so the safer reading
  was chosen and is recorded here for Rune to confirm or correct.
  A moderator-role holder who is not the guild owner can never set
  an owner-only key, and the denial is audited.
- **D-P1-16 — `/config set dashboard_channel_id` moves the
  dashboard.** It routes through the dispatcher's `changeChannel`
  facade (confirmed deletion + extras cleanup per D-P1-14) instead
  of flipping the setting. Rationale: flipping the setting alone
  would orphan the old dashboard message and leave two dashboards
  live; the move procedure is the only path that keeps the
  one-dashboard invariant and leaves the setting unchanged on
  failure.
- **D-P1-17 — Strict write-time validation for `/config set`.**
  The service enforces non-empty, ≤4000 chars, and snowflake shape;
  the handler additionally enforces URL/host/length/boolean/integer/
  JSON rules per key. Rationale: a bad value must never reach
  storage, so the render-time lenient path (P1-R09) never fires in
  production — a stored Twitch URL with embedded credentials, for
  example, would otherwise be silently dropped from every render
  instead of rejected once at write time.
- **D-P1-18 — All admin replies are ephemeral.** Rationale: admin
  operations; ephemeral replies avoid leaking config values into
  channels and keep the schedule discussion out of public channels.
  No success reply is public — there is no admin result a channel
  needs to see.
- **D-P1-19 — No Discord-level default member permissions.**
  Rationale: the tier is role-based, which Discord's permission
  bitmask cannot express — a moderator holding the role but not
  Manage Guild would be hidden from their own commands. The
  server-side tier check on every invocation (P1-02) is the
  enforcement; a member who invokes a command gets an ephemeral
  denial, and the attempt is logged.
- **D-P1-20 — `/schedule` option design.** Dates `YYYY-MM-DD` +
  times `HH:MM` in the guild timezone; integer IDs from list output;
  `/schedule rest` accepts either an instance id or slot + date
  (the two service operations behind one command); `/schedule list`
  takes optional `days` (default 7, max 28). Rationale: matches the
  service's existing shapes, keeps option parsing thin, and covers
  both rest operations — `createRestDay` would otherwise have no
  command surface at all. Reply formats are one result per reply,
  concise and concrete; list output is bounded with an explicit
  count.
- **D-P1-21 — `/config set` enqueue is not transactional with the
  set.** The set and the dashboard-edit enqueue are two sequential
  writes; a crash between them leaves the setting changed with no
  job, and the 5-minute tick is the fallback (P1-20). Rationale:
  wrapping both in one transaction would mean changing the Phase 0
  settings service's write path for a window measured in
  microseconds; the tick already exists as the demonstrably
  recoverable fallback for exactly this case.
  **Superseded by D-P1-26** (Issue #11 corrective, owner-approved
  Dec 2, 2026): set + audit + render enqueue are now atomic in one
  transaction. The 5-minute tick remains a fallback for other
  failure modes; it is no longer the cover for this window.
- **D-P1-22 — `/dashboard refresh` is a new facade, not a reuse of
  `reattach`.** Rationale: `reattach` is startup semantics (recover
  an unknown state after a restart); refresh is an explicit operator
  action with adminRetry semantics, like rebuild and channel change.
  Reusing reattach would have conflated the two and hidden the
  admin intent.
- **D-P1-23 — `/privacy` is a moderator-tier admin command.**
  Rationale: it is part of the Phase 1 admin suite named by
  criterion 5, and the statement URL itself is a moderator-tier
  registry key. The link is public information; the command that
  serves it is still gated like the rest of the suite.
- **D-P1-24 — Late-bound admin context in `index.ts`.** The client
  is built before the dispatcher (the gateway needs the client), so
  the context is attached to the client options after the dispatcher
  exists — the same late-bound pattern as
  `setDashboardEditListener`. The client reads it at interaction
  time, before login.
- **D-P1-25 — One registration PUT for the whole command set.**
  Rationale: a single PUT is atomic from the bot's point of view —
  a partial registration can never leave a command unregistered
  while its handler is live.

## Specified behaviours (for reviewer confirmation)

- Every admin command is tier-checked server-side on every
  invocation before any option is validated or any state changes.
  Denials are audited as `commands.denied` with actor ID, command
  path, and timestamp only, and logged as a warning with the same
  fields. A member, a non-guild caller, and a moderator attempting
  an owner-only key are all denied this way.
- The service layer stays the enforcement point (P1-28): handlers
  pass `{ id, tier }` through, and the services re-validate it at
  runtime and audit their own denials.
- Every reply is ephemeral with `allowedMentions: { parse: [] }`
  (P1-30), including error replies and the "not available" fallback
  when no admin context is wired.
- `/config set dashboard_channel_id` moves the dashboard; a
  needs-review outcome (e.g. `delete-failed`) leaves the setting
  unchanged and the old dashboard active, and records the durable
  `change-channel-delete-in-progress` barrier.
- `/config set` of a render-affecting key enqueues a dashboard-edit
  job and wakes the dispatcher, so the render reflects the new value
  (P1-03). Non-render keys enqueue nothing.
- `/dashboard refresh` regenerates and edits-if-changed through the
  serialized executor with adminRetry semantics; a hash-equal
  dashboard is a no-op with no Discord call (criterion 11).
- `/schedule` mutations enqueue exactly one dashboard-edit job in
  the same transaction as the mutation (P1-20), and the dispatcher
  wake delivers it; the criterion-1 end-to-end test completes the
  command → job → dispatcher → edit flow in milliseconds in the
  mocked run, asserted under the 10 s criterion.
- Reply texts never echo a rejected value, a sensitive value, or a
  raw error. The `/config set` reply names the new value only for
  non-sensitive keys.

## Tests

- `test/unit/admin-tiers.test.ts` — 14 tests: owner / moderator-via-
  moderator-role / moderator-via-admin-role / member / unset-role-key /
  non-guild resolution; `memberRoleIds` for cached and API member
  shapes; `actorFromInteraction`; `tierSatisfies`.
- `test/integration/admin-commands.test.ts` — 40 tests through the
  real router with mocked Discord interactions (no live client):
  - P1-02: member / dashboard / owner-only-key / DM denials with
    the denial audit asserted (actor ID + command path); moderator
    and admin-role-holder success paths.
  - P1-06: bad weekday, bad time, impossible/malformed/past dates,
    unknown ids for move/tentative/cancel, both/neither rest forms,
    days outside 1–28, unregistered keys, empty values, strict
    Twitch URL cases (invalid, non-https, wrong host, 513 chars —
    asserting the rejected value is never echoed), timezone,
    integer-range, and boolean validation.
  - Reads and mutations: template list/disable, schedule list,
    move (linked moved instance), tentative/rest/cancel, rest by
    slot + date, DST-gap shift reported in the reply.
  - Dashboard: refresh no-op / refresh-after-change / refresh
    not-configured / rebuild delete + create.
  - Config view (all 30 keys, single key, sensitive `[hidden]`)
    and privacy (unset notice, then the link).
  - P1-03: branding name, timezone (19:00 EST → 00:00 London),
    and Twitch URL changes each render on the next dispatch; a
    non-render key enqueues no job.
  - Criterion 1: `/schedule add` → job (payload reason
    `instance-added`) → dispatcher → dashboard edit, timed and
    asserted under 10 s.
  - Channel-change regression: a failing deletion leaves the
    setting unchanged, the old dashboard active, and the durable
    barrier recorded; a successful move deletes the old message
    and posts in the new channel; setting the same channel is a
    no-op with no Discord calls.
- `test/unit/dashboard-payload.test.ts` — 1 new test: the optional
  `days` parameter of `upcomingWindowUtcMs` moves the window end
  (3 days from the Dec 7 fixture).

## Gates

- `npm test`: **24 files, 384 tests, all passing** (was 329; +55).
- `npx tsc --noEmit`: clean.
- `npx eslint src test`: clean.
- `npx prettier --check .`: clean.
- `npm run build`: clean.
- Migration 001 and `docs/schema.md` untouched (verified with
  `git status` / `git diff` before reporting).

## Open items / not in this slice

- **Live Discord acceptance is Slice 6.** The mocked-interaction
  tests prove routing, tier resolution, validation, reply flags,
  and the command → job → edit flow against the fake gateway.
  They do NOT prove Discord accepts the registered command
  definitions, that real interaction payloads parse the same way,
  or that the real gateway's REST calls behave like the fake. The
  first real exercise is the Slice 6 test-guild run.
- **`/status` replies now set `allowedMentions`.** Fixed in the
  Issue #11 corrective (P1-R19): all five reply sites in
  `src/discord/client.ts` set `allowedMentions: { parse: [] }`,
  with assertions in `test/unit/discord-client.test.ts`. The
  original reason for leaving it out (fixed status text only) still
  holds; uniformity was the point, not a vulnerability.
- **No way to clear a setting value via `/config set`.** The
  settings service rejects empty strings, so a branding value (for
  example) cannot be unset from Discord — it can only be replaced.
  An unset mechanism needs an owner decision (a `/config unset`
  subcommand, or an explicit sentinel) in a later slice.
- **`privileged_role_ids` grants nothing.** It is an R2-002.3
  minimum key that nothing in the code consults. The owner accepted
  this in the Issue #11 corrective: the key is inert for this
  private deployment; if it was meant to confer a tier, that needs
  a plan correction (D-P1-15 notes this for Rune).
- **Registration re-PUTs the whole command set on every start.**
  Discord allows 200 command creations per day; a restart storm
  could in theory approach that, but the PUT is idempotent and
  startup is the only caller.

## Corrective review — Issue #11 (P1-R15–P1-R19)

Rune reviewed Slice 4 at `cf84353` (CI run #30 green) and opened
Issue #11 with five findings. All five are addressed here; Slice 5
remains on hold, and no schema change, Phase 2 work, or production
deployment is included. The plan's traceability tables were not
touched (Prettier reflow); new decisions are recorded here only.

### P1-R15 — Defer before slow work (D-P1-28)

Discord requires an interaction acknowledgement within 3 s, but
`/dashboard refresh`, `/dashboard rebuild`, and the
`dashboard_channel_id` channel move can await a 1000-message search,
deletions, and the serialized executor before replying. The router
now defers ephemeral **after authorization, before dispatch** for
those commands, and answers by `editReply` thereafter; every other
command still answers with a single direct reply. The deferral is
deliberate in its placement: authorizing first keeps a denial a
single ephemeral reply (no deferral spent on a caller who was never
allowed in), and deferring before dispatch keeps the 3 s budget
independent of how slow the dashboard work is. Tests assert the deferral's invocation order precedes the first
Discord call, that a failure after defer surfaces via exactly one
`editReply`, and that a failure before defer is a single reply.

> **Correction (Issue #11 follow-up, Rune comment 7365522943):** the
> original text here said a failed deferral fell back to a direct
> reply. That was wrong for an expired/ambiguous acknowledgement —
> dispatching after it could run a destructive operation with no
> valid response. A failed defer now **aborts before dispatch** (no
> mutation, no further Discord calls), and a failed reply/editReply
> after dispatch is a **transport failure** (logged, never retried,
> never reported as an operation failure). See the follow-up section
> below.

### P1-R16 — Bound all replies to 2000 UTF-16 units (D-P1-29)

List truncation capped lines at 50 but never enforced Discord's
2000 UTF-16 content limit, and the service permits 4000-char values,
so `/config view` and `/config set` could exceed it. Every reply now
passes through one bounded `respond()` path: `truncateText` with a
2000-unit budget, code-point safe (a surrogate pair is never split;
a grapheme cluster may be — the budget is in UTF-16 units because
that is what Discord counts). `truncateLines` drops whole lines
from the end first and truncates only a single over-long line, so
omission counts stay exact: kept lines + omitted lines = the total
in the window. `/config view` (all keys) caps each value at 100
chars before the line budget applies; `/config set` confirms a
value longer than 200 chars without echoing it. Bounding happens
before the edit is attempted, so a committed mutation can never
report false failure because its confirmation was too long to send.
Tests cover a 4000-char single-key view, a 15-broadcast emoji list
with an exact omission count and no split surrogates, and a
4000-char set that still stores.

### P1-R17 — Fail closed on guild and member (D-P1-30)

Two holes: `resolveActorTier` could grant moderator when the guild
had no owner (`guildOwnerId === null`) and the caller held a
matching role, and the router never checked
`interaction.guildId` against `ctx.guildId`. A null guild owner now
resolves to member immediately, before any role check — roles
without a guild prove nothing. A foreign guild is denied and
audited with reason `foreign-guild` before the tier gate runs. And
malformed option extraction can no longer bypass the denial audit:
the router determines the required tier and writes the denial audit
with non-throwing option reads first; strict option parsing happens
only after authorization passes. A member with broken options is
denied and audited with the command falling back to its bare name;
an owner with broken options gets the generic safe error and no
denial row. Tests cover all four cases.

### P1-R18 — Strict validation in the shared service (D-P1-31)

`validateConfigValue` lived only in the slash handler, so any other
writer could store an unvalidated value. It moved to
`src/config/settings-validation.ts` as `validateSettingValue` and
the service is now the single enforcement point: `set`,
`setWithRenderEnqueue`, and `authorizeAndValidate` all run it, with
authorization checked **before** validation (a member with a bad
value gets a denial, not a validation hint). The strict rules cover
`branding_color` (hex `#rrggbb` only — the renderer's
`parseAccentColor` is deliberately lenient and falls back to a
default, so it cannot be the validator), plus the existing
URL/timezone/integer/boolean/JSON rules. Malformed actors are
rejected safely (`requireWriter`: audited as `'unknown'`,
`NotAuthorizedError`). Audit entries never carry the value, and
validation errors name the key and the rule, never the rejected
value — including the timezone error, which no longer echoes its
input. The strict per-key rules run before the generic shape
checks, so the more specific error wins (an empty branding name is
"1–100 characters", not "non-empty").

### P1-R18 atomicity — D-P1-26 (owner-approved Dec 2, 2026; supersedes D-P1-21)

The owner chose atomic: the settings write, its audit entry, and
the dashboard-edit enqueue land in **one transaction**. The seam is
`SettingsService.setWithRenderEnqueue(key, value, actor, enqueue)`:
the service opens one `db.transaction`, applies the write and its
audit inside it, then runs the caller-supplied enqueue step inside
the same transaction. better-sqlite3 nests transactions as
savepoints, so an enqueue step that opens its own transaction still
holds — and a throwing enqueue rolls the setting and its audit
entry back. The service does not know about the outbox; the handler
supplies the step and wakes the dispatcher only after the
transaction commits, never inside it. The 5-minute tick remains a
fallback for other failure modes (a lost wake, a crashed dispatch);
it is no longer the cover for this window. A regression test proves
both directions: a throwing enqueue leaves the old value, no new
audit row, and no job; the happy path enqueues exactly one job
with reason `config:<key>`.

### P1-R19 — Partial moves and the refresh gate (D-P1-27)

A channel move could commit the setting before the destination
create failed, yet the reply always said the setting was unchanged.
`changeChannel` now returns `partialMove: true` on that path
(setting moved, old dashboard deleted, destination create failed),
and the reply says so — naming the new channel and pointing at
`/dashboard rebuild` to finish the move — instead of claiming
nothing changed. The durable barrier
(`change-channel-delete-in-progress`) stands, so nothing automatic
will create in the new channel until an admin resolves it.

Refresh's adminRetry semantics were the second half of the finding.
`refresh()` now calls `ensureDashboard()` with **no** adminRetry
(D-P1-27): a refresh never bypasses an unresolved ambiguous
create/destructive barrier to post a fresh message. Verified
outcomes still resolve create-intent gates — a fetched-hash no-op
proves the stored dashboard is live, and a single-candidate adopt
is a verified recovery — but anything else reports needs-review
`review-gate` and leaves the barrier in place. A rebuild, as a
deliberate admin operation, is the path that finishes a partial
move or clears a destructive barrier. `/status` replies set
`allowedMentions: { parse: [] }` at all five reply sites for
uniformity with the admin suite.

### Decisions added

- **D-P1-26 — Atomic set + audit + render enqueue.** Owner-approved
  Dec 2, 2026. Supersedes D-P1-21. See above.
- **D-P1-27 — Refresh never bypasses the review gate for creates.**
  `refresh()` calls `ensureDashboard()` with no adminRetry; verified
  outcomes (fetched-hash no-op, single-candidate adopt) still clear
  create-intent gates. Rationale: refresh is an operator's "make it
  current" action, not a recovery decision — letting it create over
  an unresolved ambiguity would silently choose a dashboard state
  nobody verified, and could resurrect a duplicate after a partial
  move.
- **D-P1-28 — Defer ephemeral after authorization, before dispatch.**
  Rationale: see P1-R15 — the deferral must be independent of the
  work's duration, and a denial must stay a single reply.
- **D-P1-29 — 2000 UTF-16 reply bound on one path.** Rationale: a
  bound enforced in each handler would drift; one `respond()` path
  makes the limit structural, and bounding before the edit keeps a
  committed mutation from reporting false failure.
- **D-P1-30 — Fail closed on missing guild/member and foreign guild.**
  Rationale: a null guild owner means "no guild context", not "no
  owner to compare against" — treating it as a pass would let role
  membership alone confer a tier.
- **D-P1-31 — Strict validation in the shared settings service.**
  Rationale: the service is the only writer every path shares; a
  rule that lives in one handler is a rule the next writer bypasses.

### Owner acceptances recorded

- **Moderator-only `/privacy` accepted** for the current private
  deployment (confirms D-P1-23). The privacy statement, retention,
  and deletion requirements remain in scope for Slice 5.
- **Role mapping D-P1-15 accepted** (guild owner = owner;
  admin/moderator role holders = moderator; no Discord permission
  grants a tier).
- **No `/config unset` for now.** A setting can only be replaced,
  not cleared, from Discord.
- **`privileged_role_ids` grants nothing.** The key is inert; if it
  was meant to confer a tier, that needs a plan correction.

### Tests (Issue #11)

- `test/unit/settings.test.ts` — 7 new tests: authorize-before-
  validation, malformed actor (5 shapes), `branding_color` strict
  accept/reject, sensitive-value audit carries no value, atomicity
  (throwing enqueue rolls back setting + audit; happy path enqueues
  exactly one job and wakes the dispatcher).
- `test/unit/admin-tiers.test.ts` — 1 new test: null guild owner +
  both role IDs resolves to member.
- `test/integration/admin-commands.test.ts` — 16 new tests: deferral
  order (rebuild before first send, refresh before edit), failure
  after defer (one `editReply`), failure before defer (single
  reply), failed deferral fallback — **superseded by the follow-up
  below: the fallback is removed; a failed defer aborts, and
  transport failures are logged, never retried**; 4000-char view bound with the
  setting intact; emoji list bound with exact omission count and no
  split surrogates; foreign guild denied + audited
  (`foreign-guild`); null guild owner denied; malformed options for
  member (denied + audited) and owner (safe error, no denial row);
  `branding_color` set/reject; sensitive-key set never echoes the
  value; handler-level atomicity (throwing outbox stub rolls the
  setting and audit back; happy path enqueues exactly one
  `config:branding_name` job); partial move (setting moved, old
  dashboard deleted, barrier stands; refresh reports `review-gate`
  and leaves the barrier; rebuild finishes the move). 7 existing
  tests converted to the deferral contract (4 dashboard
  refresh/rebuild, 3 channel move).
- `test/unit/dashboard-lifecycle.test.ts` — 4 new tests: refresh
  does not bypass a create barrier (no second send, barrier
  stands); refresh with a verified live dashboard clears a stale
  create barrier; refresh does not clear a rebuild-delete barrier
  (rebuild still resolves it); destination-create failure is a
  partial move with the setting moved.
- `test/unit/discord-client.test.ts` — `allowedMentions` assertions
  added to the `/status` success and denial tests.
- Two existing render-diagnostics tests now write the invalid Twitch
  URL through `SettingsRepository` directly: the service rejects it
  at write time, so the only way such a value can be stored is one
  that predates strict validation — and the renderer's lenient path
  still has to handle it.

### Gates

- `npm test`: **24 files, 412 tests, all passing** (was 384; +28).
- `npx tsc --noEmit`: clean.
- `npx eslint src test`: clean.
- `npx prettier --check .`: clean.
- `npm run build`: clean.
- Migration 001 and `docs/schema.md` untouched (verified with
  `git status` / `git diff` before reporting).

### Corrective follow-up — Issue #11 (Rune comment 7365522943)

Rune reviewed `cbcc8d1` (CI run #31 green) and accepted the D-P1-26
atomic transaction, the refresh adminRetry removal, and the
partial-move reporting. Five items remained; all five are addressed
here. Slice 5 remains on hold, and no schema change, Phase 2 work,
or production deployment is included.

#### R15 — A failed defer aborts; transport failures are not operation failures (D-P1-32)

The Issue #11 deferral fell back to a direct reply when `deferReply`
threw. That fallback is removed. An expired or ambiguous
acknowledgement must not run (possibly destructive) work with no
valid response channel, so a failed defer now **aborts before
dispatch**: no mutation, no further Discord calls, only a warn log.
The router is restructured so the two error kinds can never be
confused: dispatch errors are caught in one place and answered with
exactly one error reply, while the response itself goes through
`respondOnce`, which catches a rejecting `reply`/`editReply`,
logs it as a transport failure, and stops — never a second attempt,
never a "something went wrong" for an operation that may already
have committed. Denials use the same path, so a denial reply that
fails transport cannot escape to the client-level catch and be
retried there either.

Tests replace the old fallback test with a no-mutation test (a
`/dashboard rebuild` with a rejecting `deferReply`: no delete, no
send, the stored dashboard still `1000`, no reply at all) and add
transport-failure tests (a rejecting `reply` on a fast command and
a rejecting `editReply` after a committed rebuild: exactly one
attempt each, the rebuild's delete + send still land, no crash).

#### R16 — The header is part of the line budget (D-P1-33)

`truncateLines` budgeted the lines to 2000 and the caller then
prepended a header, so `respond()` truncated the tail — and the
omission indicator's count no longer matched what was shown. The
function now takes the header and budgets `(2000 − header length)`:
the omission count accounts for the header, and `respond()`'s
truncate is a backstop that never fires for a list reply. All three
callers (templates, upcoming, settings) pass their header in.

Tests assert the exact boundary: 17 lines whose kept 16 + header +
indicator land on **exactly 2000** UTF-16 units, with the omission
count exactly 1 and kept + omitted = the window total. (The
arithmetic in the test comment is exact — including that the
locale renders the date as `Mon, Dec 7`, with the comma.)

#### R17 — An absent member is explicitly rejected (D-P1-34)

`actorFromInteraction` still granted owner when `member` was null
but the user ID matched the guild owner: without a member object
the caller cannot prove they ARE the guild owner, only that the
IDs match. `InteractionActor` gains `memberPresent`, set from
`interaction.member !== null`, and `resolveActorTier` returns
`member` when it is false — before the guild-owner comparison and
before any role check. (The existing null-`guildOwnerId` → member
rule stays.)

Tests: a resolver test (absent member + matching owner ID →
member), an `actorFromInteraction` test (`memberPresent: false`),
and a router test (owner-ID caller with no member is denied with
`insufficient-tier` and audited).

#### R18 — Type guard before validation; callback contract; shared render classification (D-P1-35)

`validateSettingValue` ran before the runtime string guard, so a
null/non-string value could throw a bare TypeError
(`value.trim()`) instead of a clean rejection.
`authorizeAndValidate` now takes `value: unknown` and guards its
type **after authorization, before validation**: a non-string is a
`ValidationError` ("must be a string"), never a TypeError. The
strict rules still run before the generic shape checks, so the
more specific error still wins for string values.

`setWithRenderEnqueue`'s TSDoc now states its callback contract:
the enqueue step MUST be synchronous and MUST write through the
same database connection the service was constructed with — an
async callback cannot be awaited inside a synchronous
better-sqlite3 transaction, and a different connection's writes
would not roll back with it. Both violations would silently break
D-P1-26, so the contract is documented where the only caller can
see it; there is no cheap runtime check for "same connection".

The render-affecting classification moved out of the command
handler into the shared settings layer (`RENDER_AFFECTING_KEYS` +
`isRenderAffecting` in `src/config/settings.ts`): the set is a
property of the keys, so every writer that must enqueue after
changing one consults the same list. The handler now calls
`isRenderAffecting(key)`.

Tests: direct service calls (`set` and `setWithRenderEnqueue`)
with null/number/object/array/boolean values assert a clean
`ValidationError`, no write, no audit row, and — for the enqueue
variant — the step never runs.

#### Executor timing flake — deterministic drain test

The `stop()` drain test used fixed 5/10/30 ms sleeps and flaked
once under full-suite load. There is no evidence of a behaviour
bug — only a timing-sensitive test — so the executor is untouched.
The test now gates the in-flight operation on a promise the test
controls and asserts `stop()` has not resolved while the gate is
pending, with microtask flushes instead of sleeps: nothing on
that path is time-based, so the assertion is deterministic. The
other sleep-based executor tests are unchanged (they order
operations with `Promise.all`, not wall-clock assumptions).

#### Decisions added (follow-up)

- **D-P1-32 — A failed defer aborts; transport failures are not
  operation failures.** Rationale: dispatching after a failed
  acknowledgement risks destructive work nobody can observe or
  answer for; and a failed response after a committed mutation is
  a transport problem, so retrying or reporting failure would
  either double-reply or lie about the operation's outcome.
- **D-P1-33 — The header is part of the line budget.** Rationale:
  a bound that excludes the header is not a bound on the reply;
  the omission count must describe what was actually shown.
- **D-P1-34 — An absent member resolves to member.** Rationale: a
  matching user ID without a member object is an unproven claim
  of ownership, and ownership is the tier that guards security
  configuration.
- **D-P1-35 — Type guard before validation; documented callback
  contract; shared render classification.** Rationale: a validator
  that assumes a string must never be the first thing a null
  touches; an unenforceable atomicity precondition must be written
  down where its caller reads it; and a classification every
  writer needs belongs to the shared layer, not one handler.

#### Tests (Issue #11 follow-up)

- `test/integration/admin-commands.test.ts` — 5 new tests: failed
  defer aborts a rebuild (no mutation, no reply); rejecting
  `reply` (one attempt, no crash, no second reply); rejecting
  `editReply` after a committed rebuild (one attempt, delete +
  send still land); absent member with the guild owner's user ID
  denied + audited; `/schedule list` lands on exactly 2000 units
  with an exact omission count of 1. The old defer-fallback test
  is replaced, not kept alongside.
- `test/unit/admin-tiers.test.ts` — 2 new tests: absent member +
  matching owner ID resolves to member (resolver and
  `actorFromInteraction`); all 7 existing `InteractionActor`
  literals updated with `memberPresent: true`.
- `test/unit/settings.test.ts` — 2 new tests: `set` and
  `setWithRenderEnqueue` reject null/non-string values as a clean
  `ValidationError` with no write, no audit row, and no enqueue
  step run.
- `test/unit/lifecycle-executor.test.ts` — the `stop()` drain test
  rewritten gate-based with no sleeps; executor untouched.

#### Gates after the follow-up commit

- `npm test`: **24 files, 420 tests, all passing** (was 412; +8),
  run twice (second run: same count, all passing).
- `npx tsc --noEmit`: clean.
- `npx eslint src test`: clean.
- `npx prettier --check .`: clean.
- `npm run build`: clean.
- Migration 001 and `docs/schema.md` untouched (verified with
  `git status` / `git diff` before reporting).

### Open items

- **CI evidence is the parent's job.** The subagent cannot run the
  live-browser CI check; the next run on this branch needs
  verification before Rune's review.
- **No live Discord verification** — Slice 6 test-guild run, as
  before.
- **The executor `stop()` timing flake is fixed by this follow-up**
  (gate-based drain test, no sleeps; executor untouched).

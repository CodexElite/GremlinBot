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
- **`/status` replies do not set `allowedMentions`.** Its replies
  render only fixed status text (no user-controlled content can
  carry a mention), so this was left untouched as out of scope.
  If Rune wants strict P1-30 uniformity there, it is a two-line
  change in `src/discord/client.ts`.
- **No way to clear a setting value via `/config set`.** The
  settings service rejects empty strings, so a branding value (for
  example) cannot be unset from Discord — it can only be replaced.
  An unset mechanism needs an owner decision (a `/config unset`
  subcommand, or an explicit sentinel) in a later slice.
- **`privileged_role_ids` has no defined meaning.** It is an
  R2-002.3 minimum key that nothing in the code consults. If it was
  meant to confer a tier, that needs a plan correction (D-P1-15
  notes this for Rune).
- **Registration re-PUTs the whole command set on every start.**
  Discord allows 200 command creations per day; a restart storm
  could in theory approach that, but the PUT is idempotent and
  startup is the only caller.

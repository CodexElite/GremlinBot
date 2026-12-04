# AGENTS.md — GremlinBot engineering standards

This file binds every developer working in this repository,
including the incoming Codex developer. It states the standards and
constraints that survived Phase 0 and Phase 1 review. The Product
Owner approves changes to the rules themselves; a single change
does not get to relax them.

## 1. The gate pattern

- **Documentation/spec approved before code.** A slice starts
  from an approved plan (or an approved amendment to it), not
  from a conversation.
- **Each slice is reported back and independently reviewed
  before the next starts.** The reviewer (Rune) opens findings
  as issues; findings are dispositioned in the slice record and
  the Phase 1 report, like-for-like. A finding is never silently
  dropped, and a slice is never marked accepted by its author.
- **No Phase 2, production, or Raspberry Pi work without
  explicit Product Owner authorization.** Anything Twitch-shaped
  (EventSub, token lifecycle, Helix, announcements, recaps, the
  general outbox dispatcher) is refused at the slice boundary
  and recorded. Phase 2 development transitions to Codex
  following formal Phase 1 acceptance — with its own explicit
  authorization, which has not been granted yet.

## 2. Documentation standard (permanent, from Issue #10)

Documentation must explain **why**, not just what, so a future
developer understands the engineering reasoning. Update
documentation alongside code changes; TSDoc on public contracts.
Do not treat comment density as a quality metric. If a decision's
reasoning is not written down, that is a documentation gap —
record it rather than guessing.

## 3. The frozen schema

Migration 001 is exactly 13 tables (`docs/schema.md` is the
authoritative source; migration 001 is generated from it and is
forward-only). **Never edit migration 001.** A genuinely missing
column goes through `docs/schema.md` plus a new numbered
migration with reviewer notice (D-P1-06). No schema change without
Product Owner approval.

## 4. Security invariants — fail closed, always

- **Unknown = blocking.** Missing/invalid settings, missing
  tombstone key, corrupt ledger, unfinished purge, standing
  restore marker, unreadable backup inventory, ambiguous edit
  outcome — refuse or park `needs_review`, never proceed on an
  assumption.
- **Authorization is server-side, on every invocation, before
  validation.** Tier resolution: guild owner → owner; holding
  `admin_role_id` OR `moderator_role_id` → moderator; everyone
  else → member (D-P1-15). No Discord permission grants a tier.
  Denials are audited with actor ID + command + timestamp only.
- **Settings are the single write path.** `SettingsService` is
  the only way settings change; per-key authorization and strict
  validation live there. Rejected writes are audited without
  values.
- **No secrets in the repo, logs, or Discord output.** `.env` is
  git-ignored; `.env.example` lists names only. The logger
  redacts secrets. Tombstone entries carry HMAC hashes, never raw
  identifiers. Purge replies carry hash + counts only.
- **Allowed mentions are explicit on every outbound message.**
  Default parses none; `@everyone`/`@here` never.
- **All admin replies are ephemeral**, bounded to 2000 UTF-16
  units. A failed `deferReply` aborts before dispatch — no
  mutation without a valid acknowledgement.
- **No exactly-once promise.** Ambiguous outcomes park
  `needs_review`; never blindly retry a Discord mutation.
- **The deletion record is indestructible by design.** No code
  path deletes the tombstone ledger or its sentinel (D-P1-60).
  Do not add one. If any required tombstone key is missing, publishing
  stays refused (D-P1-55) — acknowledgement is a marker only,
  never a way back to publishing.
- **Never weaken an approved privacy or security guarantee**
  without explicit Product Owner authorization, recorded as a
  D-P1-xx decision **before** the change lands. If a fix would
  alter plan-approved behaviour — including replacing a
  regression test's expectation — stop and get the owner's
  decision first.

## 5. Testing discipline

- **Gates before any review submission:** `npm test`,
  `npx tsc --noEmit`, `npx eslint src test`,
  `npx prettier --check .`, `npm run build` — all clean. Vitest
  does **not** typecheck; run `tsc` separately. TypeScript runs
  with `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes`.
- **Clock injection.** Time-dependent logic never reads the wall
  clock directly — a clock is injected (Spec §9).
- **Test against the real response shape, not the outbound
  echo.** Discord's GET responses enrich components (sequential
  `id`s, materialised defaults) — a test that only ever sees the
  outbound echo proves nothing about the live compare (Issue
  #14, D-P1-64). Tests touching fetched Discord payloads must
  use Discord-shaped responses
  (`discordShapedResponses` / `toDiscordResponseShape`).
- **Timing tests are gate-based, never fixed sleeps.** If a
  timing test flakes under load, investigate mechanistically —
  condition waiting, not longer sleeps — and record it rather
  than dismissing it.
- **A bug found manually gets a failing automated test before
  the fix**, where the layer allows it. Verify new tests with a
  negative control: run them with the fix stashed and confirm
  they fail.
- **External services are never called in automated tests.**
  Discord and Twitch are mocked from recorded payload shapes;
  fixtures use invented IDs and titles only (Spec §9).
- **Fake tokens in tests** are written as `'x'.repeat(59)`,
  never as a quoted token-looking literal.

## 6. Workflow files are Product Owner-controlled

Do not modify `.github/workflows/*` without explicit Product
Owner approval, and do not attempt to bypass that control. CI
status is read from the Actions tab / commit page, never assumed
from a local run. Strider's sandbox historically blocked `npm audit` (registry
403). Codex must attempt the audit where available, report any actual
restriction, and verify the CI audit gate.

## 7. Deployment rules

- **Docker Linux runtime only** for any acceptance or live run.
  The OS publisher lock and the backup/purge exclusion lock both
  depend on Linux kernel `flock` (util-linux); native
  `npm start` on Windows cannot hold either lock.
- **Never `docker compose down -v`.** It deletes the data and
  backup volumes. The update sequence is `down` (no `-v`) then
  `up --build -d`.
- **Never run two instances.** The kernel publisher lock refusing
  a second start is correct behaviour — find and stop the other
  process; do not delete the lock file.
- **Never delete `restore-pending.json` by hand.** A failed
  restore gate means the bot refuses to start for a reason.
- **Never delete backup files to make a check pass.** Backup
  expiry is verified against the recorded inventory, not
  assumed from a date.

## 8. Honesty rules

- **Do not mark a test passed unless it was actually run.**
  State plainly what could not be verified in the current environment
  (Docker, registry audit, or CI access).
- **Correct earlier over-claims plainly** rather than burying
  them. A corrected failure is never presented as a
  first-attempt pass.
- **Distinguish proposed from implemented.** Never present a
  plan as shipped.
- **Do not invent evidence.** Where per-check detail is not on
  record, say so plainly instead of inventing times, IDs,
  filenames, or readings.

## 9. Recovery and release boundaries

External live database snapshots must hold `backup-purge.lock` for the
entire WAL-safe snapshot operation, or be taken with all writers stopped.
Treat temporary snapshots and safety copies as sensitive data; remove them
securely when no longer required, subject to the retention policy.
Issue #16 (Terms of Service and Discord verification) is deferred.
Formal acceptance and baseline tagging require explicit Product Owner
approval after independent QA review. Phase 2 requires separate authorization.

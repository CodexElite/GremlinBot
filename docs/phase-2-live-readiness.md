# Phase 2 Step 1 — private live readiness

Issue #39; reviewed baseline `1b4241597083bd2eeae72dad381a15928271fe8c` (PR #38).
The Product Owner confirmed the Raspberry Pi runtime, both encrypted vaults
dismounted, and continued use of the existing private test guild on
2026-12-10. These are attestations, not operational test results.
Issue #16 remains deferred. No live activation is authorized.

## Integration gaps

| Existing boundary | Missing integration |
| --- | --- |
| `src/index.ts` | Twitch lifecycle, EventSub health, announcement dispatcher scheduling and shutdown |
| `src/twitch/auth.ts`, `helix.ts`, `eventsub.ts` | Real transport adapters; explicit authorized activation boundary, not simulated-provider impersonation |
| `src/twitch/stream-state.ts`, `stream-session.ts`, `operation.ts`, `token-store.ts`, `credential-guard.ts` | Compose existing state, cancellation, token and privacy boundaries into runtime |
| `src/modules/publications/announcement-dispatcher.ts` | Live Discord send/history adapter and lifecycle wiring; preserve fencing and ambiguous-delivery handling |
| `src/twitch/oauth-loopback.ts`, `docker-compose.yml` | Owner-run callback reachability; no published ports in current Compose |
| `src/scripts/deployment-guard.ts`, `src/core/deployment-guard.ts` | Existing guard requires owner-run verification on Pi, not replacement |

These are baseline gaps, not a claim about subsequent implementation PRs.
Preserve the existing safeguards and PR #38 retry bounds.

## Owner checklist

- [ ] Verify Pi Linux Docker, compatible target architecture, host Node 24
  guard build and exact reviewed image.
- [ ] Keep both vaults dismounted during development. Verify with dummy
  canaries that the dedicated runtime identity can read its required
  credentials and development agents cannot, including through SSH,
  same-account access, Docker socket/group, sudo, database or backups.
  Record only pass/fail; no real credentials in agent context.
- [ ] Confirm private guild and application binding locally. Guilds intent
  only; bot and applications.commands scopes. Verify View Channel, Send
  Messages, Embed Links and Read Message History as applicable to intended
  channels, channel overrides and owner/mod/member authority. No Administrator
  grant merely for convenience.
- [ ] Review the Phase 2 privacy draft independently and obtain owner approval
  before collection; do not publish the draft as the current statement.
- [ ] Leave Twitch variables in `.env.example` unset. Through the authorized
  settings service, explicitly verify collection, live announcements, late
  announcements, mentions and recaps disabled before activation. These are
  recommended safe preparation values, not claims about stored defaults.
  Collection, feature flags, mentions and late announcements are owner-only;
  live announcements and recaps retain existing moderator policy.
- [ ] Verify healthy tombstone protection and existing publication fences.
- [ ] Follow the external Linux guard in
  [backup and restore](backup-and-restore.md#deployment-and-snapshot-guard-issue-35-design-implementation).
  With dummy data verify quiescence, prevention of automatic restarts,
  lock continuity, exact image capability, integrity/checksum/protocol
  checks and fail-closed outcomes. Preserve volumes and restore markers.
  No rebuild after verification and no start without separate approval.
- [ ] Before any real OAuth exchange, verify owner-only execution and browser
  reachability of the exact registered redirect
  `http://localhost:43821/oauth/callback` (listener binds 127.0.0.1).
  Do not broaden listener exposure. Verify confidential S256 flow and
  revocation/subscription cleanup only under separate authorization.
- [ ] Record safe evidence against the
  [requirements matrix](phase-2-requirements-to-tests.md), especially
  P2-02, P2-02a, P2-13 and P2-14. Do not mark unexecuted tests passed.

## Disposition

The PO approved the readiness assessment in conversation. The six
architectural decisions recorded in #33/#35 remain binding; see the
[safeguards design](phase-2-live-integration-safeguards.md).
Existing implementation authorization gates remain in force. Under P2-D02,
provider-side verification is required before Slice 1 unless the proposed
amendment receives Rune's independent review and PO approval as required by the
[Phase 2 plan](phase-2-plan.md). That amendment
changes only verification timing. Explicit PO authorization to begin Slice 1
is required in either case.
Live activation remains blocked
until runtime isolation, OAuth path, guild permissions, guard verification
and privacy approval are demonstrated. Before collection, verify that retention
catches up overdue records at startup and that person purge cannot reset the
approved terminal-failure retention clock. No provider calls or real
credentials were used in this review. No runtime code changes or fresh
test results are claimed. Step 2 merge remains subject to Step 1 verification
and PO approval.

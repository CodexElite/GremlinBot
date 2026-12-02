# Project Backlog

Implementation backlog for the Saber Lounge Bot. Phase 2 and all post-MVP
modules remain **unauthorized** — they are listed here only so nothing is
lost, not as approval to build them.

## Final-review implementation acceptance criteria

Recorded from the final technical review (November 30, 2026). These may be
recorded in the backlog and acceptance test matrix; no further specification
rewrite was requested. Spec v0.2 + Addendum R2 remain the technical baseline.

| #   | Criterion                                                                                                                                                                            | Phase gate                                  | Status                                                                                                        | Test                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| F-1 | Supplement DB epoch fencing with an OS-level exclusive publisher lock for the single-host deployment. Account for the race between ownership verification and external API dispatch. | Phase 0                                     | Implemented in Phase 0                                                                                        | `test/integration/os-lock.test.ts`, `test/recovery/race-window.test.ts` |
| F-2 | Preserve shared operational records during personal-data deletion by anonymizing attribution fields where appropriate.                                                               | Phase 1 (privacy/deletion procedures)       | Backlog — deletion procedures are a Phase 1 deliverable (Spec §7, docs/privacy.md)                            | To be assigned at Phase 1 gate                                          |
| F-3 | Use keyed HMAC deletion tombstones, coordinate deletion with active dispatch, and verify actual backup expiration.                                                                   | Phase 1 (privacy/deletion procedures)       | Backlog — tombstone design is specified in Addendum §A6 (hash-only); keyed-HMAC strengthening is Phase 1 work | To be assigned at Phase 1 gate                                          |
| F-4 | Recognize exhausted channel history as a completed reconciliation search.                                                                                                            | Phase 2 (outbox reconciliation)             | Backlog — reconciliation is Phase 2; R2-005 defines the search boundary, F-4 adds the exhausted-history case  | To be assigned at Phase 2 gate                                          |
| F-5 | Serialize dashboard edits per guild to prevent out-of-order completion.                                                                                                              | Phase 1 (dashboard)                         | Backlog — dashboard edits are Phase 1; R2-007 coalescing is specified, F-5 adds per-guild edit serialization  | To be assigned at Phase 1 gate                                          |
| F-6 | Assign acceptance tests to their applicable phase gates.                                                                                                                             | Phase 0 (this document + acceptance matrix) | Implemented in Phase 0                                                                                        | `docs/acceptance-matrix.md`                                             |

## Phase 0 — done (this skeleton)

- Repo, TypeScript strict tooling, ESLint + Prettier, Vitest
- Frozen schema (docs/schema.md) + migration 001 (13 tables)
- Settings registry with per-setting authorization (R2-002)
- DB epoch fencing + OS publisher lock (R2-001 + F-1)
- Validated env loading, structured JSON logging with redaction
- Discord client (Guilds intent only) + guild-scoped /status
- Multi-stage Dockerfile, docker-compose.yml, HEALTHCHECK (R2-008)
- GitHub Actions CI (lint, typecheck, tests, audit, licence inventory, Docker build)
- Backlog + acceptance matrix (this document and docs/acceptance-matrix.md)

## Phase 1 — authorized Dec 2, 2026 (Phase 0 formally accepted; Issues #1–#5 closed)

Dashboard, schedule services/commands, Components V2 persistent dashboard,
settings commands, privacy statement (docs/privacy.md), deletion procedures
(F-2, F-3), dashboard edit serialization (F-5). Implementation plan:
`docs/phase-1-plan.md` (traceability P1-01–P1-34, six-slice sequence,
acceptance gate, testing strategy). Owner decisions 1–4 approved
Dec 2, 2026 (anonymization, GitHub Pages privacy host, `/owner`
purge-only, versioned fail-closed tombstone key); dashboard-uniqueness
(P1-31, P1-32) and interrupted-purge recovery (P1-33, P1-34)
clarifications added for final plan acceptance. Phase 1 report goes to
independent review before Phase 2 starts.

## Phase 2 — NOT authorized

EventSub WebSocket, user-token lifecycle, idempotency ledger use, transactional
outbox dispatcher, go-live announcement, startup reconciliation (F-4).
Requires its own explicit authorization after the Phase 1 report.

## Post-MVP — NOT authorized

Additional publications, daily posts, community engagement, wellness
check-ins, support/subathon tracking. Each needs its own short spec and
approval before it is built.

## Open decisions (Spec §12)

1. Bot identity — RESOLVED by Product Owner authorization (Nov 30, 2026):
   create a NEW Discord bot application; maintain SaberLoungeGremlin during
   development.
2. Channels and roles — to be supplied at Phase 1 (IDs in configuration).
3. Live ping — default if unanswered: no ping, announcement only.
4. Recap depth — MVP: broadcast facts only.
5. Branding assets — defaults can ship in Phase 1, restyled via config.
6. Schedule confirmation — Mon/Wed/Fri pattern assumed; times to confirm
   when the schedule is first loaded.

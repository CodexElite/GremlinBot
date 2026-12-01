# Acceptance Test Matrix

Maps every acceptance criterion and review condition to its phase gate, the
test that proves it, and its Phase 0 status. Tests are Vitest suites run by
`npm test` (single command) and in CI. External services are never called in
automated tests — Discord and Twitch are mocked or stubbed.

## MVP acceptance criteria (Spec §1) — phase gates

| #   | Criterion                                                                     | Gate    | Phase 0 status                                                                                                                               | Test                                                                                                              |
| --- | ----------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Schedule edit updates the existing dashboard message in place within 10s      | Phase 1 | Not yet — no dashboard in Phase 0                                                                                                            | Phase 1                                                                                                           |
| 2   | One go-live announcement even if EventSub delivers twice                      | Phase 2 | Not yet — no EventSub in Phase 0                                                                                                             | Phase 2                                                                                                           |
| 3   | One recap with correct duration + VOD link when provided                      | Phase 3 | Not yet                                                                                                                                      | Phase 3                                                                                                           |
| 4   | Kill/restart mid-stream loses nothing, reattaches, no re-announce             | Phase 2 | Not yet                                                                                                                                      | Phase 2                                                                                                           |
| 5   | Non-admin cannot run admin commands; attempt is logged                        | Phase 1 | Partial — settings-service policy enforcement tested in Phase 0; command-level check is Phase 1                                              | `test/unit/settings.test.ts`                                                                                      |
| 6   | Config changes (channels, branding, timezone) take effect without code change | Phase 1 | Partial — settings registry + service in Phase 0                                                                                             | `test/unit/settings.test.ts`                                                                                      |
| 7   | `docker compose up` on a clean machine using only documented env vars         | Phase 0 | **Not verified in this environment** — no Docker installed here; Dockerfile/compose verified by inspection only. Must be run on Joshua's PC. | Manual (Phase 0 exit check)                                                                                       |
| 8   | No secret in repo, database plaintext, logs, or Discord messages              | Phase 0 | Implemented + tested                                                                                                                         | `test/unit/logger.test.ts`, `.env.example` names only, `.gitignore`                                               |
| 9   | Crash after Discord accepts, before persistence → no duplicate on restart     | Phase 2 | Not yet — outbox dispatcher is Phase 2; reconciliation rules specified (A5)                                                                  | Phase 2                                                                                                           |
| 10  | Second copy against same DB produces no duplicate publications                | Phase 0 | Implemented + tested (lock layer)                                                                                                            | `test/integration/instance-lock.test.ts`, `test/integration/os-lock.test.ts`, `test/recovery/race-window.test.ts` |
| 11  | Dashboard render changing only last-updated time triggers no Discord edit     | Phase 1 | Partial — hash helper implemented + tested in Phase 0; dashboard use is Phase 1                                                              | `test/unit/payload-hash.test.ts`                                                                                  |

## Addendum R2 conditions — phase gates

| ID     | Condition                                                                                  | Gate    | Phase 0 status                                                                           | Test                                                                          |
| ------ | ------------------------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| R2-001 | Epoch-fenced single-instance lock, verify before dispatch, terminal loss, resume detection | Phase 0 | Implemented                                                                              | `test/integration/instance-lock.test.ts`, `test/recovery/race-window.test.ts` |
| R2-002 | Per-setting authorization, single write path, rejected writes audited                      | Phase 0 | Implemented                                                                              | `test/unit/settings.test.ts`                                                  |
| R2-003 | One frozen authoritative schema before migration 001                                       | Phase 0 | Implemented                                                                              | `test/integration/migration.test.ts`, `docs/schema.md`                        |
| R2-004 | OAuth state/redirect/loopback/timeout hardening                                            | Phase 2 | Specified only — setup tool is Phase 2                                                   | Phase 2                                                                       |
| R2-005 | Bounded reconciliation, uncertainty → needs_review                                         | Phase 2 | Specified only — dispatcher is Phase 2                                                   | Phase 2                                                                       |
| R2-006 | Deletion covering rows, jobs, logs, backups                                                | Phase 1 | Specified only — procedures + privacy statement are Phase 1                              | Phase 1                                                                       |
| R2-007 | Dashboard job coalescing, payload regenerated at dispatch                                  | Phase 1 | Partial — schema rule implemented; dispatcher is Phase 1                                 | `test/integration/migration.test.ts` (unique index)                           |
| R2-008 | Measurable HEALTHCHECK, persistent backup storage                                          | Phase 0 | Implemented (health signal + script + compose volumes); Docker runtime not verified here | `test/recovery/health.test.ts`, manual Docker check                           |

## Final-review criteria — phase gates (see docs/backlog.md)

| ID  | Criterion                                                                             | Gate    | Phase 0 status            | Test                                                                    |
| --- | ------------------------------------------------------------------------------------- | ------- | ------------------------- | ----------------------------------------------------------------------- |
| F-1 | OS-level exclusive publisher lock + dispatch race accounted for                       | Phase 0 | Implemented               | `test/integration/os-lock.test.ts`, `test/recovery/race-window.test.ts` |
| F-2 | Anonymize attribution fields on personal-data deletion                                | Phase 1 | Backlog                   | Phase 1                                                                 |
| F-3 | Keyed HMAC tombstones, deletion/dispatch coordination, backup-expiration verification | Phase 1 | Backlog                   | Phase 1                                                                 |
| F-4 | Exhausted channel history = completed reconciliation search                           | Phase 2 | Backlog                   | Phase 2                                                                 |
| F-5 | Serialize dashboard edits per guild                                                   | Phase 1 | Backlog                   | Phase 1                                                                 |
| F-6 | Acceptance tests assigned to phase gates                                              | Phase 0 | Implemented — this matrix | —                                                                       |

## Resilience matrix (Spec §9) — Phase 0 applicability

Implemented in Phase 0: instance-lock takeover, resumed-owner detection,
dispatch-race fencing, health-signal staleness, OS-lock exclusivity.
Deferred to their phases: crash-window reconciliation, token expiration,
reconnect, duplicate delivery, missed-event recovery, backup/restore drill,
migration rollback rehearsal (all require Phase 1/2 components).

# Phase 2 Slice 4 — commands, privacy and exit evidence

Baseline `a4fc18221b51da30087bea7d8e28fea716c5e567` and [Issue #29](https://github.com/CodexElite/GremlinBot/issues/29). Slice 4 implementation merged via PR #30 (`db64317`); independent QA and Product Owner acceptance remain pending.

| Requirement | Implementation and verification                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-04       | Retain the accepted guard and restore token-clear ordering. Exercise the existing failed-revoke, stale credential, and supported restore regressions in the full suite.                                                                                                                                                                                                                                                    |
| P2-11       | Queue manual announcements and run retention through the publisher's existing exclusion boundary. The publication worker retains its epoch, cancellation, and tombstone checks. Run the accepted purge, restore, and ownership-loss tests.                                                                                                                                                                                 |
| P2-12       | A guild-scoped, moderator-or-owner `/announce message` defers ephemerally before queueing. The reservation and job are atomic, keyed by the Discord interaction ID, and pin the configured channel. Reply and audit hide the requested text. A dummy Discord-shaped delivery proves manual announcements cannot ping. Automatic delivery may name a single owner-selected allowlisted role with no other allowed mentions. |
| P2-13       | Prune delivered jobs and published records after a fixed 90-day cutoff, using the recorded publication time where available. Preserve uncertain claims and associated stream and reservation evidence. Keep existing audit, receipt, backup and stream rules, including the stream's explicit UTC calendar-month cutoff. The [unpublished privacy draft](phase-2-privacy-draft.md) requires independent review.            |
| P2-14       | The automated recovery suite covers criterion 9 with the before-POST claim and accepted-before-persist injections from Slice 3. Criteria 2 and 4 have simulated regression evidence. The live private Docker test-guild checks remain pending separate authorization and cannot be inferred from automated results.                                                                                                        |

### Operator evidence still required

- Criterion 2: in the private Docker test guild, exercise duplicate delivery, record the bot's single announcement and the matching durable publication, and verify the second receipt does not create a second intent.
- Criterion 4: restart the authorized test instance while the broadcaster is still live. Verify same dashboard message identity, recovered live projection and no additional announcement. Record only nonsecret IDs, times, and results.
- Both checks require reviewed live-integration authorization, runtime credential isolation and delivery, and live OAuth compatibility disposition. This candidate installs no live publication or Twitch provider. No private-guild provider calls or deployment were performed.

### Product Owner decisions before live integration

The [live-integration safeguards design](phase-2-live-integration-safeguards.md) proposes the read-only recovery, external rollback guard and terminal manual-announcement disposition. It is a design-only document, not implementation or authorization.

The [Slice 3 privacy dispositions](phase-2-slice-3.md#follow-up-privacy-dispositions) still apply. An unsettled send can prevent startup when an interrupted purge or restore marker blocks ordinary recheck. Keep the gate closed. A proposed recovery design would use a separately authorized read-only history adapter under the existing ownership and purge exclusion rules, retain evidence until one exact outcome is established, and refuse publication during the procedure. Rune and the Product Owner need to approve the permitted external reads, operator authority and verifiable outcomes before that path is implemented or used.

An older binary can erase an unsettled send's claim and publication reservation. Do not run it against a database with that obligation or substitute an old database snapshot to erase it. Before live activation, approve and exercise an external deployment/rollback check that proves all affected sends are settled and stops incompatible versions. No local downgrade mechanism in this candidate can constrain a binary that predates the protocol.

The PR records the exact candidate, Linux Node 24 results, selected negative controls and CI. Issue #16 and Issue #26 remain deferred. No production release, live integration, schema or migration changes, or new dependencies are part of this candidate.

### Correction — announcement collection gate (PR #30 review)

CodeRabbit's first review found that normal startup registered `/announce` and durably queued manual announcements before authorized live integration: with no live consumer installed and retention aging out only delivered jobs, accepted text could remain in the outbox with no delivery or automatic cleanup owner. Collection is now gated on the owner-only `announcement_collection_enabled` setting, unset by default. Enqueue refuses new text while the gate is closed — no publication, job, or queue audit entry is written — while a replay of an already-queued interaction still deduplicates. A moderator cannot open the gate. Regression tests cover the closed gate (unset and `false`), replay after the gate closes, and the owner-only policy. The gate is opened only as part of authorized live integration, when a compatible consumer owns the queue.

## Completion record — Issue #29 audit (December 4, 2026)

Slice 4 merged via PR #30 (`db64317`). The candidate commit was `a4f4903`, with the owner-only announcement collection gate in follow-up commit `38fa309`. Issue #29 was audited against main `41b0593`, including the merge of PR #31. The implementation work described by Issue #29 is complete; closure and live activation remain separate acceptance decisions.

### Completed implementation

- P2-12: `/announce message` is guild-scoped and uses the existing moderator-or-owner tier gate and settings service. The interaction defers ephemerally, authorizes before validation, creates one atomic reservation/job keyed by the Discord interaction ID, pins the configured channel, and performs no mutation after failed acknowledgment. Replies and denials do not expose requested text or credential values. Manual sends use explicit allowed-mentions-none behavior; automatic sends may select only one owner-selected allowlisted role.
- P2-13: delivered jobs and published records are pruned after a fixed 90-day cutoff using the recorded publication time where available. Stream, receipt, unresolved claim, reservation and associated evidence rules remain fail-closed. Scoped person/guild purge and restore exclusion are covered. The [Phase 2 privacy draft](phase-2-privacy-draft.md) is prepared but remains unpublished pending independent review.
- P2-11 and P2-04: manual collection, retention and dispatch use the existing publisher epoch, purge exclusion, restore and credential-guard boundaries. Existing ownership-loss, stale credential, failed-revoke and supported-restore regressions remain in the full suite.
- P2-14: the automated suite retains the Slice 3 before-POST and accepted-before-persist crash-window controls. These prove recovery behavior only; they do not replace live private-guild evidence.
- PR #30 review: CodeRabbit passed. GitHub Actions branch and pull-request `build-and-test` jobs passed, and CI showed the audit and Docker gates green. Independent Rune QA and Product Owner disposition remain outstanding for Issue #29.

### Latest validation evidence

On the merged Slice 4 candidate and subsequent main state (Linux Node 24, locked install): typecheck, ESLint, Prettier and build passed; `34` test files / `707` tests passed. PR #30's focused gates passed `115` Slice 4 tests. The Docker build and dependency audit ran in CI and were green on the PR #30 branch and pull-request runs. The Docker and audit checks were not rerun locally in the development environment.

PR #30 adds no schema, migration, dependency or GitHub Actions workflow change. Its owner-only `announcement_collection_enabled` gate is unset by default; normal startup does not enable live Twitch or Discord publication.

### Outstanding live-integration requirements

The following are not completed implementation items and must not be inferred from simulated or automated evidence:

- Criterion 2: in an authorized private Docker test guild, verify duplicate EventSub delivery produces one durable announcement and no second intent.
- Criterion 4: restart the authorized test instance while the broadcaster is still live, verify the same dashboard message identity and recovered live projection, and prove no additional announcement.
- P2-02a: verify runtime secret delivery and isolation, browser reachability through `localhost`, and the confidential-client S256 exchange against the live registered redirect. Vault reopening alone is not sufficient evidence.
- Rune and the Product Owner must approve the read-only recovery mechanism for unsettled sends under restore/purge gates and the external deployment/rollback guard that prevents older binaries or snapshots from erasing unsettled evidence.
- Independent review and approval are required before publishing the privacy draft or enabling live collection.
- Live provider calls, production deployment, public distribution and Raspberry Pi deployment remain unauthorized.

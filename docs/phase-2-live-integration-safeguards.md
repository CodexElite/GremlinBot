# Phase 2 live-integration safeguards design

Status: approved architecture for [Issue #33](https://github.com/CodexElite/GremlinBot/issues/33), implemented under [Issue #35](https://github.com/CodexElite/GremlinBot/issues/35) for Rune/Product Owner review. This document does not authorize live Discord or Twitch integration or claim Phase 2 acceptance. It does not change the frozen schema or activate live collection.

The design extends the accepted fenced-dispatch and privacy model in the [Slice 3 record](phase-2-slice-3.md) and the [Slice 4 record](phase-2-slice-4.md). It preserves P2-D06's five-attempt retry policy, the existing epoch and publication lock, and the fail-closed tombstone/restore behavior.

## Scope and non-goals

The design is limited to resolving evidence left by an interrupted send when the ordinary publication fence is closed.

Allowed work is:

- read-only external history reconciliation,
- external deployment and snapshot compatibility verification, and
- bounded disposition of definitively failed, unpublished manual announcements.

Forbidden work is:

- an external POST or transport retry,
- clearing `restore-pending.json` or any purge/tombstone marker,
- reopening publication by acknowledgement, manual recheck or recovery evidence,
- treating provider silence or an incomplete read as absence,
- running an incompatible binary or snapshot against unresolved announcement evidence,
- live provider calls, credential collection or deployment during this design phase.

No postcondition authorizes `/announce` collection or provider activation. The owner-only `announcement_collection_enabled` gate remains unset until independently authorized live integration.

## 1. Read-only history reconciliation under a hard gate

### Authority

A standing restore marker or unfinished tombstone gate requires explicit guild-owner authority for read-only reconciliation, and only when the persisted tombstone ledger and keys are readable and healthy. The guard revalidates that known gate around the history read; an unknown or corrupt privacy state permits no reconciliation. A moderator may use ordinary Slice 3 recheck under an open publication gate, but may not initiate or complete an under-gate recovery read.

Authority is server-side and checked before validation. The audit record contains actor ID, stable command/action, UTC timestamp and outcome only; it must not contain manual text, credentials, channel content or provider response bodies. A failed or non-ephemeral acknowledgment causes no mutation and no external read.

The recovery action is an explicit owner command or separately authenticated operator procedure. Merely starting the bot, completing a restore, or seeing an exact history match must not resolve the claim or clear a gate.

### Permitted external read

Only an adapter for read-only Discord channel history is permitted. The adapter receives the pinned channel ID and frozen search bounds already stored on the reservation. It may not create or edit a message, subscribe to a provider, refresh Twitch credentials, or call a write endpoint.

The bounded search requires:

- the exact stable publication marker,
- the expected bot author ID,
- the pinned channel ID,
- frozen inclusive lower and upper timestamps,
- the maximum of ten pages,
- one exact-match decision,
- and complete/authoritative pagination evidence for an absence result.

A duplicate exact marker is `needs_review`. Wrong author, wrong channel, wrong message type/identity, malformed IDs, out-of-window matches, unreadable metadata, repeated cursors, exhausted or incomplete pagination, rate limits and provider/API errors are also unresolved. Only one exact match, with complete and authenticated message metadata in the pinned channel and time window, may be adopted.

### Fencing and gate behavior

The recovery operation uses the shared purge exclusion and the existing ownership epoch. It must acquire the same serialized execution boundary used by purge and publication dispatch, read the publication/job state from SQLite, and retain the durable claim until an outcome is committed.

Before and after every asynchronous history read:

1. verify the process still owns its instance epoch,
2. verify the kernel/exclusive boundary remains held,
3. verify the privacy generation and tombstone gate,
4. verify the restore marker and unfinished purge state, and
5. stop and retain evidence if any check changes or is unknown.

A standing restore or purge gate is never weakened for recovery. The read may be authorized only because it is read-only and separately auditable; it must not permit publication. After the read, publication fencing remains closed until the ordinary gates are independently cleared by the existing approved procedures.

The external read may return exactly one of:

- `found`: one complete exact match,
- `absent`: authoritative page completion proves no exact match,
- `unknown`: unreadable, ambiguous or incomplete evidence.

`found` commits only adoption of the existing publication IDs and a delivered state under the current epoch. It never posts. `absent` may be used to recheck or schedule a safe retry only when the reservation proves `sendStarted: false`; otherwise the evidence stays unresolved. `unknown` parks the job in `needs_review` under the current epoch, records the reason, and counts it in `/status`. The durable claim and unresolved evidence remain retained.

For a later `recheck` after an `absent` result, P2-D06 and the existing attempt/deadline state remain authoritative. The under-gate tool must not bypass them or issue an automatic POST. Existing publication dispatch may resume only after all privacy and restore gates are cleared.

### Marker clearing and restoration

No external match, history read or owner acknowledgement clears `restore-pending.json`, a tombstone, a purge entry or any credential guard marker. Marker clearing remains the existing restore/purge/token procedure and must report independent successful replay or recovery evidence.

An owner may retain one sanitized external outcome in the domain record when the exact evidence rules are met, but the action must be auditable and the original evidence must remain available until the gate is cleared. Unknown outcomes retain the claim indefinitely rather than aging it out.

## 2. External deployment and rollback guard

### Invariants

The deployment gate is a host/operator procedure, not a source of authority inside the bot. It must block deployment or snapshot restoration of a binary that lacks announcement-unsettled evidence handling whenever the database contains evidence that protocol Slice 3 or later understands.

The external guard controls image replacement and snapshot restoration. It quiesces the bot before the authoritative scan; do not independently start or replace the bot during the protected procedure. Follow the canonical procedure in [backup and restore](backup-and-restore.md#deployment-and-snapshot-guard-issue-35-design-implementation).

The preferred restore sequence is to quiesce the bot first: stop and verify all bot containers/processes stopped, wait for the shared publication/exclusion work to drain, and then acquire the existing `backup-purge.lock` with Linux `flock`. The lock remains held continuously through the authoritative scan, snapshot classification, database replacement, restore-marker handling, integrity verification and final restore verification. It is released only after the restore is complete and no bot process can start. The stopped state prevents an announcement from entering or changing the live database between the scan and replacement.

The equivalent lock-through-procedure is permitted only as a secondary design, but the bot must still be quiesced before the authoritative database scan. Holding the lock alone is not sufficient because an existing bot process may dispatch before the stop completes. It shall never delete volumes, delete `restore-pending.json`, or restore an old snapshot to erase obligations.

### Compatibility check

The proposed preflight obtains three facts:

1. **Target capability:** the target image/binary reports a stable protocol capability value covering unsettled Slice 3 send and publication evidence.
2. **Source database integrity:** SQLite integrity succeeds and the schema can be classified as compatible or incompatible.
3. **Unsettled obligation scan:** all announcement jobs and reservations that could represent an unresolved external send are counted without exposing payload text or IDs.

The scan blocks if any:

- `dispatching` job exists,
- `needs_review` job exists,
- pending announce job or publication reservation is associated with a gateway send window,
- publication has a reservation with unresolved message identity,
- schema or capability metadata is unreadable,
- restore/purge state cannot be classified,
- or database integrity/checksum evidence is unavailable.

The guard may allow a deployment only after the protocol capability is present, the database is intact, and no blocked announcement obligation remains. A delivered-only database may proceed only after the compatibility check and the ordinary restore/purge/tombstone checks pass.

For snapshots, the guard must verify the snapshot before restore and classify the snapshot's protocol and obligation state. Restoring an old snapshot that predates the evidence protocol is never an erasure mechanism. Restoring a snapshot without a tombstone ledger or with missing restore evidence is fail-closed.

### Failure behavior

Any unknown, timeout, unreadable lock, unreadable database, version mismatch, snapshot mismatch or unresolved obligation produces a blocked outcome and must run no update or restore. The preflight emits only safe status codes and counts, never provider tokens or manual text. The operator retains the target image and database, and `/status` or the runbook reports the block.

If quiescence cannot be verified, the scan and restore do not proceed. If any scan/restore failure occurs while the lock is held, the lock remains held only until the external procedure can demonstrate a safe stopped state and preserve the database/obligation evidence; the bot is not started and the lock is not released as permission to retry blindly. A completed block or verification failure requires an explicit operator retry of the full procedure.

If an old binary is already running, it must be stopped and no purge/replay or snapshot rollback may be attempted. If the guard itself is unavailable, deployment and restore are refused externally; it must not fall back to the application as the sole check.

### Proposed operational prerequisite

The Product Owner and Rune must approve and test an external script/runbook that:

- runs on Linux with `flock`,
- quiesces and verifies stopped bot containers/processes before the authoritative scan,
- holds `backup-purge.lock` continuously through scan, database/snapshot replacement, restore verification and restore-marker setup,
- starts the bot only after exclusive restore protection is released and the next approved bot start is explicitly permitted,
- checks one compatible target image and one integrity-verified snapshot,
- preserves all live volumes,
- returns machine-readable pass/block codes,
- and is invoked before update and restore steps.

The application cannot enforce the external guard against an operator that deliberately bypasses it. The external procedure is therefore a release prerequisite, not an optional in-process flag.

## 3. Definitively failed manual-announcement disposition

P2-D06 remains unchanged. Proven permanent failure or exhaustion of proven non-delivery is terminal dead, and unresolved outcomes remain `needs_review`.

Manual text is not ordinary free-form audit data. For a definitively failed, unpublished manual job:

1. the job must be terminal `dead`,
2. no Discord message ID or published timestamp may be inferred,
3. the manual text and reservation payload must be scrubbed only after the terminal disposition is independently confirmed,
4. the pruning window begins at the terminal decision time, and
5. a dead job created before no provider was installed or collection was authorized cannot be used to infer an external send.

Approved bounded disposition: retain the terminal result and stable job identity for 30 days after terminal failure, then prune the manual text/payload while retaining a secret-free terminal status and counts. This is shorter than the 90-day delivered-publication window and must not purge or anonymize anything before the terminal state is authenticated.

The Product Owner approved the 30-day value in Issue #33. Privacy wording remains subject to independent review and owner approval.

The 30-day disposition does not apply to `needs_review`, `dispatching`, `pending`, or any delivery evidence that could be ambiguous. Those states remain retained until reconciled or administratively abandoned with existing authorized evidence rules. It also does not apply to person/guild purge obligations or restore markers.

## 4. Proposed tests

Tests use simulated adapters and invented IDs/titles. No Discord or Twitch network call is permitted.

### Read-only reconciliation

- Owner-only under-gate recheck succeeds with audited owner authorization; member and moderator initiation fails closed.
- A failed or missing acknowledgment performs no read and no mutation.
- Exact unique marker/adoption succeeds with a complete Discord-shaped history response and never calls the send adapter.
- An incomplete or ambiguous history read parks the job in `needs_review`, records the recovery reason, and exposes the unresolved count in `/status`; the claim and evidence remain retained.
- Duplicate exact matches, wrong author/channel, out-of-range timestamps, malformed snowflakes and unreadable metadata park `needs_review`.
- Ten-page authoritative completion and duplicate/repeated-cursor cases are distinguished from incomplete page ten and provider/API/rate-limit uncertainty.
- Under-gate found/absent/unknown outcomes preserve or adopt evidence only in the defined states.
- `sendStarted: false` plus authoritative absence permits P2-D06-safe recheck scheduling; true, absent or malformed send-start proof cannot authorize abandonment or a blind retry.
- Restore marker and unfinished purge remain present after reconciliation; no marker clearing or publication call occurs.
- Ownership loss, epoch change, privacy-generation change and purge/exclusion-entry changes abort before and after the read.

### Deployment and rollback

- Compatible image plus an intact settled database passes.
- The bot is stopped and verified stopped before the authoritative live-database scan; an unverified stop blocks the guard.
- A stop or container-drain failure that occurs after a scan cannot be followed by database replacement.
- `backup-purge.lock` remains held across scan, database/snapshot replacement and final restore verification; an early lock release blocks the procedure and permits no restore or bot start.
- A restore that loses the lock or loses container/process quiescence state fails closed and is retried only through the complete stopped-state procedure.
- Pre-Slice 3/incompatible image with no evidence is blocked if protocol capability is unavailable.
- Incompatible image is blocked in the presence of pending, dispatching, needs-review or unresolved reservations.
- Unreadable lock, unreadable database, integrity failure, unknown snapshot schema and missing restore evidence block deployment.
- Restoring an old snapshot that would remove unresolved evidence is blocked.
- Deployment during an active purge or restore gate is blocked.
- Negative control removes the guard and demonstrates that the old-binary/snapshot transition is prevented only by the external control.
- Docker Linux gate test exercises stop/update/restore sequence with condition waits, not fixed sleeps.

### Failed manual disposition

- Permanent failure and exhausted proven non-delivery become terminal dead with no claimed publication.
- Terminal payload scrub occurs only after the result is confirmed and the proposed 30-day age begins from terminal time.
- Ambiguous, unknown, dispatching and needs-review jobs are never scrubbed or aged out.
- A replay or repeated interaction deduplicates to the existing job.
- Person/guild purge and restore behavior retain or scrub the evidence according to existing privacy dispositions.

## 5. Operational prerequisites

Before implementation or live integration, the owner and Rune must verify:

- Linux Docker runtime and the existing `backup-purge.lock` protocol,
- least-privilege runtime credential delivery and denial for unrelated accounts,
- confidential Twitch OAuth/S256 compatibility, if Twitch history is separately authorized,
- a read-only Discord history adapter that supplies Discord-shaped responses and cannot call POST,
- owner-only under-gate recovery authority and ephemeral, secret-free audit output,
- external deployment/rollback tooling independent of the bot binary,
- reviewed privacy text and the final terminal-manual retention period,
- private-guild test access and independent live evidence,
- and all existing backup/restore, purge and rollback runbook checks.

The safeguards implemented for Issue #35 are limited to fail-closed deployment
preflight, owner-only read-only reconciliation under the hard gate, and
sanitization of definitively failed manual announcements. They do not enable
live provider integration or replace the separately approved operator
procedure. The six owner decisions were approved and recorded in [Issue #33](https://github.com/CodexElite/GremlinBot/issues/33#issuecomment-7428543553); Issue #35 preserves them within the personal-use scope. They are not reopened:

1. Guild-owner-only under-gate recovery.
2. 30-day disposition for definitively failed manual text.
3. Discord history only for under-gate recovery.
4. Product Owner deployment authority through external Linux tooling.
5. Snapshot integrity, checksum, compatibility and evidence preservation; fail closed.
6. Unresolved evidence retained until safely reconciled, with no automatic expiration.

Automatic restarts must be prevented throughout protected operations. Operational verification and live activation remain separate prerequisites.

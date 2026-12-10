# Backup and Restore — Runbook (P0-R21)

WAL-safe backups (Spec §10, T1; Addendum R2 §A8, R2-008.3). The backup
job is `src/scripts/backup.ts` (`npm run backup`), implemented in
`src/core/backup.ts` and covered by `test/integration/backup.test.ts`.

## What the job does

1. **Preflight (fail-closed).** Before writing anything, the job checks
   that the backup directory exists and is writable (probe file), and
   that it holds enough free space: at least twice the database + WAL
   size, with a 10 MiB floor. A check that cannot be performed is a
   failure, not a skip. Failure reasons are fixed codes
   (`backup-dir-not-writable`, `free-space-check-failed`,
   `insufficient-free-space`, `integrity-check-failed`,
   `backup-failed`) — no paths or secrets are recorded.
2. **WAL-safe copy.** `VACUUM INTO` to a staging file (never a raw copy
   of the live file — committed data may live only in the `-wal` file).
3. **Integrity check.** `PRAGMA integrity_check` on the staged file.
   A failed check deletes the staging file and keeps the previous
   backup.
4. **Rotation.** Only after a successful check, the file is moved into
   the rotation: the last **7** nightly backups are kept (Spec §7).
5. **Outcome reporting.** Every run writes `backup-status.json`
   **beside the database on the data volume** (P0-R23) — not in the
   backup directory, so a failed destination (unwritable/full) cannot
   prevent the failure from being recorded, or `/status` would keep
   showing the previous success. The file holds filenames and reason
   codes only, no absolute paths. The bot reads it on each `/status`
   call and reports the last backup (`none yet` / `ok (<file>)` /
   `FAILED at <time> (<reason>)` / `status unreadable (corrupt)` /
   `status unavailable`). A missing source database is a recorded
   failure — the job never opens a missing path, because SQLite would
   silently create an empty database and the job would then "back up"
   nothing. A source that cannot be opened, and any staging/cleanup
   error, is likewise a recorded failure: every failure path funnels
   through a single status write that no open or cleanup error can
   bypass.

**Migration note (P0-R23):** deployments from the P0-R21 build have a
`backup-status.json` in `/backups`. That file is inert after upgrade —
`/status` reads the new location beside the database, and the first
backup run after upgrade repopulates it. The old file can be deleted;
until the first run, `/status` honestly reports "none yet".

## Volume persistence test (operator / Product Owner)

Backups live on the dedicated `bot-backups` volume mounted at
`/backups`, separate from the data volume and the container layer
(R2-008.3). To verify they survive the operations that must never take
them:

1. For an existing deployment, follow the external guard below. Never use
   `docker compose down -v` (it
   deletes the volumes).
2. Start only the exact guard-verified image after separate operator approval;
   do not rebuild it after verification.
3. Confirm the backups are still in `/backups` (`docker compose exec
bot ls /backups`) and that a new nightly run appends to the same
   rotation.

The same check applies after any image rebuild. Backups are copied off
the VPS host — a backup that lives only beside the database is not a
recovery plan (Spec §10).

## Deployment and snapshot guard (Issue #35 design implementation)

Do not replace the bot image or restore a snapshot until the external
deployment guard has passed on Linux. The guard quiesces the bot first,
verifies that no running container still mounts the bot data volume, holds
`backup-purge.lock`, scans live and snapshot evidence, verifies integrity
and reads protocol compatibility from the actual target image's compiled
guard binary. The guard intentionally does not start the bot after it
completes; the operator performs the separately approved next start.
Run it from the repository root on the Docker host. The database and data
directory arguments must resolve to the host mountpoint for the Compose
`bot-data` volume, not the container-only `/app/data` path:

```sh
data_dir="$(docker volume inspect --format '{{ .Mountpoint }}' gremlinbot_bot-data)"
database="$data_dir/saber-lounge.db"
backup_dir="$(docker volume inspect --format '{{ .Mountpoint }}' gremlinbot_bot-backups)"
```

Build the operator guard from the reviewed checkout with `npm run build`
before running it. It verifies that the named service, configured target
image, database path and data-volume mount agree; it also runs the capability
probe inside the target image without network access.

For a deployment without a restore, pass the exact target image planned for
the update:

```
node dist/scripts/deployment-guard.js \
  --compose-file docker-compose.yml \
  --bot-service bot \
  --database "$database" \
  --data-dir "$data_dir" \
  --target-image saber-lounge-bot:phase0
```

For a snapshot restore, provide the snapshot and its independently recorded
SHA-256 checksum. The guard stages and rechecks the snapshot in the data
volume before it can replace the live database. The backup job records its
evidence protocol in SQLite `PRAGMA user_version`; this metadata does not add
or alter a schema table or migration. The guard requires the snapshot's own
protocol marker to match the supported restore protocol because a checksum
identifies bytes, not the meaning or compatibility of those bytes. Backups
created before protocol marking are refused and must not be relabeled by hand.

```
node dist/scripts/deployment-guard.js \
  --compose-file docker-compose.yml \
  --bot-service bot \
  --database "$database" \
  --data-dir "$data_dir" \
  --target-image saber-lounge-bot:phase0 \
  --snapshot "$backup_dir/saber-lounge-approved.db" \
  --snapshot-checksum <64-character-SHA-256>
```

The guard refuses live or snapshot databases with unresolved announcement
evidence, an unfinished purge, a restore gate, unreadable tombstone evidence,
failed integrity, schema incompatibility, absent established tombstone ledger,
or snapshot checksum/protocol mismatch. Snapshot staging uses a fresh
exclusive file in the live database directory, never overwrites an existing
file, and verifies both the source and staged checksums. Before replacement,
the guard publishes a fully synced checkpointing marker without replacing an
existing marker. After checkpointing and syncing the live database it records
the original checksum in the ready marker. Until the installation rename, the
live path still names the original database (checkpointing may change its
bytes). The guard durably links the checkpointed original beside the stage
as `<staged filename>.original` before removing the live WAL/SHM sidecars.
Final verification can fail **after** the rename: the live path then names
the snapshot, the old sidecars have been removed, and the original is retained.
Keep the marker and recovery files and follow the recovery procedure below
before starting the bot. The original link is removed after successful final
verification. The guard probes the
target image's effective runtime UID/GID and applies that ownership plus
owner-only read/write permission to the staged database before rename, so the
renamed file remains writable by the Dockerfile's non-root `bot` user.

The restore marker records whether the guard was checkpointing or ready to
replace. If a run fails after marker creation, do not start the bot or remove
the marker. Re-run the same bound, Linux-only guard with `--resume-restore`
(without `--snapshot`): it verifies the recorded checksums and either resumes
from the intact staged file or confirms that the verified snapshot is already
installed. If the original database is still intact and the staged snapshot
also verifies (even when the two checksums are identical), the operator may
choose `--abort-restore`. Abort keeps the stage available for resume and
leaves the marker in place. Person and guild purges inventory stages and
retained originals as sensitive backups; expiry cannot be verified while a
recorded copy remains. A successful abort authorizes the next bot start to use
the existing restore gate, replay tombstones against the original database,
and clear the marker only after successful replay. A checkpointing marker
is first checkpointed and synced by the abort command, then accepted only if
the recorded original checksum matches. If the current database matches
neither recorded checksum, or the stage/marker is missing or unrecognized,
recovery refuses; preserve all evidence and do not start the bot. Never edit
or remove the marker by hand.

The bot clears the marker only after the existing tombstone replay succeeds.
The guard never deletes this marker or volumes, and never restores an old
snapshot as a way to erase obligations. This preflight does not prevent an
operator from bypassing it with a separate Compose start command; deployment
remains blocked unless the approved external procedure is followed. Releasing
`backup-purge.lock` or stopping the container is not permission to start the
bot blindly.

## Restore procedure

Use the Linux deployment guard above for snapshot replacement; do not copy
a database over the live file manually or remove its WAL/SHM files by hand.
The guard durably creates `restore-pending.json` before replacement so a
crash at any later point keeps publication blocked. After the guard succeeds,
the next approved bot start re-applies tombstones and clears the marker only
after successful replay. **Never delete the marker by hand to make the bot
start**: it is the gate that prevents publishing over data that may need
privacy re-application.

Restore drills are scheduled, not aspirational (Spec §9): a restore
test runs in CI against a fixture backup on every release — in this
repo, `test/integration/backup.test.ts` restores a produced backup
into a clean directory, checks integrity, and compares row counts
against the source — and manually on the VPS once per quarter. A backup
that has never been restored is treated as no backup.

## Monthly backup verification (Slice 5, P1-26; Issue #12, P1-R23)

Once a month, the operator verifies rotation is actually running —
a purge reply's predicted age-out date is only well-founded while
backups run, so a stalled rotation must be caught here, not at purge
time:

1. List the backup files (`docker compose exec bot ls -l /backups`,
   or list the host backup directory): confirm the newest file is
   **less than 48 hours old** and the oldest is **less than 8 days
   old**. With 7 nightly backups kept, the oldest should be ~6–7 days
   old; an oldest file older than 8 days, or a newest file older than
   48 hours, means rotation has stalled — investigate before the next
   purge, and say so in any purge reply until it is fixed.
2. Confirm `/status` reports a recent successful backup (not `FAILED`,
   not `none yet`).
3. Confirm the tombstone file exists beside the database if any
   deletion has ever run (`deletion-tombstones.json` in the data
   volume) — it is never part of a backup payload, so a restore must
   never be expected to bring it back. Refresh the separately
   protected ledger copy (ledger file + sentinel — see "Ledger
   recovery" below) so a recovery never has to reach for a stale
   one: a copy that predates the last purge is missing newer
   entries and cannot be used.
4. **Verify actual expiry, not just the date (Issue #12, P1-R23).**
   For every completed deletion, the tombstone entry records which
   backups existed at purge time (`backupsAtPurge`). A date passing
   is a prediction; the check is that those exact files are really
   gone from the backup inventory. Until the bot exposes this as a
   command, list the backup directory and the database directory (including
   hidden files). Check every `.deployment-snapshot-*` name in the latter, not only
   filenames in the purge-time snapshot: an interrupted restore can leave
   an unrecorded stage containing the same pre-purge data. These recovery
   files have no scheduled rotation. Confirm that no staged or recorded file
   remains; if one is still
   present past its age-out date, rotation has stalled — investigate
   before the next purge. If the inventory cannot be read at all, the
   expiry state is **unknown**, never verified: fix backup access
   first and promise no age-out date until then.

## Backup / purge coordination (Issue #12, P1-R23, D-P1-53; follow-up D-P1-56)

A backup taken while a purge is mid-flight could capture pre-purge
data, so the two are serialized — by a lock, not just by a check:

- The nightly backup job checks the tombstone ledger before it
  starts. While any deletion is unfinished, or the ledger is corrupt
  or lost (missing file with a standing
  `deletion-tombstones.established` sentinel), the run **defers**:
  no backup file is written, the outcome is recorded as a failure
  (`purge-in-progress` or `tombstone-unreadable`), and the operator's
  scheduler retries it. Previous verified backups are untouched.
  This check is only an early deferral: a purge could start after
  it, so it is NOT the serialization.
- **The exclusion lock is the serialization.** The backup holds a
  kernel `flock` on `backup-purge.lock` beside the database from
  before its snapshot through the final rename; a purge holds the
  same lock from before its tombstone entry is written through its
  completion snapshot. Whoever takes it first wins; the other
  defers (`backup-in-progress`) or fails closed and retries. The
  lock file is never deleted — every process contends on the same
  inode. After acquiring the lock, the backup re-reads the ledger
  before snapshotting: a purge that started after the early check,
  wrote an unfinished entry, and crashed (releasing the lock) would
  otherwise be snapshotted over — the recheck defers instead
  (Issue #12 follow-up, R23).
- **External backups must take the same lock.** Any live-database
  reader that is not the bot's own backup job — a volume snapshot,
  a direct `VACUUM INTO`, a `sqlite3` backup, or any other script
  that reads the live database file — must run inside the lock, or
  it can interleave with a purge exactly the way the ledger check
  alone cannot prevent:

  ```
  flock -x <data-dir>/backup-purge.lock -c '<your backup command>'
  ```

  where `<data-dir>` is the directory holding the database (the
  same directory that holds `deletion-tombstones.json`). The lock
  is advisory: it excludes only processes that take it, so a
  backup that ignores this protocol is unprotected by design — do
  not run one against the live database. Copying already-finalized
  backup files out of `/backups` needs no lock: a file is immutable
  after its rename, so it is either in a purge's snapshot or
  post-purge data.

- Rotation deletes nothing while the backup inventory is unreadable
  — an unknown inventory is never treated as empty.
- A purge records the backups that existed at purge time on its
  tombstone entry, so the monthly verification (above) can confirm
  those exact files aged out.

## Tombstone ledger degraded (Issue #12 follow-up, D-P1-58)

If a tombstone write fails ambiguously — after the new ledger was
renamed into place but before the write could be verified from
disk — the store latches **degraded**: `/status` reports
`DEGRADED — tombstone persistence unverified`, publishing is
refused, and no further purge can start. The latch means the
on-disk state is unknown, not that the data is lost. The bot
attempts verified recovery on its own (it re-reads the file and
adopts it only when it matches the intended write or the pre-save
state); a restart does the same. If `/status` still shows
DEGRADED after a restart, the file itself needs operator
attention: inspect `deletion-tombstones.json` beside the database
— if it is valid JSON with the expected entries, a restart should
already have recovered it. Never hand-edit entries, and never
delete the file to clear the latch: the file is the only record
that deletions happened.

### Ledger recovery — a separately protected copy only (Issue #12 follow-up, R21)

A database backup can never restore the ledger: the tombstone file
is never inside a backup payload, so the newest verified backup
contains no ledger at all. Ledger recovery requires a separately
protected, verified copy of the ledger — `deletion-tombstones.json`
together with `deletion-tombstones.established` — kept outside the
database backups (for example, copied to the same protected
off-host location as the backups, but as its own files), refreshed
after every purge and at the monthly verification. To recover:

1. Stop the bot and keep it stopped throughout verification.
2. Before installing either file, verify the protected ledger and
   sentinel against independently protected evidence of the complete
   latest ledger state (a trusted manifest with file digests and
   complete entry inventory, or an equivalent verified record).
   Include unfinished purges and subsequent entry updates. Confirm
   that no later purge or update is missing. A timestamp, valid JSON,
   or matching file digest alone cannot establish freshness and
   completeness. Keep the evidence current after every ledger change;
   capture the files and evidence consistently under the backup/purge
   exclusion lock or while the bot and backup writers are stopped.
3. Only after completeness, freshness and integrity are established,
   install both verified files beside the database. Preserve the
   existing files securely for investigation. Confirm the installed
   files match the verified copies.
4. Start the bot and verify its full entry validation, key status,
   recovery gates and /status. Startup validation is an additional
   check, not a substitute for the pre-start verification.

If the protected copy or independent evidence is missing, stale,
inconsistent or unverifiable, keep the bot stopped and fail closed.
Do not restore the ledger from a database backup, delete the ledger
or sentinel, hand-edit entries, or restore an old backup to resurrect
deleted data. Any alternative recovery requires separate explicit
owner authorization.

## Deletion tombstone key — generation, rotation, recovery (Slice 5, D-P1-04)

The tombstone key is a dedicated HMAC key, separate from every other
secret. It is what makes a deletion verifiable after the identifier
itself is gone — without it, the bot cannot prove a tombstone, and
publishing refuses rather than publishing past an unverifiable
deletion. The key value must never go in the repo, in chat, or in a
log.

**Generation (first setup, on the operator's PC):**

```
openssl rand -hex 32
```

Set the output as `DELETION_TOMBSTONE_KEY` in the deployment
environment (the same place `DISCORD_TOKEN` lives). The bot refuses to
publish or purge until it is set — it starts degraded and `/status`
reports `Tombstone key: MISSING`. There is no default and no fallback.

**Rotation (changing the key):**

1. Move the current value into `DELETION_TOMBSTONE_RETIRED_KEYS`
   (comma-separated if several old keys exist).
2. Set the new value as `DELETION_TOMBSTONE_KEY`.
3. Restart the bot. Old tombstones keep verifying under the retired
   key — they cannot be re-derived, because the raw identifiers are
   deleted, so the old key must be kept for verification as long as
   its tombstones exist. A tombstone entry becomes removable once
   every backup that could contain its identifier has aged out
   (7 days after the newest such backup); until then, keep the key.
   A purge that started under the old key still completes after the
   rotation: the entry's identity is its stored hash, verified
   against any loaded key (Issue #12, P1-R20) — it is never
   recomputed under the new key.
4. Verify with `/status`: `Tombstone key: ok`, no unverifiable
   entries. If `/status` shows `LOST`, a retired key is missing —
   restore it to the retired list.

**Recovery (every key is lost):**

1. Do NOT delete the tombstone file. The entries are the only record
   that deletions happened; deleting them would let a restore bring
   back deleted data with nothing to re-apply.
2. **Recover the keys — this is the only way publishing resumes.**
   Restore the lost key from the owner's secure copy of the
   deployment environment (the same place the key was first generated
   and stored): put it back as `DELETION_TOMBSTONE_KEY`, or into
   `DELETION_TOMBSTONE_RETIRED_KEYS` if a newer key has since become
   current. Restart and verify with `/status`: `Tombstone key: ok`,
   no unverifiable entries. Publishing resumes only once every entry
   verifies again.
3. **Acknowledgement does not re-open publishing (owner decision
   D-P1-55, Dec 2, 2026).** Setting
   `DELETION_TOMBSTONE_KEYS_LOST=acknowledged` only records that the
   owner knows the loss — `/status` reports `loss acknowledged — old
tombstones unverifiable, publishing refused`. It never completes
   an unfinished purge recorded under a lost key (resume still fails
   closed for those entries), and a restore does not clear its marker
   while any entry is unverifiable. Acknowledgement is a marker that
   the loss is known, not proof that a deletion finished and not a
   way back to publishing.
4. **If the keys are truly unrecoverable, publishing stays refused.**
   D-P1-55 authorized fail closed, NOT a destructive reset: there
   is no procedure in this runbook to delete the tombstone file or
   the sentinel to get publishing back, and no approved way to
   destroy the deletion record. Any other recovery requires a
   separate explicit owner authorization, which has not been
   granted — do not improvise one. Do not restore an old backup to
   bring back deleted data: a restore re-applies the tombstones
   through the restore gate (above), and no backup contains the
   ledger — an old backup must never be used to resurrect deleted
   identifiers.
5. Without the required keys, a restore cannot reliably re-apply
   old deletions. Manual review may support investigation, but cannot
   substitute for key recovery, clear the restore marker, or override
   the fail-closed publishing gate.

**Key version:** the file stores only a fingerprint (first 8 hex of
SHA-256 of the key), never the key itself — the fingerprint is safe to
see in `/status`, logs, and the tombstone file.

## Phase boundaries (confirmed against the approved spec)

- **Scheduling is an operator/host concern.** The nightly job is
  invoked externally (host cron / systemd timer / one-off container
  running `npm run backup`). There is no in-bot backup scheduler in
  Phase 0, and none is added here.
- **No restore command in the bot.** Restore is a manual deploy
  procedure (above), not a Discord command. A restore command, if ever
  wanted, is a later-phase decision.
- **Pre-migration backups and rollback** (Spec §10) are deploy
  procedures: before any startup that will apply a migration, take a
  WAL-safe backup named with the pre-migration schema version; if the
  backup or its integrity check fails, the deploy stops and the new
  image is not started. Rollback is: stop the new container, restore
  the pre-migration backup to the data volume using the procedure
  above, start the previous image, verify with `/status` and a
  dashboard render. A release is not complete until its rollback has
  been rehearsed once in the local environment.
- **Deletion / tombstones** (R2-006) are implemented in Phase 1 Slice 5:
  `src/core/tombstones.ts` (owner-only `deletion-tombstones.json` beside
  the database), `src/modules/privacy/purge-service.ts` (`/owner purge`,
  interrupted-purge recovery, restore re-application), the restore gate
  above, and the key procedure above. The tombstone file is never inside
  a backup payload and never overwritten by a restore.

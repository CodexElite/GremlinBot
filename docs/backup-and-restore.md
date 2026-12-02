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

1. `docker compose down` — **without `-v`** (never `down -v`: it
   deletes the volumes).
2. `docker compose up --build -d` (image rebuild).
3. Confirm the backups are still in `/backups` (`docker compose exec
bot ls /backups`) and that a new nightly run appends to the same
   rotation.

The same check applies after any image rebuild. Backups are copied off
the VPS host — a backup that lives only beside the database is not a
recovery plan (Spec §10).

## Restore procedure

1. Stop the bot container (`docker compose stop bot`).
2. Copy the chosen backup file into the data volume as
   `saber-lounge.db`, replacing the live file. Remove any stale
   `saber-lounge.db-wal` / `-shm` files beside it — the backup is a
   self-contained file and must not be mixed with an old WAL.
3. Run `PRAGMA integrity_check` on the restored file (e.g. open it
   with the backup script's verification or `sqlite3`); do not start
   the bot against a file that fails it.
4. **Privacy (R2-006):** before publishing resumes, re-apply any
   deletion tombstones — a restore can silently bring back an
   identifier that was deleted after the backup was taken. Re-purge
   tombstoned identifiers from the restored database first.
5. Start the bot (`docker compose up -d`) and verify with `/status`
   (healthy, lock owned) and a dashboard render.

Restore drills are scheduled, not aspirational (Spec §9): a restore
test runs in CI against a fixture backup on every release — in this
repo, `test/integration/backup.test.ts` restores a produced backup
into a clean directory, checks integrity, and compares row counts
against the source — and manually on the VPS once per quarter. A backup
that has never been restored is treated as no backup.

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
- **Deletion / tombstones** (R2-006) are Phase 1 procedures; the
  restore step above references them but does not implement them.

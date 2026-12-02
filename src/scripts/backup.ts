import { loadEnv } from '../config/env.js';
import { runBackup } from '../core/backup.js';
import { getLogger } from '../core/logger.js';

/**
 * Nightly WAL-safe backup (Spec §10, T1; R2-008.3). Thin CLI wrapper
 * around `src/core/backup.ts`, which does the work and is unit-tested.
 *
 * Usage: DATABASE_PATH=... BACKUP_DIR=/backups node dist/scripts/backup.js
 * The backup directory is a dedicated volume mounted at /backups (R2-008),
 * separate from the data volume and the container layer. Exit 0 on
 * success, 1 on any failure; the failure is also logged at fatal level
 * and persisted to `backup-status.json` beside the database on the data
 * volume (P0-R23) — not in the backup directory, so a failed backup
 * destination cannot leave /status showing a stale success. A failed
 * run keeps the previous verified backup.
 *
 * Scheduling is an operator/host concern (cron / systemd timer / one-off
 * container) — see docs/backup-and-restore.md.
 */
function main(): void {
  const env = loadEnv();
  const logger = getLogger();
  const outcome = runBackup(env.DATABASE_PATH, env.BACKUP_DIR, logger);
  if (outcome.outcome === 'failure') {
    process.exit(1);
  }
}

main();

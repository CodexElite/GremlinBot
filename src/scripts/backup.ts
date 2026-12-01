import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from '../config/env.js';
import { getLogger } from '../core/logger.js';
import { backupDatabaseSync, checkIntegrity, openDatabase } from '../db/connection.js';

/**
 * Nightly WAL-safe backup (Spec §10, T1). Uses VACUUM INTO (one of the two
 * permitted methods). Verifies writability before writing, runs
 * PRAGMA integrity_check on the result, and only then moves it into the
 * rotation (last 7). A failed check keeps the previous backup and fails
 * loudly. Never a raw copy of the live file.
 *
 * Usage: DATABASE_PATH=... BACKUP_DIR=/backups node dist/scripts/backup.js
 * The backup directory is a dedicated volume mounted at /backups (R2-008),
 * separate from the data volume and the container layer.
 */
function main(): void {
  const env = loadEnv();
  const logger = getLogger();
  const backupDir = env.BACKUP_DIR;
  mkdirSync(backupDir, { recursive: true });

  // Writability check before writing (R2-008.3).
  const probe = join(backupDir, '.write-test');
  try {
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
  } catch (error) {
    logger.fatal({ backupDir, error }, 'backup directory is not writable; backup aborted');
    process.exit(1);
  }

  const db = openDatabase(env.DATABASE_PATH, logger);
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const staging = join(backupDir, `saber-lounge-${stamp}.db.tmp`);
    const finalPath = join(backupDir, `saber-lounge-${stamp}.db`);
    backupDatabaseSync(db, staging);
    const staged = openDatabase(staging, logger);
    try {
      if (!checkIntegrity(staged)) {
        logger.fatal({ staging }, 'backup integrity check failed; keeping previous backup');
        rmSync(staging, { force: true });
        process.exit(1);
      }
    } finally {
      staged.close();
    }
    renameSync(staging, finalPath);
    logger.info({ finalPath }, 'backup complete');

    // Rotation: keep the last 7 (Spec §7).
    const backups = readdirSync(backupDir)
      .filter((name) => name.startsWith('saber-lounge-') && name.endsWith('.db'))
      .map((name) => ({ name, mtime: statSync(join(backupDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of backups.slice(7)) {
      rmSync(join(backupDir, old.name), { force: true });
      logger.info({ file: old.name }, 'rotated old backup');
    }
  } finally {
    db.close();
  }
}

main();

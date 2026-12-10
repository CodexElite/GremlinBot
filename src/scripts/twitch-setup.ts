import { backupStatusDir } from '../core/backup.js';
import { systemClock } from '../core/clock.js';
import { loadEnv } from '../config/env.js';
import { getLogger } from '../core/logger.js';
import { OsPublisherLock } from '../core/os-lock.js';
import { loadTombstoneKeys, TombstoneStore } from '../core/tombstones.js';
import { openDatabase } from '../db/connection.js';
import { migrate } from '../db/migrations/index.js';
import { runTwitchSetup, type SetupCommand } from '../twitch/setup.js';

/**
 * Owner-run Twitch credential setup (Issue #41).
 *
 * Usage: node dist/scripts/twitch-setup.js authorize|recover|revoke
 *
 * The bot must be stopped: this script acquires the same OS publisher
 * lock the bot holds for its lifetime and fails closed if it cannot —
 * which also excludes a concurrent setup attempt. It never restarts
 * the bot. Live authorize/revoke require separate explicit owner
 * authorization; running this script is that owner action.
 */
async function main(): Promise<void> {
  const command = process.argv[2] as SetupCommand | undefined;
  if (command !== 'authorize' && command !== 'recover' && command !== 'revoke') {
    console.error('Usage: twitch-setup authorize|recover|revoke');
    process.exit(2);
  }
  const env = loadEnv();
  const logger = getLogger();
  const lock = new OsPublisherLock(env.LOCK_FILE_PATH, 'twitch-setup');
  if (!lock.acquire()) {
    console.error(
      'The bot (or another setup attempt) holds the publisher lock. Stop the bot first; setup never runs concurrently.',
    );
    process.exit(1);
  }
  const db = openDatabase(env.DATABASE_PATH, logger);
  try {
    migrate(db, logger);
    const tombstones = new TombstoneStore({
      dir: backupStatusDir(env.DATABASE_PATH),
      keys: loadTombstoneKeys(),
      logger,
    });
    const result = await runTwitchSetup(command, {
      env,
      db,
      clock: systemClock,
      guardDir: backupStatusDir(env.DATABASE_PATH),
      exclusionHeld: () => true,
      blocked: () => tombstones.restoreMarkerPresent(),
      present: (url) => {
        process.stdout.write(`Open this URL in your browser to authorize Twitch access:\n${url}\n`);
      },
    });
    process.stdout.write(`${result.message}\n`);
    if (!result.ok) process.exitCode = 1;
  } finally {
    db.close();
    lock.release();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Twitch setup failed');
  process.exit(1);
});

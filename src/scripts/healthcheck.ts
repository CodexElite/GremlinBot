import { readFileSync } from 'node:fs';
import { evaluateHealth, type HealthSignal } from '../core/health.js';

/**
 * Docker HEALTHCHECK command (Addendum R2 §A8). No external network call and
 * no live Discord/Twitch API call. Reads the health signal file the bot
 * maintains; fails when the signal is older than 30 seconds, the database
 * check failed, the process reported a fatal state, or the lock is not owned.
 * Exit 0 = healthy, 1 = unhealthy. Used as:
 *   HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=40s \
 *     CMD ["node", "dist/scripts/healthcheck.js"]
 */
const healthPath = process.env['HEALTH_FILE_PATH'] ?? 'data/health.json';

try {
  const signal = JSON.parse(readFileSync(healthPath, 'utf8')) as HealthSignal;
  const result = evaluateHealth(signal);
  if (!result.healthy) {
    process.stderr.write(`unhealthy: ${result.reason}\n`);
    process.exit(1);
  }
  process.exit(0);
} catch (error) {
  process.stderr.write(`unhealthy: cannot read health signal (${String(error)})\n`);
  process.exit(1);
}

import { renameSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Health signal maintained by the bot and read by the Docker HEALTHCHECK
 * (Addendum R2 §A8). Updated atomically (tmp file + rename) at least every
 * 15 seconds. The check fails when the signal is older than 30 seconds, the
 * database check fails, or the process reports a fatal state. A container
 * that has lost lock ownership must not report healthy as a publisher. */
export interface HealthSignal {
  updatedAt: number;
  instanceId: string;
  dbOk: boolean;
  lockOwned: boolean;
  lockEpoch: number | null;
  discordConnected: boolean;
  eventSub: 'not_implemented' | 'connected' | 'disconnected';
  uptimeSeconds: number;
  fatal: boolean;
}

export class HealthSignalWriter {
  constructor(
    private readonly filePath: string,
    private readonly instanceId: string,
    private readonly startedAt: number = Date.now(),
  ) {}

  write(partial: Omit<HealthSignal, 'updatedAt' | 'instanceId' | 'uptimeSeconds'>): HealthSignal {
    const signal: HealthSignal = {
      ...partial,
      updatedAt: Date.now(),
      instanceId: this.instanceId,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(signal));
    renameSync(tmp, this.filePath);
    return signal;
  }
}

/** Pure evaluation used by the healthcheck script and tests. */
export function evaluateHealth(
  signal: HealthSignal,
  now = Date.now(),
  maxStaleMs = 30_000,
): { healthy: boolean; reason: string } {
  if (signal.fatal) return { healthy: false, reason: 'fatal state reported' };
  if (now - signal.updatedAt > maxStaleMs) {
    return { healthy: false, reason: `health signal stale (${now - signal.updatedAt}ms old)` };
  }
  if (!signal.dbOk) return { healthy: false, reason: 'database check failed' };
  if (!signal.lockOwned) {
    return { healthy: false, reason: 'instance lock not owned — not healthy as a publisher' };
  }
  return { healthy: true, reason: 'ok' };
}

import { renameSync, writeFileSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Health signal maintained by the bot and read by the Docker HEALTHCHECK
 * (Addendum R2 §A8). Updated atomically (tmp file + rename) at least every
 * 15 seconds. The check fails when the signal is older than 30 seconds, the
 * database check fails, or the process reports a fatal state. A container
 * that has lost lock ownership must not report healthy as a publisher. */
export interface HealthSignal {
  /** Wall-clock UTC epoch ms the signal was written. */
  updatedAt: number;
  /** Process instance that wrote the signal. */
  instanceId: string;
  /** The database answered a probe query. */
  dbOk: boolean;
  /** This process currently owns the instance lock. */
  lockOwned: boolean;
  /** Ownership epoch at write time, or null when no lock was ever held. */
  lockEpoch: number | null;
  /** The Discord gateway is connected. */
  discordConnected: boolean;
  /** Twitch EventSub state; `not_implemented` until Phase 2. */
  eventSub: 'not_implemented' | 'connected' | 'disconnected';
  /** Whole seconds since process start. */
  uptimeSeconds: number;
  /** The process is shutting down or has hit a fatal state — never healthy. */
  fatal: boolean;
}

/** Writes the health signal file atomically (tmp file + rename) so the healthcheck never reads a torn file. */
export class HealthSignalWriter {
  constructor(
    private readonly filePath: string,
    private readonly instanceId: string,
    private readonly startedAt: number = Date.now(),
  ) {}

  /**
   * Write the current health signal. `updatedAt`, `instanceId` and
   * `uptimeSeconds` are filled in here; the caller supplies the rest.
   * Creates the parent directory if needed and writes atomically.
   */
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

/**
 * Pure evaluation used by the healthcheck script and tests. Checks in
 * order — fatal first, then staleness, then database, then lock — so
 * the reported reason names the most severe failure, not the first
 * field that happens to be wrong.
 */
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

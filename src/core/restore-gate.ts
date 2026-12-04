import type Database from 'better-sqlite3';
import type { PurgeService, ResumeOutcome } from '../modules/privacy/purge-service.js';
import { clearRestoredTwitchTokens } from '../twitch/token-store.js';
import type { TombstoneStore } from './tombstones.js';

/** The normal startup restore path. A failed purge replay or token clear leaves the marker standing. */
export async function applyRestoreGate(
  db: Database.Database,
  marker: Pick<TombstoneStore, 'clearRestoreMarker'>,
  purge: Pick<PurgeService, 'reapplyAfterRestore'>,
): Promise<ResumeOutcome> {
  const outcome = await purge.reapplyAfterRestore();
  if (outcome.failed.length > 0) {
    throw new Error(
      `Restore re-application failed for ${outcome.failed.length} tombstone(s); refusing to start`,
    );
  }
  clearRestoredTwitchTokens(db);
  marker.clearRestoreMarker();
  return outcome;
}

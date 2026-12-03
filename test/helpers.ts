import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { migrate } from '../src/db/migrations/index.js';
import { loadTombstoneKeys, TombstoneStore } from '../src/core/tombstones.js';

/** Silent logger for tests. */
export const testLogger = pino({ level: 'silent' });

/** Fresh in-memory database with migration 001 applied. */
export function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db, testLogger);
  return db;
}

/** Invented fixture IDs only — no real tokens, guild IDs, or member IDs. */
export const FIXTURES = {
  guildId: '111111111111111111',
  clientId: '222222222222222222',
  ownerId: '333333333333333333',
  moderatorId: '444444444444444444',
  memberId: '555555555555555555',
  channelId: '666666666666666666',
  roleId: '777777777777777777',
} as const;

/**
 * Tombstone store for tests (Slice 5): a temp directory (the file
 * lives beside the database in production) and an injected test-only
 * HMAC key — never a real key, never a Discord token. The key is a
 * plain string, not a quoted token-looking literal. Returns the
 * store and its directory (for restore-marker tests).
 */
export function makeTestTombstones(): { store: TombstoneStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
  const store = new TombstoneStore({
    dir,
    keys: loadTombstoneKeys({
      ...process.env,
      DELETION_TOMBSTONE_KEY: 'test-only-tombstone-key-for-slice-5-tests',
    }),
    logger: testLogger,
  });
  return { store, dir };
}

import Database from 'better-sqlite3';
import pino from 'pino';
import { migrate } from '../src/db/migrations/index.js';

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

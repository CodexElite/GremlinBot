import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, makeTestTombstones, testLogger, FIXTURES } from '../helpers.js';
import {
  hashIdentifier,
  keyVersionOf,
  loadTombstoneKeys,
  TombstoneKeyError,
  TombstoneStore,
  TOMBSTONE_FILENAME,
} from '../../src/core/tombstones.js';

const TEST_KEY = 'test-only-tombstone-key-for-slice-5-tests';
const OTHER_KEY = 'another-test-only-tombstone-key-for-tests';
const TARGET = FIXTURES.memberId;

function keysWith(
  current: string | undefined,
  retired: string[] = [],
): ReturnType<typeof loadTombstoneKeys> {
  return {
    current,
    retired,
    lostAcknowledged: false,
  };
}

describe('tombstone keys — loading and hashing (D-P1-04, F-3)', () => {
  it('loads the current key, retired keys, and the loss acknowledgement from the environment', () => {
    const keys = loadTombstoneKeys({
      DELETION_TOMBSTONE_KEY: TEST_KEY,
      DELETION_TOMBSTONE_RETIRED_KEYS: `${OTHER_KEY},  `,
      DELETION_TOMBSTONE_KEYS_LOST: 'acknowledged',
    });
    expect(keys.current).toBe(TEST_KEY);
    expect(keys.retired).toEqual([OTHER_KEY]);
    expect(keys.lostAcknowledged).toBe(true);
  });

  it('treats blank strings as unset', () => {
    const keys = loadTombstoneKeys({
      DELETION_TOMBSTONE_KEY: '   ',
      DELETION_TOMBSTONE_RETIRED_KEYS: '',
    });
    expect(keys.current).toBeUndefined();
    expect(keys.retired).toEqual([]);
  });

  it('hashes kind + identifier under the key, deterministically, and separates kinds', () => {
    const person = hashIdentifier('person', TARGET, TEST_KEY);
    expect(person).toMatch(/^[0-9a-f]{64}$/);
    expect(hashIdentifier('person', TARGET, TEST_KEY)).toBe(person);
    expect(hashIdentifier('guild', TARGET, TEST_KEY)).not.toBe(person);
    expect(hashIdentifier('person', TARGET, OTHER_KEY)).not.toBe(person);
  });

  it('key versions are fingerprints, not the key', () => {
    const version = keyVersionOf(TEST_KEY);
    expect(version).toMatch(/^[0-9a-f]{8}$/);
    expect(version).not.toContain(TEST_KEY);
  });
});

describe('tombstone store — file, gate, and verification (P1-12, P1-25, F-3)', () => {
  it('starts empty, writes an entry atomically at 0600, and re-reads it', () => {
    const { store, dir } = makeTestTombstones();
    expect(store.tombstoneFileState()).toBe('missing');
    expect(store.canPublish()).toBe(true);
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    store.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(store.tombstoneFileState()).toBe('ok');
    // An unfinished entry blocks publishing.
    expect(store.canPublish()).toBe(false);
    const raw = readFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8');
    expect(raw).not.toContain(TARGET);
    expect(raw).toContain(hash);
    expect(statSync(join(dir, TOMBSTONE_FILENAME)).mode & 0o777).toBe(0o600);
    // A fresh store on the same directory re-reads the entry.
    const reopened = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(reopened.getEntry(hash)?.status).toBe('in-progress');
    expect(reopened.canPublish()).toBe(false);
  });

  it('completing the entry re-opens publishing', () => {
    const { store } = makeTestTombstones();
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    store.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.updateEntry(hash, { status: 'completed', completedAt: 2000 });
    expect(store.getEntry(hash)?.status).toBe('completed');
    expect(store.canPublish()).toBe(true);
    expect(store.countUnfinished()).toBe(0);
  });

  it('refuses to write a duplicate entry', () => {
    const { store } = makeTestTombstones();
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    const entry = {
      hash,
      kind: 'person' as const,
      keyVersion,
      status: 'in-progress' as const,
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    store.writeEntry(entry);
    expect(() => store.writeEntry(entry)).toThrow();
  });

  it('a corrupt file is reported, never treated as empty, and blocks publishing', () => {
    const { store, dir } = makeTestTombstones();
    writeFileSync(join(dir, TOMBSTONE_FILENAME), 'not json{');
    const reopened = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(reopened.tombstoneFileState()).toBe('corrupt');
    expect(reopened.canPublish()).toBe(false);
    expect(store.tombstoneFileState()).toBe('missing');
  });

  it('missing key: computeHash throws TombstoneKeyError and publishing refuses', () => {
    const { store } = makeTestTombstones();
    const noKey = new TombstoneStore({
      dir: store.dir,
      keys: keysWith(undefined),
      logger: testLogger,
    });
    expect(noKey.keyState()).toBe('missing');
    expect(noKey.canPublish()).toBe(false);
    expect(() => noKey.computeHash('person', TARGET)).toThrow(TombstoneKeyError);
  });

  it('short key: invalid state, publishing refuses', () => {
    const { store } = makeTestTombstones();
    const short = new TombstoneStore({
      dir: store.dir,
      keys: keysWith('too-short'),
      logger: testLogger,
    });
    expect(short.keyState()).toBe('invalid');
    expect(short.canPublish()).toBe(false);
    expect(() => short.computeHash('person', TARGET)).toThrow(TombstoneKeyError);
  });

  it('rotation: a retired key still verifies old entries; a lost key is unverifiable until acknowledged', () => {
    const { store, dir } = makeTestTombstones();
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    store.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'completed',
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
      completedAt: 1000,
    });
    // Rotated: new current key, old key retired — entry verifies, gate open.
    const rotated = new TombstoneStore({
      dir,
      keys: keysWith(OTHER_KEY, [TEST_KEY]),
      logger: testLogger,
    });
    expect(rotated.keyState()).toBe('ok');
    expect(rotated.canPublish()).toBe(true);
    expect(rotated.verifyCandidate('person', TARGET, rotated.getEntry(hash)!)).toBe(true);
    // Lost: new key only, old key gone — entry unverifiable, gate closed.
    const lost = new TombstoneStore({ dir, keys: keysWith(OTHER_KEY), logger: testLogger });
    expect(lost.keyState()).toBe('lost');
    expect(lost.canPublish()).toBe(false);
    expect(lost.listUnverifiable()).toHaveLength(1);
    expect(lost.verifyCandidate('person', TARGET, lost.getEntry(hash)!)).toBe(false);
    // Acknowledged loss: gate re-opens, entries stay marked unverifiable.
    const acknowledged = new TombstoneStore({
      dir,
      keys: { current: OTHER_KEY, retired: [], lostAcknowledged: true },
      logger: testLogger,
    });
    expect(acknowledged.keyState()).toBe('lost-acknowledged');
    expect(acknowledged.canPublish()).toBe(true);
    expect(acknowledged.listUnverifiable()).toHaveLength(1);
  });

  it('a standing restore marker blocks publishing until cleared', () => {
    const { store, dir } = makeTestTombstones();
    expect(store.restoreMarkerPresent()).toBe(false);
    writeFileSync(join(dir, 'restore-pending.json'), JSON.stringify({ backup: 'x', at: 1 }));
    expect(store.restoreMarkerPresent()).toBe(true);
    expect(store.canPublish()).toBe(false);
    expect(store.readRestoreMarker()).toEqual({ backup: 'x', at: 1 });
    store.clearRestoreMarker();
    expect(store.restoreMarkerPresent()).toBe(false);
    expect(store.canPublish()).toBe(true);
  });

  it('createTestDb is unaffected: the store lives beside the database, not in it', () => {
    const db = createTestDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    expect(tables.map((t) => t.name)).not.toContain('tombstones');
    db.close();
  });
});

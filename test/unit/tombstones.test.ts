import {
  closeSync as nodeCloseSync,
  existsSync,
  fsyncSync as nodeFsyncSync,
  mkdtempSync,
  openSync as nodeOpenSync,
  readFileSync,
  renameSync as nodeRenameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeFileSync as nodeWriteFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTestDb, makeTestTombstones, testLogger, FIXTURES } from '../helpers.js';
import {
  hashIdentifier,
  keyVersionOf,
  loadTombstoneKeys,
  TombstoneKeyError,
  nodeTombstoneFs,
  TombstoneStore,
  RESTORE_MARKER_FILENAME,
  TOMBSTONE_FILENAME,
  TOMBSTONE_SENTINEL_FILENAME,
  type TombstoneFs,
} from '../../src/core/tombstones.js';
import { ConfigError } from '../../src/core/errors.js';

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
    // Acknowledged loss (D-P1-55): the state is reported as
    // acknowledged, but the gate stays CLOSED — acknowledgement
    // records that the loss is known, it does not re-open
    // publishing while entries are unverifiable.
    const acknowledged = new TombstoneStore({
      dir,
      keys: { current: OTHER_KEY, retired: [], lostAcknowledged: true },
      logger: testLogger,
    });
    expect(acknowledged.keyState()).toBe('lost-acknowledged');
    expect(acknowledged.canPublish()).toBe(false);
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

  it('classifies only a readable, established restore or purge gate as known', () => {
    if (process.platform !== 'linux') return;
    const { store, dir } = makeTestTombstones();
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    store.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'completed',
      completedAt: 1,
      createdAt: 1,
      updatedAt: 1,
      steps: [],
      counts: {},
    });
    writeFileSync(
      join(dir, RESTORE_MARKER_FILENAME),
      JSON.stringify({ backup: 'fixture.db', restoredAt: new Date(0).toISOString() }),
    );
    expect(store.hasKnownPublicationGate()).toBe(true);

    writeFileSync(store.filePath, '{corrupt');
    expect(store.hasKnownPublicationGate()).toBe(false);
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

describe('tombstone persistence verification (P1-R21, D-P1-48/D-P1-49)', () => {
  it('a missing file with a standing sentinel is a lost ledger, not an empty store', () => {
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
    // The sentinel was created by the verified write.
    expect(store.isLedgerEstablished()).toBe(true);
    // Lose the file (disk failure, operator error, restore gone wrong).
    rmSync(join(dir, TOMBSTONE_FILENAME));
    const reloaded = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(reloaded.isLedgerEstablished()).toBe(true);
    expect(reloaded.tombstoneFileState()).toBe('corrupt');
    expect(reloaded.canPublish()).toBe(false);
    expect(reloaded.listEntries()).toEqual([]);
    // And the loss is not silently repaired by writing over it.
    expect(() =>
      reloaded.writeEntry({
        hash: 'c'.repeat(64),
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow(ConfigError);
  });

  it('a missing file with no sentinel is a never-established ledger: empty, publishing open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    const store = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(store.isLedgerEstablished()).toBe(false);
    expect(store.tombstoneFileState()).toBe('missing');
    expect(store.canPublish()).toBe(true);
    expect(store.listEntries()).toEqual([]);
  });

  it('a malformed entry — not just a malformed envelope — makes the store corrupt', () => {
    const { dir } = makeTestTombstones();
    // Valid envelope, one entry whose counts is a string instead of
    // a record: envelope-only validation would have accepted this.
    writeFileSync(
      join(dir, TOMBSTONE_FILENAME),
      JSON.stringify({
        version: 1,
        entries: [
          {
            hash: 'a'.repeat(64),
            kind: 'person',
            keyVersion: 'abcdef01',
            status: 'completed',
            steps: [],
            counts: 'not-a-record',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
    );
    const store = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(store.tombstoneFileState()).toBe('corrupt');
    expect(store.canPublish()).toBe(false);
    expect(store.listEntries()).toEqual([]);
  });

  it('a corrupt store refuses every write: the corrupt file is never overwritten', () => {
    const { store, dir } = makeTestTombstones();
    writeFileSync(join(dir, TOMBSTONE_FILENAME), '{not json');
    const corrupt = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(corrupt.tombstoneFileState()).toBe('corrupt');
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    expect(() =>
      corrupt.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow(ConfigError);
    // The corrupt bytes are still there — nothing overwrote them.
    expect(readFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8')).toBe('{not json');
  });

  it('an injected write failure throws and mutates neither the cache nor the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    const failingFs: TombstoneFs = {
      ...nodeTombstoneFs,
      writeFileSync: () => {
        throw new Error('simulated disk failure');
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: failingFs,
    });
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow('simulated disk failure');
    expect(store.listEntries()).toEqual([]);
    expect(store.tombstoneFileState()).toBe('missing');
    expect(existsSync(join(dir, TOMBSTONE_FILENAME))).toBe(false);
    // The failure happened BEFORE the rename: the live file was
    // never touched, so the store does NOT latch degraded — the
    // previous ledger is provably unchanged (P1-R21 follow-up).
    expect(store.isDegraded()).toBe(false);
    expect(store.canPublish()).toBe(true);
  });

  it('a lying disk — the readback does not match what was written — fails the write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // The disk accepts the write but stores something else: the
    // post-write readback must catch it, not the in-memory cache.
    const lyingFs: TombstoneFs = {
      ...nodeTombstoneFs,
      writeFileSync: (fd) => {
        nodeWriteFileSync(fd, '{}');
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: lyingFs,
    });
    const { hash, keyVersion } = store.computeHash('person', TARGET);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow();
    // The cache was not mutated by the failed save.
    expect(store.listEntries()).toEqual([]);
    // The failure happened AFTER the rename (the disk holds '{}',
    // not the intended entry), so the disk state is ambiguous —
    // the store latches degraded and refuses publishing and
    // further writes until verified recovery (P1-R21 follow-up).
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow(/degraded/);
  });
});

describe('tombstone degraded latch and verified recovery (P1-R21 follow-up, D-P1-58)', () => {
  function entryFor(store: TombstoneStore): { hash: string; keyVersion: string } {
    return store.computeHash('person', TARGET);
  }

  it('a sentinel creation failure latches degraded; verified recovery adopts the intended write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // Fail the sentinel write exactly once: the ledger write lands,
    // but its establishment marker does not.
    let failSentinel = true;
    const sentinelFs: TombstoneFs = {
      ...nodeTombstoneFs,
      openSync: (path, flags, mode) => {
        if (failSentinel && path.endsWith(TOMBSTONE_SENTINEL_FILENAME)) {
          failSentinel = false;
          throw new Error('simulated sentinel failure');
        }
        return nodeOpenSync(path, flags, mode);
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: sentinelFs,
    });
    const { hash, keyVersion } = entryFor(store);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow(/sentinel/);
    // The ledger file holds the entry (the rename landed); the
    // cache was not swapped in, and the store is latched.
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
    expect(store.listEntries()).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8')).entries).toHaveLength(1);
    // Verified recovery: the disk matches the intended write, so
    // the store adopts it, writes the sentinel, and clears the latch.
    expect(store.attemptRecovery()).toBe(true);
    expect(store.isDegraded()).toBe(false);
    expect(store.canPublish()).toBe(false); // unfinished entry still refuses publishing
    expect(store.listEntries()).toHaveLength(1);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    expect(store.isLedgerEstablished()).toBe(true);
    // And the store is writable again.
    const { hash: hash2 } = store.computeHash('person', FIXTURES.moderatorId);
    store.writeEntry({
      hash: hash2,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(store.listEntries()).toHaveLength(2);
  });

  it('a rename that silently does nothing latches, and recovery adopts the pre-save state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // The rename is a no-op exactly once: the live file keeps the
    // old (empty) content, so the readback cannot match.
    let failRenameOnce = true;
    const noRenameFs: TombstoneFs = {
      ...nodeTombstoneFs,
      renameSync: (oldPath, newPath) => {
        if (failRenameOnce) {
          failRenameOnce = false;
          return;
        }
        nodeRenameSync(oldPath, newPath);
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: noRenameFs,
    });
    const { hash, keyVersion } = entryFor(store);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow(/could not be verified from disk/);
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
    // Recovery: the disk holds the pre-save state (empty), which
    // matches the cache — the write provably did not land, so the
    // old state is intact and the latch can clear.
    expect(store.attemptRecovery()).toBe(true);
    expect(store.isDegraded()).toBe(false);
    expect(store.listEntries()).toEqual([]);
    expect(store.canPublish()).toBe(true);
    // A follow-up write (with a real rename now) lands normally.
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
    expect(store.listEntries()).toHaveLength(1);
  });

  it('recovery stays degraded when the disk matches neither the intended nor the pre-save state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // The lying disk from the persistence suite: the live file
    // ends up '{}' — neither the intended entry nor the old state.
    const lyingFs: TombstoneFs = {
      ...nodeTombstoneFs,
      writeFileSync: (fd) => {
        nodeTombstoneFs.writeFileSync(fd, '{}');
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: lyingFs,
    });
    const { hash, keyVersion } = entryFor(store);
    expect(() =>
      store.writeEntry({
        hash,
        kind: 'person',
        keyVersion,
        status: 'in-progress',
        steps: [],
        counts: {},
        createdAt: 1000,
        updatedAt: 1000,
      }),
    ).toThrow();
    expect(store.isDegraded()).toBe(true);
    expect(store.attemptRecovery()).toBe(false);
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
  });

  it('a pre-sentinel ledger gets its sentinel on load after the file is verified', () => {
    const { store, dir } = makeTestTombstones();
    const { hash, keyVersion } = entryFor(store);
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
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    // Simulate a deployment that predates the sentinel: the ledger
    // exists, the marker does not.
    rmSync(join(dir, TOMBSTONE_SENTINEL_FILENAME));
    const migrated = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(migrated.tombstoneFileState()).toBe('ok');
    expect(migrated.isDegraded()).toBe(false);
    expect(migrated.isLedgerEstablished()).toBe(true);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    expect(migrated.listEntries()).toHaveLength(1);
    // And a later loss of the file is recognised as loss, not emptiness.
    rmSync(join(dir, TOMBSTONE_FILENAME));
    const afterLoss = new TombstoneStore({ dir, keys: keysWith(TEST_KEY), logger: testLogger });
    expect(afterLoss.tombstoneFileState()).toBe('corrupt');
    expect(afterLoss.canPublish()).toBe(false);
  });

  it('a failed sentinel migration on load latches degraded instead of running without one', () => {
    const { store, dir } = makeTestTombstones();
    const { hash, keyVersion } = entryFor(store);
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
    rmSync(join(dir, TOMBSTONE_SENTINEL_FILENAME));
    // The sentinel cannot be created on load (every attempt fails).
    const failingFs: TombstoneFs = {
      ...nodeTombstoneFs,
      openSync: (path, flags, mode) => {
        if (path.endsWith(TOMBSTONE_SENTINEL_FILENAME)) {
          throw new Error('simulated sentinel failure');
        }
        return nodeOpenSync(path, flags, mode);
      },
    };
    const migrated = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: failingFs,
    });
    expect(migrated.tombstoneFileState()).toBe('ok');
    expect(migrated.isDegraded()).toBe(true);
    expect(migrated.canPublish()).toBe(false);
  });
});

describe('tombstone directory fsync is strict (Issue #12 follow-up, R21)', () => {
  function entryFor(store: TombstoneStore): { hash: string; keyVersion: string } {
    return store.computeHash('person', TARGET);
  }

  function writeInProgress(store: TombstoneStore): void {
    const { hash, keyVersion } = entryFor(store);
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
  }

  /**
   * A fake fs that fails directory fsync on the Nth call. Directory
   * fds are identified by tracking openSync on the data dir itself
   * — the only directory the store ever opens — so file fsyncs are
   * never affected. The rename gives atomicity; only the directory
   * fsync gives durability, and the tests below prove a failure
   * latches degraded instead of being swallowed as best-effort.
   */
  function dirFsyncFailingFs(dir: string, failOnCall: number): TombstoneFs {
    const dirFds = new Set<number>();
    let calls = 0;
    return {
      ...nodeTombstoneFs,
      openSync: (path, flags, mode) => {
        const fd = nodeOpenSync(path, flags, mode);
        if (path === dir) dirFds.add(fd);
        return fd;
      },
      closeSync: (fd) => {
        dirFds.delete(fd);
        nodeCloseSync(fd);
      },
      fsyncSync: (fd) => {
        if (dirFds.has(fd)) {
          calls += 1;
          if (calls === failOnCall) throw new Error('simulated directory fsync failure');
        }
        nodeFsyncSync(fd);
      },
    };
  }

  it('a directory fsync failure after the rename latches degraded; verified recovery adopts the intended write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // Fail the ledger's own directory fsync — the first directory
    // fsync in the save, right after the rename.
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: dirFsyncFailingFs(dir, 1),
    });
    let message = '';
    try {
      writeInProgress(store);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toMatch(/directory fsync/);
    // The error must NOT claim the ledger is unchanged: the rename
    // landed, so the disk may hold the new state.
    expect(message).not.toMatch(/unchanged/);
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
    expect(store.listEntries()).toEqual([]);
    // The rename did land — the ledger file on disk holds the
    // entry, which is exactly why the failure was ambiguous.
    expect(JSON.parse(readFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8')).entries).toHaveLength(1);
    // Verified recovery: the disk matches the intended write, and
    // the retry of the directory fsync (via ensureSentinel) now
    // succeeds, so the latch clears and the entry is adopted.
    expect(store.attemptRecovery()).toBe(true);
    expect(store.isDegraded()).toBe(false);
    expect(store.listEntries()).toHaveLength(1);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    expect(store.isLedgerEstablished()).toBe(true);
    // And the store is writable again.
    const { hash: hash2, keyVersion: keyVersion2 } = store.computeHash(
      'person',
      FIXTURES.moderatorId,
    );
    store.writeEntry({
      hash: hash2,
      kind: 'person',
      keyVersion: keyVersion2,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(store.listEntries()).toHaveLength(2);
  });

  it('a sentinel directory fsync failure latches, and recovery retries the fsync for the existing sentinel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // Fail the SECOND directory fsync: the ledger's own fsync (call
    // 1) succeeds, the readback verifies, and the sentinel's
    // fsync (call 2) fails — the sentinel file exists on disk but
    // its directory entry is not proven durable.
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: dirFsyncFailingFs(dir, 2),
    });
    expect(() => writeInProgress(store)).toThrow(/sentinel/);
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
    expect(store.listEntries()).toEqual([]);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, TOMBSTONE_FILENAME), 'utf8')).entries).toHaveLength(1);
    // Verified recovery must retry the directory fsync for the
    // already-existing sentinel before clearing the latch — the old
    // ensureSentinel returned early on "exists" and would have
    // cleared it without ever proving the entry durable.
    expect(store.attemptRecovery()).toBe(true);
    expect(store.isDegraded()).toBe(false);
    expect(store.listEntries()).toHaveLength(1);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    expect(store.isLedgerEstablished()).toBe(true);
  });

  it('a failed sentinel migration on load latches, and recovery retries the directory fsync', () => {
    const { store, dir } = makeTestTombstones();
    writeInProgress(store);
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    // Simulate a deployment that predates the sentinel: the ledger
    // exists, the marker does not.
    rmSync(join(dir, TOMBSTONE_SENTINEL_FILENAME));
    // The migration's directory fsync fails once.
    const migrated = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: dirFsyncFailingFs(dir, 1),
    });
    expect(migrated.tombstoneFileState()).toBe('ok');
    expect(migrated.isDegraded()).toBe(true);
    expect(migrated.canPublish()).toBe(false);
    expect(migrated.listEntries()).toHaveLength(1);
    // The sentinel file was created before the fsync failed.
    expect(existsSync(join(dir, TOMBSTONE_SENTINEL_FILENAME))).toBe(true);
    // Recovery retries the directory fsync for the existing
    // sentinel and clears the latch.
    expect(migrated.attemptRecovery()).toBe(true);
    expect(migrated.isDegraded()).toBe(false);
    expect(migrated.isLedgerEstablished()).toBe(true);
    expect(migrated.listEntries()).toHaveLength(1);
  });

  it('a directory fsync that keeps failing keeps the store degraded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-tombstones-'));
    // Fail every directory fsync: the save latches, and recovery
    // cannot clear it because the retry fails too.
    const dirFds = new Set<number>();
    const alwaysFailingFs: TombstoneFs = {
      ...nodeTombstoneFs,
      openSync: (path, flags, mode) => {
        const fd = nodeOpenSync(path, flags, mode);
        if (path === dir) dirFds.add(fd);
        return fd;
      },
      closeSync: (fd) => {
        dirFds.delete(fd);
        nodeCloseSync(fd);
      },
      fsyncSync: (fd) => {
        if (dirFds.has(fd)) throw new Error('simulated directory fsync failure');
        nodeFsyncSync(fd);
      },
    };
    const store = new TombstoneStore({
      dir,
      keys: keysWith(TEST_KEY),
      logger: testLogger,
      fs: alwaysFailingFs,
    });
    expect(() => writeInProgress(store)).toThrow(/directory fsync/);
    expect(store.isDegraded()).toBe(true);
    expect(store.attemptRecovery()).toBe(false);
    expect(store.isDegraded()).toBe(true);
    expect(store.canPublish()).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { createTestDb, testLogger, FIXTURES } from '../helpers.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { pruneRetention, resolveAuditRetentionDays } from '../../src/modules/privacy/retention.js';

/**
 * Retention pruning tests (Slice 5, P1-14; Spec §7). Real database,
 * fixed clock — no live Discord, no real time.
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 7, 17, 0);
const OWNER = { id: FIXTURES.ownerId, tier: 'owner' as const };

function buildHarness() {
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settings = new SettingsService(db, new SettingsRepository(db), audit, testLogger);
  return { db, audit, settings };
}

describe('resolveAuditRetentionDays', () => {
  it('defaults to 90 days when unset', () => {
    const { settings } = buildHarness();
    expect(resolveAuditRetentionDays(settings)).toEqual({ days: 90, invalid: false });
  });

  it('accepts a value inside 30–365', () => {
    const { db, settings } = buildHarness();
    new SettingsRepository(db).upsert('audit_retention_days', '30', OWNER.id, NOW);
    expect(resolveAuditRetentionDays(settings)).toEqual({ days: 30, invalid: false });
  });

  it('falls back to 90 (flagged invalid) for out-of-range or non-numeric values', () => {
    const { db, settings } = buildHarness();
    const repo = new SettingsRepository(db);
    for (const bad of ['29', '366', 'abc', '90.5', '']) {
      repo.upsert('audit_retention_days', bad, OWNER.id, NOW);
      expect(resolveAuditRetentionDays(settings)).toEqual({ days: 90, invalid: true });
    }
  });
});

describe('pruneRetention', () => {
  it('prunes audit rows past the window, processed events past 30 days, and streams past 12 months', () => {
    const { db, audit, settings } = buildHarness();
    // Audit: one row 100 days old (pruned), one 10 days old (kept).
    audit.record({ actorId: OWNER.id, action: 'old', detail: {} }, NOW - 100 * DAY);
    audit.record({ actorId: OWNER.id, action: 'new', detail: {} }, NOW - 10 * DAY);
    // Processed events: one 31 days old (pruned), one 10 days old (kept).
    db.prepare(
      `INSERT INTO processed_events (event_id, type, received_at) VALUES ('old', 't', ?)`,
    ).run(NOW - 31 * DAY);
    db.prepare(
      `INSERT INTO processed_events (event_id, type, received_at) VALUES ('new', 't', ?)`,
    ).run(NOW - 10 * DAY);
    // Streams: one ended 13 months ago (pruned, children cascade),
    // one started 1 month ago (kept).
    const oldStream = db
      .prepare(
        `INSERT INTO streams (twitch_stream_id, started_at, ended_at, title) VALUES ('old', ?, ?, 'Old')`,
      )
      .run(NOW - 400 * DAY, NOW - 395 * DAY);
    const oldId = Number(oldStream.lastInsertRowid);
    db.prepare(
      `INSERT INTO stream_category_history (stream_id, category_name, observed_at_utc) VALUES (?, 'Game', ?)`,
    ).run(oldId, NOW - 400 * DAY);
    db.prepare(
      `INSERT INTO stream_viewer_samples (stream_id, sampled_at_utc, viewer_count) VALUES (?, ?, 5)`,
    ).run(oldId, NOW - 400 * DAY);
    db.prepare(
      `INSERT INTO streams (twitch_stream_id, started_at, ended_at, title) VALUES ('new', ?, NULL, 'New')`,
    ).run(NOW - 30 * DAY);

    const report = pruneRetention({
      db,
      audit,
      settings,
      logger: testLogger,
      clock: { now: () => NOW },
    });
    expect(report).toEqual({
      auditPruned: 1,
      processedEventsPruned: 1,
      streamsPruned: 1,
      deliveredJobsPruned: 0,
      publicationsPruned: 0,
      failedManualJobsScrubbed: 0,
      auditRetentionDays: 90,
      auditRetentionInvalid: false,
    });
    expect((db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n).toBe(1);
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM processed_events').get() as { n: number }).n,
    ).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM streams').get() as { n: number }).n).toBe(1);
    // Children of the pruned stream are gone via ON DELETE CASCADE.
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM stream_category_history').get() as { n: number }).n,
    ).toBe(0);
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM stream_viewer_samples').get() as { n: number }).n,
    ).toBe(0);
  });

  it('uses the configured audit window and prunes nothing when everything is fresh', () => {
    const { db, audit, settings } = buildHarness();
    new SettingsRepository(db).upsert('audit_retention_days', '30', OWNER.id, NOW);
    audit.record({ actorId: OWNER.id, action: 'recent', detail: {} }, NOW - 20 * DAY);
    const report = pruneRetention({
      db,
      audit,
      settings,
      logger: testLogger,
      clock: { now: () => NOW },
    });
    expect(report.auditPruned).toBe(0);
    expect(report.auditRetentionDays).toBe(30);
    expect(report.auditRetentionInvalid).toBe(false);
    // A 40-day-old row IS pruned under the 30-day window.
    audit.record({ actorId: OWNER.id, action: 'old', detail: {} }, NOW - 40 * DAY);
    const second = pruneRetention({
      db,
      audit,
      settings,
      logger: testLogger,
      clock: { now: () => NOW },
    });
    expect(second.auditPruned).toBe(1);
  });

  it('a stream with no end uses its start for the 12-month window', () => {
    const { db, audit, settings } = buildHarness();
    db.prepare(
      `INSERT INTO streams (twitch_stream_id, started_at, ended_at, title) VALUES ('live', ?, NULL, 'Live')`,
    ).run(NOW - 400 * DAY);
    const report = pruneRetention({
      db,
      audit,
      settings,
      logger: testLogger,
      clock: { now: () => NOW },
    });
    expect(report.streamsPruned).toBe(1);
  });
});

it('expires delivered jobs and publications strictly after 90 days and preserves unresolved evidence', () => {
  const h = buildHarness();
  const old = NOW - 90 * DAY - 1;
  const cut = NOW - 90 * DAY;
  const addJob = h.db.prepare(
    "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES (?, 'announce', '{}', ?, ?, ?)",
  );
  const addPub = h.db.prepare(
    "INSERT INTO publications(type, channel_id, idempotency_key, published_at) VALUES ('announcement', ?, ?, ?)",
  );
  addPub.run(FIXTURES.channelId, 'old', old);
  addPub.run(FIXTURES.channelId, 'edge', cut);
  addPub.run(FIXTURES.channelId, 'unsettled', old);
  const stream = h.db
    .prepare("INSERT INTO streams(twitch_stream_id, started_at) VALUES ('protected', ?)")
    .run(NOW - 400 * DAY);
  h.db
    .prepare("UPDATE publications SET stream_id = ? WHERE idempotency_key = 'unsettled'")
    .run(stream.lastInsertRowid);
  addJob.run('old', 'delivered', old, NOW); // later scrub does not reset delivery age
  addJob.run('edge', 'delivered', cut, cut);
  addJob.run('unsettled', 'needs_review', old, old);
  const report = pruneRetention({ ...h, logger: testLogger, clock: { now: () => NOW } });
  expect(report).toMatchObject({ deliveredJobsPruned: 1, publicationsPruned: 1, streamsPruned: 0 });
  expect(
    h.db.prepare('SELECT idempotency_key FROM publications ORDER BY id').pluck().all(),
  ).toEqual(['edge', 'unsettled']);
  expect(h.db.prepare('SELECT idempotency_key FROM outbox_jobs ORDER BY id').pluck().all()).toEqual(
    ['edge', 'unsettled'],
  );
});

it('scrubs old definitively failed manual text after 30 days but retains terminal state', () => {
  const h = buildHarness();
  const old = NOW - 30 * DAY - 1;
  const edge = NOW - 30 * DAY;
  const uncertain = 'announce:manual:100000000000000003';
  const addJob = h.db.prepare(
    "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES (?, 'announce', ?, 'dead', ?, ?)",
  );
  const oldMarker = 'announce:manual:100000000000000001';
  const edgeMarker = 'announce:manual:100000000000000002';
  addJob.run(
    oldMarker,
    JSON.stringify({
      guildId: FIXTURES.guildId,
      channelId: FIXTURES.channelId,
      streamId: null,
      marker: oldMarker,
      recovered: false,
      manualText: 'old secret-looking manual text',
      sendStarted: false,
    }),
    old,
    old,
  );
  addJob.run(
    edgeMarker,
    JSON.stringify({
      guildId: FIXTURES.guildId,
      channelId: FIXTURES.channelId,
      streamId: null,
      marker: edgeMarker,
      recovered: false,
      manualText: 'keep at edge',
      sendStarted: false,
    }),
    edge,
    edge,
  );
  addJob.run(
    uncertain,
    JSON.stringify({
      guildId: FIXTURES.guildId,
      channelId: FIXTURES.channelId,
      streamId: null,
      marker: uncertain,
      recovered: false,
      manualText: 'retain text when send outcome is uncertain',
      sendStarted: true,
    }),
    old,
    old,
  );

  const report = pruneRetention({ ...h, logger: testLogger, clock: { now: () => NOW } });

  expect(report.failedManualJobsScrubbed).toBe(1);
  const oldPayload = JSON.parse(
    h.db.prepare('SELECT payload FROM outbox_jobs WHERE idempotency_key = ?').get(oldMarker)
      .payload,
  );
  expect(oldPayload).toMatchObject({
    marker: oldMarker,
    sendStarted: false,
    terminalDisposition: 'definitively-failed',
  });
  expect(oldPayload).not.toHaveProperty('manualText');
  expect(
    JSON.parse(
      h.db.prepare('SELECT payload FROM outbox_jobs WHERE idempotency_key = ?').get(edgeMarker)
        .payload,
    ),
  ).toHaveProperty('manualText', 'keep at edge');
  expect(
    JSON.parse(
      h.db.prepare('SELECT payload FROM outbox_jobs WHERE idempotency_key = ?').get(uncertain)
        .payload,
    ),
  ).toHaveProperty('manualText', 'retain text when send outcome is uncertain');
});

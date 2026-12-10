import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTestDb,
  makeTestDashboardCleanup,
  makeTestTombstones,
  testLogger,
  FIXTURES,
} from '../helpers.js';
import { holdLockFromChild, releaseLockChild, waitUntilLockHeld } from '../helpers.js';
import { BACKUP_PURGE_LOCK_FILENAME, FileLock } from '../../src/core/file-lock.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { DashboardStateRepository } from '../../src/db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from '../../src/db/repositories/outbox-repository.js';
import { ScheduleInstancesRepository } from '../../src/db/repositories/schedule-instances-repository.js';
import { ScheduleSlotsRepository } from '../../src/db/repositories/schedule-slots-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { SettingsService } from '../../src/config/settings-service.js';
import { ANONYMIZED_ACTOR } from '../../src/core/constants.js';
import { loadTombstoneKeys, TombstoneKeyError, TombstoneStore } from '../../src/core/tombstones.js';
import { ConfirmationCodeStore } from '../../src/core/confirmation-codes.js';
import {
  computeAgeOut,
  enumeratePersonCandidates,
  PurgeService,
  verifyBackupExpiry,
  type PurgeServiceDeps,
} from '../../src/modules/privacy/purge-service.js';
import { FakeDashboardGateway, dashboardMessageShape } from '../fakes/dashboard-gateway.js';
import { DashboardLifecycle } from '../../src/modules/dashboard/lifecycle.js';
import { InstanceLock } from '../../src/core/instance-lock.js';
import { ScheduleService } from '../../src/modules/schedule/schedule-service.js';

/**
 * Purge service tests (Slice 5; Spec §7, Addendum A6/R2-006,
 * plan P1-11/P1-12/P1-24/P1-25/P1-26/P1-27/P1-33/P1-34, D-P1-03,
 * D-P1-04, F-2/F-3/F-5). Real database, real tombstone store on a
 * temp directory, fake Discord gateway — no live Discord.
 */

const GUILD_ID = FIXTURES.guildId;
const CHANNEL_ID = FIXTURES.channelId;
const BOT_ID = '999999999999999999';
const TARGET = FIXTURES.memberId;
const OTHER = FIXTURES.moderatorId;
const OWNER = { id: FIXTURES.ownerId, tier: 'owner' as const };
const NOW = Date.UTC(2026, 11, 7, 17, 0);
const TEST_KEY = 'test-only-tombstone-key-for-slice-5-tests';
const OTHER_KEY = 'another-test-only-tombstone-key-for-tests';

function buildPurgeHarness(
  opts: {
    guildPurgeEnabled?: boolean;
    runExclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
    backupDir?: (dataDir: string) => string;
    deleteDashboardMessage?: (channelId: string, messageId: string) => Promise<boolean>;
  } = {},
) {
  const db = createTestDb();
  const audit = new AuditRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const settings = new SettingsService(db, settingsRepo, audit, testLogger);
  const instances = new ScheduleInstancesRepository(db);
  const outbox = new OutboxRepository(db);
  const dashboardState = new DashboardStateRepository(db);
  const { store: tombstones, dir } = makeTestTombstones();
  const dashboardCleanup = makeTestDashboardCleanup(dir);
  const purge = new PurgeService({
    db,
    audit,
    settings: settingsRepo,
    instances,
    outbox,
    dashboardState,
    dashboardCleanup,
    tombstones,
    slots: new ScheduleSlotsRepository(db),
    codes: new ConfirmationCodeStore({ dir }),
    logger: testLogger,
    clock: { now: () => NOW },
    backupDir: opts.backupDir?.(dir) ?? dir,
    guildId: GUILD_ID,
    runExclusive: opts.runExclusive ?? ((fn) => fn()),
    isGuildPurgeEnabled: () => settings.get('guild_purge_enabled') === 'true',
    ...(opts.deleteDashboardMessage === undefined
      ? {}
      : { deleteDashboardMessage: opts.deleteDashboardMessage }),
  } satisfies PurgeServiceDeps);
  if (opts.guildPurgeEnabled === true) {
    settings.set('guild_purge_enabled', 'true', OWNER);
  }
  return {
    db,
    audit,
    settings,
    settingsRepo,
    instances,
    outbox,
    dashboardState,
    dashboardCleanup,
    tombstones,
    dir,
    purge,
  };
}

type Harness = ReturnType<typeof buildPurgeHarness>;

/** Seed every identifier-bearing field with the target. */
function seedPersonData(h: Harness): void {
  // Audit: authored by the target, and by someone else but naming the target in the detail.
  h.audit.record({ actorId: TARGET, action: 'schedule.add', detail: { at: 'x' } });
  h.audit.record({ actorId: OTHER, action: 'schedule.add', detail: { aboutUserId: TARGET } });
  h.audit.record({ actorId: OTHER, action: 'schedule.add', detail: { at: 'x' } });
  // Settings: last written by the target, and a value naming the target.
  h.settingsRepo.upsert('dashboard_footer_text', 'Saber Lounge', TARGET, NOW);
  h.settingsRepo.upsert('branding_name', `contact ${TARGET}`, OTHER, NOW);
  // Instances: created by the target, and a note naming the target.
  h.instances.create({
    slotId: null,
    origin: 'additional',
    startUtcMs: NOW + 3_600_000,
    title: 'Target stream',
    createdBy: TARGET,
  });
  h.instances.create({
    slotId: null,
    origin: 'additional',
    startUtcMs: NOW + 7_200_000,
    title: 'Other stream',
    note: `ask ${TARGET} about this`,
    createdBy: OTHER,
  });
  // Outbox: a person-only job (exact leaf) and a shared job (substring).
  // Idempotency keys are unique per seed call, so a restore simulation
  // can re-seed the same data without colliding with the scrubbed rows.
  h.db
    .prepare(
      `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
       VALUES (?, 'announce', ?, 'pending', 0, ?, ?)`,
    )
    .run(randomUUID(), JSON.stringify({ userId: TARGET }), NOW, NOW);
  h.db
    .prepare(
      `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
       VALUES (?, 'announce', ?, 'pending', 0, ?, ?)`,
    )
    .run(randomUUID(), JSON.stringify({ guildId: GUILD_ID, text: `hello ${TARGET}` }), NOW, NOW);
  // A delivered job naming the target: scrubbed, not cancelled.
  h.db
    .prepare(
      `INSERT INTO outbox_jobs (idempotency_key, kind, payload, state, attempts, created_at, updated_at)
       VALUES (?, 'announce', ?, 'delivered', 0, ?, ?)`,
    )
    .run(randomUUID(), JSON.stringify({ text: `was ${TARGET}` }), NOW, NOW);
}

function seedGuildData(h: Harness, gateway: FakeDashboardGateway): void {
  h.settingsRepo.upsert('dashboard_channel_id', CHANNEL_ID, OWNER.id, NOW);
  h.settingsRepo.upsert('branding_name', 'Saber Lounge', OWNER.id, NOW);
  const slot = h.db
    .prepare(
      `INSERT INTO schedule_slots (weekday, local_time, title, category, active, created_at, updated_at)
       VALUES (1, '19:00', 'Slot', NULL, 1, ?, ?)`,
    )
    .run(NOW, NOW);
  h.instances.create({
    slotId: Number(slot.lastInsertRowid),
    origin: 'recurring',
    startUtcMs: NOW + 3_600_000,
    title: 'Guild stream',
    createdBy: OWNER.id,
  });
  h.db
    .prepare(`INSERT INTO processed_events (event_id, type, received_at) VALUES ('e1', 't', ?)`)
    .run(NOW);
  h.db
    .prepare(
      `INSERT INTO streams (twitch_stream_id, started_at, ended_at, title) VALUES ('s1', ?, NULL, 'Stream')`,
    )
    .run(NOW);
  h.audit.record({ actorId: OWNER.id, action: 'test', detail: {} });
  h.outbox.enqueueDashboardEdit(GUILD_ID, 'seed');
  // A live dashboard message to delete from Discord.
  gateway.seed(CHANNEL_ID, dashboardMessageShape('1000', CHANNEL_ID, BOT_ID));
  h.dashboardState.upsert(GUILD_ID, {
    channelId: CHANNEL_ID,
    messageId: '1000',
    lastPayloadHash: 'x'.repeat(64),
    lastRenderedAt: NOW,
  });
}

function buildGuildHarness(): Harness & {
  gateway: FakeDashboardGateway;
  lifecycle: DashboardLifecycle;
} {
  const h = buildPurgeHarness({ guildPurgeEnabled: true });
  const gateway = new FakeDashboardGateway(BOT_ID);
  const lock = new InstanceLock(h.db, 60, testLogger);
  expect(lock.acquire()).toBe(true);
  const schedule = new ScheduleService(h.db, {
    slots: new ScheduleSlotsRepository(h.db),
    instances: h.instances,
    dashboardState: h.dashboardState,
    outbox: h.outbox,
    audit: h.audit,
    settings: h.settings,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
  });
  const lifecycle = new DashboardLifecycle({
    dashboardState: h.dashboardState,
    audit: h.audit,
    settings: h.settings,
    schedule,
    gateway,
    lock,
    clock: { now: () => NOW },
    logger: testLogger,
    guildId: GUILD_ID,
    outbox: h.outbox,
    tombstones: h.tombstones,
    cleanupStore: h.dashboardCleanup,
  });
  // Re-wire the purge service with the live-message delete.
  const purgeWithDelete = new PurgeService({
    db: h.db,
    audit: h.audit,
    settings: h.settingsRepo,
    instances: h.instances,
    outbox: h.outbox,
    dashboardState: h.dashboardState,
    dashboardCleanup: h.dashboardCleanup,
    tombstones: h.tombstones,
    slots: new ScheduleSlotsRepository(h.db),
    codes: new ConfirmationCodeStore({ dir: h.dir }),
    logger: testLogger,
    clock: { now: () => NOW },
    backupDir: h.dir,
    guildId: GUILD_ID,
    runExclusive: (fn) => fn(),
    isGuildPurgeEnabled: () => h.settings.get('guild_purge_enabled') === 'true',
    deleteDashboardMessage: (channelId, messageId) =>
      lifecycle.deleteMessageById(channelId, messageId),
  });
  return { ...h, gateway, lifecycle, purge: purgeWithDelete };
}

describe('person purge — the R2-006 deletion drill', () => {
  it('seeds, previews, confirms, purges to zero, and never stores the raw identifier', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);

    const preview = h.purge.previewPerson(TARGET);
    expect(preview.total).toBeGreaterThan(0);
    expect(preview.counts['auditAnonymized']).toBe(2);
    expect(preview.counts['settingsAnonymized']).toBe(2);
    expect(preview.counts['instancesAnonymized']).toBe(2);
    expect(preview.counts['outboxScrubbed']).toBe(3);
    expect(preview.alreadyCompleted).toBe(false);
    // The code is random and single-use (P1-R24, D-P1-46): eight
    // hex characters, never the hash prefix, and it expires.
    expect(preview.confirmCode).toMatch(/^[0-9a-f]{8}$/);
    expect(preview.confirmCode).not.toBe(preview.hash.slice(0, 8));
    expect(preview.confirmExpiresAt).toBe(NOW + 15 * 60 * 1000);
    expect(preview.hash).toMatch(/^[0-9a-f]{64}$/);

    // A wrong confirmation code refuses before anything is written.
    await expect(h.purge.executePerson(TARGET, 'deadbeef', OWNER.id)).rejects.toThrow(
      'Confirmation does not match',
    );
    expect(h.tombstones.listEntries()).toHaveLength(0);

    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(result.alreadyCompleted).toBe(false);
    expect(result.hash).toBe(preview.hash);
    expect(result.counts['auditAnonymized']).toBe(1);
    expect(result.counts['auditScrubbed']).toBe(1);
    expect(result.counts['settingsAnonymized']).toBe(1);
    expect(result.counts['settingsScrubbed']).toBe(1);
    expect(result.counts['instancesAnonymized']).toBe(1);
    expect(result.counts['instancesScrubbed']).toBe(1);
    expect(result.counts['outboxCancelled']).toBe(1);
    expect(result.counts['outboxScrubbed']).toBe(2);

    // Verification: zero everywhere.
    const remaining = h.purge.verifyPerson(TARGET);
    expect(Object.values(remaining).every((n) => n === 0)).toBe(true);

    // Attribution is anonymized (D-P1-03), not deleted: the audit
    // rows survive with the marker, the other actor's rows untouched.
    const auditRows = h.db.prepare('SELECT actor_id, detail FROM audit_log').all() as {
      actor_id: string;
      detail: string;
    }[];
    expect(auditRows.some((r) => r.actor_id === ANONYMIZED_ACTOR)).toBe(true);
    expect(auditRows.some((r) => r.actor_id === OTHER)).toBe(true);
    expect(auditRows.some((r) => r.detail.includes(TARGET))).toBe(false);
    expect(
      h.db.prepare('SELECT COUNT(*) AS n FROM settings WHERE updated_by = ?').get(ANONYMIZED_ACTOR),
    ).toEqual({ n: 1 });
    const note = h.db
      .prepare('SELECT note FROM schedule_instances WHERE title = ?')
      .get('Other stream') as { note: string };
    expect(note.note).toContain(ANONYMIZED_ACTOR);
    expect(note.note).not.toContain(TARGET);

    // Outbox: exactly one job cancelled (the person-only one), with
    // its payload scrubbed; the shared jobs are scrubbed, not cancelled.
    const jobs = h.db
      .prepare('SELECT kind, payload, state FROM outbox_jobs ORDER BY idempotency_key')
      .all() as {
      kind: string;
      payload: string;
      state: string;
    }[];
    expect(jobs.every((j) => !j.payload.includes(TARGET))).toBe(true);
    const dead = jobs.filter((j) => j.state === 'dead');
    expect(dead).toHaveLength(1);
    expect(dead[0]?.payload).toBe(JSON.stringify({ userId: ANONYMIZED_ACTOR }));

    // The tombstone file carries hashes only — never the raw identifier.
    const entry = h.tombstones.getEntry(preview.hash);
    expect(entry?.status).toBe('completed');
    expect(entry?.kind).toBe('person');
    expect(entry?.steps.map((s) => s.name)).toEqual([
      'audit',
      'settings',
      'slots',
      'instances',
      'streams',
      'outbox',
    ]);
    const rawFile = readFileSync(join(h.dir, 'deletion-tombstones.json'), 'utf8');
    expect(rawFile).not.toContain(TARGET);

    // The completion audit entry carries the hash only.
    const completion = h.db
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'privacy.purge.completed'")
      .all() as { actor_id: string; detail: string }[];
    expect(completion).toHaveLength(1);
    expect(completion[0]?.actor_id).toBe(OWNER.id);
    expect(completion[0]?.detail).toContain(preview.hash);
    expect(completion[0]?.detail).not.toContain(TARGET);

    // A dashboard-edit job was enqueued for the re-render.
    expect(h.outbox.countPendingByKind('dashboard-edit')).toBe(1);

    // Re-running confirms instead of re-purging (idempotent) — via
    // a fresh preview, since the first code is spent (P1-R24,
    // D-P1-46: every execute consumes a fresh code, even one that
    // turns out to be already completed).
    const preview2 = h.purge.previewPerson(TARGET);
    expect(preview2.alreadyCompleted).toBe(true);
    expect(preview2.confirmCode).not.toBe(preview.confirmCode);
    const again = await h.purge.executePerson(TARGET, preview2.confirmCode, OWNER.id);
    expect(again.completed).toBe(true);
    expect(again.alreadyCompleted).toBe(true);
    expect(
      h.db
        .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'privacy.purge.completed'")
        .get(),
    ).toEqual({ n: 1 });
  });

  it('rejects a malformed identifier before touching the store', async () => {
    const h = buildPurgeHarness();
    expect(() => h.purge.previewPerson('not-a-snowflake')).toThrow(
      'A user ID must be 16–20 digits.',
    );
    await expect(h.purge.executePerson('123', 'deadbeef', OWNER.id)).rejects.toThrow(
      'A user ID must be 16–20 digits.',
    );
    expect(h.tombstones.listEntries()).toHaveLength(0);
  });

  it('a purge with nothing to delete still records the deletion', async () => {
    const h = buildPurgeHarness();
    const preview = h.purge.previewPerson(TARGET);
    expect(preview.total).toBe(0);
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(h.tombstones.getEntry(preview.hash)?.status).toBe('completed');
  });

  it('person purge reports and retries unresolved superseded dashboard messages', async () => {
    let deletionAllowed = false;
    const h = buildPurgeHarness({
      deleteDashboardMessage: async () => deletionAllowed,
    });
    seedPersonData(h);
    const location = {
      guildId: GUILD_ID,
      channelId: '777777777777777777',
      messageId: '888888888888888888',
    };
    h.dashboardCleanup.record([location]);

    const preview = h.purge.previewPerson(TARGET);
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(result.dashboardCleanupManualDeletes).toEqual([location]);
    expect(h.dashboardCleanup.list(GUILD_ID)).toEqual([location]);

    deletionAllowed = true;
    const retry = h.purge.previewPerson(TARGET);
    const retried = await h.purge.executePerson(TARGET, retry.confirmCode, OWNER.id);
    expect(retried.completed).toBe(true);
    expect(retried.dashboardCleanupManualDeletes).toBeUndefined();
    expect(h.dashboardCleanup.list(GUILD_ID)).toEqual([]);
  });
});

describe('interrupted-purge recovery (P1-33/34)', () => {
  it('resumes an in-progress entry after a simulated restart', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    // Simulate the crash: the entry was written, no step ran.
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(h.tombstones.canPublish()).toBe(false);

    // A new process: a fresh store re-reads the file, a fresh
    // service resumes from the entry alone.
    const store2 = new TombstoneStore({
      dir: h.dir,
      keys: loadTombstoneKeys({ ...process.env, DELETION_TOMBSTONE_KEY: TEST_KEY }),
      logger: testLogger,
    });
    const purge2 = new PurgeService({
      db: h.db,
      audit: h.audit,
      settings: h.settingsRepo,
      instances: h.instances,
      outbox: h.outbox,
      dashboardState: h.dashboardState,
      dashboardCleanup: h.dashboardCleanup,
      tombstones: store2,
      slots: new ScheduleSlotsRepository(h.db),
      codes: new ConfirmationCodeStore({ dir: h.dir }),
      logger: testLogger,
      clock: { now: () => NOW },
      backupDir: h.dir,
      guildId: GUILD_ID,
      runExclusive: (fn) => fn(),
      isGuildPurgeEnabled: () => false,
    });
    const outcome = await purge2.resumeUnfinished();
    expect(outcome.resumed).toBe(1);
    expect(outcome.completed).toBe(1);
    expect(outcome.failed).toEqual([]);
    expect(Object.values(purge2.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
    expect(store2.getEntry(hash)?.status).toBe('completed');
    expect(store2.canPublish()).toBe(true);
  });

  it('completes an entry whose data is already gone (no candidate to recover)', async () => {
    const h = buildPurgeHarness();
    // The purge deleted everything but crashed before marking
    // complete — the entry is in-progress, the data is gone.
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [{ name: 'audit', at: NOW, counts: { auditAnonymized: 1 } }],
      counts: { auditAnonymized: 1 },
      createdAt: NOW,
      updatedAt: NOW,
    });
    const outcome = await h.purge.resumeUnfinished();
    expect(outcome).toEqual({ resumed: 1, completed: 1, failed: [] });
    const entry = h.tombstones.getEntry(hash);
    expect(entry?.status).toBe('completed');
    expect(entry?.steps.map((s) => s.name)).toContain('resume-no-candidate');
  });

  it('a failed entry stays resumable by re-running the command', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'failed',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
      error: 'verification-nonzero',
    });
    expect(h.tombstones.canPublish()).toBe(false);
    const preview = h.purge.previewPerson(TARGET);
    expect(preview.resumable).toBe(true);
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(h.tombstones.canPublish()).toBe(true);
  });
});

describe('restore re-application (P1-25)', () => {
  it('re-purges data that came back with a restore, before publishing resumes', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const preview = h.purge.previewPerson(TARGET);
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);

    // Simulate a restore: the same data is back (re-seeded), the
    // tombstone entry is still completed.
    seedPersonData(h);
    expect(h.purge.verifyPerson(TARGET).auditAnonymized).toBeGreaterThan(0);
    const outcome = await h.purge.reapplyAfterRestore();
    expect(outcome.failed).toEqual([]);
    expect(outcome.completed).toBeGreaterThanOrEqual(1);
    expect(Object.values(h.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
    expect(h.tombstones.getEntry(preview.hash)?.status).toBe('completed');
  });

  it('enumeration recovers the identifier from every covered field', () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const candidates = enumeratePersonCandidates(h.db);
    expect(candidates).toContain(TARGET);
    // A longer digit run containing the identifier still yields it
    // (substring enumeration, matching the LIKE verification).
    h.db
      .prepare('UPDATE schedule_instances SET note = ? WHERE title = ?')
      .run(`call ${`9${TARGET}7`} later`, 'Other stream');
    expect(enumeratePersonCandidates(h.db)).toContain(TARGET);
  });
});

describe('guild purge (P1-12, P1-27)', () => {
  it('deletes every guild row, the live message, and leaves one completion audit entry', async () => {
    const h = buildGuildHarness();
    seedGuildData(h, h.gateway);
    const preview = h.purge.previewGuild();
    expect(preview.enabled).toBe(true);
    expect(preview.total).toBeGreaterThan(0);
    const result = await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(result.dashboardMessageManualDelete).toBeUndefined();
    expect(h.gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);
    const remaining = h.purge.countGuildRows();
    // Every table is empty except audit_log, which holds exactly the
    // completion entry (the purge's own trail).
    expect(remaining['audit_log']).toBe(1);
    for (const [table, count] of Object.entries(remaining)) {
      if (table !== 'audit_log') expect(count).toBe(0);
    }
    expect(h.tombstones.getEntry(preview.hash)?.status).toBe('completed');
    // The instance lock survives: it is the publisher lock, not guild data.
    expect((h.db.prepare('SELECT COUNT(*) AS n FROM instance_lock').get() as { n: number }).n).toBe(
      1,
    );
  });

  it('reports the live message for manual deletion when Discord deletion is unavailable', async () => {
    const h = buildPurgeHarness({ guildPurgeEnabled: true });
    seedGuildData(h, new FakeDashboardGateway(BOT_ID));
    const preview = h.purge.previewGuild();
    const result = await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    // No delete callback was wired in this harness, so the message
    // is listed for manual deletion with its location.
    expect(result.dashboardMessageManualDelete).toEqual({
      channelId: CHANNEL_ID,
      messageId: expect.any(String),
    });
  });

  it('guild purge deletes or reports every superseded dashboard location', async () => {
    const oldMessageId = '888888888888888888';
    const oldLocation = {
      guildId: GUILD_ID,
      channelId: '777777777777777777',
      messageId: oldMessageId,
    };
    let allowOldDelete = false;
    const gateway = new FakeDashboardGateway(BOT_ID);
    const h = buildPurgeHarness({
      guildPurgeEnabled: true,
      deleteDashboardMessage: async (channelId, messageId) => {
        if (messageId === oldMessageId) return allowOldDelete;
        try {
          await gateway.deleteMessage(channelId, messageId);
          return true;
        } catch {
          return false;
        }
      },
    });
    seedGuildData(h, gateway);
    h.dashboardCleanup.record([oldLocation]);

    const preview = h.purge.previewGuild();
    const result = await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(result.dashboardCleanupManualDeletes).toEqual([oldLocation]);
    expect(h.dashboardCleanup.list(GUILD_ID)).toEqual([oldLocation]);
    expect(gateway.messagesIn(CHANNEL_ID)).toHaveLength(0);

    allowOldDelete = true;
    const retry = h.purge.previewGuild();
    const retried = await h.purge.executeGuild(retry.confirmCode, OWNER.id);
    expect(retried.completed).toBe(true);
    expect(retried.dashboardCleanupManualDeletes).toBeUndefined();
    expect(h.dashboardCleanup.list(GUILD_ID)).toEqual([]);
  });

  it('refuses while guild_purge_enabled is off', async () => {
    const h = buildPurgeHarness();
    const preview = h.purge.previewGuild();
    expect(preview.enabled).toBe(false);
    await expect(h.purge.executeGuild(preview.confirmCode, OWNER.id)).rejects.toThrow(
      'Guild purge is disabled',
    );
  });
});

describe('backup age-out (P1-26)', () => {
  function backupDirWith(mtimes: number[]): string {
    const { dir } = makeTestTombstones();
    mtimes.forEach((mtime, i) => {
      const path = join(dir, `saber-lounge-2026-12-0${i + 1}.db`);
      writeFileSync(path, 'x');
      const at = new Date(mtime);
      utimesSync(path, at, at);
    });
    return dir;
  }

  it('ages out 7 days after the newest backup, prediction assured when backups are running', () => {
    const dir = backupDirWith([NOW - 60 * 60 * 1000, NOW - 25 * 60 * 60 * 1000]);
    const ageOut = computeAgeOut(dir, NOW);
    expect(ageOut.predictionAssured).toBe(true);
    expect(ageOut.ageOutAt).toBe(NOW - 60 * 60 * 1000 + 7 * 24 * 60 * 60 * 1000);
    expect(ageOut.backupCount).toBe(2);
  });

  it('prediction is not assured when the newest backup is over 48 h old', () => {
    const dir = backupDirWith([NOW - 72 * 60 * 60 * 1000]);
    const ageOut = computeAgeOut(dir, NOW);
    expect(ageOut.predictionAssured).toBe(false);
    expect(ageOut.ageOutAt).not.toBeNull();
  });

  it('has nothing to age out when no backups exist', () => {
    const { dir } = makeTestTombstones();
    const ageOut = computeAgeOut(dir, NOW);
    expect(ageOut).toEqual({
      ageOutAt: null,
      predictionAssured: true,
      newestBackupAt: null,
      backupCount: 0,
      inventory: 'empty',
      snapshot: [],
    });
  });

  it('ignores non-backup files in the directory', () => {
    const { dir } = makeTestTombstones();
    writeFileSync(join(dir, 'deletion-tombstones.json'), '{}');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    expect(computeAgeOut(dir, NOW).backupCount).toBe(0);
  });
});

/** Build a second purge service over the same DB and tombstone
 * directory, but with a different key set — a simulated restart
 * after key rotation (or loss). */
function buildServiceWithKeys(
  h: Harness,
  keys: ReturnType<typeof loadTombstoneKeys>,
  extra: Partial<PurgeServiceDeps> = {},
): { store: TombstoneStore; purge: PurgeService } {
  const store = new TombstoneStore({ dir: h.dir, keys, logger: testLogger });
  const purge = new PurgeService({
    db: h.db,
    audit: h.audit,
    settings: h.settingsRepo,
    instances: h.instances,
    outbox: h.outbox,
    dashboardState: h.dashboardState,
    dashboardCleanup: h.dashboardCleanup,
    tombstones: store,
    slots: new ScheduleSlotsRepository(h.db),
    codes: new ConfirmationCodeStore({ dir: h.dir }),
    logger: testLogger,
    clock: { now: () => NOW },
    backupDir: h.dir,
    guildId: GUILD_ID,
    runExclusive: (fn) => fn(),
    isGuildPurgeEnabled: () => h.settings.get('guild_purge_enabled') === 'true',
    ...extra,
  } satisfies PurgeServiceDeps);
  return { store, purge };
}

function keysWith(
  current: string | undefined,
  retired: string[] = [],
  lostAcknowledged = false,
): ReturnType<typeof loadTombstoneKeys> {
  return { current, retired, lostAcknowledged };
}

/** Seed the identifier in every field the coverage list covers. */
function seedEveryField(h: Harness, streamKey = '123456789'): void {
  seedPersonData(h);
  new ScheduleSlotsRepository(h.db).create(
    { weekday: 1, localTime: '19:00', title: `Hosted by ${TARGET}`, category: `with ${TARGET}` },
    NOW,
  );
  h.instances.create({
    slotId: null,
    origin: 'additional',
    startUtcMs: NOW + 10_800_000,
    title: `Show ${TARGET}`,
    category: `cat ${TARGET}`,
    note: `note ${TARGET}`,
    createdBy: OTHER,
  });
  const streamId = Number(
    h.db
      .prepare(`INSERT INTO streams (twitch_stream_id, title, started_at) VALUES (?, ?, ?)`)
      .run(streamKey, `Live with ${TARGET}`, NOW).lastInsertRowid,
  );
  h.db
    .prepare(
      `INSERT INTO stream_category_history (stream_id, category_name, observed_at_utc) VALUES (?, ?, ?)`,
    )
    .run(streamId, `Playing with ${TARGET}`, NOW);
}

describe('key rotation and loss (P1-R20, D-P1-47)', () => {
  it('a purge started under key A completes after rotation to B with A retired — same hash, same entry', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    // An unfinished entry created under key A (the original key).
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    // Restart under rotated keys: B current, A retired.
    const { store: rotated, purge: purge2 } = buildServiceWithKeys(
      h,
      keysWith(OTHER_KEY, [TEST_KEY]),
    );
    expect(rotated.isVerifiable(rotated.getEntry(hash)!)).toBe(true);
    const outcome = await purge2.resumeUnfinished();
    expect(outcome).toEqual({ resumed: 1, completed: 1, failed: [] });
    // Identity preserved: the same entry, the same hash, still
    // versioned under the original key — never recomputed under B.
    const entry = rotated.getEntry(hash);
    expect(entry?.status).toBe('completed');
    expect(entry?.keyVersion).toBe(keyVersion);
    expect(Object.values(purge2.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
  });

  it('a missing key fails closed: the entry is never completed on "no candidate", and the restore marker stands', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    // Restart with the old key gone entirely (not retired).
    const { store: lost, purge: purge2 } = buildServiceWithKeys(h, keysWith(OTHER_KEY));
    expect(lost.isVerifiable(lost.getEntry(hash)!)).toBe(false);
    expect(lost.canPublish()).toBe(false);
    const outcome = await purge2.resumeUnfinished();
    expect(outcome.resumed).toBe(0);
    expect(outcome.completed).toBe(0);
    expect(outcome.failed).toEqual([{ hash, error: 'tombstone-key-unavailable' }]);
    expect(lost.getEntry(hash)?.status).toBe('in-progress');
    // A restore must not clear its marker while the entry is
    // unverifiable: the restored data may still name the person.
    writeFileSync(join(h.dir, 'restore-pending.json'), JSON.stringify({ backup: 'x', at: NOW }));
    const reapply = await purge2.reapplyAfterRestore();
    expect(reapply.failed).toEqual([{ hash, error: 'tombstone-key-unavailable' }]);
    expect(existsSync(join(h.dir, 'restore-pending.json'))).toBe(true);
    expect(Object.values(purge2.verifyPerson(TARGET)).some((n) => n > 0)).toBe(true);
  });

  it('acknowledged loss still refuses publishing and never completes an unverifiable purge (D-P1-55)', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const { hash, keyVersion } = h.tombstones.computeHash('person', TARGET);
    h.tombstones.writeEntry({
      hash,
      kind: 'person',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    // The owner acknowledged the loss explicitly (env var +
    // runbook): the state is reported as acknowledged, but the
    // gate stays closed — acknowledgement records that the loss is
    // known, it does not re-open publishing (D-P1-55), and the
    // purge it cannot verify stays unfinished.
    const { store: acknowledged, purge: purge2 } = buildServiceWithKeys(
      h,
      keysWith(OTHER_KEY, [], true),
    );
    expect(acknowledged.keyState()).toBe('lost-acknowledged');
    expect(acknowledged.canPublish()).toBe(false);
    const outcome = await purge2.resumeUnfinished();
    expect(outcome.completed).toBe(0);
    expect(outcome.failed).toEqual([{ hash, error: 'tombstone-key-unavailable' }]);
    expect(acknowledged.getEntry(hash)?.status).toBe('in-progress');
    // A purge attempt fails closed too: the unverifiable unfinished
    // entry blocks any new purge for the identifier.
    await expect(purge2.executePersonInternal(TARGET, OWNER.id)).rejects.toBeInstanceOf(
      TombstoneKeyError,
    );
  });
});

describe('deletion coverage (P1-R22, D-P1-50/D-P1-51)', () => {
  it('verification and purge cover every rendered field: templates, instances, streams, categories', async () => {
    const h = buildPurgeHarness();
    seedEveryField(h);
    const counts = h.purge.verifyPerson(TARGET);
    expect(counts.slotsScrubbed).toBeGreaterThan(0);
    expect(counts.streamsScrubbed).toBeGreaterThan(0);
    expect(counts.categoriesScrubbed).toBeGreaterThan(0);
    // The preview counts every instance row naming the identifier
    // under instancesAnonymized (the scrub/anonymize split is only
    // known after the purge runs — Slice 5 preview shape).
    expect(counts.instancesAnonymized).toBeGreaterThan(0);
    const preview = h.purge.previewPerson(TARGET);
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(result.completed).toBe(true);
    expect(result.counts.slotsScrubbed).toBeGreaterThan(0);
    expect(result.counts.streamsScrubbed).toBeGreaterThan(0);
    expect(result.counts.categoriesScrubbed).toBeGreaterThan(0);
    expect(result.counts.instancesScrubbed).toBeGreaterThan(0);
    expect(result.dashboardRefreshQueued).toBe(true);
    expect(Object.values(h.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
    // Rendered content is scrubbed in place, not left naming the person.
    const slot = h.db
      .prepare('SELECT title, category FROM schedule_slots WHERE title LIKE ?')
      .get('%deleted-user%') as { title: string; category: string | null };
    expect(slot.title).toContain('deleted-user');
    expect(slot.title).not.toContain(TARGET);
    const stream = h.db.prepare('SELECT title FROM streams').get() as { title: string };
    expect(stream.title).toContain('deleted-user');
    expect(stream.title).not.toContain(TARGET);
    const category = h.db.prepare('SELECT category_name FROM stream_category_history').get() as {
      category_name: string;
    };
    expect(category.category_name).toContain('deleted-user');
    expect(category.category_name).not.toContain(TARGET);
  });

  it('restore enumeration covers exactly the verification fields (parity)', async () => {
    const h = buildPurgeHarness();
    seedEveryField(h);
    // Enumeration finds the identifier wherever verification does.
    expect(enumeratePersonCandidates(h.db)).toContain(TARGET);
    const preview = h.purge.previewPerson(TARGET);
    await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(Object.values(h.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
    // A restore brings the same data back; re-application must find
    // it again through enumeration alone and re-purge it to zero.
    seedEveryField(h, '987654321');
    expect(enumeratePersonCandidates(h.db)).toContain(TARGET);
    writeFileSync(join(h.dir, 'restore-pending.json'), JSON.stringify({ backup: 'x', at: NOW }));
    const outcome = await h.purge.reapplyAfterRestore();
    expect(outcome.failed).toEqual([]);
    expect(outcome.completed).toBe(1);
    expect(Object.values(h.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
  });

  it('a self-purge anonymizes the completion audit actor and verifies after writing it', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const preview = h.purge.previewPerson(TARGET);
    // The actor IS the target: the completion record must not
    // reintroduce them after the zero verification.
    const result = await h.purge.executePerson(TARGET, preview.confirmCode, TARGET);
    expect(result.completed).toBe(true);
    const completion = h.db
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'privacy.purge.completed'")
      .all() as { actor_id: string; detail: string }[];
    expect(completion).toHaveLength(1);
    expect(completion[0]?.actor_id).toBe(ANONYMIZED_ACTOR);
    expect(completion[0]?.detail).toContain(preview.hash);
    expect(completion[0]?.detail).not.toContain(TARGET);
    expect(Object.values(h.purge.verifyPerson(TARGET)).every((n) => n === 0)).toBe(true);
  });
});

describe('guild manual-delete durability (P1-R22, D-P1-52)', () => {
  it('persists the location across a restart and retries it on re-run', async () => {
    const h = buildPurgeHarness({ guildPurgeEnabled: true });
    const gateway = new FakeDashboardGateway(BOT_ID);
    seedGuildData(h, gateway);
    const deleted: string[] = [];
    // First attempt: Discord deletion is unavailable (throws).
    // NOTE: buildServiceWithKeys builds its own store on the same
    // directory — the entry lives in that store's cache, not in
    // the harness store's (which was loaded before the purge ran).
    const { store: store1, purge: purge1 } = buildServiceWithKeys(h, keysWith(TEST_KEY), {
      deleteDashboardMessage: async () => {
        throw new Error('Discord unavailable');
      },
    });
    const preview = purge1.previewGuild();
    const first = await purge1.executeGuild(preview.confirmCode, OWNER.id);
    expect(first.completed).toBe(true);
    expect(first.dashboardMessageManualDelete).toEqual({
      channelId: CHANNEL_ID,
      messageId: '1000',
    });
    // The location survives on the entry — the state row is gone.
    expect(store1.getEntry(first.hash)?.manualDelete).toEqual({
      channelId: CHANNEL_ID,
      messageId: '1000',
    });
    // Simulated restart: a fresh store and service on the same
    // directory, Discord working again. The gate is stubbed on for
    // the re-run — re-enabling it through settings would itself
    // create rows, so the already-completed path is exercised with
    // zero guild rows left, as the system paths (resume/reapply)
    // see it.
    const { store: store2, purge: purge2 } = buildServiceWithKeys(h, keysWith(TEST_KEY), {
      isGuildPurgeEnabled: () => true,
      deleteDashboardMessage: async (_channelId: string, messageId: string) => {
        deleted.push(messageId);
        return true;
      },
    });
    expect(store2.getEntry(first.hash)?.manualDelete).toEqual({
      channelId: CHANNEL_ID,
      messageId: '1000',
    });
    const preview2 = purge2.previewGuild();
    const again = await purge2.executeGuild(preview2.confirmCode, OWNER.id);
    expect(again.completed).toBe(true);
    expect(again.alreadyCompleted).toBe(true);
    expect(deleted).toEqual(['1000']);
    expect(again.dashboardMessageManualDelete).toBeUndefined();
    expect(store2.getEntry(first.hash)?.manualDelete).toBeUndefined();
  });
});

describe('backup expiration (P1-R23, D-P1-53)', () => {
  it('distinguishes unknown inventory from empty: prediction never assured on unknown', () => {
    const { dir } = makeTestTombstones();
    const notADirectory = join(dir, 'not-a-directory');
    writeFileSync(notADirectory, 'x');
    const unknown = computeAgeOut(notADirectory, NOW);
    expect(unknown.inventory).toBe('unknown');
    expect(unknown.predictionAssured).toBe(false);
    expect(unknown.ageOutAt).toBeNull();
    const empty = computeAgeOut(dir, NOW);
    expect(empty.inventory).toBe('empty');
    expect(empty.predictionAssured).toBe(true);
    expect(empty.ageOutAt).toBeNull();
  });

  it('verifies actual expiry: recorded backups must really be gone', () => {
    const { dir } = makeTestTombstones();
    const name = 'saber-lounge-2026-12-01T00-00-00Z.db';
    writeFileSync(join(dir, name), 'backup');
    const snapshot = [{ name, mtime: NOW }];
    expect(verifyBackupExpiry(snapshot, dir)).toEqual({ state: 'pending', remaining: [name] });
    rmSync(join(dir, name));
    expect(verifyBackupExpiry(snapshot, dir)).toEqual({ state: 'verified', remaining: [] });
    // No snapshot at all (a pre-R23 entry): unknown, never verified
    // on an absence of evidence.
    expect(verifyBackupExpiry(undefined, dir)).toEqual({ state: 'unknown', remaining: [] });
    // An empty snapshot WAS recorded: nothing existed to expire.
    expect(verifyBackupExpiry([], dir)).toEqual({ state: 'verified', remaining: [] });
    // A missing directory means the recorded files are gone too.
    expect(verifyBackupExpiry(snapshot, join(dir, 'missing-dir'))).toEqual({
      state: 'verified',
      remaining: [],
    });
    // An unreadable directory (a file in the way) is unknown, not verified.
    const notADirectory = join(dir, 'not-a-directory');
    writeFileSync(notADirectory, 'x');
    expect(verifyBackupExpiry(snapshot, notADirectory)).toEqual({
      state: 'unknown',
      remaining: [],
    });
  });

  it('tracks retained restore files separately from rotating backups', () => {
    const { dir } = makeTestTombstones();
    const backupDir = join(dir, 'backups');
    const stage = '.deployment-snapshot-test.db';
    writeFileSync(join(dir, stage), 'staged');
    writeFileSync(join(dir, stage + '.original'), 'checkpointed');
    const result = computeAgeOut(backupDir, NOW, { dataDir: dir });
    expect(result.backupCount).toBe(2);
    expect(verifyBackupExpiry(result.snapshot, backupDir).state).toBe('unknown');
    expect(result.ageOutAt).toBeNull();
    rmSync(join(dir, stage));
    expect(verifyBackupExpiry(result.snapshot, backupDir, dir)).toEqual({
      state: 'pending',
      remaining: [stage + '.original'],
    });
    rmSync(join(dir, stage + '.original'));
    expect(verifyBackupExpiry(result.snapshot, backupDir, dir).state).toBe('verified');

    const emptySnapshot = computeAgeOut(backupDir, NOW, { dataDir: dir });
    expect(emptySnapshot.snapshot).toEqual([]);
    const interruptedStage = '.deployment-snapshot-interrupted.db';
    writeFileSync(join(dir, interruptedStage), 'staged before restore marker');
    expect(verifyBackupExpiry(emptySnapshot.snapshot, backupDir, dir)).toEqual({
      state: 'pending',
      remaining: [interruptedStage],
    });
  });

  it('clears an older backup snapshot when reopened completion inventory is unknown', async () => {
    let backupDir = '';
    const h = buildPurgeHarness({
      backupDir: (dataDir) => {
        backupDir = join(dataDir, 'backups-not-a-directory');
        return backupDir;
      },
    });
    seedPersonData(h);
    const preview = h.purge.previewPerson(TARGET);
    const first = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    expect(first.completed).toBe(true);
    expect(h.tombstones.getEntry(preview.hash)?.backupsAtPurge).toEqual([]);

    writeFileSync(backupDir, 'not a directory');
    seedPersonData(h);
    const reapplied = await h.purge.reapplyAfterRestore();
    expect(reapplied.failed).toEqual([]);
    expect(h.tombstones.getEntry(preview.hash)?.backupsAtPurge).toBeUndefined();
    expect(h.purge.checkBackupExpiry(preview.hash).state).toBe('unknown');
  });

  it('records the pre-purge backup snapshot on the entry and checks it', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const name = 'saber-lounge-2026-12-01T00-00-00Z.db';
    writeFileSync(join(h.dir, name), 'backup');
    const preview = h.purge.previewPerson(TARGET);
    await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
    const entry = h.tombstones.getEntry(preview.hash);
    expect(entry?.backupsAtPurge?.map((b) => b.name)).toEqual([name]);
    expect(h.purge.checkBackupExpiry(preview.hash)).toEqual({
      state: 'pending',
      remaining: [name],
    });
    rmSync(join(h.dir, name));
    expect(h.purge.checkBackupExpiry(preview.hash)).toEqual({
      state: 'verified',
      remaining: [],
    });
  });
});

describe('repeated guild purge and restore (P1-R24)', () => {
  it('re-running a completed guild purge completes again without duplicating the completion record', async () => {
    const h = buildGuildHarness();
    const preview = h.purge.previewGuild();
    const first = await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    expect(first.completed).toBe(true);
    expect(first.alreadyCompleted).toBe(false);
    // The gate is off after a guild purge (the setting was deleted
    // with everything else): re-enable it for the re-run.
    h.settings.set('guild_purge_enabled', 'true', OWNER);
    const preview2 = h.purge.previewGuild();
    const again = await h.purge.executeGuild(preview2.confirmCode, OWNER.id);
    expect(again.completed).toBe(true);
    // Exactly one anonymous completion record, never duplicated.
    const completion = h.db
      .prepare(
        "SELECT actor_id, detail FROM audit_log WHERE action = 'privacy.guild-purge.completed'",
      )
      .all() as { actor_id: string; detail: string }[];
    expect(completion).toHaveLength(1);
    expect(completion[0]?.actor_id).toBe('system');
    expect(completion[0]?.detail).toContain(first.hash);
    expect(completion[0]?.detail).not.toContain(GUILD_ID);
    expect(h.tombstones.getEntry(first.hash)?.status).toBe('completed');
  });

  it('a restore re-purges the guild rows before publishing resumes', async () => {
    const h = buildGuildHarness();
    const preview = h.purge.previewGuild();
    await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    // Simulate a restore bringing guild rows back.
    h.settingsRepo.upsert('branding_name', 'Restored', OTHER, NOW);
    h.audit.record({ actorId: OTHER, action: 'schedule.add', detail: { at: 'x' } });
    writeFileSync(join(h.dir, 'restore-pending.json'), JSON.stringify({ backup: 'x', at: NOW }));
    const outcome = await h.purge.reapplyAfterRestore();
    expect(outcome.failed).toEqual([]);
    expect(outcome.completed).toBe(1);
    // Only the single anonymous completion record remains.
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    expect(
      h.db
        .prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'privacy.guild-purge.completed'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });
});

describe('backup/purge exclusion lock (P1-R23 follow-up, D-P1-56)', () => {
  it('a backup holding the lock refuses the person purge with nothing deleted; the retry snapshots the landed backup', async () => {
    const h = buildPurgeHarness();
    seedPersonData(h);
    const preCounts = h.purge.verifyPerson(TARGET);
    expect(h.purge.personTotal(preCounts)).toBeGreaterThan(0);
    // The child stands in for a backup inside its
    // snapshot-through-rename window.
    const lockPath = join(h.dir, BACKUP_PURGE_LOCK_FILENAME);
    writeFileSync(lockPath, '');
    const child = holdLockFromChild(lockPath);
    try {
      await waitUntilLockHeld(lockPath);
      const preview = h.purge.previewPerson(TARGET);
      const refused = await h.purge.executePerson(TARGET, preview.confirmCode, OWNER.id);
      expect(refused.completed).toBe(false);
      expect(refused.error).toBe('backup-in-progress');
      // Nothing was deleted and no tombstone was written.
      expect(h.purge.verifyPerson(TARGET)).toEqual(preCounts);
      expect(h.tombstones.listEntries()).toHaveLength(0);
      // While the purge was refused, the backup's rename lands.
      const landed = join(h.dir, 'saber-lounge-2026-12-07.db');
      writeFileSync(landed, 'x');
      const at = new Date(NOW - 60 * 60 * 1000);
      utimesSync(landed, at, at);
    } finally {
      await releaseLockChild(child);
    }
    // The retry succeeds — and its completion snapshot includes
    // the backup that landed during the refused window, so the
    // file is in the expiry-verification set instead of missed.
    const retry = h.purge.previewPerson(TARGET);
    const done = await h.purge.executePerson(TARGET, retry.confirmCode, OWNER.id);
    expect(done.completed).toBe(true);
    const entry = h.tombstones.getEntry(done.hash);
    expect(entry?.status).toBe('completed');
    expect(
      entry?.backupsAtPurge?.some((snapshot) => snapshot.name === 'saber-lounge-2026-12-07.db'),
    ).toBe(true);
  });

  it('a guild purge holds the lock across its run, including the async dashboard delete', async () => {
    const h = buildPurgeHarness({ guildPurgeEnabled: true });
    seedGuildData(h, new FakeDashboardGateway(BOT_ID));
    // Gate the live-message delete: the purge pauses there, holding
    // the exclusion lock, until the test releases it.
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const gated = new PurgeService({
      db: h.db,
      audit: h.audit,
      settings: h.settingsRepo,
      instances: h.instances,
      outbox: h.outbox,
      dashboardState: h.dashboardState,
      dashboardCleanup: h.dashboardCleanup,
      tombstones: h.tombstones,
      slots: new ScheduleSlotsRepository(h.db),
      codes: new ConfirmationCodeStore({ dir: h.dir }),
      logger: testLogger,
      clock: { now: () => NOW },
      backupDir: h.dir,
      guildId: GUILD_ID,
      runExclusive: (fn) => fn(),
      isGuildPurgeEnabled: () => h.settings.get('guild_purge_enabled') === 'true',
      deleteDashboardMessage: async () => {
        await deleteGate;
        return true;
      },
    });
    const preview = gated.previewGuild();
    const pending = gated.executeGuild(preview.confirmCode, OWNER.id);
    // Wait until the purge is inside its window (the entry is
    // written and the lock is held) — the probe fails exactly then.
    await waitUntilLockHeld(join(h.dir, BACKUP_PURGE_LOCK_FILENAME));
    expect(h.tombstones.listUnfinished()).toHaveLength(1);
    const probe = new FileLock(join(h.dir, BACKUP_PURGE_LOCK_FILENAME));
    expect(probe.tryAcquire()).toBe(false);
    releaseDelete();
    const done = await pending;
    expect(done.completed).toBe(true);
    // The lock is released when the purge completes.
    expect(probe.tryAcquire()).toBe(true);
    probe.release();
  });
});

describe('guild-purge gate recheck inside the executor (P1-R24 follow-up, D-P1-59)', () => {
  it('refuses when the gate closes while the command waits for its executor turn', async () => {
    let releaseExecutor!: () => void;
    const executorGate = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });
    const h = buildPurgeHarness({
      guildPurgeEnabled: true,
      runExclusive: (fn) => executorGate.then(() => fn()),
    });
    seedGuildData(h, new FakeDashboardGateway(BOT_ID));
    const preview = h.purge.previewGuild();
    expect(preview.enabled).toBe(true);
    const pending = h.purge.executeGuild(preview.confirmCode, OWNER.id);
    // The command checked the gate (on) and consumed the code, and
    // is now waiting for its turn. Disable the purge meanwhile.
    h.settings.set('guild_purge_enabled', 'false', OWNER);
    const rowsBefore = h.purge.countGuildRows();
    expect(h.purge.guildTotal(rowsBefore)).toBeGreaterThan(0);
    releaseExecutor();
    await expect(pending).rejects.toThrow('Guild purge is disabled');
    // The recheck fired before any row was touched: nothing was
    // deleted and no tombstone was written.
    expect(h.purge.countGuildRows()).toEqual(rowsBefore);
    expect(h.tombstones.listEntries()).toHaveLength(0);
  });

  it('the recovery path bypasses the gate explicitly and records the bypass on the entry', async () => {
    const h = buildPurgeHarness(); // gate off from the start
    seedGuildData(h, new FakeDashboardGateway(BOT_ID));
    // An unfinished guild entry from an earlier attempt: the purge
    // already deleted the gate setting itself, so the gate is off.
    const { hash, keyVersion } = h.tombstones.computeHash('guild', GUILD_ID);
    h.tombstones.writeEntry({
      hash,
      kind: 'guild',
      keyVersion,
      status: 'in-progress',
      steps: [],
      counts: {},
      createdAt: NOW,
      updatedAt: NOW,
    });
    const result = await h.purge.executeGuildRecovery();
    expect(result.completed).toBe(true);
    const remaining = h.purge.countGuildRows();
    expect(remaining['audit_log']).toBe(1);
    for (const [table, count] of Object.entries(remaining)) {
      if (table !== 'audit_log') expect(count).toBe(0);
    }
    const entry = h.tombstones.getEntry(hash);
    expect(entry?.status).toBe('completed');
    expect(entry?.steps.some((step) => step.name === 'recovery-bypass')).toBe(true);
  });
});

it.each(['dispatching', 'needs_review'] as const)(
  'retains a %s announcement and its reservation until the send is resolved',
  async (state) => {
    const h = buildGuildHarness();
    seedGuildData(h, h.gateway);
    const streamId = h.db
      .prepare("SELECT id FROM streams WHERE twitch_stream_id = 's1'")
      .pluck()
      .get();
    const marker = 'announce:stream:s1';
    h.db
      .prepare(
        `INSERT INTO publications(type, stream_id, channel_id, idempotency_key)
    VALUES ('announcement', ?, ?, ?)`,
      )
      .run(streamId, CHANNEL_ID, marker);
    h.db
      .prepare(
        `INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at)
    VALUES (?, 'announce', ?, ?, ?, ?)`,
      )
      .run(marker, JSON.stringify({ sendStarted: true }), state, NOW, NOW);
    const preview = h.purge.previewGuild();
    const result = await h.purge.executeGuild(preview.confirmCode, OWNER.id);
    expect(result).toMatchObject({
      completed: false,
      counts: {},
      error: 'announcement-outcome-unresolved',
      remaining: { unresolvedAnnouncementSends: 1 },
    });
    expect(h.tombstones.getEntry(preview.hash)).toBeUndefined();
    expect(h.tombstones.canPublish()).toBe(true);
    expect(h.gateway.messagesIn(CHANNEL_ID)).toHaveLength(1);
    expect(
      h.db.prepare('SELECT state FROM outbox_jobs WHERE idempotency_key = ?').pluck().get(marker),
    ).toBe(state);
    expect(h.db.prepare('SELECT count(*) FROM publications').pluck().get()).toBe(1);

    h.db
      .prepare("UPDATE outbox_jobs SET state = 'delivered' WHERE idempotency_key = ?")
      .run(marker);
    const next = h.purge.previewGuild();
    expect((await h.purge.executeGuild(next.confirmCode, OWNER.id)).completed).toBe(true);
    expect(h.db.prepare('SELECT count(*) FROM publications').pluck().get()).toBe(0);
    expect(h.db.prepare('SELECT count(*) FROM outbox_jobs').pluck().get()).toBe(0);
  },
);

it.each(['dispatching', 'needs_review'] as const)(
  'person purge retains the route of an unsettled %s announcement',
  async (state) => {
    const h = buildGuildHarness();
    seedGuildData(h, h.gateway);
    const streamId = h.db
      .prepare("SELECT id FROM streams WHERE twitch_stream_id = 's1'")
      .pluck()
      .get();
    const marker = 'announce:stream:s1';
    const stored = JSON.stringify({
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      streamId,
      marker,
      sendStarted: true,
    });
    h.db
      .prepare(
        "INSERT INTO publications(type, stream_id, channel_id, idempotency_key) VALUES ('announcement', ?, ?, ?)",
      )
      .run(streamId, CHANNEL_ID, marker);
    h.db
      .prepare(
        "INSERT INTO outbox_jobs(idempotency_key, kind, payload, state, created_at, updated_at) VALUES (?, 'announce', ?, ?, ?, ?)",
      )
      .run(marker, stored, state, NOW, NOW);
    const unrelated = h.purge.previewPerson(TARGET);
    expect((await h.purge.executePerson(TARGET, unrelated.confirmCode, OWNER.id)).completed).toBe(
      true,
    );
    const preview = h.purge.previewPerson(CHANNEL_ID);
    const result = await h.purge.executePerson(CHANNEL_ID, preview.confirmCode, OWNER.id);
    expect(result).toMatchObject({
      completed: false,
      error: 'announcement-outcome-unresolved',
      remaining: { unresolvedAnnouncementSends: 1 },
    });
    expect(h.tombstones.getEntry(preview.hash)).toBeUndefined();
    expect(h.tombstones.canPublish()).toBe(true);
    expect(
      h.db.prepare('SELECT state, payload FROM outbox_jobs WHERE idempotency_key = ?').get(marker),
    ).toEqual({ state, payload: stored });
    expect(
      h.db
        .prepare('SELECT channel_id FROM publications WHERE idempotency_key = ?')
        .pluck()
        .get(marker),
    ).toBe(CHANNEL_ID);
    const guild = h.purge.previewGuild();
    expect(await h.purge.executeGuild(guild.confirmCode, OWNER.id)).toMatchObject({
      completed: false,
      error: 'announcement-outcome-unresolved',
    });

    h.db
      .prepare("UPDATE outbox_jobs SET state = 'delivered' WHERE idempotency_key = ?")
      .run(marker);
    const settled = h.purge.previewPerson(CHANNEL_ID);
    expect((await h.purge.executePerson(CHANNEL_ID, settled.confirmCode, OWNER.id)).completed).toBe(
      true,
    );
    const delivered = h.db
      .prepare('SELECT state, payload FROM outbox_jobs WHERE idempotency_key = ?')
      .get(marker);
    expect(delivered).toMatchObject({ state: 'delivered' });
    expect(JSON.stringify(delivered)).not.toContain(CHANNEL_ID);
  },
);

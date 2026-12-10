import { applyRestoreGate } from './core/restore-gate.js';
import { loadEnv } from './config/env.js';
import { SettingsService } from './config/settings-service.js';
import { EventBus } from './core/event-bus.js';
import { HealthSignalWriter } from './core/health.js';
import { InstanceLock } from './core/instance-lock.js';
import { ShutdownManager } from './core/lifecycle.js';
import { getLogger } from './core/logger.js';
import { OsPublisherLock } from './core/os-lock.js';
import { Scheduler } from './core/scheduler.js';
import { checkIntegrity, openDatabase, selectOne } from './db/connection.js';
import { migrate } from './db/migrations/index.js';
import { AuditRepository } from './db/repositories/audit-repository.js';
import { DashboardStateRepository } from './db/repositories/dashboard-state-repository.js';
import { OutboxRepository } from './db/repositories/outbox-repository.js';
import { ScheduleInstancesRepository } from './db/repositories/schedule-instances-repository.js';
import { ScheduleSlotsRepository } from './db/repositories/schedule-slots-repository.js';
import { SettingsRepository } from './db/repositories/settings-repository.js';
import {
  createDiscordClient,
  registerCommands,
  type BotStatus,
  type DiscordBotOptions,
} from './discord/client.js';
import { DiscordDashboardGateway } from './discord/gateway.js';
import { DiscordAnnouncementGateway } from './discord/announcement-gateway.js';
import { backupStatusDir, readBackupStatus } from './core/backup.js';
import { systemClock } from './core/clock.js';
import { loadTombstoneKeys, TombstoneStore } from './core/tombstones.js';
import { ConfirmationCodeStore } from './core/confirmation-codes.js';
import { DashboardDispatcher } from './modules/dashboard/dispatcher.js';
import { DashboardLifecycle } from './modules/dashboard/lifecycle.js';
import { DashboardCleanupStore } from './modules/dashboard/cleanup-store.js';
import { PurgeService } from './modules/privacy/purge-service.js';
import { ManualAnnouncements } from './modules/publications/manual-announcements.js';
import { AnnouncementDispatcher } from './modules/publications/announcement-dispatcher.js';
import { AnnouncementPoller } from './modules/publications/announcement-poller.js';
import { pruneRetention } from './modules/privacy/retention.js';
import { ScheduleService } from './modules/schedule/schedule-service.js';
import { createTwitchRuntime, type TwitchRuntime } from './twitch/runtime.js';

/**
 * Entry point (Phase 1, Slice 3: schedule domain + dashboard
 * lifecycle/dispatch; Spec §11).
 * Boot order: env → logging → database + migration 001 → settings registry
 * validation → tombstone store → OS publisher lock → DB instance lock →
 * health/scheduler → Discord client → schedule service → dashboard
 * lifecycle/dispatcher → purge service → restore gate + purge resume →
 * scheduler jobs → Discord login → dispatcher ready + startup reattach.
 * Any failure before Discord login exits non-zero with a plain-language
 * log line; the bot never starts half-configured.
 *
 * P0-R18: shutdown state is initialized BEFORE any timer is registered
 * and before any awaited login. A `ShutdownManager` is created at the
 * top of `main()` (before locks, scheduler, or client exist) with
 * lazy closures for the objects that are assigned later, so a timer
 * failure while login is pending can shut down cleanly instead of
 * hitting the temporal dead zone for `shuttingDown`. A critical
 * failure marks ownership lost, so fatal health is written and the
 * exit code is 1. Every cleanup step is individually guarded.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = getLogger();
  const startedAt = Date.now();
  const bus = new EventBus();
  const db = openDatabase(env.DATABASE_PATH, logger);

  // Objects assigned later; the shutdown manager closes over these
  // `let` bindings, so it can run before any of them exist.
  let instanceLock: InstanceLock | undefined;
  let osLock: OsPublisherLock | undefined;
  let scheduler: Scheduler | undefined;
  let health: HealthSignalWriter | undefined;
  let client: ReturnType<typeof createDiscordClient> | undefined;
  let dispatcher: DashboardDispatcher | undefined;
  let twitchRuntime: TwitchRuntime | undefined;
  let discordConnected = false;

  const writeHealth = (fatal = false): void => {
    if (health === undefined || instanceLock === undefined) return;
    const shuttingDown = shutdownManager.isShuttingDown;
    health.write({
      dbOk: selectOne(db),
      // Never report healthy ownership during shutdown (P0-R18).
      lockOwned: shuttingDown ? false : instanceLock.isOwner,
      lockEpoch: instanceLock.ownershipEpoch ?? null,
      discordConnected: shuttingDown ? false : discordConnected,
      eventSub:
        twitchRuntime === undefined
          ? 'not_implemented'
          : twitchRuntime.status().eventSub === 'active'
            ? 'connected'
            : 'disconnected',
      fatal: fatal || shuttingDown,
    });
  };

  const shutdownManager = new ShutdownManager({
    logger,
    markLost: (reason) => instanceLock?.markLost(reason),
    writeFatalHealth: () => writeHealth(true),
    steps: [
      // Twitch first: close the EventSub socket and drain transport
      // work before the dispatcher executor and locks go away.
      { name: 'twitch-runtime', run: () => twitchRuntime?.stop() },
      { name: 'dashboard-dispatcher', run: () => dispatcher?.stop() },
      { name: 'scheduler', run: () => scheduler?.stop() },
      { name: 'discord-client', run: () => client?.destroy() },
      { name: 'instance-lock', run: () => instanceLock?.release() },
      { name: 'os-lock', run: () => osLock?.release() },
      {
        name: 'database',
        run: () => {
          db.close();
        },
      },
    ],
    isLost: () => instanceLock?.isLost ?? false,
  });

  // Signal handlers are registered early too, so SIGTERM/SIGINT during
  // login shuts down cleanly instead of leaving locks held.
  process.once('SIGTERM', () => void shutdownManager.shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdownManager.shutdown('SIGINT'));

  try {
    if (!checkIntegrity(db)) {
      logger.fatal('database integrity check failed; refusing to start');
      process.exit(1);
    }
    const applied = migrate(db, logger);
    if (applied.length > 0) {
      logger.info({ applied }, 'migrations applied');
    }

    const settingsRepository = new SettingsRepository(db);
    const settingsService = new SettingsService(
      db,
      settingsRepository,
      new AuditRepository(db),
      logger,
    );
    // Registry validation runs in the constructor (fail-closed).

    // Repositories shared by the schedule service, the dashboard
    // lifecycle/dispatcher, and /status — one instance each.
    const auditRepository = new AuditRepository(db);
    const slotsRepository = new ScheduleSlotsRepository(db);
    const instancesRepository = new ScheduleInstancesRepository(db);
    const dashboardStateRepository = new DashboardStateRepository(db);
    const outboxRepository = new OutboxRepository(db);

    // Slice 5: deletion tombstones — the owner-only JSON file beside
    // the database (same directory as backup-status.json), built
    // before the locks so the publish gate exists before any dispatch
    // can run. A missing key is a FATAL log line, not a startup
    // failure: the bot starts degraded (purge and publishing refuse,
    // /status says why) so the owner can fix the key and restart,
    // instead of the bot dying on every start until the key exists.
    const tombstoneStore = new TombstoneStore({
      dir: backupStatusDir(env.DATABASE_PATH),
      keys: loadTombstoneKeys(),
      logger,
    });
    const dashboardCleanupStore = new DashboardCleanupStore(backupStatusDir(env.DATABASE_PATH));
    if (tombstoneStore.keyState() === 'missing') {
      logger.fatal(
        'DELETION_TOMBSTONE_KEY is not configured; purge and publishing are refused until it is set (see docs/backup-and-restore.md)',
      );
    }

    // OS-level exclusive publisher lock (final-review criterion) — before the
    // DB lock, so a second process on this host is stopped even before it
    // touches the database.
    instanceLock = new InstanceLock(db, env.INSTANCE_LOCK_STALE_SECONDS, logger);
    osLock = new OsPublisherLock(env.LOCK_FILE_PATH, instanceLock.instanceId);
    if (!osLock.acquire()) {
      logger.fatal(
        { lockPath: env.LOCK_FILE_PATH },
        'another bot process already holds the OS publisher lock; refusing to start',
      );
      process.exit(1);
    }

    if (!instanceLock.acquire()) {
      logger.fatal(
        'another bot instance already holds the database instance lock; refusing to start',
      );
      osLock.release();
      process.exit(1);
    }

    health = new HealthSignalWriter(env.HEALTH_FILE_PATH, instanceLock.instanceId, startedAt);
    // P0-R13: a failing heartbeat job is critical and fail-closed — if the
    // job itself throws (e.g. DB error) we cannot prove ownership, so shut
    // down terminally rather than keep publishing. The shutdown manager
    // was created before the scheduler, so this callback is safe even
    // if a timer fires while login is still pending (P0-R18).
    scheduler = new Scheduler(logger, (jobName, error) => {
      logger.error({ job: jobName, error }, 'critical scheduled job failed; shutting down');
      void shutdownManager.shutdown('scheduler-critical-failure', true);
    });

    const getStatus = (): BotStatus => ({
      instanceId: instanceLock?.instanceId ?? 'unknown',
      startedAt,
      discordConnected: shutdownManager.isShuttingDown ? false : discordConnected,
      lockOwned: shutdownManager.isShuttingDown ? false : (instanceLock?.isOwner ?? false),
      lockEpoch: instanceLock?.ownershipEpoch ?? null,
      // Slice 3 (P1-17): the real last dashboard update, from the
      // persisted state — never a placeholder once a dashboard exists.
      lastDashboardUpdate:
        dashboardStateRepository.get(env.DISCORD_GUILD_ID)?.last_rendered_at ?? null,
      lastEventReceived: null,
      ...(twitchRuntime === undefined
        ? {}
        : {
            twitch: {
              auth: twitchRuntime.status().auth,
              eventSub: twitchRuntime.status().eventSub,
            },
          }),
      // P0-R23: the backup job's durable outcome, read fresh on each
      // /status call from the status file beside the database on the
      // data volume — not from the backup directory, so a failed
      // destination cannot leave /status showing a stale success.
      // readBackupStatus never throws; never-run / corrupt / unavailable
      // are reported as such, never as a success.
      lastBackup: readBackupStatus(backupStatusDir(env.DATABASE_PATH)),
      dashboardJobs: dispatcher?.getJobCounts() ?? { pending: 0, needsReview: 0, dead: 0 },
      announcementJobs: {
        pending: outboxRepository.countByKindAndState('announce', 'pending'),
        dispatching: outboxRepository.countByKindAndState('announce', 'dispatching'),
        needsReview: outboxRepository.countByKindAndState('announce', 'needs_review'),
        needsReviewIds: outboxRepository.jobIdsByState('announce', 'needs_review'),
        dispatchingIds: outboxRepository.jobIdsByState('announce', 'dispatching'),
        dead: outboxRepository.countByKindAndState('announce', 'dead'),
        recovery: auditRepository.announcementReconciliationCounts(),
      },
      dashboardDiagnostics: dispatcher?.diagnostics ?? [],
      // Slice 5: tombstone/key state, read fresh on each /status
      // call — a missing key or a standing restore marker is shown
      // honestly here instead of a silent publishing stall.
      tombstones: {
        keyState: tombstoneStore.keyState(),
        fileState: tombstoneStore.tombstoneFileState(),
        unfinished: tombstoneStore.countUnfinished(),
        unverifiable: tombstoneStore.listUnverifiable().length,
        restorePending: tombstoneStore.restoreMarkerPresent(),
        twitchHistoryDegraded: tombstoneStore.privacyBoundary === null,
        degraded: tombstoneStore.isDegraded(),
      },
    });

    // The Discord client is created before the dashboard objects:
    // the gateway sends through the client's REST API. The admin
    // command context is attached below, once the dispatcher exists —
    // the same late-bound link pattern as setDashboardEditListener:
    // the client reads `options.admin` at interaction time, not at
    // construction, so the assignment lands before any command can
    // arrive (login happens after it).
    const clientOptions: DiscordBotOptions = {
      token: env.DISCORD_TOKEN,
      clientId: env.DISCORD_CLIENT_ID,
      guildId: env.DISCORD_GUILD_ID,
      logger,
      getStatus,
      // P0-R14: every connection transition updates /status and health —
      // initial ready, shard ready, and gateway resume all restore the
      // connected flag; disconnect/reconnecting clear it.
      onDiscordConnected: () => {
        discordConnected = true;
        writeHealth();
      },
      onDiscordDisconnected: () => {
        discordConnected = false;
        writeHealth();
      },
    };
    client = createDiscordClient(clientOptions);

    // Phase 1, Slice 3: dashboard lifecycle + dashboard-edit dispatch.
    // The lifecycle needs the schedule service (render input), the
    // dispatcher needs the lifecycle, and the schedule service wakes
    // the dispatcher on enqueue — the wake callback is the late-bound
    // link in that cycle, attached after construction.
    const scheduleService = new ScheduleService(db, {
      slots: slotsRepository,
      instances: instancesRepository,
      dashboardState: dashboardStateRepository,
      outbox: outboxRepository,
      audit: auditRepository,
      settings: settingsService,
      clock: systemClock,
      logger,
      guildId: env.DISCORD_GUILD_ID,
    });
    const dashboardGateway = new DiscordDashboardGateway(client);
    const lifecycle = new DashboardLifecycle({
      dashboardState: dashboardStateRepository,
      audit: auditRepository,
      settings: settingsService,
      schedule: scheduleService,
      gateway: dashboardGateway,
      lock: instanceLock,
      clock: systemClock,
      logger,
      guildId: env.DISCORD_GUILD_ID,
      // P1-R12 review gate: the lifecycle reads parked jobs and
      // clears them on delivered admin operations.
      outbox: outboxRepository,
      // Slice 5 (P1-24/F-5): the lifecycle re-checks the publish
      // gate immediately before every Discord publish.
      tombstones: tombstoneStore,
      cleanupStore: dashboardCleanupStore,
      // Step 3: live stream projection when the Twitch runtime is
      // composed and collection is open; null otherwise (late-bound,
      // the runtime is constructed after the dispatcher below).
      live: () => twitchRuntime?.readLive() ?? null,
    });
    // Slice 5: the purge service. It serializes through the
    // dispatcher's executor (no dispatch in flight during a purge)
    // and deletes the live dashboard message through the lifecycle
    // on a guild purge. Created here — after the lifecycle, before
    // the dispatcher — so the dispatcher can take the resume
    // callback in its own deps.
    const purgeService = new PurgeService({
      db,
      audit: auditRepository,
      settings: settingsRepository,
      slots: slotsRepository,
      instances: instancesRepository,
      outbox: outboxRepository,
      dashboardState: dashboardStateRepository,
      dashboardCleanup: dashboardCleanupStore,
      tombstones: tombstoneStore,
      // Single-use, time-bounded confirmation codes (P1-R24, D-P1-46):
      // the store lives beside the database with the tombstones.
      codes: new ConfirmationCodeStore({ dir: backupStatusDir(env.DATABASE_PATH) }),
      logger,
      clock: systemClock,
      backupDir: env.BACKUP_DIR,
      backupStatusDir: backupStatusDir(env.DATABASE_PATH),
      guildId: env.DISCORD_GUILD_ID,
      runExclusive: (fn) => {
        if (dispatcher === undefined) {
          return Promise.reject(new Error('Dashboard dispatcher is not ready yet.'));
        }
        return dispatcher.runExclusive(fn);
      },
      isGuildPurgeEnabled: () => settingsService.get('guild_purge_enabled') === 'true',
      deleteDashboardMessage: (channelId, messageId) =>
        lifecycle.deleteMessageById(channelId, messageId),
    });
    dispatcher = new DashboardDispatcher({
      lifecycle,
      outbox: outboxRepository,
      audit: auditRepository,
      lock: instanceLock,
      clock: systemClock,
      logger,
      tombstones: tombstoneStore,
      // Slice 5 (P1-33/34): the dispatcher resumes unfinished
      // purges from inside its own executor turn when the publish
      // gate is closed — the resume must not re-enter the executor.
      resumeUnfinished: () => purgeService.resumeUnfinished(),
      // Terminal ownership loss (P1-19): stop publishing and shut
      // down, like the heartbeat loss path.
      onOwnershipLost: (detail) => {
        logger.error(
          { jobId: detail.jobId, reason: detail.reason },
          'dashboard dispatcher lost ownership; shutting down',
        );
        void shutdownManager.shutdown('lock-lost', true);
      },
    });
    scheduleService.setDashboardEditListener(() => dispatcher?.wake());
    // Issue #40: announcement transport wiring. The dispatcher shares
    // the dashboard dispatcher's serialized executor (the purge
    // exclusion boundary) and the production Discord adapter. Polling
    // is gated on announcement_collection_enabled, which stays unset
    // until the owner approves activation — a default startup sends
    // nothing. Disposition is wired unconditionally: owner-only
    // under-gate read-only recovery must work while collection is off.
    const announcementDispatcher = new AnnouncementDispatcher({
      db,
      clock: systemClock,
      lock: instanceLock,
      tombstones: tombstoneStore,
      settings: settingsService,
      audit: auditRepository,
      runExclusive: dispatcher.runExclusive.bind(dispatcher),
      guildId: env.DISCORD_GUILD_ID,
      gateway: new DiscordAnnouncementGateway({
        token: env.DISCORD_TOKEN,
        guildId: env.DISCORD_GUILD_ID,
        // The application ID is the bot user ID; prefer the logged-in
        // user once available so the author check uses live identity.
        botUserId: () => client?.user?.id ?? env.DISCORD_CLIENT_ID,
        // Permission-filtered empty history must never prove absence:
        // reuse the dashboard gateway's channel-access resolution.
        canReadHistory: async (channelId) =>
          (await dashboardGateway.checkChannelAccess(channelId)).canReadHistory,
      }),
    });
    const announcementPoller = new AnnouncementPoller({
      dispatcher: announcementDispatcher,
      settings: settingsService,
      isConnected: () => discordConnected,
      onLockLost: () => {
        logger.error('announcement dispatcher lost ownership; shutting down');
        void shutdownManager.shutdown('lock-lost', true);
      },
    });
    // Step 3 (Issue #41): Twitch runtime composition. Both env gates
    // are strict default-false; with either closed this is inert or
    // absent and startup is exactly the pre-Step-3 behavior. Auth
    // credential work serializes through the shared executor once per
    // unit; the scheduler tick below stays outside it (see runtime.ts).
    twitchRuntime = createTwitchRuntime({
      env,
      db,
      settings: settingsService,
      outbox: outboxRepository,
      tombstones: tombstoneStore,
      clock: systemClock,
      guildId: env.DISCORD_GUILD_ID,
      guardDir: backupStatusDir(env.DATABASE_PATH),
      runExclusive: dispatcher.runExclusive.bind(dispatcher),
      permitted: () => instanceLock?.isOwner === true && !shutdownManager.isShuttingDown,
      // Shutdown bans new Twitch work/delivery, but an owned rotation
      // may commit while ownership is still held (drained in stop()).
      commitPermitted: () => instanceLock?.isOwner === true,
      log: (message) => logger.warn(message),
    });
    // Slice 4: attach the admin command context to the client options
    // now that the schedule service and dispatcher exist (see the
    // note at client creation — the client reads it at interaction
    // time, before login, so no command can arrive unwired).
    clientOptions.admin = {
      schedule: scheduleService,
      settings: settingsService,
      dispatcher,
      outbox: outboxRepository,
      audit: auditRepository,
      logger,
      clock: systemClock,
      guildId: env.DISCORD_GUILD_ID,
      purge: purgeService,
      announcements: new ManualAnnouncements({
        db,
        settings: settingsService,
        audit: auditRepository,
        clock: systemClock,
        tombstones: tombstoneStore,
        guildId: env.DISCORD_GUILD_ID,
        verifyOwnership: () => instanceLock?.verifyOwnership() === true,
        runExclusive: dispatcher.runExclusive.bind(dispatcher),
      }),
      announcementReview: announcementDispatcher,
    };
    // Slice 5 (P1-25/P1-33): restore gate + interrupted-purge
    // resume. Runs after the locks are held and before login, so no
    // dispatch can publish unrestored data. A standing restore
    // marker means a database restore happened: tombstones are
    // re-applied BEFORE publishing resumes, and the marker is
    // cleared only on success — a failure is fatal (throwing here
    // runs the shutdown cleanup in the catch below) because
    // publishing over unrestored data would undo deletions. Without
    // a marker, unfinished purges are still resumed (crash
    // recovery); a resume failure is logged and the bot continues
    // degraded — the tombstone gate refuses publishing until the
    // owner re-runs the purge.
    if (tombstoneStore.restoreMarkerPresent()) {
      const outcome = await applyRestoreGate(db, tombstoneStore, purgeService);
      logger.info(
        { resumed: outcome.resumed, completed: outcome.completed },
        'tombstones re-applied after restore; restore marker cleared',
      );
    } else {
      const outcome = await purgeService.resumeUnfinished();
      if (outcome.failed.length > 0) {
        logger.error(
          { failed: outcome.failed },
          'interrupted purge resume had failures; publishing stays refused until the purge is re-run',
        );
      } else if (outcome.resumed > 0) {
        logger.info(
          { resumed: outcome.resumed, completed: outcome.completed },
          'interrupted purges resumed',
        );
      }
    }
    // The dispatcher gates on readiness (P1-R10): the scheduler jobs
    // and wake listener are registered before login, but poll/tick
    // are no-ops and admin operations fail closed until markReady()
    // runs after login below. start() (stale-job reconciliation) also
    // runs after login, so no dispatch can happen before the client
    // is usable.

    scheduler.register({
      name: 'instance-lock-heartbeat',
      intervalMs: env.INSTANCE_LOCK_HEARTBEAT_SECONDS * 1000,
      critical: true,
      run: () => {
        if (instanceLock === undefined) return;
        if (!instanceLock.heartbeat()) {
          // Terminal loss (R2-001.5): stop publishing immediately.
          logger.error('instance lock lost; shutting down');
          void shutdownManager.shutdown('lock-lost', true);
        }
      },
    });
    scheduler.register({ name: 'health-signal', intervalMs: 15_000, run: () => writeHealth() });
    // Phase 1, Slice 1: roll the schedule forward — materialize
    // instances 4 weeks ahead, daily. Non-critical: a failure logs and
    // retries on the next tick; it must never shut the bot down.
    // Materialization is idempotent, and it enqueues a dashboard-edit
    // job only when it created an instance (Slice 3 dispatches it).
    scheduler.register({
      name: 'schedule-materialization',
      intervalMs: 24 * 60 * 60 * 1000,
      run: () => {
        scheduleService.materialize();
      },
    });
    // P0-R17/P0-R18: the OS lock heartbeat refreshes the informational
    // heartbeat in the lock file (it is NOT a liveness proof — the
    // kernel flock is). A failed heartbeat is ownership uncertainty,
    // so the job is critical: it throws, the scheduler reports it once,
    // and the shutdown manager marks ownership lost and exits non-zero.
    scheduler.register({
      name: 'os-lock-heartbeat',
      intervalMs: 15_000,
      critical: true,
      run: () => {
        if (osLock === undefined) return;
        if (!osLock.heartbeat()) {
          throw new Error('OS publisher lock heartbeat failed');
        }
      },
    });
    // Slice 3: dispatch pending dashboard-edit jobs every 2 s, and
    // regenerate from DB state every 5 min (window rollover + the
    // P1-20 fallback). Non-critical: the dispatcher never throws —
    // failures park as needs_review and surface in /status.
    scheduler.register({
      name: 'dashboard-dispatch',
      intervalMs: 2_000,
      run: () => dispatcher?.poll(),
    });
    scheduler.register({
      name: 'dashboard-tick',
      intervalMs: 5 * 60 * 1000,
      run: () => dispatcher?.tick(),
    });
    // Issue #40: announcement dispatch every 2 s. The poller
    // coalesces overlapping ticks, bounds transport lifetime, and
    // rechecks connection + collection inside the executor turn, so
    // with the gate unset (or disabled while queued) this sends
    // nothing — safe disabled startup. Ownership loss is terminal,
    // like the dashboard path.
    // Step 3: Twitch session tick every 2 s. Deadline evaluation runs
    // on every tick; background work coalesces inside the client.
    // Inert unless both Twitch gates are open.
    scheduler.register({
      name: 'twitch-session',
      intervalMs: 2_000,
      run: () => twitchRuntime?.tick(),
    });
    scheduler.register({
      name: 'announcement-dispatch',
      intervalMs: 2_000,
      run: () => announcementPoller.tick(),
    });
    // Slice 5 (P1-14): daily retention pruning — audit log at the
    // owner-configurable window (default 90 days), processed_events
    // at 30 days, stream records at 12 months. Non-critical: a
    // failure logs and retries the next day; it never shuts the bot
    // down.
    scheduler.register({
      name: 'retention-pruning',
      intervalMs: 24 * 60 * 60 * 1000,
      run: async () =>
        dispatcher?.runExclusive(async () => {
          pruneRetention({
            db,
            audit: auditRepository,
            settings: settingsService,
            logger,
            clock: systemClock,
          });
        }),
    });
    scheduler.start();
    writeHealth();
    // Phase 1, Slice 1: materialize once at startup so the schedule is
    // current even if the bot was down across a tick. A failure here is
    // not fatal — the daily job retries; log and continue.
    try {
      scheduleService.materialize();
    } catch (error) {
      logger.warn({ error }, 'startup schedule materialization failed; daily job will retry');
    }

    await registerCommands({
      token: env.DISCORD_TOKEN,
      clientId: env.DISCORD_CLIENT_ID,
      guildId: env.DISCORD_GUILD_ID,
      logger,
      getStatus,
    });
    await client.login(env.DISCORD_TOKEN);
    await bus.emit('bot:started', { instanceId: instanceLock.instanceId, startedAt });
    // P1-R10: the dispatcher becomes ready only now that login has
    // succeeded; stale-job reconciliation and startup reattach run
    // through its shared serialized boundary, never outside it.
    dispatcher.markReady();
    dispatcher.start();
    // Step 3: collection work starts only after login and dispatcher
    // readiness, and only when the collection gate is open.
    twitchRuntime?.start();
    // Slice 3 (P1-18): reattach to the stored dashboard message on
    // startup — never re-post. Non-fatal: a failure here is logged and
    // the poll loop retries on the next cycle.
    try {
      await dispatcher.reattach();
    } catch (error) {
      logger.warn({ error }, 'startup dashboard reattach failed; dispatch loop will retry');
    }
    logger.info({ instanceId: instanceLock.instanceId }, 'Saber Lounge Bot started');
  } catch (error) {
    logger.fatal({ error }, 'fatal startup error');
    // Best-effort cleanup on a startup failure (e.g. while login was
    // pending, P0-R18): release locks and close the DB instead of
    // exiting with them held. The shutdown manager's steps are
    // individually guarded, so one failing step cannot skip the rest.
    await shutdownManager.shutdown('fatal-startup-error', true);
  }
}

void main();

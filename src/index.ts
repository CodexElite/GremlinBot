import { loadEnv } from './config/env.js';
import { SettingsService } from './config/settings-service.js';
import { EventBus } from './core/event-bus.js';
import { HealthSignalWriter } from './core/health.js';
import { InstanceLock } from './core/instance-lock.js';
import { getLogger } from './core/logger.js';
import { OsPublisherLock } from './core/os-lock.js';
import { Scheduler } from './core/scheduler.js';
import { checkIntegrity, openDatabase, selectOne } from './db/connection.js';
import { migrate } from './db/migrations/index.js';
import { AuditRepository } from './db/repositories/audit-repository.js';
import { SettingsRepository } from './db/repositories/settings-repository.js';
import { createDiscordClient, registerStatusCommand, type BotStatus } from './discord/client.js';

/**
 * Phase 0 entry point — skeleton only (Spec §11).
 * Boot order: env → logging → database + migration 001 → settings registry
 * validation → OS publisher lock → DB instance lock → health/scheduler →
 * Discord login. Any failure before Discord login exits non-zero with a
 * plain-language log line; the bot never starts half-configured.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = getLogger();
  const startedAt = Date.now();
  const bus = new EventBus();
  const db = openDatabase(env.DATABASE_PATH, logger);

  try {
    if (!checkIntegrity(db)) {
      logger.fatal('database integrity check failed; refusing to start');
      process.exit(1);
    }
    const applied = migrate(db, logger);
    if (applied.length > 0) {
      logger.info({ applied }, 'migrations applied');
    }

    const settingsService = new SettingsService(
      new SettingsRepository(db),
      new AuditRepository(db),
      logger,
    );
    void settingsService; // Registry validation runs in the constructor (fail-closed).

    // OS-level exclusive publisher lock (final-review criterion) — before the
    // DB lock, so a second process on this host is stopped even before it
    // touches the database.
    const instanceLock = new InstanceLock(db, env.INSTANCE_LOCK_STALE_SECONDS, logger);
    const osLock = new OsPublisherLock(
      env.LOCK_FILE_PATH,
      instanceLock.instanceId,
      env.INSTANCE_LOCK_STALE_SECONDS,
    );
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

    const health = new HealthSignalWriter(env.HEALTH_FILE_PATH, instanceLock.instanceId, startedAt);
    // P0-R13: a failing heartbeat job is critical and fail-closed — if the
    // job itself throws (e.g. DB error) we cannot prove ownership, so shut
    // down terminally rather than keep publishing. `shutdown` is a hoisted
    // function declaration in this scope, so referencing it here is safe;
    // it only runs when a tick actually fails.
    const scheduler = new Scheduler(logger, (jobName, error) => {
      logger.error({ job: jobName, error }, 'critical scheduled job failed; shutting down');
      void shutdown('scheduler-critical-failure');
    });
    let discordConnected = false;

    const getStatus = (): BotStatus => ({
      instanceId: instanceLock.instanceId,
      startedAt,
      discordConnected,
      lockOwned: instanceLock.isOwner,
      lockEpoch: instanceLock.ownershipEpoch ?? null,
      lastDashboardUpdate: null,
      lastEventReceived: null,
    });

    const writeHealth = (fatal = false): void => {
      health.write({
        dbOk: selectOne(db),
        lockOwned: instanceLock.isOwner,
        lockEpoch: instanceLock.ownershipEpoch ?? null,
        discordConnected,
        eventSub: 'not_implemented',
        fatal,
      });
    };

    scheduler.register({
      name: 'instance-lock-heartbeat',
      intervalMs: env.INSTANCE_LOCK_HEARTBEAT_SECONDS * 1000,
      critical: true,
      run: () => {
        if (!instanceLock.heartbeat()) {
          // Terminal loss (R2-001.5): stop publishing immediately.
          logger.error('instance lock lost; shutting down');
          void shutdown('lock-lost');
        }
      },
    });
    scheduler.register({ name: 'health-signal', intervalMs: 15_000, run: () => writeHealth() });
    // P0-R10: refresh the OS lock heartbeat so stale detection can rely
    // on it across Docker PID namespaces. A failed heartbeat is logged
    // but is not itself terminal — DB epoch fencing is authoritative.
    scheduler.register({
      name: 'os-lock-heartbeat',
      intervalMs: 15_000,
      run: () => {
        if (!osLock.heartbeat()) {
          logger.warn('OS publisher lock heartbeat failed');
        }
      },
    });
    scheduler.start();
    writeHealth();

    const client = createDiscordClient({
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
    });

    await registerStatusCommand({
      token: env.DISCORD_TOKEN,
      clientId: env.DISCORD_CLIENT_ID,
      guildId: env.DISCORD_GUILD_ID,
      logger,
      getStatus,
    });
    await client.login(env.DISCORD_TOKEN);
    await bus.emit('bot:started', { instanceId: instanceLock.instanceId, startedAt });
    logger.info(
      { instanceId: instanceLock.instanceId },
      'Saber Lounge Bot Phase 0 skeleton started',
    );

    let shuttingDown = false;
    async function shutdown(reason: string): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ reason }, 'graceful shutdown started');
      await bus.emit('bot:shutting-down', { reason });
      scheduler.stop();
      try {
        writeHealth(instanceLock.isLost);
      } catch {
        // Health file is best-effort on shutdown.
      }
      try {
        client.destroy();
      } catch {
        // Ignore destroy errors on shutdown.
      }
      instanceLock.release();
      osLock.release();
      db.close();
      logger.info('graceful shutdown complete');
      process.exit(instanceLock.isLost ? 1 : 0);
    }

    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));
  } catch (error) {
    logger.fatal({ error }, 'fatal startup error');
    try {
      db.close();
    } catch {
      // Ignore close errors after a fatal startup error.
    }
    process.exit(1);
  }
}

void main();

import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { Logger } from '../core/logger.js';
import type { BackupStatusRead } from '../core/backup.js';
import { EVENTSUB_STATE, type EventSubStatus } from '../twitch/eventsub.js';
import type { AuthStatus } from '../twitch/auth.js';
import type { LinkDiagnostic } from '../modules/dashboard/payload.js';
import type { TombstoneFileState, TombstoneKeyState } from '../core/tombstones.js';
import { ADMIN_COMMANDS, ADMIN_COMMAND_NAMES } from './commands/index.js';
import { handleAdminCommand, type AdminCommandContext } from '../modules/admin/index.js';

/** Runtime state reported by /status. Last dashboard update is the
 * real `last_rendered_at` from `dashboard_state` (Slice 3, P1-17);
 * dashboard job counts surface stuck jobs (needs_review / dead)
 * instead of silently queuing them. The last backup is read from the
 * durable `backup-status.json` beside the database on the data volume
 * (P0-R23, R2-008.3); the read distinguishes never-run, corrupt and
 * unavailable from a recorded outcome, so /status never presents a
 * stale success as current. Last event is still honestly `null` —
 * EventSub is Phase 2. */
export interface BotStatus {
  instanceId: string;
  startedAt: number;
  discordConnected: boolean;
  lockOwned: boolean;
  lockEpoch: number | null;
  lastDashboardUpdate: number | null;
  lastEventReceived: number | null;
  /** Only populated by a configured Twitch composition. */
  twitch?: { auth: AuthStatus; eventSub: EventSubStatus };
  lastBackup: BackupStatusRead;
  dashboardJobs: { pending: number; needsReview: number; dead: number };
  announcementJobs?: {
    pending: number;
    dispatching: number;
    needsReview: number;
    /** Parked job IDs (bounded), so /announce-review can address one. */
    needsReviewIds?: number[];
    /** Interrupted dispatching job IDs (bounded), owner-recoverable. */
    dispatchingIds?: number[];
    dead: number;
    recovery: { delivered: number; missing: number; uncertain: number };
  };
  /** Latest dashboard render diagnostics (P1-R14): invalid optional
   * links dropped from the render, as field + reason code — never a
   * raw URL. Empty when the last render was clean. */
  dashboardDiagnostics: LinkDiagnostic[];
  /**
   * Deletion tombstone state (Slice 5, P1-12): the HMAC key health,
   * the tombstone file health, unfinished purges, entries no loaded
   * key can verify, and whether a restore marker stands. /status
   * shows it honestly — a missing key or a standing marker means
   * publishing is refused, and the owner sees why here instead of
   * wondering why the dashboard stopped updating.
   */
  tombstones: {
    keyState: TombstoneKeyState;
    fileState: TombstoneFileState;
    unfinished: number;
    unverifiable: number;
    restorePending: boolean;
    /** Missing completion evidence affects Twitch history only. */
    twitchHistoryDegraded?: boolean;
    /** Latched degraded after an ambiguous persistence failure (P1-R21 follow-up, D-P1-58): publishing refused until verified recovery. */
    degraded: boolean;
  };
}

/** The /status slash command. Guild-scoped at registration; the
 * server-side `canUseStatus` check below is the actual control. */
export const STATUS_COMMAND = new SlashCommandBuilder()
  .setName('status')
  .setDescription('Bot health: uptime, Discord and EventSub state, last dashboard update.')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

/**
 * Render the /status reply text from a `BotStatus` snapshot.
 * Backup state is shown as what it is (never-run / corrupt /
 * unavailable are never presented as a success), and diagnostics
 * carry field + reason code only — a raw URL is never rendered.
 */
export function formatStatus(status: BotStatus, now = Date.now()): string {
  const uptimeSeconds = Math.floor((now - status.startedAt) / 1000);
  // P0-R23: never-run, corrupt and unavailable are shown as what they
  // are — never as a success, and never as "none yet" when a file exists
  // but cannot be trusted.
  const lastBackup =
    status.lastBackup.state === 'never-run'
      ? 'none yet'
      : status.lastBackup.state === 'corrupt'
        ? 'status unreadable (corrupt)'
        : status.lastBackup.state === 'unavailable'
          ? 'status unavailable'
          : status.lastBackup.outcome.outcome === 'success'
            ? `${new Date(status.lastBackup.outcome.at).toISOString()} ok (${status.lastBackup.outcome.backupFile ?? 'unknown file'})`
            : `FAILED at ${new Date(status.lastBackup.outcome.at).toISOString()} (${status.lastBackup.outcome.reason ?? 'unknown reason'})`;
  const diagnostics =
    status.dashboardDiagnostics.length === 0
      ? 'none'
      : status.dashboardDiagnostics.map((d) => `${d.field}=${d.reason}`).join(', ');
  // Slice 5: tombstone/key state, honestly. A missing or invalid
  // key, a corrupt file, or a standing restore marker all refuse
  // publishing — the owner sees the reason here, not a silent stall.
  const tombstoneKey =
    status.tombstones.keyState === 'ok'
      ? 'ok'
      : status.tombstones.keyState === 'missing'
        ? 'MISSING — purge and publishing refused'
        : status.tombstones.keyState === 'invalid'
          ? 'INVALID — purge and publishing refused'
          : status.tombstones.keyState === 'lost'
            ? 'LOST — old tombstones unverifiable, publishing refused'
            : 'loss acknowledged — old tombstones unverifiable, publishing refused';
  const tombstoneFile =
    status.tombstones.fileState === 'ok'
      ? 'ok'
      : status.tombstones.fileState === 'missing'
        ? 'none yet (no deletions recorded)'
        : 'CORRUPT — purge and publishing refused';
  const lines = [
    'Saber Lounge Bot — status',
    `Uptime: ${uptimeSeconds}s`,
    `Discord: ${status.discordConnected ? 'connected' : 'disconnected'}`,
    status.twitch === undefined
      ? `EventSub: ${EVENTSUB_STATE} (Phase 2)`
      : `EventSub: ${status.twitch.eventSub} · Twitch auth: ${status.twitch.auth}`,
    `Instance lock: ${status.lockOwned ? `owned (epoch ${String(status.lockEpoch)})` : 'NOT owned'}`,
    `Last dashboard update: ${status.lastDashboardUpdate === null ? 'none yet' : new Date(status.lastDashboardUpdate).toISOString()}`,
    `Dashboard jobs: ${status.dashboardJobs.pending} pending · ${status.dashboardJobs.needsReview} need review · ${status.dashboardJobs.dead} dead`,
    `Dashboard diagnostics: ${diagnostics}`,
    `Last event received: ${status.lastEventReceived === null ? 'none yet' : new Date(status.lastEventReceived).toISOString()}`,
    `Last backup: ${lastBackup}`,
    `Tombstone key: ${tombstoneKey}`,
    `Tombstone file: ${tombstoneFile} · ${status.tombstones.unfinished} unfinished purge(s)${status.tombstones.unverifiable > 0 ? ` · ${status.tombstones.unverifiable} unverifiable` : ''}${status.tombstones.restorePending ? ' · RESTORE PENDING — publishing refused until tombstones are re-applied' : ''}${status.tombstones.degraded ? ' · DEGRADED — tombstone persistence unverified, publishing refused until the ledger is verified' : ''}`,
  ];
  const announcements = status.announcementJobs;
  if (announcements !== undefined) {
    lines.push(
      `Announcement jobs: ${announcements.pending} pending · ${announcements.dispatching} dispatching · ${announcements.needsReview} need review · ${announcements.dead} dead`,
      `Announcement recovery: ${announcements.recovery.delivered} adopted · ${announcements.recovery.missing} confirmed missing · ${announcements.recovery.uncertain} uncertain`,
    );
    if (announcements.needsReviewIds !== undefined && announcements.needsReviewIds.length > 0)
      lines.push(
        `Parked announcement jobs: ${announcements.needsReviewIds.map((id) => `#${id}`).join(', ')} — use /announce-review`,
      );
    if (announcements.dispatchingIds !== undefined && announcements.dispatchingIds.length > 0)
      lines.push(
        `Interrupted announcement jobs: ${announcements.dispatchingIds.map((id) => `#${id}`).join(', ')} — owner recovery via /announce-review recheck`,
      );
  }
  if (status.tombstones.twitchHistoryDegraded)
    lines.push('Twitch history: DEGRADED — purge completion evidence unavailable');
  return lines.join('\n');
}

/**
 * Admin-only check for /status. Gates on guild owner or a member
 * with Administrator / ManageGuild, checked server-side on every
 * invocation — hiding the command in the client is never the control
 * (Spec §7). The settings-registry roles (`admin_role_id`,
 * `moderator_role_id`) are deliberately not consulted here; they gate
 * the Slice 4 admin commands, while /status keeps this broader
 * operator check.
 */
export function canUseStatus(interaction: ChatInputCommandInteraction): boolean {
  if (interaction.guild === null || interaction.member === null) return false;
  if (interaction.guild.ownerId === interaction.user.id) return true;
  if (typeof interaction.memberPermissions?.has !== 'function') return false;
  return (
    interaction.memberPermissions.has(PermissionFlagsBits.Administrator) ||
    interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)
  );
}

/**
 * Handle a /status interaction. Unauthorized attempts are denied
 * with an ephemeral reply and logged (actor ID, command, timestamp
 * only — no status content, no guild/member detail, no secret).
 * A handler failure replies ephemerally instead of leaving the
 * interaction hanging.
 */
export async function handleStatus(
  interaction: ChatInputCommandInteraction,
  getStatus: () => BotStatus,
  logger?: Logger,
): Promise<void> {
  if (!canUseStatus(interaction)) {
    // P0-R12: the denial is actually logged — actor ID, command name and
    // timestamp only (Spec §7). No status content, no guild/member detail,
    // no token or other secret is ever logged here.
    logger?.warn(
      {
        actorId: interaction.user.id,
        command: 'status',
        timestamp: new Date().toISOString(),
      },
      'unauthorized /status attempt',
    );
    await interaction.reply({
      content: 'You are not authorized to use /status.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  await interaction.reply({
    content: formatStatus(getStatus()),
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/** Options for building the Discord client and registering /status.
 * The caller owns the status snapshot (`getStatus`) and the
 * connection-state reporting (`onDiscordConnected` /
 * `onDiscordDisconnected`); `token` is used only for login and
 * command registration and is never logged. */
export interface DiscordBotOptions {
  token: string;
  clientId: string;
  guildId: string;
  logger: Logger;
  getStatus: () => BotStatus;
  /** P0-R14: connection-state callbacks. The caller owns the connected
   * flag and health reporting; these fire on every transition, including
   * gateway resume/reconnect — not just the initial ready. */
  onDiscordConnected?: (event: string) => void;
  onDiscordDisconnected?: (event: string) => void;
  /**
   * Admin command context (Slice 4). Optional only so tests can build
   * a client without the full service graph; production always wires
   * it. When absent, admin invocations get an ephemeral "not
   * available" reply — never a silent hang, never a crash.
   */
  admin?: AdminCommandContext;
}

/** Minimal intents: Guilds only (Spec §6) — the bot reads no message
 * content.
 * REST retries are disabled (P1-R13): dashboard operations are
 * single-attempt by design — a transient failure surfaces as
 * needs-review and reconciles via the recovery search / tick, instead
 * of discord.js silently retrying a POST that may already have been
 * accepted. Login and command registration fail fast on a transient
 * error instead; the process exits non-zero and the operator (or
 * Docker's restart policy) restarts it. */
export function createDiscordClient(options: DiscordBotOptions): Client {
  const client = new Client({ intents: [GatewayIntentBits.Guilds], rest: { retries: 0 } });

  // P0-R14: `ClientReady` is registered with `on`, not `once`, and the
  // shard lifecycle events are covered too. Previously only the initial
  // ready and a disconnect updated the connected flag, so a successful
  // gateway resume/reconnect left `/status` and health reporting
  // "disconnected" even though the gateway was back.
  client.on(Events.ClientReady, () => {
    options.logger.info(
      { user: client.user?.tag, guildId: options.guildId },
      'Discord client ready',
    );
    options.onDiscordConnected?.('clientReady');
  });

  client.on(Events.ShardReady, () => {
    options.logger.info({ guildId: options.guildId }, 'Discord shard ready');
    options.onDiscordConnected?.('shardReady');
  });

  client.on(Events.ShardResume, () => {
    options.logger.info({ guildId: options.guildId }, 'Discord shard resumed');
    options.onDiscordConnected?.('shardResume');
  });

  client.on(Events.ShardReconnecting, () => {
    options.logger.info({ guildId: options.guildId }, 'Discord shard reconnecting');
    options.onDiscordDisconnected?.('shardReconnecting');
  });

  client.on(Events.ShardDisconnect, () => {
    options.logger.info({ guildId: options.guildId }, 'Discord shard disconnected');
    options.onDiscordDisconnected?.('shardDisconnect');
  });

  client.on('interactionCreate', (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === 'status') {
      void handleStatus(interaction, options.getStatus, options.logger).catch((error: unknown) => {
        options.logger.error({ error }, 'failed to handle /status');
        if (interaction.isRepliable()) {
          void interaction
            .reply({
              content: 'Something went wrong.',
              flags: MessageFlags.Ephemeral,
              allowedMentions: { parse: [] },
            })
            .catch(() => undefined);
        }
      });
      return;
    }
    if (!ADMIN_COMMAND_NAMES.has(interaction.commandName)) return;
    if (options.admin === undefined) {
      void interaction
        .reply({
          content: 'Admin commands are not available right now.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);
      return;
    }
    void handleAdminCommand(interaction, options.admin).catch((error: unknown) => {
      options.logger.error({ error }, 'failed to handle admin command');
      if (interaction.isRepliable()) {
        void interaction
          .reply({
            content: 'Something went wrong.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          })
          .catch(() => undefined);
      }
    });
  });

  return client;
}

/** Guild-scoped registration for instant updates during development (Spec §6).
 * Registration is a separate step from handling, and runs once at startup —
 * not in a loop (Discord allows 200 command creations per day). One PUT
 * carries the whole command set — /status plus the Slice 4 admin suite —
 * so a partial registration can never leave a command unregistered while
 * its handler is live. */
export async function registerCommands(options: DiscordBotOptions): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(options.token);
  await rest.put(Routes.applicationGuildCommands(options.clientId, options.guildId), {
    body: [STATUS_COMMAND, ...ADMIN_COMMANDS].map((command) => command.toJSON()),
  });
  options.logger.info(
    { guildId: options.guildId },
    'registered /status and admin commands (guild-scoped)',
  );
}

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
import type { BackupOutcome } from '../core/backup.js';
import { EVENTSUB_STATE } from '../twitch/eventsub.js';

/** Runtime state reported by /status. Last dashboard update / last event are
 * honestly `null` in Phase 0 — no dashboard or EventSub exists yet. The
 * last backup is read from the durable `backup-status.json` the backup
 * job writes (P0-R21, R2-008.3); `null` means no backup run has reported
 * an outcome yet — never a guess. */
export interface BotStatus {
  instanceId: string;
  startedAt: number;
  discordConnected: boolean;
  lockOwned: boolean;
  lockEpoch: number | null;
  lastDashboardUpdate: number | null;
  lastEventReceived: number | null;
  lastBackup: BackupOutcome | null;
}

export const STATUS_COMMAND = new SlashCommandBuilder()
  .setName('status')
  .setDescription('Bot health: uptime, Discord and EventSub state, last dashboard update.')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

export function formatStatus(status: BotStatus, now = Date.now()): string {
  const uptimeSeconds = Math.floor((now - status.startedAt) / 1000);
  const lastBackup =
    status.lastBackup === null
      ? 'none yet'
      : status.lastBackup.outcome === 'success'
        ? `${new Date(status.lastBackup.at).toISOString()} ok (${status.lastBackup.backupFile ?? 'unknown file'})`
        : `FAILED at ${new Date(status.lastBackup.at).toISOString()} (${status.lastBackup.reason ?? 'unknown reason'})`;
  const lines = [
    'Saber Lounge Bot — status (Phase 0 skeleton)',
    `Uptime: ${uptimeSeconds}s`,
    `Discord: ${status.discordConnected ? 'connected' : 'disconnected'}`,
    `EventSub: ${EVENTSUB_STATE} (Phase 2)`,
    `Instance lock: ${status.lockOwned ? `owned (epoch ${String(status.lockEpoch)})` : 'NOT owned'}`,
    `Last dashboard update: ${status.lastDashboardUpdate === null ? 'none yet' : new Date(status.lastDashboardUpdate).toISOString()}`,
    `Last event received: ${status.lastEventReceived === null ? 'none yet' : new Date(status.lastEventReceived).toISOString()}`,
    `Last backup: ${lastBackup}`,
  ];
  return lines.join('\n');
}

/**
 * Admin-only check for Phase 0. The settings-registry moderator role is not
 * seeded until Phase 1, so Phase 0 gates /status on guild owner or a member
 * with Administrator / ManageGuild — checked server-side on every invocation.
 * Hiding the command in the client is never the control (Spec §7).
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
    });
    return;
  }
  await interaction.reply({ content: formatStatus(getStatus()), flags: MessageFlags.Ephemeral });
}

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
}

/** Minimal intents for the Phase 0 skeleton: Guilds only (Spec §6). */
export function createDiscordClient(options: DiscordBotOptions): Client {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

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
    if (interaction.commandName !== 'status') return;
    void handleStatus(interaction, options.getStatus, options.logger).catch((error: unknown) => {
      options.logger.error({ error }, 'failed to handle /status');
      if (interaction.isRepliable()) {
        void interaction
          .reply({ content: 'Something went wrong.', flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
    });
  });

  return client;
}

/** Guild-scoped registration for instant updates during development (Spec §6).
 * Registration is a separate step from handling, and runs once at startup —
 * not in a loop (Discord allows 200 command creations per day). */
export async function registerStatusCommand(options: DiscordBotOptions): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(options.token);
  await rest.put(Routes.applicationGuildCommands(options.clientId, options.guildId), {
    body: [STATUS_COMMAND.toJSON()],
  });
  options.logger.info({ guildId: options.guildId }, 'registered /status (guild-scoped)');
}

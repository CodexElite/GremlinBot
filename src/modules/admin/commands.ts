/**
 * Administrative Discord commands (Slice 4, P1-06): `/schedule`,
 * `/dashboard`, `/config`, `/privacy`.
 *
 * Every command is ephemeral, carries `allowed_mentions: { parse: [] }`
 * (P1-30), and is tier-checked server-side on every invocation (P1-02)
 * before any option is validated or any state changes (P1-R07:
 * authorization before validation). Handlers resolve the tier and
 * return reply text; the router performs the single interaction reply
 * and maps thrown errors to safe ephemeral replies — a reply never
 * carries a stack trace, a raw error message, or a secret value.
 *
 * The service layer stays the enforcement point (P1-28): handlers
 * pass the resolved `{ id, tier }` actor through, and the services
 * re-validate it at runtime and audit their own denials. The
 * handler-level gate exists so read-only commands (`/schedule list`,
 * `/config view`, `/privacy`) — which call no mutating service — are
 * denied and logged the same way, and so a denial is audited exactly
 * once at the layer that made the decision.
 */
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import type { Logger } from 'pino';
import type { AuditRepository } from '../../db/repositories/audit-repository.js';
import type { OutboxRepository } from '../../db/repositories/outbox-repository.js';
import { SETTINGS_REGISTRY, findSetting, type ActorTier } from '../../config/settings.js';
import type { SettingsService } from '../../config/settings-service.js';
import { LockLostError, NotAuthorizedError, ValidationError } from '../../core/errors.js';
import type { Clock } from '../../core/clock.js';
import type { DashboardDispatcher } from '../dashboard/dispatcher.js';
import type { ChangeChannelResult, EnsureResult } from '../dashboard/lifecycle.js';
import { parseLinkUrl, upcomingWindowUtcMs } from '../dashboard/payload.js';
import { parseLocalTime, resolveLocalTime, validateTimeZone } from '../schedule/local-time.js';
import type { ScheduleService } from '../schedule/schedule-service.js';
import {
  parseAddInstance,
  parseCreateSlot,
  parseMoveInstance,
  parseRestDay,
} from '../schedule/validation.js';
import { actorFromInteraction, resolveActorTier, tierSatisfies } from './tiers.js';

/** Everything a command handler needs; assembled once in `src/index.ts`. */
export interface AdminCommandContext {
  schedule: ScheduleService;
  settings: SettingsService;
  dispatcher: DashboardDispatcher;
  outbox: OutboxRepository;
  audit: AuditRepository;
  logger: Logger;
  clock: Clock;
  guildId: string;
}

/** The actor shape the services enforce at runtime (P1-28). */
export interface AdminActor {
  id: string;
  tier: ActorTier;
}

/** Keys whose value changes what the dashboard renders (P1-03). */
const RENDER_AFFECTING_KEYS: ReadonlySet<string> = new Set([
  'branding_name',
  'branding_color',
  'branding_footer_text',
  'weekly_focus_text',
  'timezone',
  'twitch_channel_url',
  'dashboard_show_support_slot',
]);

/** Boolean-valued setting keys: only the literal strings count. */
const BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'mentions_enabled',
  'backup_enabled',
  'restore_allowed',
  'twitch_credentials_managed',
  'instance_control_enabled',
  'guild_purge_enabled',
  'dashboard_show_support_slot',
  'live_announce_enabled',
  'recap_enabled',
]);

/** Maximum lines in a list reply before an explicit truncation count. */
const MAX_LIST_LINES = 50;

/** Short weekday names for template lines (fixed by the calendar). */
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function weekdayShort(weekday: number): string {
  return WEEKDAY_SHORT[weekday] ?? `day ${weekday}`;
}

/** Format a UTC instant as "Mon Dec 7, 19:00" in the guild timezone. */
function formatLocalDateTime(utcMs: number, timezone: string): string {
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(utcMs);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(utcMs);
  return `${date}, ${time}`;
}

/** Bound a list reply; never silently drop rows (P1-R08 discipline). */
function truncateLines(lines: string[], noun: string): string {
  if (lines.length <= MAX_LIST_LINES) return lines.join('\n');
  const kept = lines.slice(0, MAX_LIST_LINES);
  return `${kept.join('\n')}\n… and ${lines.length - MAX_LIST_LINES} more ${noun} not shown.`;
}

/**
 * Resolve a `YYYY-MM-DD` date + `HH:MM` time in the guild timezone to
 * a UTC instant. The date must be a real calendar date; a time inside
 * a DST gap resolves to the shifted time (and the caller says so in
 * the reply, so the moderator sees the actual scheduled time).
 */
function parseRequestedDateTime(
  date: string,
  time: string,
  timezone: string,
): { utcMs: number; shifted: boolean } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) {
    throw new ValidationError('Date must be YYYY-MM-DD.');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new ValidationError('Date is not a real calendar date.');
  }
  const { hour, minute } = parseLocalTime(time);
  const resolved = resolveLocalTime(year, month, day, hour, minute, timezone);
  return { utcMs: resolved.utcMs, shifted: resolved.shifted };
}

/**
 * Strict write-time validation for `/config set` values (D-P1-17).
 * The settings service already enforces non-empty, ≤4000 chars, and
 * snowflake shape for `*_channel_id` / `*_role_id` keys; these rules
 * are the ones it does NOT enforce, so a bad value can never reach
 * storage and the render-time lenient path never fires in production.
 * Errors name the key and the rule, never the rejected value.
 */
export function validateConfigValue(key: string, value: string): void {
  switch (key) {
    case 'twitch_channel_url':
      // Same host allowlist the dashboard renderer uses.
      parseLinkUrl(value, ['twitch.tv', 'www.twitch.tv']);
      return;
    case 'privacy_statement_url':
      // Any HTTPS host: the owner picks the host (GitHub Pages today).
      parseLinkUrl(value, null);
      return;
    case 'timezone':
      validateTimeZone(value);
      return;
    case 'branding_name':
    case 'schedule_default_title':
      if (value.trim() === '' || value.length > 100) {
        throw new ValidationError(`Setting "${key}" must be 1–100 characters.`);
      }
      return;
    case 'branding_footer_text':
    case 'weekly_focus_text':
    case 'schedule_default_category':
      if (value.length > 500) {
        throw new ValidationError(`Setting "${key}" must be at most 500 characters.`);
      }
      return;
    case 'audit_retention_days':
      parseIntegerSetting(key, value, 30, 365);
      return;
    case 'instance_lock_stale_seconds':
    case 'backup_retention_count':
      parseIntegerSetting(key, value, 1);
      return;
    case 'privileged_role_ids':
    case 'mention_allowlist_role_ids':
      parseRoleIdList(key, value);
      return;
    case 'feature_flags':
      parseJsonObject(key, value);
      return;
    default:
      if (BOOLEAN_KEYS.has(key) && value !== 'true' && value !== 'false') {
        throw new ValidationError(`Setting "${key}" must be "true" or "false".`);
      }
      return;
  }
}

function parseIntegerSetting(key: string, value: string, min: number, max?: number): void {
  if (!/^\d+$/.test(value)) {
    throw new ValidationError(`Setting "${key}" must be a whole number.`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    throw new ValidationError(
      max === undefined
        ? `Setting "${key}" must be at least ${min}.`
        : `Setting "${key}" must be between ${min} and ${max}.`,
    );
  }
}

function parseRoleIdList(key: string, value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`Setting "${key}" must be a JSON array of role IDs.`);
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === 'string' && /^\d{16,20}$/.test(entry))
  ) {
    throw new ValidationError(`Setting "${key}" must be a JSON array of role IDs.`);
  }
}

function parseJsonObject(key: string, value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`Setting "${key}" must be a JSON object.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError(`Setting "${key}" must be a JSON object.`);
  }
}

/** Human-readable form of a dashboard ensure result (P1-23 codes only). */
function describeEnsureResult(result: EnsureResult, command: string): string {
  if (result.outcome === 'not-configured') {
    return 'No dashboard channel is configured. Set it with /config set dashboard_channel_id <channel id>.';
  }
  if (result.outcome === 'delivered') {
    switch (result.action) {
      case 'created':
        return command === 'rebuild'
          ? 'Dashboard rebuilt (new message posted).'
          : 'Dashboard posted.';
      case 'edited':
        return 'Dashboard refreshed (edited in place).';
      case 'no-op':
        return 'Dashboard is already up to date.';
      case 'adopted':
        return 'Dashboard recovered — the existing message was adopted.';
    }
  }
  return `Dashboard ${command} needs review: ${result.reason ?? 'unknown'}. See /status for details.`;
}

/** Human-readable form of a dashboard channel-change result. */
function describeChangeChannelResult(result: ChangeChannelResult, newChannelId: string): string {
  if (result.outcome === 'changed') {
    return `Dashboard moved to channel ${newChannelId}.`;
  }
  if (result.outcome === 'no-op') {
    return 'Dashboard is already in that channel.';
  }
  return `Dashboard move needs review: ${result.reason ?? 'unknown'}. The setting was not changed.`;
}

// ---------------------------------------------------------------------------
// /schedule
// ---------------------------------------------------------------------------

function handleScheduleTemplateAdd(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const input = parseCreateSlot({
    weekday: interaction.options.getInteger('weekday', true),
    localTime: interaction.options.getString('time', true),
    title: interaction.options.getString('title', true),
    category: interaction.options.getString('category'),
  });
  const slot = ctx.schedule.createSlot(input, actor);
  return `Template #${slot.id} added: ${weekdayShort(slot.weekday)} ${slot.local_time} — ${slot.title}${slot.category ? ` · ${slot.category}` : ''}.`;
}

function handleScheduleTemplateList(ctx: AdminCommandContext): string {
  const slots = ctx.schedule.listSlots();
  if (slots.length === 0) {
    return 'No schedule templates yet. Add one with /schedule template add.';
  }
  const lines = slots.map(
    (slot) =>
      `#${slot.id} · ${weekdayShort(slot.weekday)} ${slot.local_time} — ${slot.title}${slot.category ? ` · ${slot.category}` : ''}${slot.active ? '' : ' (disabled)'}`,
  );
  return `Templates (${slots.length}):\n${truncateLines(lines, 'templates')}`;
}

function handleScheduleTemplateDisable(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const id = interaction.options.getInteger('id', true);
  ctx.schedule.disableSlot(id, actor);
  return `Template #${id} disabled. Already-scheduled broadcasts are unchanged.`;
}

function handleScheduleAdd(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const timezone = ctx.schedule.getTimezone();
  const date = interaction.options.getString('date', true);
  const time = interaction.options.getString('time', true);
  const { utcMs, shifted } = parseRequestedDateTime(date, time, timezone);
  const input = parseAddInstance({
    startUtcMs: utcMs,
    title: interaction.options.getString('title', true),
    category: interaction.options.getString('category'),
    note: interaction.options.getString('note'),
  });
  const instance = ctx.schedule.addInstance(input, actor);
  const when = formatLocalDateTime(instance.scheduled_start_utc, timezone);
  const shiftNote = shifted
    ? ` ${time} did not exist on that date (DST gap); scheduled for the shifted time.`
    : '';
  return `Broadcast #${instance.id} added: ${when} — ${instance.title}.${shiftNote}`;
}

function handleScheduleMove(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const timezone = ctx.schedule.getTimezone();
  const id = interaction.options.getInteger('id', true);
  const date = interaction.options.getString('date', true);
  const time = interaction.options.getString('time', true);
  const { utcMs, shifted } = parseRequestedDateTime(date, time, timezone);
  const { moved } = ctx.schedule.moveInstance(
    id,
    parseMoveInstance({
      newStartUtcMs: utcMs,
      note: interaction.options.getString('note'),
    }),
    actor,
  );
  const when = formatLocalDateTime(moved.scheduled_start_utc, timezone);
  const shiftNote = shifted
    ? ` ${time} did not exist on that date (DST gap); scheduled for the shifted time.`
    : '';
  return `Broadcast #${id} moved to ${when} as #${moved.id}.${shiftNote}`;
}

function handleScheduleTentative(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const id = interaction.options.getInteger('id', true);
  ctx.schedule.setTentative(id, actor);
  return `Broadcast #${id} marked tentative.`;
}

function handleScheduleRest(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const id = interaction.options.getInteger('id');
  const slotId = interaction.options.getInteger('slot');
  const date = interaction.options.getString('date');
  const note = interaction.options.getString('note');
  if (id !== null) {
    if (slotId !== null || date !== null) {
      throw new ValidationError('Rest takes either a broadcast id or a slot and a date, not both.');
    }
    ctx.schedule.setRest(id, actor);
    return `Broadcast #${id} marked as a rest day.`;
  }
  if (slotId === null || date === null) {
    throw new ValidationError('Rest needs either a broadcast id or a slot and a date.');
  }
  const input = parseRestDay({ localDate: date, note });
  const instance = ctx.schedule.createRestDay(slotId, input, actor);
  const timezone = ctx.schedule.getTimezone();
  return `Rest day set for ${formatLocalDateTime(instance.scheduled_start_utc, timezone)} (slot #${slotId}).`;
}

function handleScheduleCancel(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): string {
  const id = interaction.options.getInteger('id', true);
  ctx.schedule.cancelInstance(id, actor);
  return `Broadcast #${id} cancelled.`;
}

function handleScheduleList(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
): string {
  const days = interaction.options.getInteger('days') ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > 28) {
    throw new ValidationError('Days must be between 1 and 28.');
  }
  const timezone = ctx.schedule.getTimezone();
  const { fromUtcMs, toUtcMs } = upcomingWindowUtcMs(timezone, ctx.clock.now(), days);
  const instances = ctx.schedule.listUpcoming(fromUtcMs, toUtcMs);
  if (instances.length === 0) {
    return `Nothing scheduled in the next ${days} day${days === 1 ? '' : 's'}.`;
  }
  const lines = instances.map((instance) => {
    const marker =
      instance.status === 'tentative'
        ? ' (tentative)'
        : instance.status === 'rest'
          ? ' (rest day)'
          : '';
    return `#${instance.id} · ${formatLocalDateTime(instance.scheduled_start_utc, timezone)} — ${instance.title}${instance.category ? ` · ${instance.category}` : ''}${marker}`;
  });
  return `Upcoming (${days} day${days === 1 ? '' : 's'}):\n${truncateLines(lines, 'broadcasts')}`;
}

// ---------------------------------------------------------------------------
// /dashboard
// ---------------------------------------------------------------------------

async function handleDashboardRefresh(
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const result = await ctx.dispatcher.refresh(actor);
  return describeEnsureResult(result, 'refresh');
}

async function handleDashboardRebuild(
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const result = await ctx.dispatcher.rebuild(actor);
  return describeEnsureResult(result, 'rebuild');
}

// ---------------------------------------------------------------------------
// /config
// ---------------------------------------------------------------------------

function handleConfigView(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
): string {
  const key = interaction.options.getString('key');
  if (key !== null) {
    const def = findSetting(key);
    if (def === undefined) {
      throw new ValidationError(`Setting "${key}" is not registered.`);
    }
    const value = ctx.settings.getDisplayValue(key);
    return `${key}: ${value === undefined ? '(not set)' : value}`;
  }
  const lines = SETTINGS_REGISTRY.map((def) => {
    const value = ctx.settings.getDisplayValue(def.key);
    return `${def.key}: ${value === undefined ? '(not set)' : value}`;
  });
  return `Settings (${SETTINGS_REGISTRY.length}):\n${lines.join('\n')}`;
}

async function handleConfigSet(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const key = interaction.options.getString('key', true);
  const value = interaction.options.getString('value', true);
  const def = findSetting(key);
  if (def === undefined) {
    throw new ValidationError(`Setting "${key}" is not registered.`);
  }
  validateConfigValue(key, value);
  if (key === 'dashboard_channel_id') {
    // A channel change MOVES the dashboard (D-P1-16): confirmed
    // deletion + extras cleanup first; the setting changes only on
    // success, so a needs-review outcome leaves it untouched.
    const result = await ctx.dispatcher.changeChannel(value, actor);
    return describeChangeChannelResult(result, value);
  }
  ctx.settings.set(key, value, actor);
  if (RENDER_AFFECTING_KEYS.has(key)) {
    // P1-03: the render must reflect the new value. The set and the
    // enqueue are two sequential writes, not one transaction — a crash
    // between them leaves the setting changed with no job, and the
    // 5-minute tick is the demonstrably recoverable fallback (P1-20).
    ctx.outbox.enqueueDashboardEdit(ctx.guildId, `config:${key}`, ctx.clock.now());
    ctx.dispatcher.wake();
    return `${key} set to ${value}. Dashboard update queued.`;
  }
  return def.sensitive ? `${key} set.` : `${key} set to ${value}.`;
}

// ---------------------------------------------------------------------------
// /privacy
// ---------------------------------------------------------------------------

function handlePrivacy(ctx: AdminCommandContext): string {
  const url = ctx.settings.get('privacy_statement_url');
  if (url === undefined || url.trim() === '') {
    return 'The privacy statement is not published yet. It will be linked here once it is live.';
  }
  return `Privacy statement: ${url}`;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/** Human-readable command path for denial audit and logging only. */
function describeCommand(interaction: ChatInputCommandInteraction): string {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);
  const parts = [interaction.commandName];
  if (group !== null) parts.push(group);
  if (subcommand !== null) parts.push(subcommand);
  return `/${parts.join(' ')}`;
}

/**
 * Minimum tier for a command invocation. `/config set` is the only
 * command whose requirement depends on an option: an owner-only key
 * needs the owner tier, a moderator key needs moderator. An
 * unregistered key needs moderator at minimum — the handler then
 * rejects it as invalid input (authorization still runs first).
 */
function requiredTierFor(interaction: ChatInputCommandInteraction): ActorTier {
  if (interaction.commandName === 'config') {
    const subcommand = interaction.options.getSubcommand(false);
    if (subcommand === 'set') {
      const key = interaction.options.getString('key', true);
      const def = findSetting(key);
      if (def?.policy === 'owner-only') return 'owner';
    }
  }
  return 'moderator';
}

async function deny(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  command: string,
): Promise<void> {
  ctx.audit.record({
    actorId: interaction.user.id,
    action: 'commands.denied',
    detail: { command, at: new Date(ctx.clock.now()).toISOString() },
  });
  ctx.logger.warn(
    { actorId: interaction.user.id, command },
    'admin command denied: insufficient tier',
  );
  await interaction.reply({
    content: 'You are not authorized to use this command.',
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/**
 * Route one admin chat-input command: tier gate, dispatch, single
 * ephemeral reply. The router never lets an error escape to the
 * caller — an unhandled rejection would surface as a Discord
 * "interaction failed" with no explanation to the moderator.
 */
export async function handleAdminCommand(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
): Promise<void> {
  const command = describeCommand(interaction);
  try {
    const tier = resolveActorTier(actorFromInteraction(interaction), ctx.settings);
    const required = requiredTierFor(interaction);
    if (!tierSatisfies(tier, required)) {
      await deny(interaction, ctx, command);
      return;
    }
    const actor: AdminActor = { id: interaction.user.id, tier };
    const content = await dispatchCommand(interaction, ctx, actor);
    await interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    await replyWithError(interaction, ctx, command, error);
  }
}

async function dispatchCommand(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  switch (interaction.commandName) {
    case 'schedule': {
      const group = interaction.options.getSubcommandGroup(false);
      const subcommand = interaction.options.getSubcommand(true);
      if (group === 'template') {
        switch (subcommand) {
          case 'add':
            return handleScheduleTemplateAdd(interaction, ctx, actor);
          case 'list':
            return handleScheduleTemplateList(ctx);
          case 'disable':
            return handleScheduleTemplateDisable(interaction, ctx, actor);
          default:
            throw new ValidationError(`Unknown subcommand "${subcommand}".`);
        }
      }
      switch (subcommand) {
        case 'add':
          return handleScheduleAdd(interaction, ctx, actor);
        case 'move':
          return handleScheduleMove(interaction, ctx, actor);
        case 'tentative':
          return handleScheduleTentative(interaction, ctx, actor);
        case 'rest':
          return handleScheduleRest(interaction, ctx, actor);
        case 'cancel':
          return handleScheduleCancel(interaction, ctx, actor);
        case 'list':
          return handleScheduleList(interaction, ctx);
        default:
          throw new ValidationError(`Unknown subcommand "${subcommand}".`);
      }
    }
    case 'dashboard': {
      const subcommand = interaction.options.getSubcommand(true);
      switch (subcommand) {
        case 'refresh':
          return handleDashboardRefresh(ctx, actor);
        case 'rebuild':
          return handleDashboardRebuild(ctx, actor);
        default:
          throw new ValidationError(`Unknown subcommand "${subcommand}".`);
      }
    }
    case 'config': {
      const subcommand = interaction.options.getSubcommand(true);
      switch (subcommand) {
        case 'view':
          return handleConfigView(interaction, ctx);
        case 'set':
          return handleConfigSet(interaction, ctx, actor);
        default:
          throw new ValidationError(`Unknown subcommand "${subcommand}".`);
      }
    }
    case 'privacy':
      return handlePrivacy(ctx);
    default:
      throw new ValidationError(`Unknown command "${interaction.commandName}".`);
  }
}

/**
 * Map a thrown error to a safe ephemeral reply. Reason codes and
 * plain-language validation messages only — never a raw error message
 * (which could carry a stored value) and never a stack trace.
 */
async function replyWithError(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  command: string,
  error: unknown,
): Promise<void> {
  if (error instanceof NotAuthorizedError) {
    // The service already audited its own denial; just answer.
    await interaction.reply({
      content: 'You are not authorized to use this command.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (error instanceof ValidationError) {
    await interaction.reply({
      content: error.message,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  if (error instanceof LockLostError) {
    ctx.logger.error({ command }, 'admin command failed: dashboard ownership lost');
    await interaction.reply({
      content: 'The dashboard is unavailable right now — the bot lost ownership and is restarting.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return;
  }
  ctx.logger.error({ command, err: error }, 'admin command failed unexpectedly');
  await interaction.reply({
    content: 'Something went wrong. Try again.',
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

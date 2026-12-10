/**
 * Administrative Discord commands (Slice 4, P1-06): `/schedule`,
 * `/dashboard`, `/config`, `/privacy`; plus `/owner` (Slice 5,
 * P1-11 — owner-only purge commands).
 *
 * Every command is ephemeral, carries `allowed_mentions: { parse: [] }`
 * (P1-30), and is tier-checked server-side on every invocation (P1-02)
 * before any option is validated or any state changes (P1-R07:
 * authorization before validation). The interaction's guild must
 * match the configured guild (P1-R17): a foreign guild or a DM is
 * denied and audited exactly like an insufficient tier. Handlers
 * resolve the tier and return reply text; the router performs the
 * single interaction reply and maps thrown errors to safe ephemeral
 * replies — a reply never carries a stack trace, a raw error message,
 * or a secret value.
 *
 * Slow commands (`/dashboard refresh`, `/dashboard rebuild`, the
 * `/config set dashboard_channel_id` move, and `/owner purge`) defer
 * ephemerally BEFORE the slow work (P1-R15, D-P1-28): Discord
 * requires acknowledgement within 3 s, and a dashboard operation
 * can await a 1000-message search and the serialized executor,
 * while a purge scans the database and serializes through that
 * same executor. The router then answers with exactly one
 * `editReply`. Fast commands answer with one `reply`.
 * A failed defer ABORTS before dispatch (Issue #11 follow-up) — an
 * expired or ambiguous acknowledgement must not run (possibly
 * destructive) work with no valid response channel. And a failed
 * reply/editReply after dispatch is a transport failure, not an
 * operation failure: it is logged, never retried, and never
 * reported as a failure, because the mutation may already have
 * committed.
 * Every reply — success, denial, or error, deferred or not — is
 * bounded to Discord's 2000 UTF-16-unit content limit (P1-R16,
 * D-P1-29), so a committed mutation can never report a false
 * failure because its confirmation was too long to send.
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
import {
  SETTINGS_REGISTRY,
  findSetting,
  isRenderAffecting,
  type ActorTier,
} from '../../config/settings.js';
import type { SettingsService } from '../../config/settings-service.js';
import {
  ConfigError,
  LockLostError,
  NotAuthorizedError,
  ValidationError,
} from '../../core/errors.js';
import type { Clock } from '../../core/clock.js';
import type { DashboardDispatcher } from '../dashboard/dispatcher.js';
import type { ChangeChannelResult, EnsureResult } from '../dashboard/lifecycle.js';
import { truncateText, upcomingWindowUtcMs } from '../dashboard/payload.js';
import { parseLocalTime, resolveLocalTime } from '../schedule/local-time.js';
import type { ScheduleService } from '../schedule/schedule-service.js';
import {
  parseAddInstance,
  parseCreateSlot,
  parseMoveInstance,
  parseRestDay,
} from '../schedule/validation.js';
import { actorFromInteraction, resolveActorTier, tierSatisfies } from './tiers.js';
import { handleOwnerPurgeGuild, handleOwnerPurgeUser } from './purge-commands.js';
import type { ManualAnnouncements } from '../publications/manual-announcements.js';
import type { AnnouncementDispatcher } from '../publications/announcement-dispatcher.js';
import type { PurgeService } from '../privacy/purge-service.js';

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
  /** Deletion purges (Slice 5, P1-11): owner-only, via `/owner purge`. */
  purge: PurgeService;
  announcements?: Pick<ManualAnnouncements, 'enqueue'>;
  /**
   * Parked announcement disposition (Issue #40). The dispatcher
   * re-enforces tier and gate rules server-side, including
   * owner-only read-only recheck under a hard gate.
   */
  announcementReview?: Pick<AnnouncementDispatcher, 'disposition'>;
}

/** The actor shape the services enforce at runtime (P1-28). */
export interface AdminActor {
  id: string;
  tier: ActorTier;
}

/** Discord's message content limit, in UTF-16 units (P1-R16, D-P1-29):
 * no reply — success, denial, or error — may exceed it. */
const MAX_REPLY_LENGTH = 2000;

/** Longest value shown per key in the all-keys `/config view`
 * summary; the full value is one `/config view <key>` away. */
const MAX_CONFIG_VIEW_VALUE_LENGTH = 100;

/** Longest value echoed back in a `/config set` confirmation; longer
 * values are confirmed without an echo (the reply would otherwise be
 * a wall of the value itself). */
const MAX_SET_ECHO_LENGTH = 200;

/** Maximum lines in a list reply before an explicit truncation count. */
const MAX_LIST_LINES = 50;

/**
 * Bound a list reply to the Discord content limit while keeping the
 * omission count exact (P1-R16): kept lines + omitted count always
 * equals the total. The header is part of the budget (Issue #11
 * follow-up): the line budget is 2000 minus the header's length, so
 * the omission count accounts for the header and `respond()` never
 * needs to cut content — previously the lines alone were budgeted
 * to 2000 and the header pushed the reply over, so `respond()`
 * truncated the tail and the indicator's count no longer matched
 * what was shown. Whole lines are dropped from the end first; only
 * when a single line alone is too long is that line itself truncated
 * (code-point safe, never splitting a surrogate pair). The count in
 * the indicator is therefore a count of broadcasts/settings, not of
 * lines lost to a character budget.
 */
function truncateLines(header: string, lines: string[], noun: string): string {
  if (lines.length === 0) return truncateText(header, MAX_REPLY_LENGTH);
  const total = lines.length;
  let kept = lines.slice(0, MAX_LIST_LINES);
  let omitted = total - kept.length;
  for (;;) {
    const suffix = omitted > 0 ? `\n… and ${omitted} more ${noun} not shown.` : '';
    const text = `${header}${kept.join('\n')}${suffix}`;
    if (text.length <= MAX_REPLY_LENGTH) return text;
    if (kept.length === 1) {
      const room = MAX_REPLY_LENGTH - header.length - suffix.length;
      return `${header}${truncateText(kept[0] ?? '', Math.max(0, room))}${suffix}`;
    }
    kept = kept.slice(0, -1);
    omitted = total - kept.length;
  }
}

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
  if (result.outcome === 'needs-review' && result.reason === 'tombstone-gate') {
    return 'Dashboard update refused: a deletion is in progress, or the tombstone key is unavailable. See /status for details.';
  }
  return `Dashboard ${command} needs review: ${result.reason ?? 'unknown'}. See /status for details.`;
}

/**
 * Human-readable form of a dashboard channel-change result (P1-R19).
 * A partial move — the setting committed and the old dashboard was
 * deleted, but the destination create failed — is named as one: the
 * reply must never claim the setting is unchanged when it moved.
 * Recovery is a `/dashboard rebuild`, which re-verifies by searching
 * and creating; a refresh cannot finish it, because the
 * `change-channel-delete-in-progress` barrier stays engaged until a
 * resolving admin operation (P1-R19, D-P1-27).
 */
function describeChangeChannelResult(result: ChangeChannelResult, newChannelId: string): string {
  if (result.outcome === 'changed') {
    return `Dashboard moved to channel ${newChannelId}.`;
  }
  if (result.outcome === 'no-op') {
    return 'Dashboard is already in that channel.';
  }
  if (result.partialMove === true) {
    return (
      `Dashboard move partially completed: the setting now points to channel ${newChannelId} ` +
      `and the old dashboard was deleted, but the new dashboard could not be created ` +
      `(${result.reason ?? 'unknown'}). Run /dashboard rebuild to finish the move.`
    );
  }
  if (result.outcome === 'needs-review' && result.reason === 'tombstone-gate') {
    return 'Dashboard move refused: a deletion is in progress, or the tombstone key is unavailable. See /status for details. The setting was not changed.';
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
  return truncateLines(`Templates (${slots.length}):\n`, lines, 'templates');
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
  return truncateLines(`Upcoming (${days} day${days === 1 ? '' : 's'}):\n`, lines, 'broadcasts');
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
    // The all-keys view is a summary, not a dump: a single 4000-char
    // value must not crowd the other 29 keys out of the 2000-unit
    // reply (P1-R16). The full value is one `/config view <key>` away.
    const shown =
      value === undefined ? '(not set)' : truncateText(value, MAX_CONFIG_VIEW_VALUE_LENGTH);
    return `${def.key}: ${shown}`;
  });
  return truncateLines(`Settings (${SETTINGS_REGISTRY.length}):\n`, lines, 'settings');
}

async function handleConfigSet(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  actor: AdminActor,
): Promise<string> {
  const key = interaction.options.getString('key', true);
  const value = interaction.options.getString('value', true);
  if (key === 'dashboard_channel_id') {
    // A channel change MOVES the dashboard (D-P1-16): confirmed
    // deletion + extras cleanup first; the setting changes only on
    // success, so a clean needs-review outcome leaves it untouched.
    // A partial move (setting committed, create failed) is reported
    // as one by the lifecycle (P1-R19) — never as "unchanged".
    const result = await ctx.dispatcher.changeChannel(value, actor);
    return describeChangeChannelResult(result, value);
  }
  // Validation and policy live in the service (P1-R18, D-P1-31) —
  // the handler no longer validates first. Render-affecting keys
  // write value + audit + enqueue in ONE transaction (D-P1-26);
  // the dispatcher is woken only after that transaction commits.
  if (isRenderAffecting(key)) {
    ctx.settings.setWithRenderEnqueue(key, value, actor, (now) =>
      ctx.outbox.enqueueDashboardEdit(ctx.guildId, `config:${key}`, now),
    );
    ctx.dispatcher.wake();
    return `${key}${setEcho(value)}. Dashboard update queued.`;
  }
  ctx.settings.set(key, value, actor);
  const def = findSetting(key);
  return def?.sensitive === true ? `${key} set.` : `${key}${setEcho(value)}.`;
}

/**
 * The confirmation echo for a set value: short values are named,
 * long ones are confirmed without an echo (P1-R16). Sensitive keys
 * never reach this helper — their reply is just "`key` set."
 */
function setEcho(value: string): string {
  if (value.length > MAX_SET_ECHO_LENGTH) return ' set';
  return ` set to ${value}`;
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

/**
 * Human-readable command path for denial audit and logging only.
 * Total (P1-R17): a malformed interaction must never make the
 * command unnameable — the audit still records the attempt. Option
 * reads that throw fall back to the bare command name.
 */
function describeCommand(interaction: ChatInputCommandInteraction): string {
  try {
    const group = interaction.options.getSubcommandGroup(false);
    const subcommand = interaction.options.getSubcommand(false);
    const parts = [interaction.commandName];
    if (group !== null) parts.push(group);
    if (subcommand !== null) parts.push(subcommand);
    return `/${parts.join(' ')}`;
  } catch {
    return `/${interaction.commandName}`;
  }
}

/**
 * Minimum tier for a command invocation. `/config set` is the only
 * command whose requirement depends on an option: an owner-only key
 * needs the owner tier, a moderator key needs moderator.
 *
 * Non-throwing (P1-R17): the required tier is determined BEFORE
 * authorization, so its option reads must never throw. A key that
 * cannot be read is treated as owner-only — fail closed, since the
 * policy cannot be determined. Strict parsing happens only after
 * authorization passes, in dispatch.
 */
function requiredTierFor(interaction: ChatInputCommandInteraction): ActorTier {
  try {
    // `/owner` is owner-only, whole-command (Slice 5, P1-11).
    if (interaction.commandName === 'owner') return 'owner';
    if (interaction.commandName === 'config') {
      const subcommand = interaction.options.getSubcommand(false);
      if (subcommand === 'set') {
        const key = interaction.options.getString('key');
        if (key === null) return 'owner';
        const def = findSetting(key);
        if (def?.policy === 'owner-only') return 'owner';
      }
    }
  } catch {
    // Malformed options: fail closed to the highest tier. The
    // denial is still audited by the gate below.
    return 'owner';
  }
  return 'moderator';
}

/**
 * Whether this invocation needs an ephemeral deferral before its
 * work starts (P1-R15, D-P1-28): dashboard refresh/rebuild and the
 * channel move can await a 1000-message search, deletions, and the
 * serialized executor — all far beyond Discord's 3 s acknowledgement
 * window. Every other command is a fast database operation and
 * answers directly. Non-throwing: an unreadable interaction is
 * never slow-classified; its validation failure answers directly.
 */
function needsDefer(interaction: ChatInputCommandInteraction): boolean {
  try {
    if (
      interaction.commandName === 'dashboard' ||
      interaction.commandName === 'announce' ||
      interaction.commandName === 'announce-review'
    )
      return true;
    // `/owner purge` scans the database, writes a tombstone, and
    // serializes through the dispatcher executor (Slice 5) — well
    // beyond the 3 s acknowledgement window.
    if (interaction.commandName === 'owner') return true;
    if (interaction.commandName === 'config') {
      const subcommand = interaction.options.getSubcommand(false);
      if (subcommand !== 'set') return false;
      return interaction.options.getString('key') === 'dashboard_channel_id';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * The single response path for admin commands (P1-R15/P1-R16): one
 * reply when the interaction was answered directly, exactly one
 * editReply when it was deferred. Every content is bounded to
 * Discord's 2000 UTF-16-unit limit first, so a reply can never fail
 * on length after the mutation it confirms has committed.
 */
async function respond(
  interaction: ChatInputCommandInteraction,
  deferred: boolean,
  content: string,
): Promise<void> {
  const bounded = truncateText(content, MAX_REPLY_LENGTH);
  if (deferred) {
    await interaction.editReply({ content: bounded, allowedMentions: { parse: [] } });
  } else {
    await interaction.reply({
      content: bounded,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
}

/**
 * Send one response, swallowing transport failures (Issue #11
 * follow-up). Execution errors and response-transport errors are
 * distinct: if `reply`/`editReply` itself rejects — Discord
 * unreachable, the interaction expired after dispatch — the
 * operation may already have committed, so a second attempt would
 * double-reply and a "something went wrong" would be a false
 * failure report. Log the transport failure and stop; the caller
 * never retries and never reports the operation as failed.
 */
async function respondOnce(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  command: string,
  deferred: boolean,
  content: string,
): Promise<void> {
  try {
    await respond(interaction, deferred, content);
  } catch (error) {
    ctx.logger.error(
      { command, deferred, err: error },
      'admin command response transport failed; not retrying',
    );
  }
}

async function deny(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  command: string,
  reason: 'insufficient-tier' | 'foreign-guild',
): Promise<void> {
  ctx.audit.record({
    actorId: interaction.user.id,
    action: 'commands.denied',
    detail: { command, reason, at: new Date(ctx.clock.now()).toISOString() },
  });
  ctx.logger.warn({ actorId: interaction.user.id, command, reason }, 'admin command denied');
  // Denials are fast — the interaction is never deferred first.
  await respondOnce(
    interaction,
    ctx,
    command,
    false,
    'You are not authorized to use this command.',
  );
}

/**
 * Route one admin chat-input command: guild check, tier gate, defer
 * (slow commands only), dispatch, single ephemeral reply. The router
 * never lets an error escape to the caller — an unhandled rejection
 * would surface as a Discord "interaction failed" with no explanation
 * to the moderator.
 *
 * Two error kinds stay separate (Issue #11 follow-up). A failed
 * defer ABORTS before dispatch: an expired or ambiguous
 * acknowledgement must not execute (possibly destructive) work with
 * no valid response channel. A failed response AFTER dispatch is a
 * transport failure, not an operation failure — `respondOnce` logs
 * it and stops, never retrying and never reporting the committed
 * operation as failed. Dispatch errors and transport errors are
 * caught in different places so one can never be mistaken for the
 * other.
 */
export async function handleAdminCommand(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
): Promise<void> {
  const command = describeCommand(interaction);
  let deferred = false;
  let actor: AdminActor;
  try {
    // P1-R17: the guild check runs before anything else. A DM
    // (guildId null) or an interaction from any other guild is
    // denied and audited — a matching role in the wrong place
    // proves nothing.
    if (interaction.guildId !== ctx.guildId) {
      await deny(interaction, ctx, command, 'foreign-guild');
      return;
    }
    const tier = resolveActorTier(actorFromInteraction(interaction), ctx.settings);
    const required = requiredTierFor(interaction);
    if (!tierSatisfies(tier, required)) {
      await deny(interaction, ctx, command, 'insufficient-tier');
      return;
    }
    actor = { id: interaction.user.id, tier };
    if (needsDefer(interaction)) {
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        deferred = true;
      } catch (error) {
        // A failed defer aborts: dispatching now could run a
        // destructive operation with no valid response channel
        // (the acknowledgement is expired or ambiguous), and the
        // moderator would never learn what happened. Log and stop.
        ctx.logger.warn({ command, err: error }, 'admin command defer failed; aborting');
        return;
      }
    }
  } catch (error) {
    await replyWithError(interaction, ctx, command, error, deferred);
    return;
  }
  // Dispatch and response are separate try blocks: an execution
  // error gets exactly one error reply, while a transport failure
  // in the response itself is logged by respondOnce, never retried,
  // and never reported as an operation failure.
  let content: string;
  try {
    content = await dispatchCommand(interaction, ctx, actor);
  } catch (error) {
    await replyWithError(interaction, ctx, command, error, deferred);
    return;
  }
  await respondOnce(interaction, ctx, command, deferred, content);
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
    case 'announce': {
      if (ctx.announcements === undefined)
        throw new ValidationError('Announcement queueing is temporarily unavailable.');
      const result = await ctx.announcements.enqueue(
        actor,
        interaction.id,
        interaction.options.getString('message', true),
      );
      return result === 'queued' ? 'Announcement queued.' : 'Announcement already queued.';
    }
    case 'announce-review': {
      if (ctx.announcementReview === undefined)
        throw new ValidationError('Announcement review is temporarily unavailable.');
      const subcommand = interaction.options.getSubcommand(true);
      if (subcommand !== 'recheck' && subcommand !== 'abandon')
        throw new ValidationError(`Unknown subcommand "${subcommand}".`);
      const jobId = interaction.options.getInteger('job', true);
      if (!Number.isSafeInteger(jobId) || jobId < 1)
        throw new ValidationError('Job ID must be a positive integer.');
      await ctx.announcementReview.disposition(
        actorFromInteraction(interaction),
        jobId,
        subcommand,
        // Bounded transport lifetime: a stalled history read aborts
        // instead of holding the shared executor; the durable claim
        // is preserved for a later recheck.
        AbortSignal.timeout(60_000),
      );
      const job = ctx.outbox.getById(jobId);
      if (job === undefined || job.kind !== 'announce')
        return `No announcement job #${jobId} was found.`;
      return `Announcement job #${jobId}: ${job.state.replace('_', ' ')}. See /status for counts.`;
    }
    case 'privacy':
      return handlePrivacy(ctx);
    case 'owner': {
      const group = interaction.options.getSubcommandGroup(false);
      const subcommand = interaction.options.getSubcommand(true);
      if (group !== 'purge') {
        throw new ValidationError(`Unknown subcommand group "${group ?? 'none'}".`);
      }
      switch (subcommand) {
        case 'user':
          return handleOwnerPurgeUser(interaction, ctx, actor);
        case 'guild':
          return handleOwnerPurgeGuild(interaction, ctx, actor);
        default:
          throw new ValidationError(`Unknown subcommand "${subcommand}".`);
      }
    }
    default:
      throw new ValidationError(`Unknown command "${interaction.commandName}".`);
  }
}

/**
 * Map a thrown error to a safe ephemeral reply. Reason codes and
 * plain-language validation messages only — never a raw error message
 * (which could carry a stored value) and never a stack trace. When
 * the interaction was deferred, the error is answered with exactly
 * one editReply; otherwise with exactly one reply.
 */
async function replyWithError(
  interaction: ChatInputCommandInteraction,
  ctx: AdminCommandContext,
  command: string,
  error: unknown,
  deferred: boolean,
): Promise<void> {
  if (error instanceof NotAuthorizedError) {
    // The service already audited its own denial; just answer.
    await respondOnce(
      interaction,
      ctx,
      command,
      deferred,
      'You are not authorized to use this command.',
    );
    return;
  }
  if (error instanceof ValidationError) {
    await respondOnce(interaction, ctx, command, deferred, error.message);
    return;
  }
  if (error instanceof ConfigError) {
    // Configuration failures in the command path are the tombstone
    // key errors (Slice 5): the messages are written to be shown
    // to an owner, with no secret in them.
    await respondOnce(interaction, ctx, command, deferred, error.message);
    return;
  }
  if (error instanceof LockLostError) {
    ctx.logger.error({ command }, 'admin command failed: dashboard ownership lost');
    await respondOnce(
      interaction,
      ctx,
      command,
      deferred,
      'The dashboard is unavailable right now — the bot lost ownership and is restarting.',
    );
    return;
  }
  ctx.logger.error({ command, err: error }, 'admin command failed unexpectedly');
  await respondOnce(interaction, ctx, command, deferred, 'Something went wrong. Try again.');
}

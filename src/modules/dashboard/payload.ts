import { ActionRowBuilder, ButtonBuilder, ContainerBuilder, TextDisplayBuilder } from 'discord.js';
import {
  DASHBOARD_ALLOWED_MENTIONS,
  DASHBOARD_MESSAGE_FLAGS,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_BRANDING_NAME,
  TEXT_DISPLAY_MAX_LENGTH,
  brandingFooterText,
  brandingHeader,
  dashboardMarker,
  lastUpdatedFooter,
  linkButtonsRow,
  liveNowBlock,
  supportSlot,
  textDisplay,
  weeklyFocus,
} from '../../discord/components/index.js';
import { payloadHash } from '../../core/payload-hash.js';
import type { ScheduleInstanceRow } from '../../db/repositories/schedule-instances-repository.js';
import { partsInZone, validateTimeZone } from '../schedule/local-time.js';
import { ValidationError } from '../../core/errors.js';

/**
 * Dashboard payload builder (Phase 1, Slice 2; Spec §3, plan P1-04, P1-07,
 * P1-30, P1-31). Pure: from DB state to a canonical payload + hash. No
 * Discord API call — Slice 3 sends the result.
 *
 * Hash rule (P1-04): the hash covers the STABLE payload only. The
 * last-updated footer is volatile — it is rendered in the message but
 * excluded from the hash, so a render whose only change is the time
 * triggers no Discord edit. The fixed marker is constant and IS part
 * of the hashed payload.
 */

export interface DashboardLiveState {
  title: string;
  category: string | null;
  startedAtUtcMs: number;
}

export interface DashboardRenderInput {
  brandingName: string | null;
  brandingColor: string | null;
  brandingFooterText: string | null;
  weeklyFocusText: string | null;
  timezone: string;
  /** Injected clock (Slice 1 rule: time-dependent logic never reads the wall clock directly). */
  nowUtcMs: number;
  /** Instances for the next 7 days, as returned by listUpcoming. */
  instances: ScheduleInstanceRow[];
  showSupportSlot: boolean;
  twitchUrl: string | null;
  vodUrl: string | null;
  /** Live state; null in Phase 1 — the live-now block renders absent. */
  live: DashboardLiveState | null;
}

export interface BuiltDashboardPayload {
  /** Full Discord message JSON, ready to send. */
  message: {
    flags: typeof DASHBOARD_MESSAGE_FLAGS;
    components: ReturnType<ContainerBuilder['toJSON']>[];
    allowed_mentions: typeof DASHBOARD_ALLOWED_MENTIONS;
  };
  /** Canonical hash of the STABLE payload (volatile footer excluded). */
  hash: string;
  /** The last-updated instant rendered in the footer (volatile). */
  lastUpdatedMs: number;
}

/** Accent colour from a `#rrggbb` / `rrggbb` setting, or the shipped
 * default when unset, blank, or malformed (the dashboard keeps
 * rendering; /config set validates at write time in Slice 4). */
export function parseAccentColor(value: string | null): number {
  if (value === null) return DEFAULT_ACCENT_COLOR;
  const hex = value.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(hex)) return Number.parseInt(hex, 16);
  return DEFAULT_ACCENT_COLOR;
}

/** A link URL is valid only as https. A Twitch URL must also be on
 * twitch.tv. Null stays null (no button). Malformed URLs fail closed —
 * the dashboard never renders a link it cannot trust. */
export function parseLinkUrl(value: string | null, allowedHosts: string[] | null): string | null {
  if (value === null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError(`Link URL "${value}" is not a valid URL.`);
  }
  if (url.protocol !== 'https:') {
    throw new ValidationError(`Link URL "${value}" must use https.`);
  }
  if (allowedHosts !== null && !allowedHosts.includes(url.hostname)) {
    throw new ValidationError(`Link URL "${value}" must be on ${allowedHosts.join(' or ')}.`);
  }
  return url.toString();
}

const DAY_MS = 86400000;

function localDateKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const dayLabelFormat = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

/** One line for a visible instance: `19:00 — Title · Category (tentative)`.
 * Notes are not rendered (moderator notes, incl. DST-shift notes, are
 * record-keeping, not dashboard content). */
function instanceLine(instance: ScheduleInstanceRow, timezone: string): string {
  const parts = partsInZone(instance.scheduled_start_utc, timezone);
  const time = `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  const category = instance.category === null ? '' : ` · ${instance.category}`;
  const tentative = instance.status === 'tentative' ? ' (tentative)' : '';
  return `${time} — ${instance.title}${category}${tentative}`;
}

/**
 * The upcoming-7-days section: today + 6 days in the guild timezone,
 * one block per day. A rest day renders as `— Rest day`; a day with no
 * broadcasts renders as `— No streams scheduled`. Cancelled/completed
 * instances are never rendered (defensive — listUpcoming already
 * excludes them).
 */
export function formatUpcomingWeek(
  instances: ScheduleInstanceRow[],
  timezone: string,
  nowUtcMs: number,
): string {
  validateTimeZone(timezone);
  const visible = instances.filter(
    (instance) => instance.status !== 'cancelled' && instance.status !== 'completed',
  );
  const byDay = new Map<string, ScheduleInstanceRow[]>();
  for (const instance of visible) {
    const parts = partsInZone(instance.scheduled_start_utc, timezone);
    const key = localDateKey(parts.year, parts.month, parts.day);
    const day = byDay.get(key);
    if (day === undefined) byDay.set(key, [instance]);
    else day.push(instance);
  }
  const today = partsInZone(nowUtcMs, timezone);
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);
  const blocks: string[] = ['**Upcoming**'];
  for (let offset = 0; offset < 7; offset += 1) {
    const date = new Date(todayUtc + offset * DAY_MS);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const label = dayLabelFormat.format(new Date(Date.UTC(year, month - 1, day)));
    const dayInstances = byDay.get(localDateKey(year, month, day)) ?? [];
    const live = dayInstances.filter((instance) => instance.status !== 'rest');
    if (live.length > 0) {
      blocks.push(`**${label}**\n${live.map((i) => instanceLine(i, timezone)).join('\n')}`);
    } else if (dayInstances.length > 0) {
      blocks.push(`**${label}**\n— Rest day`);
    } else {
      blocks.push(`**${label}**\n— No streams scheduled`);
    }
  }
  const text = blocks.join('\n');
  // Defensive Discord limit: a text display holds at most 4000 chars.
  return text.length <= TEXT_DISPLAY_MAX_LENGTH
    ? text
    : `${text.slice(0, TEXT_DISPLAY_MAX_LENGTH - 1)}…`;
}

/**
 * Build the dashboard payload. Section order (P1-07): branding header,
 * weekly focus (optional), live-now block (only while live — absent in
 * Phase 1), upcoming 7 days, reserved support slot (only when enabled),
 * Twitch/VOD buttons (only when a URL exists), branding footer text
 * (optional, stable), last-updated footer (volatile), fixed marker
 * (always last, P1-31).
 */
export function buildDashboardPayload(input: DashboardRenderInput): BuiltDashboardPayload {
  validateTimeZone(input.timezone);
  const accentColor = parseAccentColor(input.brandingColor);
  const name =
    input.brandingName === null || input.brandingName.trim() === ''
      ? DEFAULT_BRANDING_NAME
      : input.brandingName.trim();
  const twitchUrl = parseLinkUrl(input.twitchUrl, ['twitch.tv', 'www.twitch.tv']);
  const vodUrl = parseLinkUrl(input.vodUrl, null);

  type Child = TextDisplayBuilder | ActionRowBuilder<ButtonBuilder>;
  const stable: Child[] = [];
  stable.push(brandingHeader(name));
  if (input.weeklyFocusText !== null && input.weeklyFocusText.trim() !== '') {
    stable.push(weeklyFocus(input.weeklyFocusText.trim()));
  }
  if (input.live !== null) {
    stable.push(liveNowBlock(input.live.title, input.live.category, input.live.startedAtUtcMs));
  }
  stable.push(textDisplay(formatUpcomingWeek(input.instances, input.timezone, input.nowUtcMs)));
  if (input.showSupportSlot) stable.push(supportSlot());
  const buttons = linkButtonsRow(twitchUrl, vodUrl);
  if (buttons !== null) stable.push(buttons);
  // The branding footer text is stable content (its own display), so a
  // change to it changes the hash; only the timestamp is volatile.
  if (input.brandingFooterText !== null && input.brandingFooterText.trim() !== '') {
    stable.push(brandingFooterText(input.brandingFooterText.trim()));
  }
  stable.push(dashboardMarker());

  // Hash the stable payload only — the volatile footer is excluded (P1-04).
  const hash = payloadHash({
    accent_color: accentColor,
    components: stable.map((child) => child.toJSON()),
  });

  // The full message inserts the volatile footer immediately before the
  // fixed marker, which stays last.
  const marker = stable[stable.length - 1];
  if (marker === undefined) {
    throw new ValidationError('Dashboard payload has no marker component.');
  }
  const footer = lastUpdatedFooter(input.nowUtcMs);
  const container = new ContainerBuilder().setAccentColor(accentColor);
  for (const child of [...stable.slice(0, -1), footer, marker]) {
    if (child instanceof TextDisplayBuilder) container.addTextDisplayComponents(child);
    else container.addActionRowComponents(child);
  }

  return {
    message: {
      flags: DASHBOARD_MESSAGE_FLAGS,
      components: [container.toJSON()],
      allowed_mentions: DASHBOARD_ALLOWED_MENTIONS,
    },
    hash,
    lastUpdatedMs: input.nowUtcMs,
  };
}

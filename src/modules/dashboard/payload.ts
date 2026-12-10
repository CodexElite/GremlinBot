import {
  ActionRowBuilder,
  ButtonBuilder,
  ContainerBuilder,
  escapeMarkdown,
  TextDisplayBuilder,
} from 'discord.js';
import {
  DASHBOARD_ALLOWED_MENTIONS,
  DASHBOARD_MARKER,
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
import { partsInZone, resolveLocalTime, validateTimeZone } from '../schedule/local-time.js';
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

/**
 * Live-now state for the dashboard's live block (Phase 2 shape).
 * Null in Phase 1 — the block renders absent until EventSub supplies
 * live state.
 */
export interface DashboardLiveState {
  title: string;
  category: string | null;
  startedAtUtcMs: number;
  recovered?: boolean;
}

/**
 * Everything the payload builder needs for one render: settings
 * (branding, focus, links), the guild timezone, the injected clock
 * instant, and the upcoming instances. All values are already
 * resolved by the caller (the lifecycle reads settings and the
 * schedule); this builder is pure and makes no DB or Discord call.
 */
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

/**
 * Structured diagnostic for an invalid OPTIONAL link (P1-R09). The
 * dashboard renders without the button and reports the problem for
 * Slice 3 (/status) instead of failing the whole render. The raw URL
 * value is NEVER carried — a stored URL could contain a token or other
 * secret, so only the field and a reason code are recorded.
 */
export interface LinkDiagnostic {
  field: 'twitchUrl' | 'vodUrl';
  reason: 'invalid-url' | 'non-https' | 'wrong-host' | 'url-too-long' | 'embedded-credentials';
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
  /** Invalid optional links dropped from this render (empty when all fine). */
  diagnostics: LinkDiagnostic[];
}

/**
 * Bounds for configurable text (P1-R08). The settings layer does not
 * validate lengths until Slice 4, so the renderer bounds defensively:
 * the name follows the schedule-title limit (100), focus/footer follow
 * the instance-note limit (500), live title/category follow the
 * title/category limits. Truncation is explicit — a '…' marks it.
 * With these bounds the worst-case aggregate text across all displays
 * stays near ~5,200 UTF-16 units, inside the per-display 4000 limit and
 * far below any aggregate concern.
 */
export const MAX_BRANDING_NAME_LENGTH = 100;
export const MAX_WEEKLY_FOCUS_LENGTH = 500;
export const MAX_BRANDING_FOOTER_LENGTH = 500;
export const MAX_LIVE_TITLE_LENGTH = 100;
export const MAX_LIVE_CATEGORY_LENGTH = 100;

/** Discord link buttons cap URLs at 512 characters (R09 follow-up).
 * Both parsers enforce it against the NORMALIZED url — what is
 * actually sent to Discord — not the raw stored string. */
export const MAX_LINK_URL_LENGTH = 512;

/** Length in Unicode code points. This is NOT the budgeting unit:
 * budgeting uses UTF-16 units (see utf16Length), because a string of
 * 4000 code points can be 8000 UTF-16 units. Code-point counting is
 * kept for slicing safety only. */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** Conservative length for Discord limits: UTF-16 code units
 * (string.length). Discord's 4000-character text-display limit is
 * counted conservatively — an astral character (emoji) is one code
 * point but two UTF-16 units, so a budget that only counts code
 * points can overshoot the limit. All rendering budgets use this;
 * slicing still goes by code points so a surrogate pair is never
 * split. */
export function utf16Length(value: string): number {
  return value.length;
}

/** Truncate to at most `maxLength` UTF-16 units, marking the cut with
 * '…'. Code-point safe: slicing goes by code points, so a surrogate
 * pair is never split. It CAN split a grapheme cluster — a base
 * character plus combining marks, or a ZWJ sequence — because
 * Array.from splits by code point, not by grapheme; the '…' marks
 * the cut visibly and the result stays valid UTF-16. */
export function truncateText(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const chars = Array.from(value);
  const kept: string[] = [];
  let used = 0;
  // Reserve one UTF-16 unit for the '…' marker.
  for (const char of chars) {
    if (used + char.length > maxLength - 1) break;
    kept.push(char);
    used += char.length;
  }
  return `${kept.join('')}…`;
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

/** A link URL is valid only as https, with no embedded credentials
 * and a normalized length within Discord's 512-character button
 * limit. Null stays null (no button). Malformed URLs fail closed —
 * the dashboard never renders a link it cannot trust. This strict
 * form is for write-time validation (Slice 4) and direct callers.
 * Error messages never echo the URL value — it could contain a
 * token or other secret. */
export function parseLinkUrl(value: string | null, allowedHosts: string[] | null): string | null {
  if (value === null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError('Link URL is not a valid URL.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ValidationError('Link URL must not contain embedded credentials.');
  }
  if (url.protocol !== 'https:') {
    throw new ValidationError('Link URL must use https.');
  }
  if (allowedHosts !== null && !allowedHosts.includes(url.hostname)) {
    throw new ValidationError(`Link URL must be on ${allowedHosts.join(' or ')}.`);
  }
  const normalized = url.toString();
  if (normalized.length > MAX_LINK_URL_LENGTH) {
    throw new ValidationError('Link URL exceeds the 512-character button limit.');
  }
  return normalized;
}

/**
 * Lenient form for the render path (P1-R09): an invalid OPTIONAL link
 * drops its button and yields a structured diagnostic instead of
 * throwing and blocking the entire dashboard. The diagnostic carries
 * only the field and a reason code — never the raw URL value.
 */
export function parseOptionalLinkUrl(
  value: string | null,
  allowedHosts: string[] | null,
  field: LinkDiagnostic['field'],
): { url: string | null; diagnostic: LinkDiagnostic | null } {
  if (value === null) return { url: null, diagnostic: null };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { url: null, diagnostic: { field, reason: 'invalid-url' } };
  }
  if (url.username !== '' || url.password !== '') {
    return { url: null, diagnostic: { field, reason: 'embedded-credentials' } };
  }
  if (url.protocol !== 'https:') {
    return { url: null, diagnostic: { field, reason: 'non-https' } };
  }
  if (allowedHosts !== null && !allowedHosts.includes(url.hostname)) {
    return { url: null, diagnostic: { field, reason: 'wrong-host' } };
  }
  const normalized = url.toString();
  if (normalized.length > MAX_LINK_URL_LENGTH) {
    return { url: null, diagnostic: { field, reason: 'url-too-long' } };
  }
  return { url: normalized, diagnostic: null };
}

/** Deterministic create nonce (P1-R13): Discord deduplicates creates
 * by (author, nonce) for a few minutes when enforce_nonce is set, so
 * a retried create returns the original message instead of posting
 * twice. The nonce is derived from the channel AND the payload hash —
 * the same intended post retried reuses it, a different channel or
 * payload gets a different one (a bare payload hash would collide
 * across channels). An operation ID separates distinct creates of identical
 * content. Capped at 25 characters, Discord's nonce limit. */
export function createDashboardNonce(channelId: string, hash: string, operationId?: string): string {
  const scope = operationId === undefined ? '' : `:${operationId}`;
  return payloadHash(`dashboard-create:${channelId}:${hash}${scope}`).slice(0, 25);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Normalize a FETCHED component to the outbound semantic shape before
 * hashing (Issue #14, P1-R25). Discord's GET-message response returns
 * every component with a Discord-assigned sequential `id` (the bot
 * never sends one — discord.js builders emit no `id`), and it may
 * materialise the documented defaults the builder omits (`disabled:
 * false` on buttons, `spoiler: false` on containers). The canonical
 * hash sorts keys but drops nothing, so those response-only fields
 * made every fetched hash differ from the built hash on every
 * reattach — and every 5-minute tick PATCHed an unchanged dashboard.
 * Normalization strips exactly the response-only fields, scoped to
 * actual component fields: `id` only on nodes that ARE components
 * (a numeric `type`, the component discriminator), and
 * `disabled`/`spoiler` when exactly `false` only on buttons (type
 * 2) / containers (type 17) — their documented defaults, equivalent
 * to absent, which the builder never emits. A non-component record
 * keeps every field: e.g. an emoji object, whose `id` names a custom
 * emoji, is semantic — dropping it would normalise away a real
 * difference. A `true` value is KEPT: a disabled button or a
 * spoilered container is a real semantic difference from the intended
 * payload (the bot never sets either), so it must still trigger an
 * edit. Unknown fields are kept, not dropped — only the documented
 * response-only fields are stripped, so a future semantic difference
 * cannot be normalised away silently.
 */
export function normalizeFetchedComponent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeFetchedComponent(item));
  if (!isRecord(value)) return value;
  // Drops are scoped to the node itself (P1-R25 follow-up): only a
  // node that IS a component can carry a Discord-assigned `id`, and
  // the defaulted booleans belong to specific component types.
  // Recursion into nested component trees (`components` arrays,
  // accessories) stays; the gating is on the node being normalised,
  // so a semantic field on a non-component record fails closed as a
  // difference (a spurious edit) instead of being dropped silently.
  const isComponent = typeof value['type'] === 'number';
  const isButton = value['type'] === 2;
  const isContainer = value['type'] === 17;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (key === 'id' && isComponent) continue;
    if (key === 'disabled' && value[key] === false && isButton) continue;
    if (key === 'spoiler' && value[key] === false && isContainer) continue;
    out[key] = normalizeFetchedComponent(value[key]);
  }
  return out;
}

/**
 * Hash a FETCHED dashboard message's stable payload, the same way
 * buildDashboardPayload hashes the built one (P1-R13). The fetched
 * container's children are [stable..., volatile last-updated footer,
 * marker], so the stable children are everything except the
 * second-to-last, plus the marker. The fetched children are normalised
 * to the outbound semantic shape first (P1-R25: Discord-assigned `id`s
 * and materialised defaults stripped — see
 * normalizeFetchedComponent), so an unchanged live message hashes
 * equal to the built payload. The container's own `spoiler` is
 * included only when it is `true` (P1-R25 follow-up): the builder
 * never sets it, so `false`/absent are equivalent to the intended
 * payload, while a spoilered outer container is a real semantic
 * difference and must hash different. Returns null when the message is not a
 * recognisable dashboard message — the caller treats that as
 * "cannot compare", never as "equal".
 *
 * This is the ambiguity resolver: after an edit (or create) whose
 * outcome was ambiguous, the next cycle compares the LIVE message
 * against the intended payload instead of trusting the stored hash.
 * If they match, the ambiguous operation DID apply — no-op, no blind
 * retry. If they differ, the edit genuinely did not land, and a fresh
 * edit is a decision from ground truth, not a retry.
 */
export function hashFetchedDashboard(message: {
  components?: unknown[] | undefined;
}): string | null {
  const components = message.components;
  if (!Array.isArray(components)) return null;
  const container = components.find(
    (child): child is Record<string, unknown> => isRecord(child) && child['type'] === 17,
  );
  if (container === undefined) return null;
  const children = container['components'];
  if (!Array.isArray(children) || children.length < 2) return null;
  const last = children[children.length - 1];
  if (!isRecord(last) || last['type'] !== 10 || last['content'] !== DASHBOARD_MARKER) {
    return null;
  }
  const stable = [...children.slice(0, -2), last];
  const accent =
    typeof container['accent_color'] === 'number'
      ? container['accent_color']
      : DEFAULT_ACCENT_COLOR;
  // Compare on equal terms (P1-R25): the fetched components are
  // normalised to the outbound semantic shape first — Discord-assigned
  // `id`s and materialised defaults are response-only, not content.
  // The outer container's own `spoiler` is not part of the built hash
  // (the builder never sets it — see buildDashboardPayload), so it is
  // included here only when it is `true` (P1-R25 follow-up): a
  // spoilered outer container must hash different from the intended
  // payload, while `false`/absent remain equivalent to it.
  const projected: Record<string, unknown> = {
    accent_color: accent,
    components: stable.map(normalizeFetchedComponent),
  };
  if (container['spoiler'] === true) projected['spoiler'] = true;
  return payloadHash(projected);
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

/** Collapse embedded line breaks in rendered text to a single space
 * (R08 follow-up). A title or category containing CR/LF would
 * otherwise split into extra lines inside a day block, and the
 * omitted-count in the overflow indicator would count lines instead
 * of broadcasts. Normalizing before line budgeting keeps one
 * broadcast per line, so the count is exact. */
function normalizeLineText(value: string): string {
  return value.replace(/\r\n?|\n/g, ' ');
}

/** One line for a visible instance: `19:00 — Title · Category (tentative)`.
 * Notes are not rendered (moderator notes, incl. DST-shift notes, are
 * record-keeping, not dashboard content). */
function instanceLine(instance: ScheduleInstanceRow, timezone: string): string {
  const parts = partsInZone(instance.scheduled_start_utc, timezone);
  const time = `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  const title = normalizeLineText(instance.title);
  const category = instance.category === null ? '' : ` · ${normalizeLineText(instance.category)}`;
  const tentative = instance.status === 'tentative' ? ' (tentative)' : '';
  return `${time} — ${title}${category}${tentative}`;
}

/**
 * Truncate one day's block to at most `budget` UTF-16 units, keeping
 * whole broadcast lines only. The day heading is never cut; omitted
 * broadcasts are counted and reported explicitly (`… N more
 * broadcasts not shown`), so overflow is visible instead of silent.
 * Returns the block, within budget whenever the heading itself fits
 * (it always does at the budgets this function is called with).
 */
function truncateDayBlock(block: string, budget: number): string {
  const lines = block.split('\n');
  const heading = lines[0] ?? '';
  if (utf16Length(heading) >= budget) {
    return truncateText(heading, budget);
  }
  const body = lines.slice(1);
  // Reserve room for the overflow indicator so the result stays in budget.
  const indicatorReserve = 40;
  const lineBudget = budget - indicatorReserve;
  const kept: string[] = [heading];
  let used = utf16Length(heading);
  let omitted = 0;
  for (const line of body) {
    if (used + 1 + utf16Length(line) <= lineBudget) {
      kept.push(line);
      used += 1 + utf16Length(line);
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    kept.push(`… ${omitted} more broadcast${omitted === 1 ? '' : 's'} not shown`);
  }
  return kept.join('\n');
}

/**
 * The upcoming-7-days section: today + 6 days in the guild timezone,
 * one block per day. A rest day renders as `— Rest day`; a day with no
 * broadcasts renders as `— No streams scheduled`. Cancelled/completed
 * instances are never rendered (defensive — listUpcoming already
 * excludes them).
 *
 * Bounded (P1-R08): the section is a single text display (4000 chars).
 * When the week does not fit, each day is truncated WITHIN ITS FAIR
 * SHARE of the remaining budget — unused budget flows to later days —
 * and every day keeps its heading, so all seven days are always
 * present and overflow is explicit per day. The old behaviour
 * (truncate the whole concatenated week) silently lost later days.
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
  const dayBlocks: string[] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const date = new Date(todayUtc + offset * DAY_MS);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const label = dayLabelFormat.format(new Date(Date.UTC(year, month - 1, day)));
    const dayInstances = byDay.get(localDateKey(year, month, day)) ?? [];
    const live = dayInstances.filter((instance) => instance.status !== 'rest');
    if (live.length > 0) {
      dayBlocks.push(`**${label}**\n${live.map((i) => instanceLine(i, timezone)).join('\n')}`);
    } else if (dayInstances.length > 0) {
      dayBlocks.push(`**${label}**\n— Rest day`);
    } else {
      dayBlocks.push(`**${label}**\n— No streams scheduled`);
    }
  }
  const heading = '**Upcoming**';
  const full = [heading, ...dayBlocks].join('\n');
  if (utf16Length(full) <= TEXT_DISPLAY_MAX_LENGTH) return full;
  let remaining = TEXT_DISPLAY_MAX_LENGTH - utf16Length(heading) - 1;
  const kept: string[] = [heading];
  for (let i = 0; i < dayBlocks.length; i += 1) {
    const block = dayBlocks[i];
    if (block === undefined) continue;
    const daysLeft = dayBlocks.length - i;
    const budget = Math.floor(remaining / daysLeft);
    const truncated = truncateDayBlock(block, budget);
    kept.push(truncated);
    remaining -= utf16Length(truncated) + (i < dayBlocks.length - 1 ? 1 : 0);
  }
  return kept.join('\n');
}

/**
 * Local-calendar query window for the upcoming week (Slice 3 handoff):
 * local today 00:00 through local today+7 00:00 in the guild timezone.
 * A naive UTC `now → now+7d` window is wrong across DST — the spring-
 * forward week is 6d23h in UTC and the fall-back week 7d1h — so the
 * window is computed on the local calendar, not the UTC clock.
 * Slice 4 adds an optional `days` (default 7) for `/schedule list`;
 * the default window is unchanged.
 */
export function upcomingWindowUtcMs(
  timezone: string,
  nowUtcMs: number,
  days = 7,
): { fromUtcMs: number; toUtcMs: number } {
  validateTimeZone(timezone);
  const today = partsInZone(nowUtcMs, timezone);
  const fromUtcMs = resolveLocalTime(today.year, today.month, today.day, 0, 0, timezone).utcMs;
  const endDate = new Date(Date.UTC(today.year, today.month - 1, today.day) + days * DAY_MS);
  const toUtcMs = resolveLocalTime(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth() + 1,
    endDate.getUTCDate(),
    0,
    0,
    timezone,
  ).utcMs;
  return { fromUtcMs, toUtcMs };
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
  // Bounded configurable text (P1-R08): trim, then truncate explicitly.
  const name =
    input.brandingName === null || input.brandingName.trim() === ''
      ? DEFAULT_BRANDING_NAME
      : truncateText(input.brandingName.trim(), MAX_BRANDING_NAME_LENGTH);
  const focusText =
    input.weeklyFocusText === null || input.weeklyFocusText.trim() === ''
      ? null
      : truncateText(input.weeklyFocusText.trim(), MAX_WEEKLY_FOCUS_LENGTH);
  const footerText =
    input.brandingFooterText === null || input.brandingFooterText.trim() === ''
      ? null
      : truncateText(input.brandingFooterText.trim(), MAX_BRANDING_FOOTER_LENGTH);
  const live =
    input.live === null
      ? null
      : {
          title: truncateText(
            escapeMarkdown(normalizeLineText(input.live.title)),
            MAX_LIVE_TITLE_LENGTH,
          ),
          category:
            input.live.category === null
              ? null
              : truncateText(
                  escapeMarkdown(normalizeLineText(input.live.category)),
                  MAX_LIVE_CATEGORY_LENGTH,
                ),
          startedAtUtcMs: input.live.startedAtUtcMs,
          recovered: input.live.recovered === true,
        };
  // Optional links are lenient at render time (P1-R09): an invalid
  // stored URL drops its button and yields a diagnostic — it never
  // blocks the dashboard. Strict validation stays at write time
  // (Slice 4) via parseLinkUrl.
  const diagnostics: LinkDiagnostic[] = [];
  const twitch = parseOptionalLinkUrl(input.twitchUrl, ['twitch.tv', 'www.twitch.tv'], 'twitchUrl');
  if (twitch.diagnostic !== null) diagnostics.push(twitch.diagnostic);
  const vod = parseOptionalLinkUrl(input.vodUrl, null, 'vodUrl');
  if (vod.diagnostic !== null) diagnostics.push(vod.diagnostic);

  type Child = TextDisplayBuilder | ActionRowBuilder<ButtonBuilder>;
  const stable: Child[] = [];
  stable.push(brandingHeader(name));
  if (focusText !== null) {
    stable.push(weeklyFocus(focusText));
  }
  if (live !== null) {
    stable.push(liveNowBlock(live.title, live.category, live.startedAtUtcMs, live.recovered));
  }
  stable.push(textDisplay(formatUpcomingWeek(input.instances, input.timezone, input.nowUtcMs)));
  if (input.showSupportSlot) stable.push(supportSlot());
  const buttons = linkButtonsRow(twitch.url, vod.url);
  if (buttons !== null) stable.push(buttons);
  // The branding footer text is stable content (its own display), so a
  // change to it changes the hash; only the timestamp is volatile.
  if (footerText !== null) {
    stable.push(brandingFooterText(footerText));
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
    diagnostics,
  };
}

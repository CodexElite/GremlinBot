import { DASHBOARD_MARKER } from '../../discord/components/index.js';

/**
 * Dashboard identity rule (Phase 1, Slice 3; plan P1-31). Pure: a
 * message is this guild's dashboard iff it is
 *   (a) authored by the bot,
 *   (b) in the searched channel,
 *   (c) carries a Components V2 container, and
 *   (d) the container's LAST child is a text display with the exact
 *       constant content `Dashboard` — the fixed, non-configurable
 *       marker emitted by the payload builder.
 *
 * The mutable branding title is NOT part of the identity (the earlier
 * title-based test is withdrawn — the title is moderator-settable).
 * In Phase 1 the bot posts no other Components V2 messages, so this
 * rule is sufficient on the recovery path.
 */

/** The shape the identity rule needs from a Discord message: raw API
 * JSON (what the REST gateway returns), or a discord.js message
 * converted with `message.toJSON()`. Only these fields are read. */
export interface DashboardMessageLike {
  id: string;
  channel_id: string;
  author: { id: string };
  timestamp?: string;
  components?: unknown[] | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The container's last child is the fixed marker (type 10, exact
 * constant content). Content alone is not enough — a moderator-set
 * footer text can also read `Dashboard` — so position matters. */
function hasMarkerAsLastChild(container: Record<string, unknown>): boolean {
  const children = container['components'];
  if (!Array.isArray(children) || children.length === 0) return false;
  const last = children[children.length - 1];
  if (!isRecord(last)) return false;
  return last['type'] === 10 && last['content'] === DASHBOARD_MARKER;
}

/**
 * Apply the dashboard identity rule (see the module header): true
 * iff the message is authored by the bot, is in `channelId` when one
 * is given, and carries a Components V2 container whose LAST child
 * is the fixed marker. The branding title is deliberately not
 * consulted — it is moderator-settable and cannot identify a message.
 * @param channelId - When omitted, the channel is not checked (the
 * caller searched a single channel already).
 */
export function isDashboardMessage(
  message: DashboardMessageLike,
  botUserId: string,
  channelId?: string,
): boolean {
  if (message.author.id !== botUserId) return false;
  if (channelId !== undefined && message.channel_id !== channelId) return false;
  const components = message.components;
  if (!Array.isArray(components)) return false;
  // A Components V2 container (type 17); the dashboard has exactly
  // one, and the marker is its last child.
  for (const component of components) {
    if (!isRecord(component)) continue;
    if (component['type'] !== 17) continue;
    return hasMarkerAsLastChild(component);
  }
  return false;
}

/** Newest candidate first (by message timestamp). The recovery path
 * adopts the newest when more than one candidate is found (P1-21/32)
 * and parks needs_review — it never auto-deletes on a guess. */
export function sortCandidatesNewestFirst<T extends { timestamp?: string }>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => {
    const aMs = a.timestamp === undefined ? 0 : Date.parse(a.timestamp);
    const bMs = b.timestamp === undefined ? 0 : Date.parse(b.timestamp);
    return bMs - aMs;
  });
}

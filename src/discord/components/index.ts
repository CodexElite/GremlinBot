import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  TextDisplayBuilder,
} from 'discord.js';

/**
 * Components V2 builders for the persistent dashboard (Phase 1, Slice 2;
 * Spec §3, plan P1-07). Pure: no Discord API call, no client. The payload
 * builder in `src/modules/dashboard/payload.ts` composes these; Slice 3
 * sends the result.
 */

/** The dashboard recovery marker (P1-31): a footer text display whose
 * exact constant content is `Dashboard`. It is emitted by the builder,
 * never derived from settings, and is always the LAST component of the
 * container — so the recovery identity never depends on mutable
 * branding (the title is moderator-settable and cannot identify the
 * message). */
export const DASHBOARD_MARKER = 'Dashboard' as const;

/**
 * Explicit allowed-mentions policy (P1-30): every outbound message
 * carries this — default parses NO mentions, `@everyone`/`@here` are
 * never allowed. Slice 4 reuses the same constant for command replies,
 * error replies, and follow-ups.
 */
export const DASHBOARD_ALLOWED_MENTIONS = { parse: [] } as const;

/** Message flags for a Components V2 dashboard message. */
export const DASHBOARD_MESSAGE_FLAGS = MessageFlags.IsComponentsV2;

/** Default branding, shipped in Slice 2 and restyled through /config
 * (Spec §12 #5). Name and accent are used only when the matching
 * setting is unset. */
export const DEFAULT_BRANDING_NAME = 'Saber Lounge';
export const DEFAULT_ACCENT_COLOR = 0x7c5cff;

/** Discord limit: a text display holds at most 4000 characters. */
export const TEXT_DISPLAY_MAX_LENGTH = 4000;

/** Plain text display with the given content. */
export function textDisplay(content: string): TextDisplayBuilder {
  return new TextDisplayBuilder().setContent(content);
}

/** Branding header: the dashboard title as a markdown heading. */
export function brandingHeader(name: string): TextDisplayBuilder {
  return textDisplay(`# ${name}`);
}

/** Weekly focus (optional): shown only when focus text is set. */
export function weeklyFocus(focusText: string): TextDisplayBuilder {
  return textDisplay(`**Weekly focus:** ${focusText}`);
}

/**
 * Live-now block (Phase 2 state). Rendered only while live; in Phase 1
 * the payload builder always passes null, so the block is absent. The
 * builder exists now so the live state has a defined shape when Phase 2
 * supplies it.
 */
export function liveNowBlock(
  title: string,
  category: string | null,
  startedAtUtcMs: number,
  recovered = false,
): TextDisplayBuilder {
  const started = `<t:${Math.floor(startedAtUtcMs / 1000)}:R>`;
  const categoryLine = category === null ? '' : ` · ${category}`;
  const timing = recovered ? 'Start reported by Twitch' : 'Started';
  return textDisplay(`**LIVE NOW — ${title}**${categoryLine}\n${timing} ${started}`);
}

/** Reserved support / countdown slot. Rendered only when the setting
 * enables it; the data source is a future decision, so Phase 1 shows
 * the reserved slot as a placeholder rather than inventing data. */
export function supportSlot(): TextDisplayBuilder {
  return textDisplay('**Support**\nMonthly support and milestones will appear here.');
}

/**
 * Link buttons row (Twitch / VOD). Rendered only when at least one URL
 * is present; a row with no buttons is invalid, so no URLs means no row.
 */
export function linkButtonsRow(
  twitchUrl: string | null,
  vodUrl: string | null,
): ActionRowBuilder<ButtonBuilder> | null {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (twitchUrl !== null) {
    row.addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Watch on Twitch').setURL(twitchUrl),
    );
  }
  if (vodUrl !== null) {
    row.addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel('Watch the latest VOD')
        .setURL(vodUrl),
    );
  }
  return row.components.length === 0 ? null : row;
}

/**
 * Branding footer text (STABLE — part of the hashed payload). Rendered
 * as its own display above the last-updated footer, so changing it
 * changes the hash and the dashboard edits. Only the timestamp below
 * it is volatile.
 */
export function brandingFooterText(footerText: string): TextDisplayBuilder {
  return textDisplay(footerText);
}

/**
 * Last-updated footer (VOLATILE — excluded from the payload hash, so a
 * render whose only change is the time triggers no Discord edit, P1-04).
 */
export function lastUpdatedFooter(nowUtcMs: number): TextDisplayBuilder {
  return textDisplay(`Last updated <t:${Math.floor(nowUtcMs / 1000)}:R>`);
}

/** The fixed dashboard marker as a text display (P1-31). */
export function dashboardMarker(): TextDisplayBuilder {
  return textDisplay(DASHBOARD_MARKER);
}

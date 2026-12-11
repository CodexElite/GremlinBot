import { escapeMarkdown, MessageFlags } from 'discord.js';
import { DEFAULT_BRANDING_NAME } from '../../discord/components/index.js';
import { parseAccentColor, truncateText } from '../dashboard/payload.js';
import type { AnnouncementBody } from './announcement-dispatcher.js';

/**
 * Manual announcements use Components V2. A disabled footer button carries
 * the exact durable publication marker in its custom_id, not visible text.
 * No interaction handler is needed. Keep legacy embed recovery compatible.
 */
export function renderManualAnnouncement(input: {
  content: string;
  marker: string;
  brandingName: string;
  brandingColor: string | null;
  brandingFooter: string;
}): AnnouncementBody {
  const safeText = (value: string) => escapeMarkdown(value.replace(/@(everyone|here)\b/gi, '＠$1'));
  const name = safeText(truncateText(input.brandingName.trim() || DEFAULT_BRANDING_NAME, 100));
  const footer = safeText(
    truncateText(input.brandingFooter.trim() || 'Community Communications', 500),
  );
  return {
    flags: MessageFlags.IsComponentsV2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 17,
        accent_color: parseAccentColor(input.brandingColor),
        components: [
          { type: 10, content: `# ${name}\n-# COMMUNITY ANNOUNCEMENT` },
          { type: 14, divider: true, spacing: 1 },
          { type: 10, content: input.content },
          { type: 14, divider: true, spacing: 1 },
          { type: 10, content: `-# ${footer}` },
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 2,
                label: 'Official announcement',
                custom_id: input.marker,
                disabled: true,
              },
            ],
          },
        ],
      },
    ],
  };
}

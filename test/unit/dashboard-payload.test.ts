import { describe, expect, it } from 'vitest';
import { MessageFlags } from 'discord.js';
import {
  DASHBOARD_ALLOWED_MENTIONS,
  DASHBOARD_MARKER,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_BRANDING_NAME,
} from '../../src/discord/components/index.js';
import {
  buildDashboardPayload,
  formatUpcomingWeek,
  parseAccentColor,
  parseLinkUrl,
  type DashboardRenderInput,
} from '../../src/modules/dashboard/payload.js';
import type { ScheduleInstanceRow } from '../../src/db/repositories/schedule-instances-repository.js';
import { ValidationError } from '../../src/core/errors.js';

/**
 * Slice 2 contract tests (P1-04, P1-07, P1-30, P1-31). Pure — no Discord
 * API call anywhere in this file: the builder takes DB-shaped input and
 * returns message JSON.
 */

const NY = 'America/New_York';
const MON_DEC_7_NOON_EST = Date.UTC(2026, 11, 7, 17, 0); // Mon Dec 7, 12:00 EST

function instance(
  overrides: Partial<ScheduleInstanceRow> & { scheduled_start_utc: number },
): ScheduleInstanceRow {
  return {
    id: 1,
    slot_id: 1,
    origin: 'recurring',
    scheduled_start_utc: overrides.scheduled_start_utc,
    original_start_utc: null,
    moved_from_instance_id: null,
    status: 'scheduled',
    title: 'Monday Stream',
    category: null,
    note: null,
    created_by: null,
    created_at: MON_DEC_7_NOON_EST,
    updated_at: MON_DEC_7_NOON_EST,
    ...overrides,
  };
}

function baseInput(overrides: Partial<DashboardRenderInput> = {}): DashboardRenderInput {
  return {
    brandingName: null,
    brandingColor: null,
    brandingFooterText: null,
    weeklyFocusText: null,
    timezone: NY,
    nowUtcMs: MON_DEC_7_NOON_EST,
    instances: [
      instance({ id: 1, scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0), title: 'Monday Stream' }),
      instance({
        id: 2,
        scheduled_start_utc: Date.UTC(2026, 11, 10, 0, 0),
        title: 'Wednesday Stream',
        category: 'Variety',
      }),
      instance({
        id: 3,
        scheduled_start_utc: Date.UTC(2026, 11, 12, 0, 0),
        title: 'Friday Stream',
        status: 'tentative',
      }),
    ],
    showSupportSlot: false,
    twitchUrl: null,
    vodUrl: null,
    live: null,
    ...overrides,
  };
}

/** The container's children as plain JSON, in order. */
function containerChildren(built: ReturnType<typeof buildDashboardPayload>) {
  const container = built.message.components[0];
  expect(container).toBeDefined();
  expect(container?.type).toBe(17);
  const components = (container as { components: { type: number; content?: string }[] }).components;
  return components;
}

function textContents(built: ReturnType<typeof buildDashboardPayload>): (string | undefined)[] {
  return containerChildren(built).map((child) => (child.type === 10 ? child.content : undefined));
}

describe('dashboard payload (Slice 2)', () => {
  describe('Components V2 contract (P1-07)', () => {
    it('is a single Components V2 container — no legacy embed', () => {
      const built = buildDashboardPayload(baseInput());
      expect(built.message.flags).toBe(MessageFlags.IsComponentsV2);
      expect(built.message.components).toHaveLength(1);
      const container = built.message.components[0] as { type: number; accent_color: number };
      expect(container.type).toBe(17);
      expect(container.accent_color).toBe(DEFAULT_ACCENT_COLOR);
      expect('embeds' in built.message).toBe(false);
    });

    it('renders sections top to bottom in the plan order', () => {
      const built = buildDashboardPayload(
        baseInput({
          brandingName: 'Saber Lounge',
          weeklyFocusText: 'Community night',
          showSupportSlot: true,
          twitchUrl: 'https://twitch.tv/CodexSaber',
        }),
      );
      const contents = textContents(built);
      // Header, focus, upcoming, support, (buttons row), footer, marker.
      expect(contents[0]).toBe('# Saber Lounge');
      expect(contents[1]).toBe('**Weekly focus:** Community night');
      expect(contents[2]).toMatch(/^\*\*Upcoming\*\*/);
      expect(contents[3]).toMatch(/^\*\*Support\*\*/);
      expect(contents[contents.length - 2]).toMatch(/^Last updated <t:\d+:R>$/);
      expect(contents[contents.length - 1]).toBe(DASHBOARD_MARKER);
      // The buttons row sits between the support slot and the footer.
      const children = containerChildren(built);
      const rowIndex = children.findIndex((child) => child.type === 1);
      expect(rowIndex).toBeGreaterThan(0);
      expect(rowIndex).toBe(children.length - 3);
    });

    it('omits optional sections when unset', () => {
      const built = buildDashboardPayload(baseInput());
      const contents = textContents(built);
      expect(contents).toHaveLength(4); // header, upcoming, footer, marker
      expect(contents[0]).toBe(`# ${DEFAULT_BRANDING_NAME}`);
      expect(contents[1]).toMatch(/^\*\*Upcoming\*\*/);
      expect(containerChildren(built).some((child) => child.type === 1)).toBe(false);
    });

    it('uses the configured accent colour', () => {
      const built = buildDashboardPayload(baseInput({ brandingColor: '#ff00aa' }));
      const container = built.message.components[0] as { accent_color: number };
      expect(container.accent_color).toBe(0xff00aa);
    });
  });

  describe('upcoming week', () => {
    it('renders all 7 days with instances grouped by local day', () => {
      const built = buildDashboardPayload(baseInput());
      const upcoming = textContents(built)[1] ?? '';
      expect(upcoming).toContain('**Mon, Dec 7**\n19:00 — Monday Stream');
      expect(upcoming).toContain('**Wed, Dec 9**\n19:00 — Wednesday Stream · Variety');
      expect(upcoming).toContain('**Fri, Dec 11**\n19:00 — Friday Stream (tentative)');
      expect(upcoming).toContain('**Tue, Dec 8**\n— No streams scheduled');
    });

    it('renders a rest day and excludes cancelled instances', () => {
      const built = buildDashboardPayload(
        baseInput({
          instances: [
            instance({
              id: 1,
              scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0),
              title: 'Monday Stream',
              status: 'rest',
            }),
            instance({
              id: 2,
              scheduled_start_utc: Date.UTC(2026, 11, 10, 0, 0),
              title: 'Cancelled Stream',
              status: 'cancelled',
            }),
          ],
        }),
      );
      const upcoming = textContents(built)[1] ?? '';
      expect(upcoming).toContain('**Mon, Dec 7**\n— Rest day');
      expect(upcoming).not.toContain('Cancelled Stream');
    });

    it('groups by the guild timezone, not UTC', () => {
      // 19:00 EST Monday = 00:00 UTC Tuesday; in Chicago it is 18:00 Monday.
      const built = buildDashboardPayload(
        baseInput({
          timezone: 'America/Chicago',
          instances: [
            instance({
              id: 1,
              scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0),
              title: 'Monday Stream',
            }),
          ],
        }),
      );
      const upcoming = textContents(built)[1] ?? '';
      expect(upcoming).toContain('**Mon, Dec 7**\n18:00 — Monday Stream');
      expect(upcoming).not.toContain('**Tue, Dec 8**\n00:00');
    });

    it('never emits a text display over the 4000-character Discord limit', () => {
      const many = Array.from({ length: 60 }, (_, i) =>
        instance({
          id: i + 1,
          scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0) + i * 60000,
          title: 'T'.repeat(100),
          category: 'C'.repeat(100),
        }),
      );
      const text = formatUpcomingWeek(many, NY, MON_DEC_7_NOON_EST);
      expect(text.length).toBeLessThanOrEqual(4000);
    });
  });

  describe('live-now block', () => {
    it('is absent in Phase 1 (live state is null)', () => {
      const built = buildDashboardPayload(baseInput({ live: null }));
      expect(textContents(built).join('\n')).not.toContain('LIVE NOW');
    });

    it('renders when live state is supplied (Phase 2 shape)', () => {
      const built = buildDashboardPayload(
        baseInput({
          live: {
            title: 'Community Night',
            category: 'Just Chatting',
            startedAtUtcMs: MON_DEC_7_NOON_EST - 3600000,
          },
        }),
      );
      const contents = textContents(built);
      expect(contents[1]).toMatch(
        /^\*\*LIVE NOW — Community Night\*\* · Just Chatting\nStarted <t:\d+:R>$/,
      );
    });
  });

  describe('fixed marker (P1-31)', () => {
    it('is always the last component with the exact constant content', () => {
      const built = buildDashboardPayload(
        baseInput({ brandingFooterText: 'Something else entirely', brandingName: 'Renamed' }),
      );
      const children = containerChildren(built);
      const last = children[children.length - 1];
      expect(last?.type).toBe(10);
      expect(last?.content).toBe('Dashboard');
      expect(last?.content).toBe(DASHBOARD_MARKER);
    });

    it('is never derived from settings — a footer text of "Dashboard" is a separate display, the marker stays last', () => {
      const built = buildDashboardPayload(baseInput({ brandingFooterText: 'Dashboard' }));
      const contents = textContents(built);
      // Two displays read 'Dashboard': the moderator-set footer text and
      // the fixed marker. The marker is the LAST component; the footer
      // text sits before the last-updated footer. Recovery (Slice 3)
      // identifies the marker by position + exact content.
      expect(contents.filter((content) => content === 'Dashboard')).toHaveLength(2);
      expect(contents[contents.length - 1]).toBe('Dashboard');
      expect(contents[contents.length - 3]).toBe('Dashboard');
      expect(contents[contents.length - 2]).toMatch(/^Last updated <t:\d+:R>$/);
    });
  });

  describe('hash / volatile footer (P1-04)', () => {
    it('a render whose only change is the last-updated time keeps the same hash', () => {
      const first = buildDashboardPayload(baseInput());
      const second = buildDashboardPayload(baseInput({ nowUtcMs: MON_DEC_7_NOON_EST + 60000 }));
      expect(second.hash).toBe(first.hash);
      // …but the rendered footer really did move.
      const footer = (built: ReturnType<typeof buildDashboardPayload>) =>
        textContents(built)[textContents(built).length - 2];
      expect(footer(second)).not.toBe(footer(first));
      expect(second.lastUpdatedMs).toBe(MON_DEC_7_NOON_EST + 60000);
    });

    it('a content change changes the hash', () => {
      const first = buildDashboardPayload(baseInput());
      expect(buildDashboardPayload(baseInput({ weeklyFocusText: 'New focus' })).hash).not.toBe(
        first.hash,
      );
      expect(
        buildDashboardPayload(
          baseInput({
            instances: [
              instance({
                id: 1,
                scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0),
                title: 'Renamed Stream',
              }),
            ],
          }),
        ).hash,
      ).not.toBe(first.hash);
      expect(buildDashboardPayload(baseInput({ brandingColor: '#123456' })).hash).not.toBe(
        first.hash,
      );
    });

    it('a branding-footer-text change changes the hash (only the timestamp is volatile)', () => {
      const first = buildDashboardPayload(baseInput({ brandingFooterText: 'Footer A' }));
      const second = buildDashboardPayload(baseInput({ brandingFooterText: 'Footer B' }));
      expect(second.hash).not.toBe(first.hash);
      expect(textContents(second).join('\n')).toContain('Footer B');
      expect(textContents(second)[textContents(second).length - 3]).toBe('Footer B');
    });
  });

  describe('allowed mentions (P1-30)', () => {
    it('every built message carries the explicit no-mentions policy', () => {
      const built = buildDashboardPayload(baseInput({ twitchUrl: 'https://twitch.tv/CodexSaber' }));
      expect(built.message.allowed_mentions).toEqual(DASHBOARD_ALLOWED_MENTIONS);
      expect(built.message.allowed_mentions).toEqual({ parse: [] });
    });
  });

  describe('links', () => {
    it('renders Twitch and VOD link buttons with their URLs', () => {
      const built = buildDashboardPayload(
        baseInput({
          twitchUrl: 'https://twitch.tv/CodexSaber',
          vodUrl: 'https://www.twitch.tv/videos/1234567890',
        }),
      );
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { type: number; style: number; label: string; url: string }[];
      };
      expect(row.components).toHaveLength(2);
      expect(row.components[0]).toMatchObject({
        type: 2,
        style: 5,
        label: 'Watch on Twitch',
        url: 'https://twitch.tv/CodexSaber',
      });
      expect(row.components[1]).toMatchObject({
        type: 2,
        style: 5,
        label: 'Watch the latest VOD',
        url: 'https://www.twitch.tv/videos/1234567890',
      });
    });

    it('rejects non-https and non-Twitch URLs instead of rendering them', () => {
      expect(() =>
        buildDashboardPayload(baseInput({ twitchUrl: 'http://twitch.tv/CodexSaber' })),
      ).toThrow(ValidationError);
      expect(() =>
        buildDashboardPayload(baseInput({ twitchUrl: 'https://evil.example/x' })),
      ).toThrow(ValidationError);
      expect(() => buildDashboardPayload(baseInput({ vodUrl: 'javascript:alert(1)' }))).toThrow(
        ValidationError,
      );
    });
  });

  describe('defaults and validation', () => {
    it('defaults the branding name and accent colour when unset', () => {
      const built = buildDashboardPayload(baseInput());
      expect(textContents(built)[0]).toBe(`# ${DEFAULT_BRANDING_NAME}`);
      const container = built.message.components[0] as { accent_color: number };
      expect(container.accent_color).toBe(DEFAULT_ACCENT_COLOR);
    });

    it('falls back to the default accent colour on a malformed colour', () => {
      expect(parseAccentColor('#zzzzzz')).toBe(DEFAULT_ACCENT_COLOR);
      expect(parseAccentColor('not-a-colour')).toBe(DEFAULT_ACCENT_COLOR);
      expect(parseAccentColor('#12')).toBe(DEFAULT_ACCENT_COLOR);
      expect(parseAccentColor('#a1b2c3')).toBe(0xa1b2c3);
      expect(parseAccentColor('a1b2c3')).toBe(0xa1b2c3);
    });

    it('fails closed on an invalid timezone', () => {
      expect(() => buildDashboardPayload(baseInput({ timezone: 'Not/AZone' }))).toThrow(
        ValidationError,
      );
      expect(() => parseLinkUrl('https://twitch.tv/CodexSaber', ['twitch.tv'])).not.toThrow();
    });
  });
});

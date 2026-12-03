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
  codePointLength,
  createDashboardNonce,
  formatUpcomingWeek,
  hashFetchedDashboard,
  parseAccentColor,
  parseLinkUrl,
  truncateText,
  upcomingWindowUtcMs,
  utf16Length,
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
      expect(built.diagnostics).toEqual([]);
    });

    it('the strict validator still rejects bad URLs at write time (Slice 4)', () => {
      expect(() =>
        parseLinkUrl('http://twitch.tv/CodexSaber', ['twitch.tv', 'www.twitch.tv']),
      ).toThrow(ValidationError);
      expect(() => parseLinkUrl('https://evil.example/x', ['twitch.tv', 'www.twitch.tv'])).toThrow(
        ValidationError,
      );
      expect(() => parseLinkUrl('javascript:alert(1)', null)).toThrow(ValidationError);
    });

    it('the strict validator enforces the 512-character Discord button limit on the normalized URL (R09 follow-up)', () => {
      const prefix = 'https://twitch.tv/';
      const atLimit = `${prefix}${'a'.repeat(512 - prefix.length)}`;
      const overLimit = `${prefix}${'a'.repeat(513 - prefix.length)}`;
      expect(new URL(atLimit).toString()).toHaveLength(512);
      expect(new URL(overLimit).toString()).toHaveLength(513);
      expect(parseLinkUrl(atLimit, ['twitch.tv', 'www.twitch.tv'])).toBe(atLimit);
      expect(() => parseLinkUrl(overLimit, ['twitch.tv', 'www.twitch.tv'])).toThrow(
        ValidationError,
      );
    });

    it('the strict validator rejects embedded URL credentials (R09 follow-up)', () => {
      expect(() =>
        parseLinkUrl('https://user:secret@twitch.tv/CodexSaber', ['twitch.tv', 'www.twitch.tv']),
      ).toThrow(ValidationError);
      expect(() =>
        parseLinkUrl('https://user@twitch.tv/CodexSaber', ['twitch.tv', 'www.twitch.tv']),
      ).toThrow(ValidationError);
      // A plain URL on the same host stays valid.
      expect(parseLinkUrl('https://twitch.tv/CodexSaber', ['twitch.tv', 'www.twitch.tv'])).toBe(
        'https://twitch.tv/CodexSaber',
      );
    });

    it('an over-long optional Twitch URL is omitted with a diagnostic while the valid VOD button renders (R09 follow-up)', () => {
      const prefix = 'https://twitch.tv/';
      const overLimit = `${prefix}${'a'.repeat(513 - prefix.length)}`;
      const built = buildDashboardPayload(
        baseInput({
          twitchUrl: overLimit,
          vodUrl: 'https://www.twitch.tv/videos/1234567890',
        }),
      );
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { label: string; url: string }[];
      };
      expect(row.components).toHaveLength(1);
      expect(row.components[0]?.label).toBe('Watch the latest VOD');
      expect(built.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'url-too-long' }]);
      expect(JSON.stringify(built)).not.toContain('a'.repeat(50));
    });

    it('a 512-character optional URL still renders its button (R09 follow-up)', () => {
      const prefix = 'https://twitch.tv/';
      const atLimit = `${prefix}${'a'.repeat(512 - prefix.length)}`;
      const built = buildDashboardPayload(baseInput({ twitchUrl: atLimit }));
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { label: string; url: string }[];
      };
      expect(row.components).toHaveLength(1);
      expect(row.components[0]?.url).toBe(atLimit);
      expect(row.components[0]?.url).toHaveLength(512);
      expect(built.diagnostics).toEqual([]);
    });

    it('an optional URL with embedded credentials is omitted with a diagnostic and no trace of the secret (R09 follow-up)', () => {
      const built = buildDashboardPayload(
        baseInput({
          twitchUrl: 'https://user:secret@twitch.tv/CodexSaber',
          vodUrl: 'https://www.twitch.tv/videos/1234567890',
        }),
      );
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { label: string }[];
      };
      expect(row.components).toHaveLength(1);
      expect(row.components[0]?.label).toBe('Watch the latest VOD');
      expect(built.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'embedded-credentials' }]);
      expect(JSON.stringify(built)).not.toContain('secret');
      expect(JSON.stringify(built)).not.toContain('user:secret');
    });

    it('an invalid optional Twitch URL drops its button and yields a diagnostic, without blocking the dashboard (P1-R09)', () => {
      const built = buildDashboardPayload(
        baseInput({
          twitchUrl: 'http://evil.example/x?token=SECRET123',
          vodUrl: 'https://www.twitch.tv/videos/1234567890',
        }),
      );
      // The dashboard still renders with the valid schedule and VOD button.
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { label: string; url: string }[];
      };
      expect(row.components).toHaveLength(1);
      expect(row.components[0]?.label).toBe('Watch the latest VOD');
      expect(textContents(built).join('\n')).toContain('Monday Stream');
      // The diagnostic names the field and reason only — never the raw URL.
      expect(built.diagnostics).toEqual([{ field: 'twitchUrl', reason: 'non-https' }]);
      expect(JSON.stringify(built)).not.toContain('SECRET123');
      expect(JSON.stringify(built)).not.toContain('evil.example');
    });

    it('an unparseable optional VOD URL drops its button and yields a diagnostic (P1-R09)', () => {
      const built = buildDashboardPayload(
        baseInput({
          twitchUrl: 'https://twitch.tv/CodexSaber',
          vodUrl: 'not-a-url?token=SECRET456',
        }),
      );
      const row = containerChildren(built).find((child) => child.type === 1) as {
        components: { label: string }[];
      };
      expect(row.components).toHaveLength(1);
      expect(row.components[0]?.label).toBe('Watch on Twitch');
      expect(built.diagnostics).toEqual([{ field: 'vodUrl', reason: 'invalid-url' }]);
      expect(JSON.stringify(built)).not.toContain('SECRET456');
    });

    it('two invalid optional links mean no buttons row and two diagnostics (P1-R09)', () => {
      const built = buildDashboardPayload(
        baseInput({ twitchUrl: 'https://evil.example/x', vodUrl: 'http://example.com/vod' }),
      );
      expect(containerChildren(built).some((child) => child.type === 1)).toBe(false);
      expect(built.diagnostics).toEqual([
        { field: 'twitchUrl', reason: 'wrong-host' },
        { field: 'vodUrl', reason: 'non-https' },
      ]);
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

  describe('bounded rendering (P1-R08)', () => {
    /** Realistic worst case: 10 broadcasts per day for 7 days, each with
     * a max-length title (100) and category (100) — ~15,000 chars of
     * week content for one 4000-char display. */
    function worstCaseWeek(title: string, category: string): ScheduleInstanceRow[] {
      const rows: ScheduleInstanceRow[] = [];
      let id = 1;
      for (let day = 0; day < 7; day += 1) {
        const base = Date.UTC(2026, 11, 8 + day, 0, 0); // 19:00 EST each day
        for (let i = 0; i < 10; i += 1) {
          rows.push(
            instance({
              id: id++,
              scheduled_start_utc: base + i * 1800000, // 30 min apart, same local day
              title,
              category,
            }),
          );
        }
      }
      return rows;
    }

    const DAY_LABELS = [
      'Mon, Dec 7',
      'Tue, Dec 8',
      'Wed, Dec 9',
      'Thu, Dec 10',
      'Fri, Dec 11',
      'Sat, Dec 12',
      'Sun, Dec 13',
    ];

    it('preserves all seven days and indicates overflow explicitly, within 4000 chars', () => {
      const text = formatUpcomingWeek(
        worstCaseWeek('T'.repeat(100), 'C'.repeat(100)),
        NY,
        MON_DEC_7_NOON_EST,
      );
      // The conservative bound: UTF-16 units, not code points.
      expect(text.length).toBeLessThanOrEqual(4000);
      for (const label of DAY_LABELS) {
        expect(text).toContain(`**${label}**`);
      }
      const indicators = text.match(/… \d+ more broadcasts? not shown/g) ?? [];
      expect(indicators).toHaveLength(7);
      // Every day still shows at least one broadcast — nothing is lost silently.
      expect(text.match(/19:00 — T{100}/g)?.length).toBe(7);
    });

    it('handles Unicode worst cases without splitting surrogate pairs', () => {
      const text = formatUpcomingWeek(
        worstCaseWeek('🎉'.repeat(100), '🎊'.repeat(100)),
        NY,
        MON_DEC_7_NOON_EST,
      );
      // Conservative bound: UTF-16 units — 4000 code points of emoji
      // would be 8000 units, so code-point length alone is not enough.
      expect(text.length).toBeLessThanOrEqual(4000);
      for (const label of DAY_LABELS) {
        expect(text).toContain(`**${label}**`);
      }
      // No lone surrogates anywhere in the output.
      expect(text).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      // Emoji survive whole: the kept lines carry complete party poppers.
      expect(text).toContain('🎉'.repeat(100));
    });

    it('bounds configurable text fields with an explicit truncation mark', () => {
      const built = buildDashboardPayload(
        baseInput({
          brandingName: 'N'.repeat(150),
          weeklyFocusText: 'F'.repeat(600),
          brandingFooterText: 'B'.repeat(600),
          live: {
            title: 'L'.repeat(150),
            category: 'K'.repeat(150),
            startedAtUtcMs: MON_DEC_7_NOON_EST,
          },
        }),
      );
      const contents = textContents(built);
      const header = contents[0] ?? '';
      expect(header).toBe(`# ${'N'.repeat(99)}…`);
      expect(Array.from(header).length).toBe(102);
      expect(contents[1]).toBe(`**Weekly focus:** ${'F'.repeat(499)}…`);
      expect(contents[2]).toMatch(/^\*\*LIVE NOW — L{99}…\*\* · K{99}…\nStarted <t:\d+:R>$/);
      const footerText = contents.find((content) => content?.startsWith('B'));
      expect(footerText).toBe(`${'B'.repeat(499)}…`);
      // The whole payload stays bounded and hashable.
      expect(built.hash).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('boundary validation follow-up (Issue #8)', () => {
    it('normalizes embedded CR/LF in titles and categories to one line per broadcast (R08 follow-up)', () => {
      const built = buildDashboardPayload(
        baseInput({
          instances: [
            instance({
              id: 1,
              scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0),
              title: 'Alpha\nBeta',
              category: 'Gamma\r\nDelta',
            }),
            instance({
              id: 2,
              scheduled_start_utc: Date.UTC(2026, 11, 10, 0, 0),
              title: 'One\rTwo',
            }),
          ],
        }),
      );
      const upcoming = textContents(built)[1] ?? '';
      expect(upcoming).toContain('19:00 — Alpha Beta · Gamma Delta');
      expect(upcoming).toContain('19:00 — One Two');
      // No broadcast spans two lines: each day block is heading + one line.
      expect(upcoming).toContain(
        '**Mon, Dec 7**\n19:00 — Alpha Beta · Gamma Delta\n**Tue, Dec 8**',
      );
    });

    it('omitted counts represent broadcasts, not lines, when titles contain line breaks (R08 follow-up)', () => {
      // Ten broadcasts on one day, each title hiding a newline inside
      // 100 characters. Without normalization each broadcast would be
      // two lines and the overflow count would be wrong.
      const many = Array.from({ length: 10 }, (_, i) =>
        instance({
          id: i + 1,
          scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0) + i * 1800000,
          title: `${'T'.repeat(50)}\n${'T'.repeat(49)}`,
        }),
      );
      const text = formatUpcomingWeek(many, NY, MON_DEC_7_NOON_EST);
      const kept = (text.match(/^\d{2}:\d{2} — /gm) ?? []).length;
      const omitted = [...text.matchAll(/… (\d+) more broadcasts? not shown/g)].reduce(
        (sum, match) => sum + Number(match[1]),
        0,
      );
      expect(kept + omitted).toBe(10);
      // The newline became a space, on one line.
      expect(text).toContain(`${'T'.repeat(50)} ${'T'.repeat(49)}`);
      expect(text).not.toContain(`${'T'.repeat(50)}\n${'T'.repeat(49)}`);
    });

    it('budgets in UTF-16 units: a week that fits in code points but not in UTF-16 units is truncated (R08 follow-up)', () => {
      // 18 broadcasts × 210 code points each ≈ 3,900 code points total —
      // inside 4000 by code-point count — but ≈ 7,500 UTF-16 units.
      // Code-point budgeting would have let it through over the limit.
      const rows: ScheduleInstanceRow[] = [];
      let id = 1;
      for (let day = 0; day < 6; day += 1) {
        const base = Date.UTC(2026, 11, 8 + day, 0, 0); // 19:00 EST each day
        for (let i = 0; i < 3; i += 1) {
          rows.push(
            instance({
              id: id++,
              scheduled_start_utc: base + i * 1800000,
              title: '🎉'.repeat(100),
              category: '🎊'.repeat(100),
            }),
          );
        }
      }
      const text = formatUpcomingWeek(rows, NY, MON_DEC_7_NOON_EST);
      expect(codePointLength(text)).toBeLessThanOrEqual(4000);
      expect(text.length).toBeLessThanOrEqual(4000);
      expect(text).toContain('🎉'.repeat(100));
      for (const label of [
        'Mon, Dec 7',
        'Tue, Dec 8',
        'Wed, Dec 9',
        'Thu, Dec 10',
        'Fri, Dec 11',
        'Sat, Dec 12',
        'Sun, Dec 13',
      ]) {
        expect(text).toContain(`**${label}**`);
      }
    });

    it('truncateText budgets in UTF-16 units but never splits a surrogate pair (R08 follow-up)', () => {
      expect(truncateText('🎉'.repeat(100), 100)).toBe(`${'🎉'.repeat(49)}…`);
      const truncated = truncateText('🎉'.repeat(100), 100);
      expect(truncated.length).toBe(99);
      expect(codePointLength(truncated)).toBe(50);
      expect(truncateText('A'.repeat(150), 100)).toBe(`${'A'.repeat(99)}…`);
      // The length helpers disagree exactly where they should: an astral
      // character is one code point, two UTF-16 units.
      expect(codePointLength('🎉')).toBe(1);
      expect(utf16Length('🎉')).toBe(2);
      expect(utf16Length('abc')).toBe(3);
    });
  });

  describe('deterministic hash (P1-R08)', () => {
    it('identical input produces identical hash and identical message JSON', () => {
      const first = buildDashboardPayload(baseInput());
      const second = buildDashboardPayload(baseInput());
      expect(second.hash).toBe(first.hash);
      expect(JSON.stringify(second.message)).toBe(JSON.stringify(first.message));
      expect(second.diagnostics).toEqual(first.diagnostics);
    });

    it('an overflowing week hashes deterministically too', () => {
      const overflowing = baseInput({
        instances: Array.from({ length: 70 }, (_, i) =>
          instance({
            id: i + 1,
            scheduled_start_utc: Date.UTC(2026, 11, 8, 0, 0) + i * 1800000,
            title: 'T'.repeat(100),
            category: 'C'.repeat(100),
          }),
        ),
      });
      const first = buildDashboardPayload(overflowing);
      const second = buildDashboardPayload(overflowing);
      expect(second.hash).toBe(first.hash);
      expect(JSON.stringify(second.message)).toBe(JSON.stringify(first.message));
    });
  });

  describe('outgoing serialization (Slice 3 handoff)', () => {
    it('serializes as raw REST JSON with allowed_mentions, never the discord.js camelCase key', () => {
      const built = buildDashboardPayload(baseInput({ twitchUrl: 'https://twitch.tv/CodexSaber' }));
      const serialized = JSON.parse(JSON.stringify(built.message)) as {
        flags: number;
        components: { type: number; components: { type: number; content?: string }[] }[];
        allowed_mentions: unknown;
      };
      expect(serialized.flags).toBe(MessageFlags.IsComponentsV2);
      expect(serialized.allowed_mentions).toEqual({ parse: [] });
      expect('allowedMentions' in serialized).toBe(false);
      expect(serialized.components).toHaveLength(1);
      expect(serialized.components[0]?.type).toBe(17);
    });

    it('the fixed marker is the last child of the serialized container', () => {
      const built = buildDashboardPayload(baseInput({ brandingFooterText: 'Dashboard' }));
      const serialized = JSON.parse(JSON.stringify(built.message)) as {
        components: { components: { type: number; content?: string }[] }[];
      };
      const children = serialized.components[0]?.components ?? [];
      const last = children[children.length - 1];
      // This is the exact check Slice 3's recovery performs (P1-31):
      // last child, text display, exact constant content.
      expect(last).toEqual({ type: 10, content: 'Dashboard' });
    });
  });

  describe('fetched-message hash and create nonce (Issue #9, P1-R13)', () => {
    it('hashFetchedDashboard round-trips a built payload', () => {
      const built = buildDashboardPayload(baseInput());
      expect(hashFetchedDashboard({ components: built.message.components })).toBe(built.hash);
    });

    it('hashFetchedDashboard returns null when the marker is not last', () => {
      const built = buildDashboardPayload(baseInput());
      const children = [...(built.message.components[0] as { components: unknown[] }).components];
      // Swap the marker (last) with the text display before it.
      const last = children[children.length - 1];
      children[children.length - 1] = children[children.length - 2];
      children[children.length - 2] = last;
      expect(hashFetchedDashboard({ components: [{ type: 17, components: children }] })).toBeNull();
    });

    it('hashFetchedDashboard returns null with no container', () => {
      expect(hashFetchedDashboard({ components: [{ type: 10, content: 'Dashboard' }] })).toBeNull();
      expect(hashFetchedDashboard({})).toBeNull();
      expect(hashFetchedDashboard({ components: [] })).toBeNull();
    });

    it('a different accent colour changes the fetched hash', () => {
      const a = buildDashboardPayload(baseInput());
      const b = buildDashboardPayload(baseInput({ brandingColor: '#ff0000' }));
      expect(a.hash).not.toBe(b.hash);
      expect(hashFetchedDashboard({ components: a.message.components })).toBe(a.hash);
      expect(hashFetchedDashboard({ components: b.message.components })).toBe(b.hash);
    });

    it('createDashboardNonce is at most 25 chars, deterministic, and channel- and hash-scoped', () => {
      const nonce = createDashboardNonce('666666666666666666', 'a'.repeat(64));
      expect(nonce.length).toBeLessThanOrEqual(25);
      expect(createDashboardNonce('666666666666666666', 'a'.repeat(64))).toBe(nonce);
      expect(createDashboardNonce('777777777777777777', 'a'.repeat(64))).not.toBe(nonce);
      expect(createDashboardNonce('666666666666666666', 'b'.repeat(64))).not.toBe(nonce);
    });
  });

  describe('local-calendar query window (Slice 3 handoff)', () => {
    it('spans local today 00:00 to today+7 00:00 — 6d23h across spring-forward', () => {
      const window = upcomingWindowUtcMs(NY, Date.UTC(2026, 2, 8, 16, 0)); // Sun Mar 8, 12:00 EDT
      expect(window.fromUtcMs).toBe(Date.UTC(2026, 2, 8, 5, 0)); // Mar 8 00:00 EST
      expect(window.toUtcMs).toBe(Date.UTC(2026, 2, 15, 4, 0)); // Mar 15 00:00 EDT
      expect(window.toUtcMs - window.fromUtcMs).toBe(6 * 86400000 + 23 * 3600000);
    });

    it('spans 7d1h across fall-back', () => {
      const window = upcomingWindowUtcMs(NY, Date.UTC(2026, 10, 1, 17, 0)); // Sun Nov 1, 12:00 EST
      expect(window.fromUtcMs).toBe(Date.UTC(2026, 10, 1, 4, 0)); // Nov 1 00:00 EDT
      expect(window.toUtcMs).toBe(Date.UTC(2026, 10, 8, 5, 0)); // Nov 8 00:00 EST
      expect(window.toUtcMs - window.fromUtcMs).toBe(7 * 86400000 + 3600000);
    });

    it('spans exactly 7 days outside DST transitions', () => {
      const window = upcomingWindowUtcMs(NY, MON_DEC_7_NOON_EST);
      expect(window.fromUtcMs).toBe(Date.UTC(2026, 11, 7, 5, 0));
      expect(window.toUtcMs).toBe(Date.UTC(2026, 11, 14, 5, 0));
      expect(window.toUtcMs - window.fromUtcMs).toBe(7 * 86400000);
    });

    it('an explicit days count moves the end (Slice 4, /schedule list)', () => {
      const window = upcomingWindowUtcMs(NY, MON_DEC_7_NOON_EST, 3);
      expect(window.fromUtcMs).toBe(Date.UTC(2026, 11, 7, 5, 0));
      expect(window.toUtcMs).toBe(Date.UTC(2026, 11, 10, 5, 0));
      expect(window.toUtcMs - window.fromUtcMs).toBe(3 * 86400000);
    });
  });
});

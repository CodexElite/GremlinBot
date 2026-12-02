import { describe, expect, it } from 'vitest';
import {
  isDashboardMessage,
  sortCandidatesNewestFirst,
  type DashboardMessageLike,
} from '../../src/modules/dashboard/identity.js';
import { DASHBOARD_MARKER } from '../../src/discord/components/index.js';

/**
 * Dashboard identity rule (P1-31) unit tests. The rule is author +
 * channel + Components V2 container + fixed marker as the container's
 * LAST child. The mutable branding title is NOT part of the identity.
 */

const BOT_ID = '999999999999999999';
const CHANNEL_ID = '666666666666666666';

function message(overrides: Partial<DashboardMessageLike> = {}): DashboardMessageLike {
  return {
    id: '111111111111111111',
    channel_id: CHANNEL_ID,
    author: { id: BOT_ID },
    timestamp: '2026-12-02T20:00:00.000Z',
    components: [
      {
        type: 17,
        components: [
          { type: 10, content: '# Saber Lounge' },
          { type: 10, content: DASHBOARD_MARKER },
        ],
      },
    ],
    ...overrides,
  };
}

describe('dashboard identity (P1-31)', () => {
  it('identifies a bot-authored V2 message with the marker last', () => {
    expect(isDashboardMessage(message(), BOT_ID, CHANNEL_ID)).toBe(true);
  });

  it('rejects a message from another author', () => {
    expect(isDashboardMessage(message({ author: { id: '123' } }), BOT_ID, CHANNEL_ID)).toBe(false);
  });

  it('rejects a message in another channel', () => {
    expect(
      isDashboardMessage(message({ channel_id: '777777777777777777' }), BOT_ID, CHANNEL_ID),
    ).toBe(false);
  });

  it('rejects a message without a Components V2 container', () => {
    expect(
      isDashboardMessage(message({ components: [{ type: 10, content: 'Dashboard' }] }), BOT_ID),
    ).toBe(false);
    expect(isDashboardMessage(message({ components: undefined }), BOT_ID)).toBe(false);
    expect(isDashboardMessage(message({ components: [] }), BOT_ID)).toBe(false);
  });

  it('rejects a message whose container does not end with the marker', () => {
    const noMarker = message();
    noMarker.components = [{ type: 17, components: [{ type: 10, content: '# Saber Lounge' }] }];
    expect(isDashboardMessage(noMarker, BOT_ID)).toBe(false);
  });

  it('rejects a message where "Dashboard" appears but is NOT last (a footer text can read Dashboard)', () => {
    const footerFirst = message();
    footerFirst.components = [
      {
        type: 17,
        components: [
          { type: 10, content: 'Dashboard' },
          { type: 10, content: 'Last updated <t:123:R>' },
        ],
      },
    ];
    expect(isDashboardMessage(footerFirst, BOT_ID)).toBe(false);
  });

  it('accepts a message whose branding title changed — the title is not part of the identity', () => {
    const renamed = message();
    renamed.components = [
      {
        type: 17,
        components: [
          { type: 10, content: '# A Completely Different Name' },
          { type: 10, content: DASHBOARD_MARKER },
        ],
      },
    ];
    expect(isDashboardMessage(renamed, BOT_ID, CHANNEL_ID)).toBe(true);
  });

  it('accepts a message with the marker last even when a footer text also reads Dashboard', () => {
    const both = message();
    both.components = [
      {
        type: 17,
        components: [
          { type: 10, content: '# Saber Lounge' },
          { type: 10, content: 'Dashboard' },
          { type: 10, content: 'Last updated <t:123:R>' },
          { type: 10, content: DASHBOARD_MARKER },
        ],
      },
    ];
    expect(isDashboardMessage(both, BOT_ID, CHANNEL_ID)).toBe(true);
  });

  it('sorts candidates newest first by timestamp', () => {
    const old = message({ id: '1', timestamp: '2026-12-01T20:00:00.000Z' });
    const mid = message({ id: '2', timestamp: '2026-12-02T20:00:00.000Z' });
    const newest = message({ id: '3', timestamp: '2026-12-03T20:00:00.000Z' });
    expect(sortCandidatesNewestFirst([old, newest, mid]).map((m) => m.id)).toEqual(['3', '2', '1']);
  });
});

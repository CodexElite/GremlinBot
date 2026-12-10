import { describe, expect, it } from 'vitest';
import type { DashboardCleanupLocation } from '../../src/modules/dashboard/cleanup-store.js';
import type { PurgeResult } from '../../src/modules/privacy/purge-service.js';
import { formatPurgeResult } from '../../src/modules/admin/purge-commands.js';

function makeResult(locations: DashboardCleanupLocation[]): PurgeResult {
  return {
    hash: 'a'.repeat(64),
    completed: true,
    alreadyCompleted: false,
    counts: {},
    remaining: {},
    ageOut: {
      ageOutAt: null,
      predictionAssured: false,
      newestBackupAt: null,
      backupCount: 0,
      inventory: 'empty',
      snapshot: [],
    },
    dashboardRefreshQueued: false,
    ...(locations.length === 0 ? {} : { dashboardCleanupManualDeletes: locations }),
  };
}

describe('purge result dashboard cleanup reporting', () => {
  it('includes the location for each unresolved message when the list fits', () => {
    const location = {
      guildId: '111111111111111111',
      channelId: '777777777777777777',
      messageId: '888888888888888888',
    };

    const reply = formatPurgeResult(makeResult([location]), 'person');

    expect(reply).toContain(`channel ${location.channelId}, message ${location.messageId}`);
    expect(reply.length).toBeLessThanOrEqual(2000);
  });

  it('preserves an actionable inventory pointer when all locations do not fit', () => {
    const locations = Array.from({ length: 100 }, (_, index) => ({
      guildId: '111111111111111111',
      channelId: `7777777777777777${String(index).padStart(2, '0')}`,
      messageId: `8888888888888888${String(index).padStart(2, '0')}`,
    }));

    const reply = formatPurgeResult(makeResult(locations), 'guild');

    expect(reply.length).toBeLessThanOrEqual(2000);
    expect(reply).toContain('100 messages');
    expect(reply).toContain('dashboard-cleanups.json');
    expect(reply).toContain('remove each manually');
  });
});

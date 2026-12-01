import { describe, expect, it } from 'vitest';
import { SettingsService } from '../../src/config/settings-service.js';
import {
  findSetting,
  SETTINGS_REGISTRY,
  validateSettingsRegistry,
} from '../../src/config/settings.js';
import { NotAuthorizedError, ValidationError } from '../../src/core/errors.js';
import { AuditRepository } from '../../src/db/repositories/audit-repository.js';
import { SettingsRepository } from '../../src/db/repositories/settings-repository.js';
import { createTestDb, FIXTURES, testLogger } from '../helpers.js';

function makeService() {
  const db = createTestDb();
  const service = new SettingsService(
    new SettingsRepository(db),
    new AuditRepository(db),
    testLogger,
  );
  return { db, service };
}

describe('settings registry (R2-002)', () => {
  it('passes startup validation: no duplicates, every key has a policy', () => {
    expect(() => validateSettingsRegistry()).not.toThrow();
  });

  it('declares every required owner-only key as owner-only', () => {
    for (const key of [
      'moderator_role_id',
      'mention_allowlist_role_ids',
      'audit_retention_days',
      'backup_enabled',
      'instance_control_enabled',
      'guild_purge_enabled',
    ]) {
      expect(findSetting(key)?.policy).toBe('owner-only');
    }
  });

  it('a moderator writing an owner-only key is refused, the value is unchanged, and the attempt is audited without the value', () => {
    const { db, service } = makeService();
    service.set('weekly_focus_text', 'Focus: test week', { id: FIXTURES.ownerId, tier: 'owner' });
    expect(() =>
      service.set('moderator_role_id', FIXTURES.roleId, {
        id: FIXTURES.moderatorId,
        tier: 'moderator',
      }),
    ).toThrow(NotAuthorizedError);
    expect(service.get('moderator_role_id')).toBeUndefined();
    const audit = db
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'settings.write.rejected'")
      .all() as Array<{ actor_id: string; detail: string }>;
    expect(audit).toHaveLength(1);
    // Actor ID lives in its own column; the detail JSON holds key/policy only.
    expect(audit[0]?.actor_id).toBe(FIXTURES.moderatorId);
    expect(audit[0]?.detail).toContain('moderator_role_id');
    expect(audit[0]?.detail).not.toContain(FIXTURES.roleId);
  });

  it('a moderator writing a moderator-policy key succeeds', () => {
    const { service } = makeService();
    service.set('weekly_focus_text', 'Focus: test week', {
      id: FIXTURES.moderatorId,
      tier: 'moderator',
    });
    expect(service.get('weekly_focus_text')).toBe('Focus: test week');
  });

  it('a member cannot write any setting', () => {
    const { service } = makeService();
    expect(() =>
      service.set('weekly_focus_text', 'nope', { id: FIXTURES.memberId, tier: 'member' }),
    ).toThrow(NotAuthorizedError);
  });

  it('an unregistered key fails closed and cannot be written by anyone', () => {
    const { service } = makeService();
    expect(() =>
      service.set('totally_made_up_key', 'x', { id: FIXTURES.ownerId, tier: 'owner' }),
    ).toThrow(ValidationError);
  });

  it('a non-snowflake role ID is rejected by input validation', () => {
    const { service } = makeService();
    expect(() =>
      service.set('moderator_role_id', 'not-a-snowflake', {
        id: FIXTURES.ownerId,
        tier: 'owner',
      }),
    ).toThrow(ValidationError);
  });

  it('sensitive values are never returned for display in Discord', () => {
    const { service } = makeService();
    service.set('twitch_credentials_managed', 'true', { id: FIXTURES.ownerId, tier: 'owner' });
    expect(service.getDisplayValue('twitch_credentials_managed')).toBe('[hidden]');
    expect(service.getDisplayValue('weekly_focus_text')).toBeUndefined();
  });

  it('the registry contains no default-policy escape hatch', () => {
    for (const def of SETTINGS_REGISTRY) {
      expect(['owner-only', 'moderator']).toContain(def.policy);
    }
  });
});

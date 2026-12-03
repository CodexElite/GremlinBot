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
    db,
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

describe('settings service — authorization before validation (P1-R18)', () => {
  it('a member with a malformed value gets a denial, not a validation error', () => {
    const { db, service } = makeService();
    expect(() =>
      service.set('audit_retention_days', 'not-a-number', {
        id: FIXTURES.memberId,
        tier: 'member',
      }),
    ).toThrow(NotAuthorizedError);
    expect(service.get('audit_retention_days')).toBeUndefined();
    const rows = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'settings.write.rejected'")
      .all() as Array<{ detail: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detail ?? '{}').reason).toBeUndefined();
  });

  it('a malformed actor is rejected safely and audited as unknown', () => {
    const { db, service } = makeService();
    for (const actor of [null, undefined, {}, { id: 42, tier: 'owner' }, { id: 'x' }]) {
      expect(() => service.set('weekly_focus_text', 'x', actor as never)).toThrow(
        NotAuthorizedError,
      );
    }
    expect(service.get('weekly_focus_text')).toBeUndefined();
    const rows = db
      .prepare("SELECT actor_id, detail FROM audit_log WHERE action = 'settings.write.rejected'")
      .all() as Array<{ actor_id: string; detail: string }>;
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(JSON.parse(row.detail).reason).toBe('malformed-actor');
    }
    // Actors without a trustworthy string id audit as 'unknown'; the
    // one malformed actor that DID carry a string id audits as that id.
    expect(rows.filter((row) => row.actor_id === 'unknown')).toHaveLength(4);
    expect(rows.filter((row) => row.actor_id === 'x')).toHaveLength(1);
  });

  it('branding_color accepts #rrggbb and rrggbb, rejects anything else', () => {
    const { service } = makeService();
    service.set('branding_color', '#7c5cff', { id: FIXTURES.ownerId, tier: 'owner' });
    expect(service.get('branding_color')).toBe('#7c5cff');
    service.set('branding_color', '7c5cff', { id: FIXTURES.ownerId, tier: 'owner' });
    expect(service.get('branding_color')).toBe('7c5cff');
    for (const bad of ['red', '#12345', '#gggggg', '#1234567', '']) {
      expect(() =>
        service.set('branding_color', bad, { id: FIXTURES.ownerId, tier: 'owner' }),
      ).toThrow(ValidationError);
    }
    expect(service.get('branding_color')).toBe('7c5cff');
  });

  it('a sensitive value is written but never appears in its audit entry', () => {
    const { db, service } = makeService();
    service.set('twitch_credentials_managed', 'true', { id: FIXTURES.ownerId, tier: 'owner' });
    const rows = db
      .prepare("SELECT detail FROM audit_log WHERE action = 'settings.write'")
      .all() as Array<{ detail: string }>;
    expect(rows).toHaveLength(1);
    const detail = JSON.parse(rows[0]?.detail ?? '{}') as Record<string, unknown>;
    expect(detail).not.toHaveProperty('value');
    expect(rows[0]?.detail).not.toContain('true');
  });
});

describe('settings service — atomic set + audit + enqueue (D-P1-26)', () => {
  it('setWithRenderEnqueue writes the setting, its audit entry, and runs the step once', () => {
    const { db, service } = makeService();
    const calls: number[] = [];
    service.setWithRenderEnqueue(
      'branding_name',
      'Saber Lounge',
      { id: FIXTURES.ownerId, tier: 'owner' },
      (now) => {
        calls.push(now);
      },
    );
    expect(service.get('branding_name')).toBe('Saber Lounge');
    expect(calls).toHaveLength(1);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.write'").get() as {
        n: number;
      },
    ).toEqual({ n: 1 });
  });

  it('a failing enqueue step rolls the setting and its audit entry back', () => {
    const { db, service } = makeService();
    service.set('branding_name', 'Before', { id: FIXTURES.ownerId, tier: 'owner' });
    expect(() =>
      service.setWithRenderEnqueue(
        'branding_name',
        'After',
        { id: FIXTURES.ownerId, tier: 'owner' },
        () => {
          throw new Error('enqueue boom');
        },
      ),
    ).toThrow('enqueue boom');
    // The old value survives; the failed write left no audit entry.
    expect(service.get('branding_name')).toBe('Before');
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.write'").get() as {
        n: number;
      },
    ).toEqual({ n: 1 });
  });

  it('a failing enqueue on a first write leaves nothing behind', () => {
    const { db, service } = makeService();
    expect(() =>
      service.setWithRenderEnqueue(
        'weekly_focus_text',
        'Focus',
        { id: FIXTURES.ownerId, tier: 'owner' },
        () => {
          throw new Error('enqueue boom');
        },
      ),
    ).toThrow('enqueue boom');
    expect(service.get('weekly_focus_text')).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).toEqual({
      n: 0,
    });
  });
});

describe('settings service — value type guard (Issue #11 follow-up)', () => {
  it('set rejects null and non-string values as a clean ValidationError, never a TypeError', () => {
    const { db, service } = makeService();
    const owner = { id: FIXTURES.ownerId, tier: 'owner' as const };
    // The strict validators assume a string (branding_color calls
    // value.trim(), the timezone validator dereferences its input),
    // so the type guard must run first: a null must fail here as a
    // ValidationError, not as a TypeError from inside a validator.
    for (const bad of [null, 42, {}, [], true] as unknown[]) {
      expect(() => service.set('branding_color', bad as unknown as string, owner)).toThrow(
        ValidationError,
      );
      expect(() => service.set('timezone', bad as unknown as string, owner)).toThrow(
        ValidationError,
      );
    }
    expect(service.get('branding_color')).toBeUndefined();
    expect(service.get('timezone')).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).toEqual({
      n: 0,
    });
  });

  it('setWithRenderEnqueue rejects a non-string value before running the step', () => {
    const { db, service } = makeService();
    let stepped = false;
    expect(() =>
      service.setWithRenderEnqueue(
        'branding_name',
        null as unknown as string,
        { id: FIXTURES.ownerId, tier: 'owner' },
        () => {
          stepped = true;
        },
      ),
    ).toThrow(ValidationError);
    expect(stepped).toBe(false);
    expect(service.get('branding_name')).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).toEqual({
      n: 0,
    });
  });
});

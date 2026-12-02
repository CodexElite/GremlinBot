import { NotAuthorizedError, ValidationError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { AuditRepository } from '../db/repositories/audit-repository.js';
import type { SettingsRepository } from '../db/repositories/settings-repository.js';
import { findSetting, validateSettingsRegistry, type ActorTier } from './settings.js';

/**
 * Settings service — the SINGLE write path for guild settings (R2-002.2).
 * Every write receives the actor's tier and is checked against the setting's
 * declared policy here, so commands, future interfaces, and internal callers
 * are all checked the same way.
 *
 * - Members cannot write anything.
 * - Moderators can write moderator-policy keys only.
 * - Owners can write everything.
 * - A rejected write is audited with actor ID, key, and timestamp ONLY —
 *   the requested value is never logged (R2-002.6).
 * - Sensitive values are never returned for display in Discord (R2-002.5).
 */
export class SettingsService {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly audit: AuditRepository,
    private readonly logger: Logger,
  ) {
    validateSettingsRegistry();
  }

  /** Read a setting's raw value. Returns undefined for an unregistered key or an unset key — both mean "no value", never a default. */
  get(key: string): string | undefined {
    const def = findSetting(key);
    if (def === undefined) return undefined;
    return this.settings.get(key)?.value;
  }

  /** Value safe to show in Discord: sensitive values are never echoed. */
  getDisplayValue(key: string): string | undefined {
    const def = findSetting(key);
    if (def === undefined) return undefined;
    if (def.sensitive) return '[hidden]';
    return this.settings.get(key)?.value;
  }

  /**
   * The single write path for guild settings. The actor's tier is
   * checked against the key's declared policy here — never by the
   * caller — so every interface is checked the same way. An
   * unregistered key, a malformed value, or a tier the policy does
   * not allow all fail closed, and a rejected write is audited
   * without the requested value.
   *
   * @throws {ValidationError} For an unregistered key or a value that is empty, over 4000 characters, or not a snowflake for a `*_channel_id` / `*_role_id` key.
   * @throws {NotAuthorizedError} When the actor's tier may not write this key.
   */
  set(key: string, value: string, actor: { id: string; tier: ActorTier }): void {
    const def = findSetting(key);
    if (def === undefined) {
      // No declared policy: fail closed — the key cannot be written at runtime.
      this.audit.record({
        actorId: actor.id,
        action: 'settings.write.rejected',
        detail: { key, reason: 'unregistered-key', at: new Date().toISOString() },
      });
      throw new ValidationError(`Setting "${key}" is not registered and cannot be written.`);
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > 4000) {
      throw new ValidationError(
        `Setting "${key}" must be a non-empty string of at most 4000 characters.`,
      );
    }
    if ((key.endsWith('_channel_id') || key.endsWith('_role_id')) && !/^\d{16,20}$/.test(value)) {
      throw new ValidationError(`Setting "${key}" must be a Discord snowflake (digits).`);
    }
    const allowed =
      actor.tier === 'owner' || (actor.tier === 'moderator' && def.policy === 'moderator');
    if (!allowed) {
      this.audit.record({
        actorId: actor.id,
        action: 'settings.write.rejected',
        detail: { key, policy: def.policy, actorTier: actor.tier, at: new Date().toISOString() },
      });
      this.logger.warn(
        { actorId: actor.id, key, policy: def.policy },
        'settings write rejected by policy',
      );
      throw new NotAuthorizedError(
        `Setting "${key}" is owner-only and cannot be changed by a ${actor.tier}.`,
      );
    }
    this.settings.upsert(key, value, actor.id);
    this.audit.record({
      actorId: actor.id,
      action: 'settings.write',
      detail: { key, actorTier: actor.tier, at: new Date().toISOString() },
    });
  }
}

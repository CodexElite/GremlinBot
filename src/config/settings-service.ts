import type Database from 'better-sqlite3';
import { NotAuthorizedError, ValidationError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { AuditRepository } from '../db/repositories/audit-repository.js';
import type { SettingsRepository } from '../db/repositories/settings-repository.js';
import { findSetting, validateSettingsRegistry, type ActorTier } from './settings.js';
import { validateSettingValue } from './settings-validation.js';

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
 *
 * Authorization runs BEFORE validation (P1-R18): a caller without the
 * tier for a key learns nothing about whether its value would have
 * passed, and a malformed actor is rejected without being
 * dereferenced. Every write — value, audit entry, and (for
 * `setWithRenderEnqueue`) the render job — lands in ONE transaction
 * (D-P1-26): a crash or a failing enqueue step rolls all of it back,
 * so the setting can never change without its audit entry, and a
 * render-affecting change can never change without its job.
 */
export class SettingsService {
  constructor(
    private readonly db: Database.Database,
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
   * Validate a runtime actor the way the schedule and dashboard
   * services do (P1-28): a missing, null, or malformed actor (no
   * string id, no recognised tier) is denied, never dereferenced.
   * The denial is audited privacy-safely — a malformed actor has no
   * trustworthy id, so the audit records 'unknown'.
   */
  private requireWriter(
    actor: unknown,
    key: string,
  ): asserts actor is { id: string; tier: ActorTier } {
    const hasId =
      typeof actor === 'object' && actor !== null && 'id' in actor && typeof actor.id === 'string';
    const tier =
      typeof actor === 'object' && actor !== null && 'tier' in actor ? actor.tier : undefined;
    if (hasId && (tier === 'owner' || tier === 'moderator' || tier === 'member')) return;
    this.audit.record({
      actorId: hasId ? (actor as { id: string }).id : 'unknown',
      action: 'settings.write.rejected',
      detail: { key, reason: 'malformed-actor', at: new Date().toISOString() },
    });
    throw new NotAuthorizedError('Settings writes require a valid actor.');
  }

  /**
   * Authorize a write and validate its value, before anything is
   * written. Order matters (P1-R18): the policy check comes first,
   * so an unauthorized caller gets a denial and nothing else — no
   * validation signal, no write. The value's type is guarded next
   * (Issue #11 follow-up): `value` is `unknown` here because a
   * direct caller can pass null or a non-string, and the strict
   * validators below assume a string — without this guard a null
   * would throw a bare TypeError (`value.trim()`) instead of a clean
   * ValidationError. Returns the setting definition for the write
   * itself.
   *
   * @throws {NotAuthorizedError} When the actor is malformed or its tier may not write this key.
   * @throws {ValidationError} For an unregistered key, a non-string value, or a value that breaks the shape or strict per-key rules.
   */
  private authorizeAndValidate(
    key: string,
    value: unknown,
    actor: unknown,
  ): { id: string; tier: ActorTier } {
    this.requireWriter(actor, key);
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
    // Type first, validation second: every rule below assumes a
    // string, so a null/number/object must fail here as a clean
    // ValidationError, never as a TypeError from inside a validator.
    if (typeof value !== 'string') {
      throw new ValidationError(`Setting "${key}" must be a string.`);
    }
    // The strict per-key rules run before the generic shape checks:
    // they are the more specific error (an empty branding name is
    // "1–100 characters", not "non-empty"), and the shape checks
    // still guard every key the strict rules do not bound.
    validateSettingValue(key, value);
    if (value.length === 0 || value.length > 4000) {
      throw new ValidationError(
        `Setting "${key}" must be a non-empty string of at most 4000 characters.`,
      );
    }
    if ((key.endsWith('_channel_id') || key.endsWith('_role_id')) && !/^\d{16,20}$/.test(value)) {
      throw new ValidationError(`Setting "${key}" must be a Discord snowflake (digits).`);
    }
    return actor;
  }

  /**
   * The value write plus its audit entry, inside the caller's
   * transaction — never called outside one. The audit entry carries
   * key, tier, and timestamp only; the value is never recorded.
   */
  private applyWrite(
    key: string,
    value: string,
    actor: { id: string; tier: ActorTier },
    now: number,
  ): void {
    this.settings.upsert(key, value, actor.id, now);
    this.audit.record(
      {
        actorId: actor.id,
        action: 'settings.write',
        detail: { key, actorTier: actor.tier, at: new Date(now).toISOString() },
      },
      now,
    );
  }

  /**
   * The single write path for guild settings. The actor's tier is
   * checked against the key's declared policy here — never by the
   * caller — so every interface is checked the same way. An
   * unregistered key, a malformed value, or a tier the policy does
   * not allow all fail closed, and a rejected write is audited
   * without the requested value. The value and its audit entry land
   * in one transaction (D-P1-26).
   *
   * @throws {ValidationError} For an unregistered key or a value that is empty, over 4000 characters, or not a snowflake for a `*_channel_id` / `*_role_id` key.
   * @throws {NotAuthorizedError} When the actor is malformed or its tier may not write this key.
   */
  set(key: string, value: string, actor: { id: string; tier: ActorTier }): void {
    const writer = this.authorizeAndValidate(key, value, actor);
    const now = Date.now();
    this.db.transaction(() => {
      this.applyWrite(key, value, writer, now);
    })();
  }

  /**
   * Write a render-affecting setting together with its dashboard-edit
   * enqueue, in ONE transaction (D-P1-26): the value, its audit
   * entry, and the job the dispatcher will render all commit or all
   * roll back. The caller supplies the enqueue step — the service
   * does not know about the outbox, so no new coupling is created;
   * the step runs inside this transaction and a throw from it rolls
   * the setting and its audit entry back with it. (better-sqlite3
   * nests a transaction inside this one as a savepoint, so an
   * enqueue step that opens its own transaction still holds.)
   *
   * Callback contract (Issue #11 follow-up): `enqueue` MUST be
   * synchronous and MUST write through the same database connection
   * this service was constructed with. An async callback cannot be
   * awaited inside a synchronous better-sqlite3 transaction — its
   * writes would land after the commit, outside the atomicity this
   * method promises. A callback writing to a different connection
   * (another Database instance, another process) is likewise outside
   * the transaction and will NOT roll back with it. Both violations
   * silently break D-P1-26, so the contract is stated here rather
   * than enforced at runtime: there is no cheap runtime check for
   * "same connection", and the only caller is the admin handler,
   * whose step is a synchronous `OutboxRepository` call on the
   * shared `db`.
   *
   * The caller wakes the dispatcher AFTER this returns, never
   * inside the transaction — the job is only visible once committed.
   *
   * @throws {ValidationError} For an unregistered key or an invalid value.
   * @throws {NotAuthorizedError} When the actor is malformed or its tier may not write this key.
   */
  setWithRenderEnqueue(
    key: string,
    value: string,
    actor: { id: string; tier: ActorTier },
    enqueue: (now: number) => void,
  ): void {
    const writer = this.authorizeAndValidate(key, value, actor);
    const now = Date.now();
    this.db.transaction(() => {
      this.applyWrite(key, value, writer, now);
      enqueue(now);
    })();
  }
}

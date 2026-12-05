import { ValidationError } from '../core/errors.js';
import { parseLinkUrl } from '../modules/dashboard/payload.js';
import { validateTimeZone } from '../modules/schedule/local-time.js';

/**
 * Strict write-time validation for setting values (P1-R18, D-P1-31).
 *
 * This is the ONE place that knows the per-key value rules beyond
 * the shape checks in `SettingsService.set` (non-empty, ≤4000 chars,
 * snowflake shape). It moved here from the Slice 4 slash handler so
 * every writer — slash commands, the channel-move procedure, future
 * interfaces — is validated the same way, instead of the handler
 * being the only caller that checked.
 *
 * Dependency direction, stated plainly: this config-layer module
 * reuses the dashboard's strict link parser (`parseLinkUrl`) and
 * the schedule's timezone validator rather than duplicating their
 * rules. That is safe because neither module imports config — the
 * link rules still live in exactly one place, and there is no
 * import cycle. If either module ever imports config, this file
 * must move (or the shared rule must drop to `src/core/`).
 *
 * Errors name the key and the rule, never the rejected value — a
 * stored URL could contain a token, and a rejected value must never
 * be echoed back to Discord or into a log.
 */

/** Boolean-valued setting keys: only the literal strings count. */
const BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'mentions_enabled',
  'backup_enabled',
  'restore_allowed',
  'twitch_credentials_managed',
  'instance_control_enabled',
  'guild_purge_enabled',
  'announcement_collection_enabled',
  'dashboard_show_support_slot',
  'live_announce_enabled',
  'late_announce_enabled',
  'recap_enabled',
]);

/**
 * Validate a value for a setting key. The settings service already
 * enforces non-empty, ≤4000 chars, and snowflake shape for
 * `*_channel_id` / `*_role_id` keys; these rules are the ones it
 * does NOT enforce, so a bad value can never reach storage and the
 * render-time lenient path never fires in production.
 *
 * @throws {ValidationError} When the value breaks the key's rule.
 */
export function validateSettingValue(key: string, value: string): void {
  switch (key) {
    case 'twitch_channel_url':
      // Same host allowlist the dashboard renderer uses.
      parseLinkUrl(value, ['twitch.tv', 'www.twitch.tv']);
      return;
    case 'privacy_statement_url':
      // Any HTTPS host: the owner picks the host (GitHub Pages today).
      parseLinkUrl(value, null);
      return;
    case 'timezone':
      validateTimeZone(value);
      return;
    case 'branding_color':
      // Strict where the renderer is lenient: `parseAccentColor`
      // falls back to the default on a malformed colour, so without
      // this check a typo would silently render the wrong colour.
      // `#rrggbb` or bare `rrggbb`; no other form is accepted.
      if (!/^[0-9a-fA-F]{6}$/.test(value.trim().replace(/^#/, ''))) {
        throw new ValidationError('Setting "branding_color" must be a hex colour (#rrggbb).');
      }
      return;
    case 'branding_name':
    case 'schedule_default_title':
      if (value.trim() === '' || value.length > 100) {
        throw new ValidationError(`Setting "${key}" must be 1–100 characters.`);
      }
      return;
    case 'branding_footer_text':
    case 'weekly_focus_text':
    case 'schedule_default_category':
      if (value.length > 500) {
        throw new ValidationError(`Setting "${key}" must be at most 500 characters.`);
      }
      return;
    case 'audit_retention_days':
      parseIntegerSetting(key, value, 30, 365);
      return;
    case 'instance_lock_stale_seconds':
    case 'backup_retention_count':
      parseIntegerSetting(key, value, 1);
      return;
    case 'privileged_role_ids':
    case 'mention_allowlist_role_ids':
      parseRoleIdList(key, value);
      return;
    case 'feature_flags':
      parseJsonObject(key, value);
      return;
    default:
      if (BOOLEAN_KEYS.has(key) && value !== 'true' && value !== 'false') {
        throw new ValidationError(`Setting "${key}" must be "true" or "false".`);
      }
      return;
  }
}

function parseIntegerSetting(key: string, value: string, min: number, max?: number): void {
  if (!/^\d+$/.test(value)) {
    throw new ValidationError(`Setting "${key}" must be a whole number.`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    throw new ValidationError(
      max === undefined
        ? `Setting "${key}" must be at least ${min}.`
        : `Setting "${key}" must be between ${min} and ${max}.`,
    );
  }
}

function parseRoleIdList(key: string, value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`Setting "${key}" must be a JSON array of role IDs.`);
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === 'string' && /^\d{16,20}$/.test(entry))
  ) {
    throw new ValidationError(`Setting "${key}" must be a JSON array of role IDs.`);
  }
}

function parseJsonObject(key: string, value: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ValidationError(`Setting "${key}" must be a JSON object.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError(`Setting "${key}" must be a JSON object.`);
  }
}

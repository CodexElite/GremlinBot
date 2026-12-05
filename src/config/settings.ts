/** Settings registry — Addendum R2 §A2 (R2-002).
 * Every setting key declares its authorization policy. There is NO default:
 * a key with no declared policy cannot be written at runtime and fails closed
 * at startup validation. Enforcement lives in the settings service, the single
 * write path — a command-level check alone does not satisfy R2-002.
 *
 * Tiers: 'owner-only' (the configured bot owner) and 'moderator' (routine operations).
 * Sensitive values are never echoed into Discord (R2-002.5).
 */

/** Authorization policy a setting key declares. `owner-only` is the configured bot owner; `moderator` is routine operations. */
export type SettingPolicy = 'owner-only' | 'moderator';
/** Who is acting. `member` can write nothing; enforcement is in the settings service, not the caller. */
export type ActorTier = 'owner' | 'moderator' | 'member';

/** One registered setting key: its authorization policy and whether its value must never be shown in Discord. */
export interface SettingDefinition {
  key: string;
  policy: SettingPolicy;
  description: string;
  /** True when the value must never be shown in Discord, even to the owner. */
  sensitive: boolean;
}

/**
 * The full settings registry. A key is writable at runtime ONLY if it
 * appears here with a declared policy — anything else fails closed.
 * Section order is by policy (owner-only first), not by feature.
 */
export const SETTINGS_REGISTRY: readonly SettingDefinition[] = [
  // ---- Owner-only: security configuration (R2-002.3) ----
  {
    key: 'admin_role_id',
    policy: 'owner-only',
    description: 'Discord role ID for admins',
    sensitive: false,
  },
  {
    key: 'moderator_role_id',
    policy: 'owner-only',
    description: 'Discord role ID for moderators',
    sensitive: false,
  },
  {
    key: 'privileged_role_ids',
    policy: 'owner-only',
    description: 'JSON list of privileged role IDs',
    sensitive: false,
  },
  {
    key: 'mention_allowlist_role_ids',
    policy: 'owner-only',
    description: 'JSON list of roles the bot may mention',
    sensitive: false,
  },
  {
    key: 'mention_live_ping_role_id',
    policy: 'owner-only',
    description: 'Role mentioned on go-live (optional)',
    sensitive: false,
  },
  {
    key: 'mentions_enabled',
    policy: 'owner-only',
    description: 'Whether any role mention is permitted at all',
    sensitive: false,
  },
  {
    key: 'audit_retention_days',
    policy: 'owner-only',
    description: 'Audit log retention, 30–365 days',
    sensitive: false,
  },
  {
    key: 'backup_enabled',
    policy: 'owner-only',
    description: 'Whether nightly WAL-safe backups run',
    sensitive: false,
  },
  {
    key: 'backup_dir',
    policy: 'owner-only',
    description: 'Backup destination directory',
    sensitive: false,
  },
  {
    key: 'backup_retention_count',
    policy: 'owner-only',
    description: 'Number of nightly backups kept (default 7)',
    sensitive: false,
  },
  {
    key: 'restore_allowed',
    policy: 'owner-only',
    description: 'Whether restores may be initiated',
    sensitive: false,
  },
  {
    key: 'twitch_credentials_managed',
    policy: 'owner-only',
    description: 'Flag only — token material is never stored here',
    sensitive: true,
  },
  {
    key: 'instance_control_enabled',
    policy: 'owner-only',
    description: 'Whether the instance lock is enforced',
    sensitive: false,
  },
  {
    key: 'instance_lock_stale_seconds',
    policy: 'owner-only',
    description: 'Stale-lock takeover threshold (default 60s)',
    sensitive: false,
  },
  {
    key: 'guild_purge_enabled',
    policy: 'owner-only',
    description: 'Whether guild purge commands are enabled',
    sensitive: false,
  },
  {
    key: 'announcement_collection_enabled',
    policy: 'owner-only',
    description:
      'Allow /announce to collect and queue manual announcements (live-integration gate)',
    sensitive: false,
  },
  {
    key: 'feature_flags',
    policy: 'owner-only',
    description: 'JSON feature flags (enabling a future module is an owner decision)',
    sensitive: false,
  },
  // ---- Moderator: routine operations only (R2-002.4) ----
  {
    key: 'dashboard_channel_id',
    policy: 'moderator',
    description: 'Channel hosting the persistent dashboard',
    sensitive: false,
  },
  {
    key: 'twitch_channel_url',
    policy: 'moderator',
    description: 'Public Twitch channel URL for the dashboard Watch button (Slice 2)',
    sensitive: false,
  },
  {
    key: 'privacy_statement_url',
    policy: 'moderator',
    description:
      'Public URL of the privacy statement (GitHub Pages site, D-P1-07) linked by /privacy (Slice 4)',
    sensitive: false,
  },
  {
    key: 'announcements_channel_id',
    policy: 'moderator',
    description: 'Channel for go-live announcements',
    sensitive: false,
  },
  {
    key: 'branding_name',
    policy: 'moderator',
    description: 'Display name used in publications',
    sensitive: false,
  },
  {
    key: 'branding_color',
    policy: 'moderator',
    description: 'Accent colour (hex) for Components V2 containers',
    sensitive: false,
  },
  {
    key: 'branding_footer_text',
    policy: 'moderator',
    description: 'Footer text for dashboard/publications',
    sensitive: false,
  },
  {
    key: 'weekly_focus_text',
    policy: 'moderator',
    description: 'Weekly focus text shown on the dashboard',
    sensitive: false,
  },
  {
    key: 'timezone',
    policy: 'moderator',
    description: 'Display timezone (default America/New_York)',
    sensitive: false,
  },
  {
    key: 'schedule_default_title',
    policy: 'moderator',
    description: 'Default title for schedule slots',
    sensitive: false,
  },
  {
    key: 'schedule_default_category',
    policy: 'moderator',
    description: 'Default category for schedule slots',
    sensitive: false,
  },
  {
    key: 'dashboard_show_support_slot',
    policy: 'moderator',
    description: 'Whether the future support slot renders',
    sensitive: false,
  },
  {
    key: 'live_announce_enabled',
    policy: 'moderator',
    description: 'Whether go-live announcements post',
    sensitive: false,
  },
  {
    key: 'late_announce_enabled',
    policy: 'owner-only',
    description: 'Allow a labeled late announcement for a recovered stream (default true)',
    sensitive: false,
  },
  {
    key: 'recap_enabled',
    policy: 'moderator',
    description: 'Whether post-stream recaps post',
    sensitive: false,
  },
] as const;

/** Owner-only keys that must exist in the registry (R2-002.3 minimum). */
export const REQUIRED_OWNER_ONLY_KEYS = [
  'admin_role_id',
  'moderator_role_id',
  'privileged_role_ids',
  'mention_allowlist_role_ids',
  'audit_retention_days',
  'backup_enabled',
  'backup_retention_count',
  'restore_allowed',
  'twitch_credentials_managed',
  'instance_control_enabled',
  'guild_purge_enabled',
  'late_announce_enabled',
] as const;

/** Startup validation — fail closed. Throws on duplicate keys, missing policy,
 * or a missing required owner-only key. */
export function validateSettingsRegistry(
  registry: readonly SettingDefinition[] = SETTINGS_REGISTRY,
): void {
  const seen = new Set<string>();
  for (const def of registry) {
    if (seen.has(def.key)) {
      throw new Error(`Settings registry is invalid: duplicate key "${def.key}".`);
    }
    seen.add(def.key);
    if (def.policy !== 'owner-only' && def.policy !== 'moderator') {
      throw new Error(`Settings registry is invalid: key "${def.key}" has no valid policy.`);
    }
  }
  for (const required of REQUIRED_OWNER_ONLY_KEYS) {
    const def = registry.find((entry) => entry.key === required);
    if (def === undefined || def.policy !== 'owner-only') {
      throw new Error(
        `Settings registry is invalid: required owner-only key "${required}" is missing or not owner-only.`,
      );
    }
  }
}

/** Look up a registered setting by key. Returns undefined for an unregistered key — callers must fail closed, never assume a policy. */
export function findSetting(key: string): SettingDefinition | undefined {
  return SETTINGS_REGISTRY.find((entry) => entry.key === key);
}

/**
 * Keys whose value changes what the dashboard renders (P1-03). This
 * lives in the shared settings layer (Issue #11 follow-up), not in
 * any one command handler: the classification is a property of the
 * keys, so every writer that must enqueue a dashboard-edit job
 * after changing one consults the same set. A render-affecting set
 * writes value + audit + enqueue in one transaction (D-P1-26).
 */
export const RENDER_AFFECTING_KEYS: ReadonlySet<string> = new Set([
  'branding_name',
  'branding_color',
  'branding_footer_text',
  'weekly_focus_text',
  'timezone',
  'twitch_channel_url',
  'dashboard_show_support_slot',
]);

/** True when changing this key changes what the dashboard renders. */
export function isRenderAffecting(key: string): boolean {
  return RENDER_AFFECTING_KEYS.has(key);
}

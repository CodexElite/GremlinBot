import { z } from 'zod';
import { ConfigError } from '../core/errors.js';

/**
 * Validated environment loading (Spec §5). Startup fails fast with a
 * plain-language error if a required variable is missing or malformed.
 * The bot never starts half-configured.
 *
 * Required to start the bot: DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID.
 * Twitch variables are required only when Twitch features are enabled (Phase 2+);
 * in Phase 0 they are optional and validated for shape when present.
 * TOKEN_ENCRYPTION_KEY is required only when the protected token store is used
 * (Phase 2+); Phase 0 validates its shape when present and never logs it.
 */

/**
 * Optional variables that are Phase 2+ only in Phase 0. An empty assignment
 * in `.env` (e.g. `TWITCH_CLIENT_ID=`) must mean "not set", not a present
 * but empty value — otherwise a Discord-only Phase 0 deployment fails
 * validation on variables it does not use (P0-R01). Only these optional
 * keys are normalized; required keys are never normalized, so an empty
 * `DISCORD_TOKEN` / snowflake still fails validation as before.
 */
const OPTIONAL_EMPTY_AS_UNSET = [
  'TWITCH_CLIENT_ID',
  'TWITCH_CLIENT_SECRET',
  'TWITCH_BROADCASTER_ID',
  'TWITCH_RUNTIME_ENABLED',
  'TWITCH_COLLECTION_ENABLED',
  'TWITCH_GUARD_DIR',
  'TOKEN_ENCRYPTION_KEY',
  'DELETION_TOMBSTONE_KEY',
  'DELETION_TOMBSTONE_RETIRED_KEYS',
  'DELETION_TOMBSTONE_KEYS_LOST',
] as const;

function normalizeOptionalEmptyStrings(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const normalized: NodeJS.ProcessEnv = { ...source };
  for (const key of OPTIONAL_EMPTY_AS_UNSET) {
    if (normalized[key] === '') {
      delete normalized[key];
    }
  }
  return normalized;
}

const EnvSchema = z.object({
  DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN must not be empty'),
  DISCORD_CLIENT_ID: z
    .string()
    .regex(/^\d{16,20}$/, 'DISCORD_CLIENT_ID must be a Discord snowflake (digits)'),
  DISCORD_GUILD_ID: z
    .string()
    .regex(/^\d{16,20}$/, 'DISCORD_GUILD_ID must be a Discord snowflake (digits)'),
  TWITCH_CLIENT_ID: z.string().min(1).optional(),
  TWITCH_CLIENT_SECRET: z.string().min(1).optional(),
  TWITCH_BROADCASTER_ID: z.string().regex(/^\d+$/).optional(),
  /**
   * Step 3 gates (Issue #41). Strict default-false flags parsed by the
   * Twitch runtime, not here: absent, empty or malformed means disabled
   * and must never crash Discord-only operation or be guessed as true.
   * TWITCH_RUNTIME_ENABLED composes the runtime; TWITCH_COLLECTION_ENABLED
   * separately permits subscription/socket/reconciliation work. Both are
   * independent of announcement_collection_enabled.
   */
  TWITCH_RUNTIME_ENABLED: z.string().optional(),
  TWITCH_COLLECTION_ENABLED: z.string().optional(),
  /** Credential guard/sentinel directory; defaults beside the database. */
  TWITCH_GUARD_DIR: z.string().min(1).optional(),
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .min(32, 'TOKEN_ENCRYPTION_KEY must be at least 32 characters')
    .optional(),
  /**
   * Deletion tombstone keys (Slice 5, D-P1-04). Optional at startup
   * on purpose: the bot starts degraded without them (purge and
   * publishing refuse, /status says so) rather than crashing, so
   * the owner can fix the key by restarting. Shape (≥32 chars) is
   * enforced by the tombstone store, not here — the store reports
   * `invalid` instead of throwing. Retired keys are comma-separated;
   * the loss acknowledgement must read exactly `acknowledged`.
   */
  DELETION_TOMBSTONE_KEY: z.string().optional(),
  DELETION_TOMBSTONE_RETIRED_KEYS: z.string().optional(),
  DELETION_TOMBSTONE_KEYS_LOST: z.string().optional(),
  DATABASE_PATH: z.string().min(1).default('data/saber-lounge.db'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  INSTANCE_LOCK_STALE_SECONDS: z.coerce.number().int().positive().default(60),
  INSTANCE_LOCK_HEARTBEAT_SECONDS: z.coerce.number().int().positive().default(15),
  HEALTH_FILE_PATH: z.string().min(1).default('data/health.json'),
  LOCK_FILE_PATH: z.string().min(1).default('data/publisher.lock'),
  BACKUP_DIR: z.string().min(1).default('/backups'),
});

/** Validated environment (inferred from the schema below). */
export type Env = z.infer<typeof EnvSchema>;

/**
 * Load and validate the environment. Fails fast with a `ConfigError`
 * listing every problem in plain language — the bot never starts
 * half-configured. Twitch and token-encryption variables are optional
 * until Phase 2; when present they are validated for shape.
 *
 * @param source - Environment to read; defaults to `process.env`.
 *   Tests pass a fake env so no real secrets are needed.
 * @throws {ConfigError} When a required variable is missing or malformed.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(normalizeOptionalEmptyStrings(source));
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(
      `Cannot start: environment is missing or invalid — ${problems}. ` +
        `Copy .env.example to .env and fill in the required values (see README.md).`,
    );
  }
  return result.data;
}

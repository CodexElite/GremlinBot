import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { ConfigError } from '../../src/core/errors.js';
import { FIXTURES } from '../helpers.js';

const baseEnv = {
  DISCORD_TOKEN: 'x'.repeat(59),
  DISCORD_CLIENT_ID: FIXTURES.clientId,
  DISCORD_GUILD_ID: FIXTURES.guildId,
};

describe('loadEnv', () => {
  it('fails fast with a plain-language error when a required variable is missing', () => {
    const withoutToken = {
      DISCORD_CLIENT_ID: baseEnv.DISCORD_CLIENT_ID,
      DISCORD_GUILD_ID: baseEnv.DISCORD_GUILD_ID,
    };
    expect(() => loadEnv(withoutToken)).toThrow(ConfigError);
    expect(() => loadEnv(withoutToken)).toThrow(/DISCORD_TOKEN/);
  });

  it('rejects a malformed guild snowflake', () => {
    expect(() => loadEnv({ ...baseEnv, DISCORD_GUILD_ID: 'not-a-snowflake' })).toThrow(
      /DISCORD_GUILD_ID/,
    );
  });

  it('rejects a short token-encryption key when present', () => {
    expect(() => loadEnv({ ...baseEnv, TOKEN_ENCRYPTION_KEY: 'too-short' })).toThrow(
      /TOKEN_ENCRYPTION_KEY/,
    );
  });

  it('applies defaults for database path, log level, and lock timings', () => {
    const env = loadEnv(baseEnv);
    expect(env.DATABASE_PATH).toBe('data/saber-lounge.db');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.INSTANCE_LOCK_STALE_SECONDS).toBe(60);
    expect(env.INSTANCE_LOCK_HEARTBEAT_SECONDS).toBe(15);
    expect(env.BACKUP_DIR).toBe('/backups');
  });

  it('accepts a Discord-only Phase 0 config with optional variables absent', () => {
    const env = loadEnv(baseEnv);
    expect(env.TWITCH_CLIENT_ID).toBeUndefined();
    expect(env.TWITCH_CLIENT_SECRET).toBeUndefined();
    expect(env.TWITCH_BROADCASTER_ID).toBeUndefined();
    expect(env.TOKEN_ENCRYPTION_KEY).toBeUndefined();
  });

  it('treats empty optional variables as unset (P0-R01 regression)', () => {
    // This is the exact shape .env.example used to produce: every optional
    // variable present as an empty assignment. A Discord-only Phase 0
    // deployment must start in this configuration.
    const env = loadEnv({
      ...baseEnv,
      TWITCH_CLIENT_ID: '',
      TWITCH_CLIENT_SECRET: '',
      TWITCH_BROADCASTER_ID: '',
      TOKEN_ENCRYPTION_KEY: '',
    });
    expect(env.TWITCH_CLIENT_ID).toBeUndefined();
    expect(env.TWITCH_CLIENT_SECRET).toBeUndefined();
    expect(env.TWITCH_BROADCASTER_ID).toBeUndefined();
    expect(env.TOKEN_ENCRYPTION_KEY).toBeUndefined();
    expect(env.DISCORD_GUILD_ID).toBe(FIXTURES.guildId);
  });

  it('does not weaken required validation: an empty DISCORD_TOKEN still fails', () => {
    expect(() => loadEnv({ ...baseEnv, DISCORD_TOKEN: '' })).toThrow(/DISCORD_TOKEN/);
  });

  it('does not weaken optional validation: a short non-empty encryption key still fails', () => {
    expect(() =>
      loadEnv({
        ...baseEnv,
        TWITCH_CLIENT_ID: '',
        TOKEN_ENCRYPTION_KEY: 'too-short',
      }),
    ).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it('accepts a complete valid environment', () => {
    const env = loadEnv({ ...baseEnv, NODE_ENV: 'production', LOG_LEVEL: 'debug' });
    expect(env.NODE_ENV).toBe('production');
    expect(env.DISCORD_GUILD_ID).toBe(FIXTURES.guildId);
  });
});

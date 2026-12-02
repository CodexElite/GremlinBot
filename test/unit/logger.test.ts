import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, redactText, redactValue } from '../../src/core/logger.js';

describe('log redaction (Spec §7)', () => {
  it('redacts a Discord-shaped token from free text', () => {
    const token = `${'A'.repeat(24)}.${'B'.repeat(6)}.${'C'.repeat(27)}`;
    expect(redactText(`login with ${token} failed`)).not.toContain(token);
    expect(redactText(`login with ${token} failed`)).toContain('[REDACTED_TOKEN]');
  });

  it('redacts bearer authorization and client_secret text', () => {
    expect(redactText('Authorization: Bearer abc123secret')).toContain('[REDACTED]');
    expect(redactText('client_secret=supersecret&x=1')).not.toContain('supersecret');
  });

  it('redacts secret fields inside logged objects, recursively', () => {
    const out = redactValue({ token: 'abc', nested: { refresh_token: 'xyz', ok: 1 } }) as Record<
      string,
      unknown
    >;
    expect(out['token']).toBe('[REDACTED]');
    expect((out['nested'] as Record<string, unknown>)['refresh_token']).toBe('[REDACTED]');
    expect((out['nested'] as Record<string, unknown>)['ok']).toBe(1);
  });

  it('leaves ordinary text untouched', () => {
    expect(redactText('dashboard updated, 3 streams')).toBe('dashboard updated, 3 streams');
  });

  it('redacts encryption-key fields explicitly (P0-R15)', () => {
    const out = redactValue({
      token_encryption_key: 'supersecretkey',
      tokenEncryptionKey: 'supersecretkey',
      encryption_key: 'supersecretkey',
      encryptionKey: 'supersecretkey',
      apiKey: 'supersecretkey',
      ok: 1,
    }) as Record<string, unknown>;
    expect(out['token_encryption_key']).toBe('[REDACTED]');
    expect(out['tokenEncryptionKey']).toBe('[REDACTED]');
    expect(out['encryption_key']).toBe('[REDACTED]');
    expect(out['encryptionKey']).toBe('[REDACTED]');
    expect(out['apiKey']).toBe('[REDACTED]');
    expect(out['ok']).toBe(1);
    expect(redactText('TOKEN_ENCRYPTION_KEY=supersecretkey')).not.toContain('supersecretkey');
    expect(redactText('token_encryption_key=supersecretkey')).toContain('[REDACTED]');
  });

  it('preserves a sanitized Error message and stack instead of losing them (P0-R15)', () => {
    const token = `${'A'.repeat(24)}.${'B'.repeat(6)}.${'C'.repeat(27)}`;
    const error = new Error(`login failed with ${token}`);
    const out = redactValue(error) as { name: string; message: string; stack?: string };
    expect(out.name).toBe('Error');
    expect(out.message).toContain('[REDACTED_TOKEN]');
    expect(out.message).not.toContain(token);
    expect(typeof out.stack).toBe('string');
    expect(out.stack).not.toContain(token);
    // A nested Error is preserved the same way.
    const nested = redactValue({ error, ok: 1 }) as {
      error: { message: string };
      ok: number;
    };
    expect(nested.error.message).toContain('[REDACTED_TOKEN]');
    expect(nested.ok).toBe(1);
  });

  it('trace logging is scrubbed like other levels (P0-R15)', async () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = createLogger('trace', destination);
    logger.trace({ token_encryption_key: 'supersecretkey' }, 'trace with secret');
    logger.trace('TOKEN_ENCRYPTION_KEY=supersecretkey in text');
    // Pino writes asynchronously; wait for the flush instead of sleeping
    // a fixed time and hoping it landed (same timing-flake class as the
    // scheduler tests, P0-R23).
    const deadline = Date.now() + 2000;
    for (;;) {
      if (chunks.join('').includes('[REDACTED]')) break;
      if (Date.now() >= deadline) {
        throw new Error('timed out waiting for trace output to flush');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const output = chunks.join('');
    expect(output).not.toContain('supersecretkey');
    expect(output).toContain('[REDACTED]');
  });
});

import { describe, expect, it } from 'vitest';
import { redactText, redactValue } from '../../src/core/logger.js';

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
});

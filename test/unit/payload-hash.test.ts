import { describe, expect, it } from 'vitest';
import { payloadHash } from '../../src/core/payload-hash.js';

describe('dashboard payload hash (Spec §5 D6)', () => {
  it('a render whose only change is the last-updated timestamp hashes the same', () => {
    const a = { schedule: ['Mon stream'], lastUpdated: '2026-11-30T21:00:00Z', countdown: 'in 2h' };
    const b = {
      schedule: ['Mon stream'],
      lastUpdated: '2026-11-30T21:05:00Z',
      countdown: 'in 1h55m',
    };
    expect(payloadHash(a)).toBe(payloadHash(b));
  });

  it('a schedule change hashes differently', () => {
    const a = { schedule: ['Mon stream'], lastUpdated: '2026-11-30T21:00:00Z' };
    const b = { schedule: ['Mon stream', 'Wed stream'], lastUpdated: '2026-11-30T21:00:00Z' };
    expect(payloadHash(a)).not.toBe(payloadHash(b));
  });

  it('key order does not change the hash', () => {
    expect(payloadHash({ b: 1, a: 2 })).toBe(payloadHash({ a: 2, b: 1 }));
  });
});

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfirmationCodeStore } from '../../src/core/confirmation-codes.js';

/**
 * Single-use, time-bounded purge confirmation codes (P1-R24,
 * D-P1-46). No live Discord; the store is a file beside the
 * database, exercised directly.
 */

const NOW = Date.UTC(2026, 11, 7, 17, 0);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function makeStore(): { store: ConfirmationCodeStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gremlinbot-confirm-codes-'));
  return { store: new ConfirmationCodeStore({ dir }), dir };
}

describe('purge confirmation codes (P1-R24, D-P1-46)', () => {
  it('issues a random 8-hex code bound to the hash, expiring in 15 minutes', () => {
    const { store } = makeStore();
    const issued = store.issue(HASH_A, 'person', NOW);
    expect(issued.code).toMatch(/^[0-9a-f]{8}$/);
    expect(issued.expiresAt).toBe(NOW + 15 * 60 * 1000);
    // Random, not derived from the hash: two issues differ, and the
    // code is never the hash prefix the old design used.
    const again = store.issue(HASH_A, 'person', NOW);
    expect(again.code).not.toBe(issued.code);
    expect(again.code).not.toBe(HASH_A.slice(0, 8));
    expect(store.hasLiveCode(HASH_A, NOW)).toBe(true);
  });

  it('consumes exactly once: a second use fails', () => {
    const { store } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    expect(store.consume(HASH_A, code, NOW)).toBe(true);
    expect(store.consume(HASH_A, code, NOW)).toBe(false);
    expect(store.hasLiveCode(HASH_A, NOW)).toBe(false);
  });

  it('a wrong code fails without consuming the live one', () => {
    const { store } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    expect(store.consume(HASH_A, 'deadbeef', NOW)).toBe(false);
    expect(store.consume(HASH_A, code, NOW)).toBe(true);
  });

  it('an expired code fails', () => {
    const { store } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    expect(store.consume(HASH_A, code, NOW + 15 * 60 * 1000 + 1)).toBe(false);
    expect(store.hasLiveCode(HASH_A, NOW + 15 * 60 * 1000 + 1)).toBe(false);
  });

  it('a re-preview invalidates the earlier code', () => {
    const { store } = makeStore();
    const first = store.issue(HASH_A, 'person', NOW);
    const second = store.issue(HASH_A, 'person', NOW);
    expect(store.consume(HASH_A, first.code, NOW)).toBe(false);
    expect(store.consume(HASH_A, second.code, NOW)).toBe(true);
  });

  it('codes are independent per hash: one hash cannot confirm another', () => {
    const { store } = makeStore();
    const a = store.issue(HASH_A, 'person', NOW);
    store.issue(HASH_B, 'guild', NOW);
    expect(store.consume(HASH_B, a.code, NOW)).toBe(false);
    expect(store.consume(HASH_A, a.code, NOW)).toBe(true);
  });

  it('a corrupt code file fails closed for reads and recovers on the next issue', () => {
    const { store, dir } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    writeFileSync(join(dir, 'purge-confirmations.json'), '{not json');
    // No code validates against a corrupt file — fail closed.
    expect(store.consume(HASH_A, code, NOW)).toBe(false);
    expect(store.hasLiveCode(HASH_A, NOW)).toBe(false);
    // A fresh preview issues a usable code (the corrupt file holds
    // no tombstones, only codes — losing it loses nothing durable).
    const fresh = store.issue(HASH_A, 'person', NOW);
    expect(store.consume(HASH_A, fresh.code, NOW)).toBe(true);
  });

  it('persists across a restart: a fresh store on the same directory honours the live code', () => {
    const { store, dir } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    const store2 = new ConfirmationCodeStore({ dir });
    expect(store2.hasLiveCode(HASH_A, NOW)).toBe(true);
    expect(store2.consume(HASH_A, code, NOW)).toBe(true);
    expect(store.hasLiveCode(HASH_A, NOW)).toBe(false);
  });

  it('used and expired records are pruned on save, and the file never names an identifier', () => {
    const { store, dir } = makeStore();
    const { code } = store.issue(HASH_A, 'person', NOW);
    store.consume(HASH_A, code, NOW);
    const raw = readFileSync(join(dir, 'purge-confirmations.json'), 'utf8');
    expect(raw).not.toContain(code);
    expect(raw).not.toContain(HASH_A.slice(0, 8));
  });
});

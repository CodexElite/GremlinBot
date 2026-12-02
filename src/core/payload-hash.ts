import { createHash } from 'node:crypto';

/**
 * Canonical dashboard payload hash (Spec §5 D6, Addendum §A7).
 * Volatile fields are excluded from the hash so a render whose only change is
 * the last-updated timestamp (or relative-time / countdown text) does NOT
 * trigger a Discord edit. Volatile text is rendered at edit time, not compared.
 */
/**
 * Payload keys excluded from the hash: values that change on every
 * render but do not change what the dashboard says (timestamps,
 * relative-time and countdown text). Excluding them is what makes a
 * render that only ages the last-updated footer a no-op instead of a
 * Discord edit.
 */
export const VOLATILE_PAYLOAD_KEYS = new Set([
  'lastUpdated',
  'last_updated',
  'lastUpdatedAt',
  'relativeTime',
  'countdown',
  'countdownText',
]);

/**
 * Canonical form of a payload for hashing: object keys sorted
 * recursively, volatile keys dropped, arrays kept in order (a
 * reordered section IS a different payload). Primitives pass through.
 */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_PAYLOAD_KEYS.has(key)) continue;
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** SHA-256 hex of the canonical payload. Equal hashes mean equal stable content — the dispatcher skips the Discord edit. */
export function payloadHash(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

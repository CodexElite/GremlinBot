/**
 * Identifier scrubbing for JSON/text fields (Slice 5, P1-27).
 *
 * The purge search covers every field that can name an identifier,
 * not just the attribution columns — including JSON stored as text
 * (`audit_log.detail`, `settings.value`, outbox payloads). These
 * helpers walk a parsed JSON value and replace the identifier
 * wherever it appears as a substring of a string leaf, preserving
 * the surrounding structure: a note that says "call 555… about the
 * reschedule" keeps its meaning with the ID replaced, instead of
 * losing the whole row. Exact-substring replacement on snowflakes
 * (16–20 digits) cannot collide with ordinary text.
 */

/** Deep-replace `identifier` with `marker` in every string leaf. */
export function scrubIdentifier(value: unknown, identifier: string, marker: string): unknown {
  if (typeof value === 'string') {
    return value.split(identifier).join(marker);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubIdentifier(item, identifier, marker));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubIdentifier(entry, identifier, marker);
    }
    return out;
  }
  return value;
}

/** True when any string leaf of `value` contains `identifier`. */
export function containsIdentifier(value: unknown, identifier: string): boolean {
  if (typeof value === 'string') return value.includes(identifier);
  if (Array.isArray(value)) return value.some((item) => containsIdentifier(item, identifier));
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      containsIdentifier(entry, identifier),
    );
  }
  return false;
}

/** True when any string leaf of `value` EQUALS `identifier` exactly.
 * An exact leaf is how a person-only outbox job names its subject:
 * the job exists for that person, so the purge cancels it rather
 * than scrubbing it (P1-11). */
export function hasExactIdentifierLeaf(value: unknown, identifier: string): boolean {
  if (typeof value === 'string') return value === identifier;
  if (Array.isArray(value)) return value.some((item) => hasExactIdentifierLeaf(item, identifier));
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      hasExactIdentifierLeaf(entry, identifier),
    );
  }
  return false;
}

/** Escape `%` and `_` for a LIKE pattern (identifiers are digits,
 * but repository methods must stay safe for direct callers too). */
export function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, (ch) => `\\${ch}`);
}

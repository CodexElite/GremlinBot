import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

/** Qualified application identity used in validation and authenticated storage. */
export interface TwitchIdentity {
  clientId: string;
  broadcasterId: string;
}

const tokenPairSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
  scopes: z.array(z.string()).length(0),
});

/** Validated token pair. Never pass this object to status or logging. */
export type TokenPair = z.infer<typeof tokenPairSchema>;

/** Reject malformed provider replies without including their contents in the error. */
export function validateTokenPair(value: unknown): TokenPair {
  const parsed = tokenPairSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid Twitch token response');
  return parsed.data;
}

const envelopeSchema = z.tuple([
  z.literal(1),
  z.string(),
  z.string().regex(/^[0-9a-f]{24}$/),
  z.string().regex(/^[0-9a-f]{32}$/),
  z.string().regex(/^(?:[0-9a-f]{2})+$/),
]);

type Purpose = 'access' | 'refresh';

/** AES-GCM envelope codec. The version and grant context are authenticated, not merely labeled. */
export class TokenCipher {
  private readonly key: Buffer;

  constructor(
    private readonly keyId: string,
    key: Uint8Array,
    private readonly identity: TwitchIdentity,
  ) {
    if (key.byteLength !== 32 || !keyId)
      throw new Error('Invalid Twitch encryption key configuration');
    this.key = Buffer.from(key);
  }

  private aad(purpose: Purpose, generation: string): Buffer {
    return Buffer.from(
      JSON.stringify([
        1,
        this.keyId,
        this.identity.clientId,
        this.identity.broadcasterId,
        purpose,
        generation,
      ]),
    );
  }

  /** Seal one token with a fresh nonce and purpose-bound associated data. */
  seal(token: string, purpose: Purpose, generation: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(this.aad(purpose, generation));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return JSON.stringify([
      1,
      this.keyId,
      nonce.toString('hex'),
      cipher.getAuthTag().toString('hex'),
      ciphertext.toString('hex'),
    ]);
  }

  /** Fail closed on bad encoding, wrong key, swapped fields, grant mismatch or tampering. */
  open(value: string, purpose: Purpose, generation: string): string {
    try {
      const [, keyId, nonce, tag, ciphertext] = envelopeSchema.parse(JSON.parse(value));
      if (keyId !== this.keyId) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(nonce, 'hex'));
      decipher.setAAD(this.aad(purpose, generation));
      decipher.setAuthTag(Buffer.from(tag, 'hex'));
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'hex')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error('Twitch credential envelope could not be authenticated');
    }
  }
}

const rowSchema = z.object({
  access_token_encrypted: z.string(),
  refresh_token_encrypted: z.string(),
  expires_at: z.number(),
  scopes: z.string(),
});

/** Frozen schema adapter. A single SQL statement commits or replaces the entire pair. */
export class TwitchTokenStore {
  constructor(
    private readonly db: Database.Database,
    private cipher: TokenCipher,
  ) {}

  /** Detect a populated store without decrypting it, including a malformed row. */
  hasRecord(): boolean {
    return this.db.prepare('SELECT 1 FROM twitch_tokens WHERE id = 1').get() !== undefined;
  }

  /** Load only after the caller has validated the guard and restore/privacy gates. */
  load(generation: string): TokenPair | undefined {
    const raw: unknown = this.db.prepare('SELECT * FROM twitch_tokens WHERE id = 1').get();
    if (raw === undefined) return undefined;
    try {
      const row = rowSchema.parse(raw);
      return validateTokenPair({
        accessToken: this.cipher.open(row.access_token_encrypted, 'access', generation),
        refreshToken: this.cipher.open(row.refresh_token_encrypted, 'refresh', generation),
        expiresAt: row.expires_at,
        scopes: JSON.parse(row.scopes),
      });
    } catch {
      throw new Error('Twitch credential record could not be loaded');
    }
  }

  /** Persist ciphertext, expiry, and scopes together before exposing a replacement pair. */
  save(pair: TokenPair, generation: string, now: number): void {
    this.write(validateTokenPair(pair), generation, now, this.cipher);
  }

  /** Re-encrypt both fields atomically under the caller's credential exclusion boundary. */
  rotate(next: TokenCipher, generation: string, now: number): void {
    const pair = this.load(generation);
    if (pair === undefined) throw new Error('No Twitch credential record to rotate');
    this.write(pair, generation, now, next);
    this.cipher = next;
  }

  private write(pair: TokenPair, generation: string, now: number, cipher: TokenCipher): void {
    this.db
      .prepare(
        `
      INSERT INTO twitch_tokens (id, access_token_encrypted, refresh_token_encrypted, expires_at, scopes, updated_at)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        access_token_encrypted = excluded.access_token_encrypted,
        refresh_token_encrypted = excluded.refresh_token_encrypted,
        expires_at = excluded.expires_at, scopes = excluded.scopes, updated_at = excluded.updated_at
    `,
      )
      .run(
        cipher.seal(pair.accessToken, 'access', generation),
        cipher.seal(pair.refreshToken, 'refresh', generation),
        pair.expiresAt,
        JSON.stringify(pair.scopes),
        now,
      );
  }

  /** Remove all local token data while leaving the external revocation records intact. */
  clear(): void {
    clearRestoredTwitchTokens(this.db);
  }
}

/** Called under the existing restore marker before the marker can be cleared. */
export function clearRestoredTwitchTokens(db: Database.Database): void {
  db.prepare('DELETE FROM twitch_tokens').run();
}

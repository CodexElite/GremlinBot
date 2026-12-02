import pino, { type Logger as PinoLogger } from 'pino';

/**
 * Structured JSON logs to stdout (pino-style). Secrets are redacted by pattern
 * before they can reach a log line: object paths for known secret fields, plus
 * a text scrubber for Discord/Twitch token shapes that might appear in a
 * message string. Callers must still never log a secret intentionally.
 *
 * Redacted patterns:
 * - Discord bot tokens: 24+ base64 chars . 6 chars . 27+ chars
 * - Twitch / generic bearer tokens in `Authorization: Bearer …` text
 * - `client_secret=…`, `refresh_token=…`, `access_token=…` query/form text
 */
const SECRET_TEXT_PATTERNS: Array<[RegExp, string]> = [
  [/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g, '[REDACTED_TOKEN]'],
  [/Authorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer [REDACTED]'],
  [/(client_secret|refresh_token|access_token|token)=([^\s&"']+)/gi, '$1=[REDACTED]'],
  // P0-R15: encryption-key fields, explicitly — e.g. TOKEN_ENCRYPTION_KEY.
  [/(token_encryption_key|encryption_key|encryptionkey)=([^\s&"']+)/gi, '$1=[REDACTED]'],
  [/TOKEN_ENCRYPTION_KEY\s*[:=]\s*\S+/g, 'TOKEN_ENCRYPTION_KEY=[REDACTED]'],
];

export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** P0-R15: is this field name a secret, including encryption-key fields? */
export function isSecretFieldName(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.includes('token') ||
    lower.includes('secret') ||
    lower.includes('encryption') ||
    lower.endsWith('key') ||
    lower === 'authorization' ||
    lower === 'password'
  );
}

/** Scrub strings inside an arbitrary value (objects/arrays) before logging. */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value instanceof Error) {
    // P0-R15: Error message/stack are non-enumerable, so a plain
    // Object.entries() would lose them entirely. Preserve the useful,
    // sanitized message and stack instead of an empty object.
    return {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack === undefined ? undefined : redactText(value.stack),
    };
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretFieldName(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(entry);
      }
    }
    return out;
  }
  return value;
}

/** The process-wide logger type (pino). Obtain instances via `createLogger` / `getLogger` — never construct pino directly, or secrets bypass the scrubber. */
export type Logger = PinoLogger;

let loggerInstance: Logger | undefined;

/**
 * Create a logger whose output is scrubbed before it can reach a log
 * line: pino redacts known secret object paths, and every level method
 * is wrapped so free-text token shapes in strings are scrubbed too.
 * Callers must still never log a secret intentionally — redaction is
 * a safety net, not permission.
 */
export function createLogger(level = 'info', destination?: NodeJS.WritableStream): Logger {
  const options = {
    level,
    redact: {
      paths: [
        '*.token',
        '*.clientSecret',
        '*.client_secret',
        '*.refreshToken',
        '*.refresh_token',
        '*.accessToken',
        '*.access_token',
        '*.authorization',
        // P0-R15: encryption-key fields, explicitly.
        '*.tokenEncryptionKey',
        '*.token_encryption_key',
        '*.encryptionKey',
        '*.encryption_key',
        '*.encryptionkey',
        'req.headers.authorization',
      ],
      censor: '[REDACTED]',
    },
  };
  const base = destination === undefined ? pino(options) : pino(options, destination);
  // Wrap the level methods so free-text secrets in strings are scrubbed too.
  const wrap = (original: (...args: unknown[]) => void) => {
    return (...args: unknown[]) => {
      const scrubbed = args.map((arg) =>
        typeof arg === 'string' ? redactText(arg) : redactValue(arg),
      );
      (original as (...a: unknown[]) => void)(...scrubbed);
    };
  };
  const logger = base as unknown as Record<string, unknown>;
  // P0-R15: `trace` was previously unwrapped, so trace-level logging
  // bypassed the scrubber entirely. Wrap it like every other level.
  for (const method of ['info', 'warn', 'error', 'debug', 'fatal', 'trace'] as const) {
    const original = (base as unknown as Record<string, (...a: unknown[]) => void>)[method];
    if (typeof original === 'function') {
      logger[method] = wrap(original.bind(base));
    }
  }
  return base;
}

/**
 * The shared process logger (singleton). Level comes from `LOG_LEVEL`
 * (`info` when unset). Created once; every module uses this instance
 * so redaction is uniform.
 */
export function getLogger(): Logger {
  if (loggerInstance === undefined) {
    loggerInstance = createLogger(process.env['LOG_LEVEL'] ?? 'info');
  }
  return loggerInstance;
}

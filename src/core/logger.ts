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
];

export function redactText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Scrub strings inside an arbitrary value (objects/arrays) before logging. */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (
        lower.includes('token') ||
        lower.includes('secret') ||
        lower === 'authorization' ||
        lower === 'password'
      ) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(entry);
      }
    }
    return out;
  }
  return value;
}

export type Logger = PinoLogger;

let loggerInstance: Logger | undefined;

export function createLogger(level = 'info'): Logger {
  const base = pino({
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
        'req.headers.authorization',
      ],
      censor: '[REDACTED]',
    },
  });
  // Wrap child/info-style calls so free-text secrets are scrubbed too.
  const wrap = (original: (...args: unknown[]) => void) => {
    return (...args: unknown[]) => {
      const scrubbed = args.map((arg) =>
        typeof arg === 'string' ? redactText(arg) : redactValue(arg),
      );
      (original as (...a: unknown[]) => void)(...scrubbed);
    };
  };
  const logger = base as unknown as Record<string, unknown>;
  for (const method of ['info', 'warn', 'error', 'debug', 'fatal'] as const) {
    const original = (base as unknown as Record<string, (...a: unknown[]) => void>)[method];
    if (typeof original === 'function') {
      logger[method] = wrap(original.bind(base));
    }
  }
  return base;
}

export function getLogger(): Logger {
  if (loggerInstance === undefined) {
    loggerInstance = createLogger(process.env['LOG_LEVEL'] ?? 'info');
  }
  return loggerInstance;
}

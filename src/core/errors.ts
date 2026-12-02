/** Typed application errors. Every error carries a machine-readable code and a
 * plain-language message safe to show an admin. Never put a secret in `detail`. */
export class AppError extends Error {
  readonly code: string;
  readonly detail: Record<string, unknown> | undefined;
  constructor(code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
  }
}

/** Startup configuration is missing or malformed. The bot refuses to start. */
export class ConfigError extends AppError {
  constructor(message: string) {
    super('CONFIG_ERROR', message);
  }
}

/** Instance-lock ownership was lost (or could not be proven). Terminal for the run: the caller must stop publishing, never re-acquire. */
export class LockLostError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('LOCK_LOST', message, detail);
  }
}

/** The actor's tier may not perform this action. The message is safe to show the actor. */
export class NotAuthorizedError extends AppError {
  constructor(message = 'You are not authorized to perform this action.') {
    super('NOT_AUTHORIZED', message);
  }
}

/** Input failed validation (bad shape, bad value, or unregistered key). The message is safe to show the actor. */
export class ValidationError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, detail);
  }
}

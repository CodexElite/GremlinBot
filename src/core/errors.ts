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

export class ConfigError extends AppError {
  constructor(message: string) {
    super('CONFIG_ERROR', message);
  }
}

export class LockLostError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('LOCK_LOST', message, detail);
  }
}

export class NotAuthorizedError extends AppError {
  constructor(message = 'You are not authorized to perform this action.') {
    super('NOT_AUTHORIZED', message);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, detail);
  }
}

import type { Logger } from './logger.js';

/**
 * Shutdown manager (P0-R18) — critical shutdown integration.
 *
 * Problem it fixes: in the original `src/index.ts`, `shuttingDown` was
 * a `let` initialized only after the awaited Discord registration /
 * login, and `shutdown()` was a function declared after that. A timer
 * failure in the window before login completed (e.g. a heartbeat tick
 * firing while login was pending) hit the temporal dead zone for
 * `shuttingDown`, so the critical callback could not shut down cleanly.
 * The critical callback also did not mark ownership lost, so fatal
 * health and a non-zero exit were not guaranteed, and an OS heartbeat
 * failure only warned. Cleanup steps were not individually guarded, so
 * one throwing step could skip the rest and the process exit.
 *
 * This manager is created BEFORE any timer is registered and before
 * any awaited login, so its state is always initialized when a timer
 * callback fires. It guarantees:
 * - Idempotent shutdown: the first call wins; later calls are no-ops.
 * - Ownership is marked lost on a critical failure (`markLost`
 *   callback), so health is written fatal and the exit code is 1.
 * - Every cleanup step runs even if an earlier step throws — each
 *   step is individually guarded and logged.
 * - No healthy ownership is reported during shutdown: callers check
 *   `isShuttingDown` before reporting `lockOwned` (see index.ts
 *   `getStatus` / `writeHealth`).
 * - The exit code is 1 when ownership was lost, 0 otherwise.
 */
/** One cleanup step the shutdown manager runs, in order. Each step is individually guarded — one throwing step never skips the rest. */
export interface ShutdownStep {
  name: string;
  run: () => void | Promise<void>;
}

/** Options for `ShutdownManager`. The manager itself owns no resources — every dependency is injected, so tests can substitute fakes. */
export interface ShutdownManagerOptions {
  logger: Logger;
  /** Called first on a critical shutdown, to mark ownership lost. */
  markLost?: (reason: string) => void;
  /** Write fatal health (best effort, individually guarded). */
  writeFatalHealth?: () => void;
  /** Cleanup steps, each individually guarded. */
  steps: ShutdownStep[];
  /** True when ownership was lost (determines the exit code). */
  isLost: () => boolean;
  /** Process exit — injectable for tests; defaults to process.exit. */
  exit?: (code: number) => void;
}

/** Idempotent, fail-closed shutdown sequencing (see the module header). Create it before any timer or awaited login so its state always exists when a failure fires. */
export class ShutdownManager {
  private shuttingDown = false;
  private criticalShutdown = false;

  constructor(private readonly options: ShutdownManagerOptions) {}

  /** True once a shutdown has started; later `shutdown()` calls are no-ops. */
  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Run a graceful shutdown: mark ownership lost when critical, write
   * fatal health, run every cleanup step (each individually guarded),
   * then exit. The first call wins; later calls return immediately.
   * Exit code is 1 when ownership was lost or the shutdown was
   * critical, 0 otherwise.
   */
  async shutdown(reason: string, critical = false): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    // A critical shutdown exits non-zero even if ownership was not
    // (yet) marked lost — e.g. a fatal startup error before any lock
    // was acquired must not exit 0.
    if (critical) this.criticalShutdown = true;
    const { logger } = this.options;
    logger.info({ reason, critical }, 'graceful shutdown started');
    if (critical) {
      try {
        this.options.markLost?.(reason);
      } catch (error) {
        logger.error({ error }, 'failed to mark ownership lost on critical shutdown');
      }
    }
    if (this.options.writeFatalHealth) {
      try {
        this.options.writeFatalHealth();
      } catch (error) {
        logger.error({ error }, 'failed to write fatal health on shutdown');
      }
    }
    for (const step of this.options.steps) {
      try {
        await step.run();
      } catch (error) {
        logger.error({ step: step.name, error }, 'shutdown cleanup step failed; continuing');
      }
    }
    const code = this.options.isLost() || this.criticalShutdown ? 1 : 0;
    logger.info({ reason, code }, 'graceful shutdown complete');
    (this.options.exit ?? process.exit)(code);
  }
}

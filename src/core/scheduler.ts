import type { Logger } from './logger.js';

/** Minimal interval-job scheduler (Spec §3). Phase 0 jobs: instance-lock
 * heartbeat and health-signal refresh. Future modules register their own
 * jobs here; the scheduler never knows what a job does.
 *
 * Fail-closed behaviour (P0-R13): a job failure — synchronous throw or
 * asynchronous rejection — is caught and logged, never an uncaught
 * exception. For a job marked `critical`, the failure is also reported
 * once to `onCriticalFailure`; the caller decides the fail-closed
 * response (for the instance-lock heartbeat in `src/index.ts`, that is
 * a terminal shutdown — a bot that cannot prove ownership must not
 * keep publishing). Non-critical jobs log and continue on the next tick.
 * The critical callback is invoked at most once per job, so a failing
 * critical job does not spam shutdown attempts every interval. */
/**
 * One interval job. `critical` jobs report a failure once to
 * `onCriticalFailure`; the caller decides the fail-closed response.
 * The scheduler never knows what a job does.
 */
export interface ScheduledJob {
  name: string;
  intervalMs: number;
  run: () => void | Promise<void>;
  critical?: boolean;
}

/**
 * Minimal interval-job scheduler (see the module header). Timers are
 * created on `register()` and start firing immediately — `start()`
 * only flips the started flag — so register jobs only once their
 * dependencies exist. Timers are `unref()`d: they never keep the
 * process alive on their own.
 */
export class Scheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly criticalReported = new Set<string>();
  private started = false;

  constructor(
    private readonly logger: Logger,
    private readonly onCriticalFailure?: (jobName: string, error: unknown) => void,
  ) {}

  /**
   * Register a job and start its interval immediately. Throws on a
   * duplicate name — job names are the identity used for critical
   * reporting, so two jobs must never share one. A job failure is
   * caught and logged, never an uncaught exception; a critical job's
   * failure is also reported once via `onCriticalFailure`.
   */
  register(job: ScheduledJob): void {
    if (this.timers.has(job.name)) {
      throw new Error(`Scheduler: duplicate job name "${job.name}".`);
    }
    const timer = setInterval(() => {
      // P0-R13: `Promise.resolve(job.run())` does NOT catch a synchronous
      // throw — `job.run()` is evaluated before `Promise.resolve` is
      // called. Evaluating inside `.then()` (with a try/catch for the
      // synchronous path) catches both sync throws and async rejections.
      void (async () => {
        try {
          await Promise.resolve().then(() => job.run());
        } catch (error) {
          this.logger.error({ job: job.name, error }, 'scheduled job failed');
          if (job.critical === true && !this.criticalReported.has(job.name)) {
            this.criticalReported.add(job.name);
            this.onCriticalFailure?.(job.name, error);
          }
        }
      })();
    }, job.intervalMs);
    timer.unref();
    this.timers.set(job.name, timer);
  }

  /** Mark the scheduler started. Timers already fire from `register()`; this only records state for `isStarted`. */
  start(): void {
    this.started = true;
  }

  /** Stop all timers. Jobs registered after a stop still create timers — callers must not register after stopping. */
  stop(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    this.started = false;
  }

  /** True after `start()` until `stop()`. Does not mean any timer is currently firing. */
  get isStarted(): boolean {
    return this.started;
  }
}

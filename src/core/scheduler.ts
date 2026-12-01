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
export interface ScheduledJob {
  name: string;
  intervalMs: number;
  run: () => void | Promise<void>;
  critical?: boolean;
}

export class Scheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly criticalReported = new Set<string>();
  private started = false;

  constructor(
    private readonly logger: Logger,
    private readonly onCriticalFailure?: (jobName: string, error: unknown) => void,
  ) {}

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

  start(): void {
    this.started = true;
  }

  stop(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    this.started = false;
  }

  get isStarted(): boolean {
    return this.started;
  }
}

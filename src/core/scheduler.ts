import type { Logger } from './logger.js';

/** Minimal interval-job scheduler (Spec §3). Phase 0 jobs: instance-lock
 * heartbeat and health-signal refresh. Future modules register their own
 * jobs here; the scheduler never knows what a job does. */
export interface ScheduledJob {
  name: string;
  intervalMs: number;
  run: () => void | Promise<void>;
}

export class Scheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private started = false;

  constructor(private readonly logger: Logger) {}

  register(job: ScheduledJob): void {
    if (this.timers.has(job.name)) {
      throw new Error(`Scheduler: duplicate job name "${job.name}".`);
    }
    const timer = setInterval(() => {
      Promise.resolve(job.run()).catch((error: unknown) => {
        this.logger.error({ job: job.name, error }, 'scheduled job failed');
      });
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

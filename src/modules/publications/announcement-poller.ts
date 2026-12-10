import { LockLostError } from '../../core/errors.js';
import type { SettingsService } from '../../config/settings-service.js';
import {
  announcementDispatchEnabled,
  type AnnouncementDispatcher,
} from './announcement-dispatcher.js';

/**
 * Scheduler-facing announcement polling (Issue #40 QA).
 *
 * The scheduler ticks on a plain interval with no single-flight
 * protection, so this poller coalesces overlapping ticks: while one
 * poll is queued on the shared executor or running, later ticks are
 * skipped instead of accumulating queued work that could start sends
 * after the owner disables collection. The activation gate itself is
 * rechecked inside the executor turn (see `AnnouncementDispatcher.poll`),
 * so a poll queued before disablement still cannot claim work.
 *
 * Each poll's transport lifetime is bounded by an abort timeout. A
 * timeout never proves non-delivery and never marks ownership lost:
 * the durable claim stays `dispatching` with its send-start evidence
 * and reconciles on a later poll or through owner-only read-only
 * recovery. The bound also caps shutdown drain, which waits on the
 * same shared executor.
 */
export class AnnouncementPoller {
  private active = false;

  constructor(
    private readonly options: {
      dispatcher: Pick<AnnouncementDispatcher, 'poll'>;
      settings: Pick<SettingsService, 'get'>;
      isConnected: () => boolean;
      onLockLost: () => void;
      timeoutMs?: number;
    },
  ) {}

  async tick(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      await this.options.dispatcher.poll(
        AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
        () => this.options.isConnected() && announcementDispatchEnabled(this.options.settings),
      );
    } catch (error) {
      if (error instanceof LockLostError) {
        this.options.onLockLost();
        return;
      }
      throw error;
    } finally {
      this.active = false;
    }
  }
}

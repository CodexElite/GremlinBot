/**
 * Injected clock (Spec §9). Time-dependent logic never reads the wall clock
 * directly — a clock is injected, so tests are deterministic. Production
 * code passes `systemClock`; tests pass `{ now: () => fixedMs }`.
 */
export interface Clock {
  /** Wall-clock time in UTC epoch milliseconds. */
  now(): number;
}

/** The production clock: the real wall clock. */
export const systemClock: Clock = {
  now: () => Date.now(),
};

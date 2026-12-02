/**
 * Injected clock (Spec §9). Time-dependent logic never reads the wall clock
 * directly — a clock is injected, so tests are deterministic. Production
 * code passes `systemClock`; tests pass `{ now: () => fixedMs }`.
 */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

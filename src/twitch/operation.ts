/** Await an adapter without letting a lost response own the caller indefinitely. */
export async function runTwitchOperation<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  cancel?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal =
    cancel === undefined ? controller.signal : AbortSignal.any([controller.signal, cancel]);
  if (signal.aborted || timeoutMs <= 0) throw new Error('Twitch operation canceled');
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  let abort = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('Twitch operation canceled or timed out'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    // Promise.race observes late rejection, while the adapter gets an explicit
    // signal to abort any work it owns. A late result never reenters the caller.
    return await Promise.race([interrupted, work(signal)]);
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

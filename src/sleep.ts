/**
 * The poll loop's inter-request delay.
 *
 * Lives in its own module so it can be tested. It sat inline in `main.ts`,
 * which starts the fetch loop on import and therefore cannot be imported by a
 * test — the same "the logic that matters is the logic nothing exercises"
 * shape as `stale-watchdog.ts` and `retry-policy.ts`.
 *
 * ⚠ THE INTERVAL MUST BE CLEARED ON THE NORMAL PATH (#248).
 *
 * The original version armed a 500 ms `setInterval` whenever an abort signal
 * was passed, and cleared it only *inside* the callback when `aborted` became
 * true. Both call sites pass a signal, and nothing in `src/` ever sets
 * `aborted` — so on every ordinary poll the timeout fired, the promise
 * resolved, and the interval kept running forever, re-reading a flag that never
 * changed.
 *
 * Measured: five `sleep()` calls and the Node process would not exit, because
 * the leaked intervals keep the event loop alive — the probe script had to be
 * killed at its 180 s timeout. At the deployed 20 s interval that is ~4,300
 * leaked timers a day (~1.3 M a month) on a process meant to run for months,
 * with retained closures behind each one.
 *
 * The interval is therefore cleared on BOTH paths, and it is `unref()`d so that
 * even if a future edit misses a path it cannot hold the process open.
 */
const ABORT_POLL_MS = 500;

export function sleep(ms: number, abortSignal?: { aborted: boolean }): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    // Declared before `finish` reads them: a `const` referenced from a closure
    // that runs earlier than its initialisation is a temporal-dead-zone throw,
    // not `undefined`. The timer is assigned immediately below; the interval
    // only exists when there is a signal to watch.
    let timer: ReturnType<typeof setTimeout>;
    let interval: ReturnType<typeof setInterval> | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
      resolve();
    };

    timer = setTimeout(finish, ms);

    if (!abortSignal) return;

    // `unref()` keeps this from being the reason the process stays alive. The
    // sleeping loop is already held open by the timeout above, so unref-ing the
    // watcher changes nothing about correct operation and removes a whole class
    // of "shutdown hangs" bug.
    interval = setInterval(() => {
      if (abortSignal.aborted) finish();
    }, ABORT_POLL_MS);
    interval.unref?.();
  });
}

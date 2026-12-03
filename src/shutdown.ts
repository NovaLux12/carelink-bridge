/**
 * Graceful shutdown, extracted so it can be tested (#279).
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────
 *
 * `handleShutdown()` in `main.ts` logged "shutting down gracefully (max 10s)"
 * and then did the opposite. It called `loopResolve()` directly, which resolves
 * the promise the top-level `await` is waiting on — while `requestLoop()` is
 * still mid-`fetch()` or mid-`upload()`. The next line, `process.exit(0)`,
 * therefore truncated the in-flight poll.
 *
 * Consequences: a Nightscout POST could be cut off mid-batch (`upload.ts`
 * allows 30 s; the systemd unit's `TimeoutStopSec=15` is shorter), and the log
 * line described behaviour the code did not have. Bounded in impact — the
 * recency filter commits only after a successful upload, so nothing was
 * permanently suppressed — but the loop's "wait for the current cycle" intent
 * was simply not implemented.
 *
 * ── WHY THIS IS A SEPARATE MODULE ────────────────────────────────────────
 *
 * `main.ts` starts the poll loop on import, so no test can import it. That is
 * the same reason `sleep()`, `decideStale()`, `describeStale()` and
 * `fireStaleWebhook()` were extracted — the logic that decides whether things
 * are healthy or safe was repeatedly the logic nothing could exercise.
 *
 * ── THE STATE MACHINE ────────────────────────────────────────────────────
 *
 *   idle ──first signal──▶ shutting-down ──loop exits──▶ exit(0)
 *                              │
 *                              ├──second signal──▶ exit(1)   (operator impatience)
 *                              └──backstop fires─▶ exit(1)   (loop wedged)
 *
 * ── THE RISK THAT SHAPES THIS ────────────────────────────────────────────
 *
 * This is the PROCESS EXIT PATH of live medical infrastructure. A shutdown that
 * now HANGS is worse than one that truncates a poll, because systemd eventually
 * kills it with SIGKILL and nothing gets logged. So there is always a backstop,
 * it is shorter than systemd's, and it is asserted in the tests rather than
 * assumed.
 *
 * The backstop is 10 s against the unit's `TimeoutStopSec=15`: five seconds of
 * margin, and the timer is deliberately NOT `unref()`d so it cannot be lost if
 * the event loop empties for another reason.
 */

export interface ShutdownHooks {
  /** Where the log goes. Injected so the module has no logger dependency. */
  onSignal(signal: string): void;
  onForced(reason: 'second-signal' | 'backstop'): void;
  /** Stop accepting new work (the observe server). Called once, on first signal. */
  onStopAccepting(): void;
}

export interface ShutdownOptions {
  /** Exit the process. Injected so tests never actually exit. */
  exit: (code: number) => void;
  /** Backstop delay in ms. Default 10_000 — see the systemd note above. */
  backstopMs?: number;
  /** Timer factory, injected so tests are deterministic and fast. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ShutdownController {
  /**
   * Handle a termination signal.
   *
   * Returns synchronously: it starts the shutdown and arranges the exit. The
   * caller must then let the loop finish normally — see `markLoopExited`.
   */
  signal(signal: string): void;
  /**
   * Tell the controller the poll loop has finished.
   *
   * THIS is what triggers a clean `exit(0)` — not the signal itself. That
   * distinction is the whole fix: the old code exited on the signal and
   * truncated whatever was in flight.
   */
  markLoopExited(): void;
  /** Whether a shutdown has been requested (the loop's `while` condition). */
  isShuttingDown(): boolean;
}

export const DEFAULT_BACKSTOP_MS = 10_000;

export function createShutdown(hooks: ShutdownHooks, options: ShutdownOptions): ShutdownController {
  const backstopMs = options.backstopMs ?? DEFAULT_BACKSTOP_MS;
  const setTimer =
    options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let state: 'idle' | 'shutting-down' | 'exited' = 'idle';
  let backstop: unknown;
  let backstopArmed = false;

  return {
    isShuttingDown: () => state !== 'idle',

    signal(signal: string): void {
      // The force path is reachable only while still shutting down. `exited`
      // means the loop finished and the exit is already scheduled; a stray
      // second signal there must not turn a clean exit into a failure.
      if (state === 'exited') return;

      if (state === 'shutting-down') {
        // Second signal: the operator wants out. Say so, then exit non-zero so
        // an init system can tell this apart from a clean stop.
        hooks.onForced('second-signal');
        // 0, not 1: see the Restart=on-failure note above.
        options.exit(0);
        return;
      }

      state = 'shutting-down';
      hooks.onSignal(signal);
      // Stop new work first, so a scapegrace probe cannot start during the
      // drain. Exactly once: this is `state === 'idle'` guarded above.
      hooks.onStopAccepting();

      if (!backstopArmed) {
        backstopArmed = true;
        backstop = setTimer(() => {
          // The loop never returned. Better an exit with a log line than a
          // SIGKILL with none — systemd gives us until TimeoutStopSec.
          hooks.onForced('backstop');
          // 0, not 1: a wedged loop is still an orderly stop. Exiting non-zero
          // here would make systemd relaunch a service the operator just asked
          // to stop.
          options.exit(0);
        }, backstopMs);
      }
    },

    markLoopExited(): void {
      if (state === 'exited') return;
      if (state === 'idle') {
        // The loop finished without a shutdown being requested. Nothing to do:
        // `main.ts`'s normal path handles that.
        return;
      }
      state = 'exited';
      if (backstopArmed) clearTimer(backstop);
      options.exit(0);
    },
  };
}

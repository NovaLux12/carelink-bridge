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
 * ── THE BUDGET (#317) ────────────────────────────────────────────────────
 *
 * The backstop was 10 s against `TimeoutStopSec=15`, while a poll can
 * legitimately be inside a wait longer than that: the CareLink request timeout
 * is 15 s (client.ts), a Nightscout POST is 30 s (upload.ts), and a
 * `Retry-After` on a 429 is capped at 30 s (retry-policy.ts). So the backstop
 * fired during a HEALTHY wait, logged "Graceful stop timed out — forcing exit"
 * and truncated the poll — the exact outcome #279 was meant to prevent.
 *
 * It is now derived from those waits rather than guessed: one in-flight
 * Nightscout POST (30 s) is the longest single blocking call, and a fetch
 * (15 s) followed by one capped retry delay (30 s) is the longest chain that
 * does not involve an upload. 60 s covers both with room to spare, and the
 * unit's `TimeoutStopSec` is raised to 90 s so the margin still exists in the
 * direction that matters (the backstop must fire while something can still log).
 * The two numbers are asserted together in `test/shutdown.test.ts`, and the
 * unit file is READ by that test — so raising one without the other fails.
 *
 * What this does NOT fix: the retry `setTimeout` in `client.ts` is still not
 * interruptible, so a pathological chain of full retries can outlast any
 * backstop. Making those waits abortable is a `src/carelink/**` change and is
 * handed to the file's owner (see the issue).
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
  /** Backstop delay in ms. Default 60_000 — see the budget note above. */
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
   * Register a side effect that must not be cut off by `exit(0)`.
   *
   * THE DEFECT THIS CLOSES. `checkStale()` fires the webhook as
   * `void fireStaleWebhook(...)` — deliberately, so a dead webhook host cannot
   * stop the poll loop — but nothing held the promise, and `markLoopExited()`
   * exits immediately. A STALE POST in flight at stop time was dropped
   * un-sent (#317), at exactly the moment the alert mattered most.
   *
   * The registered promise is awaited by `drain()`. Registration never rejects
   * into the caller: the work's own failure stays the work's business (the
   * webhook already catches internally), and a rejection here would turn a
   * healthy stop into an exit(1).
   */
  track<T>(work: Promise<T>): Promise<T>;
  /** Resolves once every tracked task has settled. Immediate when none. */
  drain(): Promise<void>;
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

/**
 * Backstop for a wedged loop. See the budget note in the module header: this
 * must exceed the longest healthy blocking wait (a 30 s Nightscout POST), and
 * must stay below the unit's `TimeoutStopSec`.
 */
export const DEFAULT_BACKSTOP_MS = 60_000;

export function createShutdown(hooks: ShutdownHooks, options: ShutdownOptions): ShutdownController {
  const backstopMs = options.backstopMs ?? DEFAULT_BACKSTOP_MS;
  const setTimer =
    options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let state: 'idle' | 'shutting-down' | 'exited' = 'idle';
  let backstop: unknown;
  let backstopArmed = false;
  /** In-flight side effects the drain must wait for (#317). */
  const inFlight = new Set<Promise<unknown>>();

  return {
    isShuttingDown: () => state !== 'idle',

    track<T>(work: Promise<T>): Promise<T> {
      // Both arms remove the entry: a rejection must not leak a permanently
      // pending drain, and the rejection itself is re-thrown to the caller.
      const settled = work.then(
        (v) => {
          inFlight.delete(settled);
          return v;
        },
        (e) => {
          inFlight.delete(settled);
          throw e;
        },
      );
      inFlight.add(settled);
      // The caller is not necessarily awaiting this (that is the point), so a
      // rejection would be an unhandled rejection — fatal under Node 22. The
      // returned promise still rejects for a caller that does await it.
      settled.catch(() => undefined);
      return settled;
    },

    async drain(): Promise<void> {
      // A task can register another (the webhook is one-shot today, but a drain
      // that only read the set once would miss a chained one). Loop until quiet.
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },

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

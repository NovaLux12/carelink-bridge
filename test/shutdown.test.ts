import { describe, it, expect, vi } from 'vitest';
import { createShutdown, DEFAULT_BACKSTOP_MS } from '../src/shutdown.js';

/**
 * `handleShutdown()` logged "shutting down gracefully (max 10s)" and then exited
 * immediately, truncating the in-flight poll (#279).
 *
 * The defect was the ORDERING: it resolved the top-level promise from the signal
 * handler, so `process.exit(0)` raced the poll instead of following it. A
 * Nightscout POST can take 30 s; the systemd unit allows 15.
 *
 * The state machine now is:
 *
 *   idle --signal--> shutting-down --loop exits--> exit(0)
 *                          |--second signal--> exit(1)
 *                          `--backstop--> exit(1)
 *
 * The risk that shapes every test here: this is the process exit path of live
 * medical infrastructure. A stop that HANGS is worse than one that truncates a
 * poll, because systemd then SIGKILLs with nothing logged. So the backstop is
 * always armed and always asserted.
 */
function harness(backstopMs = 10_000) {
  const exit = vi.fn();
  let fireBackstop: (() => void) | null = null;
  const clearTimer = vi.fn();
  const controller = createShutdown(
    {
      onSignal: vi.fn(),
      onForced: vi.fn(),
      onStopAccepting: vi.fn(),
    },
    {
      exit,
      backstopMs,
      setTimer: (fn) => {
        fireBackstop = fn;
        return 'timer-1';
      },
      clearTimer,
    },
  );
  return { controller, exit, clearTimer, fireBackstop: () => fireBackstop?.() };
}

describe('graceful stop waits for the loop to finish (#279)', () => {
  it('does NOT exit when the signal arrives — only when the loop exits', () => {
    // The defect in one assertion: the old code called process.exit here.
    const h = harness();
    h.controller.signal('SIGTERM');
    expect(h.exit).not.toHaveBeenCalled();

    h.controller.markLoopExited();
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('reports shutting-down to the loop immediately, so it can stop', () => {
    const h = harness();
    expect(h.controller.isShuttingDown()).toBe(false);
    h.controller.signal('SIGTERM');
    expect(h.controller.isShuttingDown()).toBe(true);
  });

  it('stops accepting work exactly once, on the first signal', () => {
    const h = harness();
    const stop = vi.fn();
    // Rebuild with a spied hook.
    const c = createShutdown(
      { onSignal: vi.fn(), onForced: vi.fn(), onStopAccepting: stop },
      { exit: vi.fn(), setTimer: () => 't', clearTimer: vi.fn() },
    );
    c.signal('SIGTERM');
    c.signal('SIGTERM');
    expect(stop).toHaveBeenCalledTimes(1);
    void h;
  });
});

describe('the forced paths exist so a stop can never hang (#279)', () => {
  it('a second signal exits 0, because the unit restarts on FAILURE only', () => {
    // `Restart=on-failure` in the systemd unit. A non-zero exit during a stop
    // would be read as a crash and relaunch the service — the opposite of what
    // `systemctl stop` asked for, and a restart loop if the stop repeats.
    const h = harness();
    h.controller.signal('SIGTERM');
    h.controller.signal('SIGTERM');
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('the backstop fires if the loop never returns', () => {
    // The scenario that matters: the loop is wedged mid-upload and never sees
    // `isShuttingDown()`. An exit with a log line beats a SIGKILL with none.
    const h = harness(50);
    h.controller.signal('SIGTERM');
    expect(h.exit).not.toHaveBeenCalled();
    h.fireBackstop();
    // Also 0 — a wedged loop is still an orderly stop, not a failure.
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it('a clean exit cancels the backstop', () => {
    // Otherwise a stopped-but-finished process would still be killed by its own
    // timer, turning a clean exit into a failure code.
    const h = harness();
    h.controller.signal('SIGTERM');
    h.controller.markLoopExited();
    expect(h.clearTimer).toHaveBeenCalled();
  });

  it('a stray signal after the loop exited does not turn exit(0) into exit(1)', () => {
    const h = harness();
    h.controller.signal('SIGTERM');
    h.controller.markLoopExited();
    h.controller.signal('SIGTERM');
    // Still exactly one exit, and it was the clean one.
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(0);
  });
});

describe('the backstop is shorter than the unit it runs under (#279)', () => {
  it('is 10s, against the unit\'s TimeoutStopSec=15', () => {
    // The margin is what makes the backstop useful: it must fire BEFORE systemd
    // loses patience, or the log line it exists to write never appears.
    expect(DEFAULT_BACKSTOP_MS).toBe(10_000);
    expect(DEFAULT_BACKSTOP_MS).toBeLessThan(15_000);
  });
});

describe('no signal is not a shutdown (#279)', () => {
  it('does nothing when the loop exits with no signal pending', () => {
    // A normal end of the loop is main.ts's business, not the controller's —
    // exiting here would mask a fatal path behind a clean-looking exit(0).
    const h = harness();
    h.controller.markLoopExited();
    expect(h.exit).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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
  let armedMs: number | null = null;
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
      setTimer: (fn, ms) => {
        fireBackstop = fn;
        armedMs = ms;
        return 'timer-1';
      },
      clearTimer,
    },
  );
  return {
    controller,
    exit,
    clearTimer,
    fireBackstop: () => fireBackstop?.(),
    armedMs: () => armedMs,
  };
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

describe('the backstop covers the real wait budget (#317)', () => {
  it('is longer than a 30s Nightscout POST — a healthy wait must not be cut off', () => {
    // The 10 s backstop fired during a perfectly healthy in-flight upload: the
    // POST's own timeout is 30 s (src/nightscout/upload.ts) and a CareLink
    // request is 15 s. Truncating that poll is exactly what #279 existed to
    // prevent, so the backstop must exceed the longest blocking call.
    expect(DEFAULT_BACKSTOP_MS).toBeGreaterThan(30_000);
    expect(DEFAULT_BACKSTOP_MS).toBe(60_000);
  });

  it('a healthy 30 s wait is still running when the timer is armed at the DEFAULT', () => {
    // The concrete regression: at the old default the backstop fired at 10 s,
    // mid-POST. With the default armed, the wait a 30 s upload represents must
    // still be inside the window.
    const h = harness(DEFAULT_BACKSTOP_MS);
    h.controller.signal('SIGTERM');
    expect(h.armedMs()!).toBeGreaterThan(30_000);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it('is shorter than the unit it runs under, and the unit FILE says so too', () => {
    // The margin is what makes the backstop useful: it must fire BEFORE systemd
    // loses patience, or the log line it exists to write never appears. The
    // unit is read rather than quoted, so raising TimeoutStopSec alone — or the
    // backstop alone — fails here instead of in production.
    const unit = readFileSync(
      path.resolve(__dirname, '..', 'deploy', 'systemd', 'carelink-bridge.service'),
      'utf8',
    );
    const match = /^TimeoutStopSec=(\d+)$/m.exec(unit);
    expect(match, 'the unit must declare TimeoutStopSec').not.toBeNull();
    const unitMs = Number(match![1]) * 1000;
    expect(unitMs).toBeGreaterThan(DEFAULT_BACKSTOP_MS);
    // Room to log the forced-exit line and for the exit itself.
    expect(unitMs - DEFAULT_BACKSTOP_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('the Docker deploy path carries a stop grace above the backstop too', () => {
    // Docker's default stop grace is 10 s, against a 60 s backstop and a 30 s
    // Nightscout POST: #317's truncation was live on the primary Docker path
    // while the systemd unit was already raised. Pin the artefact values.
    const root = path.resolve(__dirname, '..');
    const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^STOPSIGNAL SIGTERM$/m);
    const compose = readFileSync(path.join(root, 'deploy', 'nightscout-docker-compose.yml'), 'utf8');
    const match = /^\s+stop_grace_period:\s*(\d+)s\s*$/m.exec(compose);
    expect(match, 'the compose bridge service must declare stop_grace_period').not.toBeNull();
    const graceMs = Number(match![1]) * 1000;
    expect(graceMs).toBeGreaterThan(DEFAULT_BACKSTOP_MS);
    expect(graceMs - DEFAULT_BACKSTOP_MS).toBeGreaterThanOrEqual(10_000);
    const readme = readFileSync(path.join(root, 'deploy', 'README.md'), 'utf8');
    expect(readme).toContain('--stop-timeout 90');
  });
});

describe('an in-flight side effect is drained before exit (#317)', () => {
  it('waits for a tracked webhook POST instead of exiting underneath it', async () => {
    // `void fireStaleWebhook(...)` left the promise unheld, so a STALE POST in
    // flight at stop time was dropped by exit(0) — the alert lost at exactly
    // the moment it mattered.
    const h = harness();
    let finished = false;
    let release!: () => void;
    const work = new Promise<void>((resolve) => {
      release = () => {
        finished = true;
        resolve();
      };
    });
    h.controller.track(work);

    let drained = false;
    const drainedPromise = h.controller.drain().then(() => {
      drained = true;
    });

    // Give the microtask queue a turn: an unheld promise would already be gone.
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(h.exit).not.toHaveBeenCalled();

    release();
    await drainedPromise;
    expect(finished).toBe(true);
    expect(drained).toBe(true);
  });

  it('drains immediately when nothing is in flight', async () => {
    const h = harness();
    await expect(h.controller.drain()).resolves.toBeUndefined();
  });

  it('a REJECTED side effect still settles the drain and does not become unhandled', async () => {
    // The webhook already catches internally, but a drain that hung on a
    // rejection would wedge the shutdown, and an unhandled rejection is fatal
    // under Node 22.
    const h = harness();
    const failed = h.controller.track(Promise.reject(new Error('webhook down')));
    await expect(failed).rejects.toThrow('webhook down');
    await expect(h.controller.drain()).resolves.toBeUndefined();
    expect(h.exit).not.toHaveBeenCalled();
  });

  it('main.ts awaits the drain before it marks the loop exited', () => {
    // Wiring assertion: the drain exists in shutdown.ts, but it only helps if
    // the loop calls it. `main.ts` cannot be imported (it starts the loop), so
    // this is a source check — the same technique `test/last-alarm.test.ts`
    // uses for the alarm/treatments contract.
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const drainAt = main.indexOf('await shutdown.drain()');
    const markAt = main.indexOf('shutdown.markLoopExited()');
    expect(drainAt).toBeGreaterThan(-1);
    expect(markAt).toBeGreaterThan(drainAt);
    expect(main).toMatch(/shutdown\.track\(fireStaleWebhook\(/);
    expect(main).not.toMatch(/void fireStaleWebhook\(/);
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

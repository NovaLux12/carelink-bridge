import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * `sleep()` armed a 500 ms `setInterval` on every poll and cleared it only
 * inside the callback, when `aborted` became true — which nothing in `src/` ever
 * sets. Every ordinary poll therefore leaked one interval for the life of the
 * process (#248).
 *
 * ⚠ THE ASSERTION IS "THE PROCESS EXITS", NOT "N TIMERS REMAIN".
 *
 * A live-handle count cannot see this defect: `setInterval` keeps the event loop
 * alive, but an implementation that `unref()`s it looks identical to a leaking
 * one by that measure. The observable symptom is that the process never
 * terminates, so that is what is tested — in a SUBPROCESS, because in this one
 * the vitest runner keeps its own handles and the check would be meaningless.
 *
 * Measured against the two implementations: the original hangs until killed
 * (exit 124 under `timeout`), the fixed one exits 0.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const sleepModule = path.join(here, '..', 'src', 'sleep.ts');

/** A child that runs five plain `sleep()` calls and then returns from main. */
const PROBE = `
import { sleep } from ${JSON.stringify(sleepModule)};
const signal = { aborted: false };
for (let i = 0; i < 5; i++) await sleep(5, signal);
console.log('done');
`;

describe('sleep() does not leak a timer per poll (#248)', () => {
  it('lets the process exit after five uninterrupted sleeps', () => {
    // 15 s is far longer than five 5 ms sleeps plus interpreter startup. A hang
    // here is the defect: the leaked interval is holding the loop open.
    let out = '';
    let status = 0;
    try {
      out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', PROBE], {
        encoding: 'utf8',
        timeout: 15_000,
      });
    } catch (e) {
      const err = e as { status?: number | null; signal?: string; stdout?: string };
      status = err.status ?? -1;
      out = err.stdout ?? '';
      throw new Error(
        `child did not exit cleanly (status=${String(status)}, signal=${String(err.signal)}) — ` +
          `a leaked timer is keeping the event loop alive. stdout: ${out}`,
      );
    }
    expect(out).toContain('done');
  }, 25_000);

  it('resolves early when the signal aborts', async () => {
    const { sleep } = await import('../src/sleep.js');
    const signal = { aborted: false };
    const started = Date.now();
    const p = sleep(10_000, signal);
    setTimeout(() => {
      signal.aborted = true;
    }, 10);
    await p;
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

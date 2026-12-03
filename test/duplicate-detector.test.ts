import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * `scripts/find-duplicate-treatments.mjs` — the detector for issue #226.
 *
 * #226 was written to clean up a duplicate backlog. When re-checked the backlog
 * was gone, but that was not evidence the code was safe: it only meant no
 * drain-boundary event had occurred since. A later, more careful query found one
 * duplicate the first check missed — because grouping on `identifier` cannot see
 * it BY DEFINITION: the duplicates are exactly the pairs with different ids.
 *
 * So the tool is a detector, never a cleaner. These tests pin the two properties
 * that make it safe to run against live medical data:
 *
 *   1. it deletes nothing, and
 *   2. it refuses to guess — bad config or bad responses exit 2, not 0.
 */
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'find-duplicate-treatments.mjs');

function run(env: Record<string, string> = {}, args: string[] = []) {
  try {
    const out = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('the duplicate detector is read-only and refuses to guess (#226)', () => {
  it('exits 2 when the Nightscout URL is missing, rather than doing nothing quietly', () => {
    const r = run({ NS: '', WEBSITE_HOSTNAME: '', NIGHTSCOUT_HOST: '' });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/Set NS/i);
  });

  it('exits 2 when the API secret is missing', () => {
    const r = run({ NS: 'https://example.invalid', API_SECRET: '' });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/API_SECRET/i);
  });

  it('exits 2 on an unreachable host rather than reporting "no duplicates"', () => {
    // The dangerous failure for a monitor: a network error must not read as
    // "clean". Exit 2 is distinct from exit 0 (none) and exit 1 (found).
    const r = run(
      { NS: 'http://127.0.0.1:1', API_SECRET: 'x' },
      ['--window', '60'],
    );
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/Could not reach|HTTP/i);
  });

  it('rejects a non-numeric window instead of silently using NaN', () => {
    const r = run({ NS: 'https://example.invalid', API_SECRET: 'x' }, ['--window', 'soon']);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/window/i);
  });

  it('has no delete path at all', async () => {
    // The strongest guarantee this tool can offer: the verb simply is not in it.
    // A detector that CAN delete is one refactor away from deleting.
    const fs = await import('node:fs');
    const src = fs.readFileSync(script, 'utf8');
    expect(src).not.toMatch(/method:\s*['"]DELETE['"]/i);
    expect(src).not.toMatch(/\.deleteOne|\.deleteMany|\.remove\(/);
    // And it says so, so a reader does not have to audit it to find out.
    expect(src).toMatch(/It deletes nothing, ever/i);
  });
});

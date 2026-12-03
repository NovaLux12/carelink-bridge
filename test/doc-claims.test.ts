import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The doc-claims checker, tested against temp fixtures.
 *
 * Why these tests matter more than most: the checker's failure mode is being
 * too permissive. A regex that never matches produces a green build and a
 * confident "no stale claims" over docs full of them — which is precisely the
 * state the docs were in for three weeks before this existed. So each test
 * asserts the checker FIRES, not merely that it stays quiet.
 */
const SCRIPT = new URL('../scripts/check-doc-claims.mjs', import.meta.url).pathname;

/** Run the checker against a throwaway tree with one markdown file. */
function runOn(body: string): { code: number; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'docclaims-'));
  try {
    // The script resolves docs relative to `../` from its own location, so the
    // fixture needs the same shape: <dir>/scripts/probe.mjs + <dir>/README.md.
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), body);
    writeFileSync(join(dir, 'scripts', 'probe.mjs'), readFileSync(SCRIPT));
    try {
      const out = execFileSync('node', [join(dir, 'scripts', 'probe.mjs')], { encoding: 'utf8', stdio: 'pipe' });
      return { code: 0, out };
    } catch (err) {
      const e = err as { status?: number; stderr?: Buffer | string; stdout?: Buffer | string };
      return { code: e.status ?? 1, out: String(e.stderr ?? '') + String(e.stdout ?? '') };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('check-doc-claims catches the claims that actually went stale', () => {
  it('fires on "the pump this repo is waiting on"', () => {
    const r = runOn('The 780G is the pump this repo is waiting on.\n');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/waiting on/);
    expect(r.out).toMatch(/27 November 2026/);
  });

  it('fires on "has never been executed against a live CareLink account"', () => {
    const r = runOn('Nothing has run on real hardware: the bridge has never been executed against a live CareLink account.\n');
    expect(r.code).toBe(1);
  });

  it('fires on the wrong Node floor', () => {
    const r = runOn('It declares `engines.node >=20.0.0`.\n');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/22\.12\.0/);
  });

  it('fires on the wrong CI matrix', () => {
    const r = runOn('CI runs on Node 20 and 22.\n');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/22 and 24/);
  });

  it('fires on the wrong sensor', () => {
    const r = runOn('A 780G with a Guardian 4 or Simplera sensor is what this is built for.\n');
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/Instinct/);
  });

  it('passes on correct prose', () => {
    const r = runOn('The 780G with an Abbott Instinct has been in use since 27 November 2026.\n');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/no stale claims/);
  });

  it('does not fail a line explicitly framed as history', () => {
    // ROADMAP keeps its v0.1.x wording on purpose — that is a record, not a
    // claim about today. Rewriting it would destroy the evidence.
    const r = runOn('*Historical note from v0.1.3: the pump was expected in November 2026.*\n');
    expect(r.code).toBe(0);
  });

  it('flags the author\'s own TODO but not one quoted from another codebase', () => {
    const own = runOn('TODO: finish this section.\n');
    expect(own.code).toBe(1);
    // A TODO inside a quoted excerpt describes someone else's code and is part
    // of the evidence, not an unfinished thought.
    const quoted = runOn('(`CareLinkClient.java:294`) confidence that this TODO is still open.\n');
    expect(quoted.code).toBe(0);
  });
});

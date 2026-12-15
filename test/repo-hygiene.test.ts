/**
 * Repo hygiene: nothing that must never be published is tracked.
 *
 * WHY THIS EXISTS
 * ---------------
 * `node_modules` was committed as a symlink to an absolute path in the
 * maintainer's home directory (`/home/jack/projects/carelink-bridge/...`).
 * Two things went wrong at once, and only one of them was noticed:
 *
 *  1. `.gitignore` carried `node_modules/` — with a trailing slash — which
 *     matches a DIRECTORY and not a symlink of the same name. So the ignore
 *     rule read as if it covered the path and did not.
 *  2. A worktree had `ln -s <abs path> node_modules`, and a `git add -A`
 *     staged it. Nothing in CI looked at what was TRACKED, only at what
 *     compiled.
 *
 * The result shipped in a release: every clone created a symlink pointing into
 * one person's home directory, dangling on every other machine until `npm ci`
 * replaced it. That also published a username and directory layout in a public
 * repo.
 *
 * The sibling risk is larger. `.env` holds the CareLink username, password and
 * the Nightscout API secret; `logindata.json` holds OAuth tokens. All three are
 * ignored today, but a *backup* of `.env` (`.env.bak-2026-11-29`) does not end
 * in `.env`, so `*.env` missed it — one `git add -A` from a public commit.
 *
 * This test asks git what is actually tracked, which is the only view that
 * answers "would a clone contain this".
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function trackedFiles(): string[] | null {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
    return out.split('\0').filter(Boolean);
  } catch {
    // No git (a tarball, or a container without the binary). Skipping is
    // correct here: the assertion is about what a CLONE contains, and there is
    // no clone to interrogate.
    return null;
  }
}

describe('repo hygiene', () => {
  const files = trackedFiles();

  it('does not track node_modules in any form', () => {
    if (!files) return;
    const offenders = files.filter((f) => f === 'node_modules' || f.startsWith('node_modules/'));
    expect(offenders, `tracked: ${offenders.join(', ')}`).toEqual([]);
  });

  it('does not track credential or token files', () => {
    if (!files) return;
    const offenders = files.filter((f) => {
      const base = path.basename(f);
      // Templates are the whole point of the exception: `deploy/systemd/
      // carelink-bridge.env.example` documents the shape with placeholder
      // values. Only the presence of `.example` distinguishes a template from
      // a filled-in file, so match on that rather than on the name.
      if (base.endsWith('.example')) return false;
      if (base === '.env' || base === 'logindata.json' || base === 'state.json') return true;
      // Backups of .env: `.env.bak-2026-11-29`, `.env.old`, `prod.env.bak`...
      return /(^|\.)env\b/i.test(base);
    });
    expect(offenders, `tracked: ${offenders.join(', ')}`).toEqual([]);
  });

  it('does not track a symlink that points outside the repository', () => {
    if (!files) return;
    // ONE `ls-tree -r`, not one git call per file. The first version spawned two
    // processes per tracked file (~200 of them) and timed out at 5 s on the
    // macOS runner while passing on Linux — a test whose cost scales with the
    // repository is a test that will eventually fail for the wrong reason.
    let listing: string;
    try {
      listing = execFileSync('git', ['ls-tree', '-r', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      return; // no HEAD, or no git — nothing to interrogate
    }

    const entries = listing.split('\n').filter((l) => l.startsWith('120000'));
    const offenders: string[] = [];
    for (const line of entries) {
      // Format: `<mode> blob <sha>\t<path>`
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const filePath = line.slice(tab + 1);
      const sha = line.slice(0, tab).split(/\s+/)[2];
      let target = '';
      try {
        target = execFileSync('git', ['cat-file', 'blob', sha], {
          cwd: ROOT,
          encoding: 'utf8',
        }).trim();
      } catch {
        continue;
      }
      // Absolute links leak a machine's layout and break on every other host.
      // Relative links inside the repo are fine.
      if (path.isAbsolute(target)) offenders.push(`${filePath} -> ${target}`);
    }

    expect(offenders, `absolute tracked symlinks: ${offenders.join(', ')}`).toEqual([]);
  }, 30_000);

  it('keeps .env and its backups ignored, so git add -A cannot stage one', () => {
    // The ignore rule is what makes the previous test a guard rather than a
    // snapshot: a NEW backup file must be ignored the moment it is created.
    const ignored = (p: string): boolean => {
      try {
        execFileSync('git', ['check-ignore', '-q', p], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored('.env')).toBe(true);
    expect(ignored('.env.bak-2026-11-29')).toBe(true);
    expect(ignored('node_modules')).toBe(true);
    // The example file must stay tracked — it is the documented template.
    expect(ignored('.env.example')).toBe(false);
  });

  it('keeps the secret files AND their atomic-write sidecars ignored', () => {
    // The atomic writers create a `.tmp` SIBLING with a DIFFERENT filename, and
    // it holds the full OAuth token set while it exists. Matching only the
    // destination left a live-token file at a stageable path after a crash
    // between open and rename — and mode 0600 does not help, because `git add
    // -A` runs as the owner (#245).
    const ignored = (p: string): boolean => {
      try {
        execFileSync('git', ['check-ignore', '-q', p], { cwd: ROOT });
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored('logindata.json')).toBe(true);
    expect(ignored('state.json')).toBe(true);
    expect(ignored('logindata.json.tmp')).toBe(true);
    expect(ignored('state.json.tmp')).toBe(true);
    expect(ignored('.pkce-verifier')).toBe(true);
    // #341: the parked PKCE verifier is `logindata.json.pending-login.json`, a
    // DIFFERENT filename from the destination — the same sidecar trap, in a new
    // file that pairs with an authorization code to form a credential.
    expect(ignored('logindata.json.pending-login.json')).toBe(true);
  });

  it('keeps .dockerignore secret rules in step with .gitignore', () => {
    // `.dockerignore` had `.env` and `*.env` but not `.env.*` / `*.env.*` — the
    // exact omission `.gitignore` documents and fixed. A `.env.bak` therefore
    // reached the build context and the BuildKit GHA cache (#245).
    const read = (f: string): string => readFileSync(path.join(ROOT, f), 'utf8');
    const docker = read('.dockerignore');
    const patterns = docker
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    for (const required of ['.env.*', '*.env.*', 'logindata.json', 'state.json', '*.json.tmp', 'logindata.json.pending-login.json']) {
      expect(patterns, `.dockerignore is missing ${required}`).toContain(required);
    }
  });
});

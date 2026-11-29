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
    // A tracked symlink to an absolute path is the exact shape that shipped.
    // Relative links inside the repo are fine; absolute ones leak a machine's
    // layout and break on every other host.
    const bad: string[] = [];
    for (const f of files) {
      let target: string;
      try {
        target = execFileSync('git', ['cat-file', '-p', `HEAD:${f}`], {
          cwd: ROOT,
          encoding: 'utf8',
        });
      } catch {
        continue;
      }
      // `git ls-tree` is the reliable way to see the mode; a blob that happens
      // to look like a path is not a symlink.
      const entry = execFileSync('git', ['ls-tree', 'HEAD', '--', f], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      if (entry.startsWith('120000')) {
        const t = target.trim();
        if (path.isAbsolute(t)) bad.push(`${f} -> ${t}`);
      }
    }
    expect(bad, `absolute tracked symlinks: ${bad.join(', ')}`).toEqual([]);
  });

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
});

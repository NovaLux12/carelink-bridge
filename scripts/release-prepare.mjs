#!/usr/bin/env node
/**
 * Move every version carrier in this repo to the version the maintainer is
 * about to release, and prove the result before it is committed.
 *
 * Usage:
 *   node scripts/release-prepare.mjs --version 0.6.0
 *   node scripts/release-prepare.mjs --version 0.6.0 --dry-run
 *
 * WHY THIS EXISTS
 * ---------------
 * CONTRIBUTING's release checklist has two mechanical steps (1: bump
 * `package.json` + `npm install --package-lock-only`; 2: move the `[Unreleased]`
 * items into a dated section and update the compare links). Every release defect
 * this repo has recorded came from a *mechanical* step being done by hand,
 * incompletely:
 *
 *   - v0.1.1 and v0.1.2 shipped with `package.json` still at 0.1.0.
 *   - v0.3.0 was announced with a date while no tag existed and `package.json`
 *     read 0.2.0.
 *   - v0.5.4 shipped with `carelink_bridge/config.yaml` and the HA Dockerfile's
 *     `FROM` both still reading 0.5.3, so an app published under that release
 *     would have installed the previous version's code.
 *   - `[Unreleased]` still compared `v0.5.3...HEAD` four releases later, so it
 *     listed already-released changes, and `0.5.4`-`0.5.7` had headings with no
 *     link definition at all.
 *
 * The *prose* is not mechanical and this script does not touch it. It refuses to
 * run unless you have already written a `## [X.Y.Z]` section in CHANGELOG.md
 * with real content, because that is the one thing a machine cannot write and
 * the release notes are extracted from it verbatim by `release.yml`.
 *
 * WHAT IT WILL NOT DO
 * -------------------
 * It does not commit, does not tag, and does not push. Those are the three
 * actions that make a claim public, and they stay with a human. The output of a
 * successful run is a dirty working tree and a printed next-step list.
 *
 * WHAT WOULD MAKE IT EXIT 1
 * --------------------------
 * - `--version` absent, not `X.Y.Z`, or not greater than the current version.
 * - CHANGELOG.md has no `## [X.Y.Z]` section, or the section has fewer than 3
 *   non-empty lines (the same floor `release.yml` enforces).
 * - Any carrier cannot be rewritten unambiguously (0 or >1 match).
 * - The post-write verification (`check-version-sync.mjs --release`) fails.
 *   This runs in a child process against the real files, so a bug in this
 *   script shows up as a failure rather than as a silent wrong bump.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  changelogSectionBodyLines,
  hasChangelogLinkDefinition,
} from './changelog-section.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');
const versionArgIdx = process.argv.indexOf('--version');
const target = versionArgIdx !== -1 ? process.argv[versionArgIdx + 1] : undefined;

const die = (msg) => {
  console.error(`release-prepare: ${msg}`);
  process.exit(1);
};

const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Replace exactly one match, or fail. Two matches is as wrong as none. */
const replaceOnce = (rel, text, re, replacement) => {
  // Force the `g` flag for the count. `matchAll` throws on a non-global regex,
  // and matching with `search` alone would let a second occurrence through
  // unnoticed — which is the failure mode this helper exists to prevent.
  const g = re.flags.includes('g') ? re : new RegExp(re.source, re.flags + 'g');
  const matches = [...text.matchAll(g)].length;
  if (matches !== 1) {
    die(`${rel}: expected exactly 1 match for ${re}, found ${matches}`);
  }
  return text.replace(re, replacement);
};

// --- Validate the argument before touching anything ------------------------

if (!target) die('usage: node scripts/release-prepare.mjs --version X.Y.Z [--dry-run]');
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(target)) die(`--version '${target}' is not X.Y.Z`);

const pkgPath = 'package.json';
const pkg = JSON.parse(read(pkgPath));
const current = pkg.version;

/**
 * Numeric comparison, not string. `0.10.0 > 0.9.0` by value and `<` as a
 * string, and a release-prep script that refuses a legitimate bump is worse
 * than no script.
 */
const cmp = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
};
if (cmp(target, current) <= 0) die(`--version ${target} is not greater than current ${current}`);

// The prose gate. This is deliberately first, before any file is rewritten: the
// release notes come from this section, so a bump without it produces a tag
// whose body has to be invented at publish time — the exact thing release.yml's
// "CHANGELOG has a section for this version" step exists to prevent.
const changelog = read('CHANGELOG.md');
const changelogLines = changelog.split('\n');

// ⚠ NO `new RegExp` BUILT FROM THE VERSION ARGUMENT (CodeQL js/regex-injection
// 1 & 2, js/incomplete-sanitization 8 & 9). `target` arrives from
// `process.argv`; the old code interpolated it into `new RegExp` and escaped
// the dots with `target.replace(/\./g, '\\.')` — an escape that did not touch
// backslashes and a pattern built from input. The version is already validated
// as `X.Y.Z`, so it needs no pattern at all: the heading and the link
// definition are literal line prefixes. The lookups live in
// `scripts/changelog-section.mjs` so their literal-matching property is
// asserted by a test instead of trusted.
const bodyLines = changelogSectionBodyLines(changelogLines, target);
if (bodyLines === undefined) {
  die(
    `CHANGELOG.md has no '## [${target}]' section. Write the entry first — ` +
      `release.yml extracts it verbatim as the release notes.`,
  );
}
if (bodyLines < 3) {
  die(`CHANGELOG.md section for ${target} has ${bodyLines} non-empty lines; release.yml requires >= 3`);
}

console.log(`release-prepare: ${current} -> ${target}${DRY ? '  (dry run, nothing written)' : ''}`);

// --- Rewrite every carrier ------------------------------------------------

const planned = [];

/** Collect (file, newContent) without writing, so --dry-run is the same code path. */
const stage = (rel, next) => planned.push([rel, next]);

// .release-please-manifest.json — release-please's record of the LAST RELEASED
// version. It is not cosmetic: release-please computes the next version from it,
// so a stale manifest proposes a version that already has a tag.
//
// It was stale in practice. v0.5.8 was tagged (fdba31b) and published while this
// file still read 0.5.7, because the bump touched `package.json` and nothing else
// — and `release.yml` only verifies a tag, it never writes here. Nothing caught
// it either: `check-version-sync.mjs` read package.json, the lockfile, the HA
// config, the Dockerfile and the CHANGELOG, but not this. Issue #329.
//
// Staged BEFORE the lockfile so that a later failure leaves the manifest
// un-staged rather than bumped with no code to match.
{
  const text = read('.release-please-manifest.json');
  const next = replaceOnce(
    '.release-please-manifest.json',
    text,
    /("\.\/?"[ \t]*:[ \t]*")[^"]+(")/,
    `$1${target}$2`,
  );
  stage('.release-please-manifest.json', next);
}

// package.json — the manifest's own version.
{
  const text = read(pkgPath);
  const next = replaceOnce(pkgPath, text, /^(\s*"version":\s*")[^"]+(")/m, `$1${target}$2`);
  stage(pkgPath, next);
}

// package-lock.json — npm writes the package's own version in TWO places, and
// `packages[""].version` is the one npm's resolver reads. Bumping only the
// top-level field is the bypass `check-version-sync.mjs` was extended to catch;
// doing both here is what keeps that guard green.
{
  const lock = JSON.parse(read('package-lock.json'));
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
    die(`package-lock.json lockfileVersion ${lock.lockfileVersion} is not 2 or 3`);
  }
  lock.version = target;
  lock.packages[''].version = target;
  // Trailing newline and 2-space indent: npm's own writer uses both, so a
  // hand-rolled reformat here would show up as a whole-file diff in the bump PR.
  stage('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
}

// The two Home Assistant carriers. `config.yaml`'s `version:` is what the
// Supervisor uses to decide the app has updated, and the Dockerfile's `FROM` tag
// is the pin on the published image — v0.5.4 shipped with both stale.
{
  const text = read('carelink_bridge/config.yaml');
  stage(
    'carelink_bridge/config.yaml',
    replaceOnce('carelink_bridge/config.yaml', text, /^(version:[ \t]*")[^"]+(")/m, `$1${target}$2`),
  );
}
{
  // Anchored to a real FROM line: the file's own comments quote the same image
  // reference several times, so an unanchored replace can rewrite prose.
  const text = read('carelink_bridge/Dockerfile');
  stage(
    'carelink_bridge/Dockerfile',
    replaceOnce(
      'carelink_bridge/Dockerfile',
      text,
      /^(FROM[ \t]+ghcr\.io\/novalux12\/carelink-bridge:)[^\s]+/m,
      `$1${target}`,
    ),
  );
}

// The CHANGELOG link block: `[Unreleased]` must compare from the new version,
// and the new version must get its own compare link. Both were missing.
{
  let text = changelog;
  const hasLinkDef = hasChangelogLinkDefinition(changelogLines, target);
  if (!hasLinkDef) {
    // Insert above the FIRST `[x.y.z]:` definition, keeping newest-first order.
    // This is an index splice rather than a `replace` on purpose: the block has
    // one such line per release, so any pattern that matches the line matches
    // all ~20 of them — a "replace exactly one" helper would (correctly) refuse
    // and this would never run.
    const firstDef = /^\[[0-9]+\.[0-9]+\.[0-9]+\]: /m.exec(text);
    if (!firstDef) die('CHANGELOG.md: no `[x.y.z]:` link definition to insert above');
    const at = firstDef.index;
    const link = `[${target}]: https://github.com/NovaLux12/carelink-bridge/compare/v${current}...v${target}\n`;
    text = text.slice(0, at) + link + text.slice(at);
  }
  text = replaceOnce(
    'CHANGELOG.md',
    text,
    /^\[Unreleased\]:.*$/m,
    `[Unreleased]: https://github.com/NovaLux12/carelink-bridge/compare/v${target}...HEAD`,
  );
  stage('CHANGELOG.md', text);
}

// --- Write, then prove ----------------------------------------------------

for (const [rel, next] of planned) {
  if (!DRY) writeFileSync(path.join(ROOT, rel), next);
  console.log(`  ${DRY ? 'would update' : 'updated'}  ${rel}`);
}

if (DRY) {
  console.log('\ndry run: re-run without --dry-run to write these files.');
  process.exit(0);
}

// Verify with the repo's own guard rather than a second implementation of the
// same rules. If this script has a bug, the guard reports it.
const check = spawnSync(
  process.execPath,
  [path.join(ROOT, 'scripts/check-version-sync.mjs'), '--tag', `v${target}`, '--release'],
  { cwd: ROOT, stdio: 'inherit' },
);
if (check.status !== 0) {
  die(
    'post-write verification failed. The files WERE written — fix them by hand ' +
      'or `git checkout` the carriers before retrying.',
  );
}

console.log(`
release-prepare: ${target} is consistent across all carriers.

Next, in this order — none of these are automated, and each one is a claim:

  1. npm run verify              # typecheck, test, build, dist, bundle, sync
  2. npm run drift:check         # needs a sibling carelink-api-research clone
  3. update ROADMAP.md           # a phase marked shipped needs this tag
  4. git commit -am "release: v${target} — <what changed>"
  5. open a PR; merge it
  6. git tag v${target} && git push origin v${target}
     ...then WATCH release.yml; it creates the GitHub release itself.
     Do NOT run gh release create by hand.
`);

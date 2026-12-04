#!/usr/bin/env node
/**
 * Guard the version/dependency metadata pair that `npm ci` does not guard.
 *
 * WHY THIS EXISTS
 * ---------------
 * The old inline guard in ci.yml compared exactly two values:
 * `require('./package.json').version` and `require('./package-lock.json').version`.
 * That is the lockfile's *top-level* `version`. npm writes the package's own
 * version in TWO places, and the second one — `packages[""].version` — is the
 * one `npm ci`, `npm ls` and npm's own resolver read.
 *
 * Measured 2026-11-16: setting `packages[""].version` to 0.4.1 while leaving
 * the top-level field at 0.4.2 left the old guard GREEN and `npm ci` exit 0 —
 * i.e. the exact drift the guard was written for (v0.1.1, v0.1.2, v0.3.0) could
 * be reintroduced through the field the guard did not read.
 *
 * Dependency RANGES are the second gap. CONTRIBUTING says a change to
 * dependencies needs `npm install --package-lock-only`. `npm ci` enforces this
 * only one way: it errors when the lock cannot satisfy package.json. Widening a
 * range (`qs: ^6.17.1` -> `qs: ^6.0.0`) is satisfied by the locked 6.17.1, so
 * `npm ci` exits 0 while package.json now advertises a floor the lockfile does
 * not track — measured 2026-11-16. Comparing the range maps directly is the
 * only check that sees it.
 *
 * WHAT WOULD MAKE THIS RED
 * ------------------------
 * Any of: package.json version != lock top-level version; package.json version
 * != lock `packages[""]` version; name mismatch; a dependency/devDependency
 * range present on one side and not the other; `--tag` given and not equal to
 * the package version (release path).
 *
 * Usage:
 *   node scripts/check-version-sync.mjs
 *   node scripts/check-version-sync.mjs --tag v0.4.2
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

const tagFlagIdx = process.argv.indexOf('--tag');
const expectedTag = tagFlagIdx !== -1 ? process.argv[tagFlagIdx + 1] : undefined;

const rootEntry = lock.packages?.[''] ?? {};
const problems = [];

console.log(`package.json        ${pkg.name}@${pkg.version}`);
console.log(`package-lock.json   version=${lock.version} packages[""].version=${rootEntry.version}`);

const expectOne = (label, actual, expected) => {
  if (actual !== expected) problems.push(`${label}: ${actual} != ${expected}`);
};

expectOne('package-lock.json version', lock.version, pkg.version);
expectOne('package-lock.json packages[""].version', rootEntry.version, pkg.version);
expectOne('package-lock.json packages[""].name', rootEntry.name, pkg.name);

/** Compare a dependency map as a set of (name, range) pairs. */
const rangeDiff = (label, fromPkg, fromLock) => {
  const left = fromPkg ?? {};
  const right = fromLock ?? {};
  for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (left[name] !== right[name]) {
      problems.push(
        `${label} "${name}": package.json says ${left[name] ?? '(absent)'} but ` +
          `package-lock.json says ${right[name] ?? '(absent)'} — run: npm install --package-lock-only`,
      );
    }
  }
};

rangeDiff('dependencies', pkg.dependencies, rootEntry.dependencies);
rangeDiff('devDependencies', pkg.devDependencies, rootEntry.devDependencies);
expectOne('engines.node', rootEntry.engines?.node, pkg.engines?.node);

/**
 * The release carriers `package.json` does not own.
 *
 * WHY THESE ARE HERE AND NOT IN CI
 * --------------------------------
 * ADR 0011 makes the Home Assistant app a thin layer over the published image,
 * so the app's `version:` and its `FROM ...:<tag>` are both pins on a released
 * artefact. Measured 2026-11-30 (v0.5.4): `carelink_bridge/config.yaml` and the
 * Dockerfile's `FROM` both still read `0.5.3` while `package.json` read `0.5.4`,
 * so an app published under that release would have installed the *previous*
 * version's code. `check-version-sync` looked at neither file and stayed green.
 *
 * They are checked ONLY on the release path (`--tag`/`--release`) on purpose.
 * The `FROM` tag names an image that `docker.yml` publishes from this very
 * commit, so during the bump PR the pin necessarily points at the previous
 * release — a check that fires there would make the one PR nobody may skip the
 * one PR that is red. At tag time all three must agree, and that is when it is
 * run.
 */
const checkReleaseCarriers = (version) => {
  const read = (rel) => {
    try {
      return readFileSync(path.join(ROOT, rel), 'utf8');
    } catch {
      problems.push(`${rel}: missing (this file is a release carrier)`);
      return undefined;
    }
  };

  const haConfig = read('carelink_bridge/config.yaml');
  if (haConfig !== undefined) {
    const m = /^version:[ \t]*"?([^"\n]+)"?[ \t]*$/m.exec(haConfig);
    if (!m) problems.push('carelink_bridge/config.yaml: no top-level `version:` line');
    else expectOne('carelink_bridge/config.yaml version', m[1].trim(), version);
  }

  const haDockerfile = read('carelink_bridge/Dockerfile');
  if (haDockerfile !== undefined) {
    // Anchored: the file explains itself in comments that quote the same image
    // reference, so an unanchored match can read a comment instead of the FROM.
    const m = /^FROM[ \t]+ghcr\.io\/[^:\s]+\/carelink-bridge:([^\s]+)[ \t]*$/m.exec(haDockerfile);
    if (!m) problems.push('carelink_bridge/Dockerfile: no `FROM ghcr.io/.../carelink-bridge:<tag>`');
    else expectOne('carelink_bridge/Dockerfile FROM tag', m[1].trim(), version);
  }

  // The CHANGELOG's own link block. This is not cosmetic: `[Unreleased]` is what
  // every "what changed since the release I am running" click resolves through,
  // and measured 2026-11-30 it still compared `v0.5.3...HEAD` four releases
  // after v0.5.3 — so `[Unreleased]` showed changes already released, and
  // `0.5.4`–`0.5.7` had headings with no link definition at all. `release.yml`
  // checks the section *body*; nothing checked the block.
  const changelog = read('CHANGELOG.md');
  if (changelog !== undefined) {
    const headings = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
    const linkDefs = new Map(
      [...changelog.matchAll(/^\[(\d+\.\d+\.\d+)\]:[ \t]*(\S+)/gm)].map((m) => [m[1], m[2]]),
    );
    for (const v of headings) {
      const href = linkDefs.get(v);
      if (!href) problems.push(`CHANGELOG.md: '## [${v}]' has no '[${v}]:' link definition`);
      else if (!href.includes(`v${v}`)) {
        problems.push(`CHANGELOG.md: '[${v}]:' does not reference v${v}`);
      }
    }
    const unreleased = /^\[Unreleased\]:[ \t]*(\S+)/m.exec(changelog);
    if (!unreleased) {
      problems.push("CHANGELOG.md: no '[Unreleased]:' link definition");
    } else {
      // Sorted numerically, not lexically: 0.5.10 sorts above 0.5.9 by value and
      // below it as a string, and the string order is what a naive `sort` gives.
      const newest = [...headings].sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
      }).pop();
      if (newest && !unreleased[1].includes(`v${newest}...HEAD`)) {
        problems.push(
          `CHANGELOG.md: '[Unreleased]:' compares from '${unreleased[1].split('/').pop()}' but the ` +
            `newest section is ${newest} — expected it to end 'v${newest}...HEAD'`,
        );
      }
    }
  }
};

if (expectedTag !== undefined) {
  const tag = expectedTag.replace(/^v/, '');
  console.log(`tag                 ${expectedTag} (=${tag})`);
  expectOne('tag vs package.json version', pkg.version, tag);
}

if (process.argv.includes('--release')) {
  // Compare against the TAG when one is given, not against package.json. The
  // step above already asserts they are equal, but if that assertion were ever
  // relaxed this check would then be comparing the carriers to a value that is
  // itself wrong — a guard that agrees with the thing it is guarding.
  const expected = expectedTag !== undefined ? expectedTag.replace(/^v/, '') : pkg.version;
  console.log(`release carriers    carelink_bridge/{config.yaml,Dockerfile}, CHANGELOG.md link block`);
  checkReleaseCarriers(expected);
}

// .release-please-manifest.json — the record of the last RELEASED version.
//
// release-please computes the NEXT version from this file, so it drifting below
// `package.json` makes the next release propose a version that already has a tag.
// It drifted in practice (v0.5.8 tagged and published while this read 0.5.7 —
// issue #329) and nothing here looked at it, because this guard checked every
// carrier except the one that drives the release tool. `release-prepare.mjs` now
// writes it; this is the backstop for a hand-edit or a future path.
{
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(ROOT, '.release-please-manifest.json'), 'utf8'));
  } catch (e) {
    problems.push(`.release-please-manifest.json is not readable JSON: ${e.message}`);
  }
  if (manifest !== undefined) {
    const entry = manifest['.'] ?? manifest[''];
    if (entry === undefined) {
      problems.push(
        '.release-please-manifest.json has no "." entry, so the package root is not tracked — ' +
          'release-please would compute the next version from nothing',
      );
    } else {
      console.log(`release-please      . = ${entry}`);
      expectOne('.release-please-manifest.json vs package.json version', entry, pkg.version);
    }
  }
}

if (problems.length > 0) {
  console.error('\nversion-sync FAILED:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(
  `\nversion-sync: ${pkg.name}@${pkg.version} consistent across package.json and ` +
    `package-lock.json (version, packages[""], ranges).`,
);

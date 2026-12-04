#!/usr/bin/env node
// Cross-repo link check.
//
// Every claim this bridge makes about Medtronic's surface cites
// NovaLux12/carelink-api-research. Those links float on `main`, so a
// rename on that side (e.g. a docs/0x-*.md renumber) silently 404s us.
// This checks the cross-repo URLs and fails loudly instead.
//
// Usage:  npm run links:check          (no network requests made unless --online)
//         npm run links:check -- --online
//
// Default is offline: it extracts and normalises every cross-repo URL and
// compares against the set of paths that exist in a local sibling clone when
// one is present, plus a checked-in snapshot. CI runs it with --online.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// Classification lives in its own module so it can be tested without network
// I/O. `cross-links` is a required context, so a wrong verdict blocks merges:
// measured 2026-11-28, GitHub throttled the CI runner with 429/503 for links
// that return 200 when fetched directly, and the reported failure count GREW
// across identical runs on unchanged content (1 → 12 → 17). The old message
// then told the reader a target had been "renamed on the research side",
// sending them after a rename that never happened.
//
// Only 404/410 is a broken link. Everything else is UNVERIFIED.
import { TRANSIENT_STATUS, RETRY_STATUSES, RETRY_DELAYS_MS, classifyStatus }
  from './link-status.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SIBLING = resolve(ROOT, '..', 'carelink-api-research');
const REPO = 'NovaLux12/carelink-api-research';
const ONLINE = process.argv.includes('--online');


// Walk the whole tree once. Naming subdirectories here alongside '.' would scan
// most of the repo twice and inflate the file count we report.
const SKIP_DIRS = new Set([
  'node_modules', 'dist', '.git', 'coverage',
  'reports', 'logs', '.tmp',
  // A gitignored local mirror of the research repo, not canonical and not on
  // GitHub, and ~1,170 files of it. Its README says not to cite it.
  'research',
]);
const TEXT = /\.(md|ts|tsx|mts|js|mjs|cjs|yml|yaml|sh|json|txt|service)$/;
// Extensionless files that are tracked and worth scanning — `.gitignore` in
// particular carries a live cross-repo URL in a comment.
const BARE_FILES = new Set([
  '.gitignore', '.dockerignore', 'Dockerfile', 'LICENSE',
  'CODEOWNERS', '.env.example',
]);

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (TEXT.test(entry) || BARE_FILES.has(entry)) yield full;
  }
}

function extract(files) {
  const found = new Map(); // url -> [locations]
  const re = new RegExp(
    // (?![\w.-]) stops the match running past the repo name, so a link to
    // `carelink-api-research-archive` is not silently truncated to `…research`
    // (which resolves, hiding a 404).
    `https://github\\.com/${REPO}(?![\\w.-])(?:/(?:blob|tree)/[A-Za-z0-9._-]+)?(/[^\\s)\\]>"\`]*)?`,
    'g'
  );
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    let m;
    while ((m = re.exec(text)) !== null) {
      const url = m[0].replace(/[.,;:]+$/, '');
      const loc = relative(ROOT, file);
      if (!found.has(url)) found.set(url, []);
      found.get(url).push(loc);
    }
  }
  return found;
}

// Map a cross-repo URL to the path it should exist at inside the sibling.
// Strips any #fragment or ?query first — those are not part of the path, and
// leaving them in makes `docs/x.md#section` fail a check that is really about
// a rename. Returns null for URLs that address the repo or its issue tracker
// rather than a file, which cannot be path-checked offline.
function targetPath(url) {
  const bare = url.split('#')[0].split('?')[0];
  const m = bare.match(
    new RegExp(`^https://github\\.com/${REPO}(?![\\w.-])/(?:blob|tree)/[^/]+(/.*)$`)
  );
  if (m) return m[1];
  return null;
}

const files = [...walk(ROOT)];

/**
 * Relative markdown links, resolved against the filesystem.
 *
 * `links:check` only ever extracted `https://github.com/<research-repo>/…` URLs,
 * so a link from one doc in THIS repo to another was never checked by anything.
 * That is the class that rotted: `ROADMAP.md` and `deploy/README.md` both pointed
 * at `docs/adr/0010-home-assistant-add-on-is-packaging-only.md` while that file
 * is `0011-…`, and `0010` is the SEA spike. Two live 404s on `main`, invisible to
 * CI because no check resolves a relative path.
 *
 * Deliberately narrow, because a false positive here is worse than a miss:
 *   - only `[text](target)` where target does not start with a scheme or `/`
 *   - only `.md` targets, and only from `.md` sources
 *   - `#anchor` fragments and `mailto:` are skipped
 *   - `.github/PULL_REQUEST_TEMPLATE.md` is resolved from the REPO ROOT, because
 *     that is where GitHub renders it; resolving from its own directory would
 *     report a false positive on a correct `./docs/…` link.
 */
function relativeMarkdownLinks(list) {
  const missing = [];
  const LINK = /\[[^\]]*\]\((?!https?:|mailto:|#|\/)([^)\s]+\.md)(?:#[^)]*)?\)/g;
  for (const abs of list) {
    // `walk()` yields ABSOLUTE paths; `relative` is only for reporting.
    if (!abs.endsWith('.md')) continue;
    const rel = relative(ROOT, abs);
    const text = readFileSync(abs, 'utf8');
    for (const m of text.matchAll(LINK)) {
      const target = m[1];
      // GitHub renders .github/*.md rooted at the repo, so those resolve from ROOT.
      const base = rel.startsWith('.github' + sep) || rel.startsWith('.github/') ? ROOT : dirname(abs);
      if (!existsSync(join(base, target))) missing.push({ from: rel, target });
    }
  }
  return missing;
}

const missingLinks = relativeMarkdownLinks(files);
if (missingLinks.length > 0) {
  console.error(`links:check FAILED — ${missingLinks.length} relative link target(s) do not exist:\n`);
  for (const { from, target } of missingLinks) console.error(`  ${from} -> ${target}`);
  console.error('\nA relative .md link that 404s is a reader hitting a dead end. Fix the path.');
  process.exit(1);
}

const urls = extract(files);

if (urls.size === 0 && files.length > 0) {
  // A scanner that finds no cross-repo URLs in this repo is BROKEN, not passing.
  // The tree has ~20 of them; zero means the regex or the walk regressed, and
  // this check would have reported green for a repo it never actually read.
  console.error(
    `links:check FAILED — scanned ${files.length} files and found no ${REPO} URLs. ` +
      'This repo links to that repo; a zero count means the extractor or the file walk is broken.'
  );
  process.exit(1);
}

if (files.length === 0) {
  console.error('links:check FAILED — no files were scanned at all.');
  process.exit(1);
}

console.log(`links:check — ${urls.size} distinct ${REPO} URLs across ${files.length} files\n`);

const problems = [];
const unverified = [];
let networkErrors = 0;
const haveSibling = existsSync(SIBLING);

// A `?template=` URL points at GitHub's issue-form router, which returns 200
// whether or not the named template exists (it falls back to a blank form or a
// login redirect). Folding those into a normal HTTP check would report every
// contributor-funnel link as good regardless of whether the template is real.
// Instead, extract the template name and require it to exist on the sibling, so
// a renamed/deleted issue form is actually caught offline.
function templateTarget(url) {
  const m = url.match(new RegExp(`^https://github\\.com/${REPO}/issues/new\\?template=([^&]+)`));
  return m ? `.github/ISSUE_TEMPLATE/${m[1]}` : null;
}

for (const [url, locs] of urls) {
  const path = targetPath(url);
  const where = `  referenced by: ${locs.slice(0, 3).join(', ')}${locs.length > 3 ? ` (+${locs.length - 3} more)` : ''}`;

  // --- Online mode: verify EVERY url over the network, path or not. This is
  // the CI configuration, and it must not silently skip blob/tree links just
  // because there is no sibling clone on the runner.
  if (ONLINE) {
    const tmpl = templateTarget(url);
    let status = 0;
    let detail = '';
    try {
      // Bound every request. A hung connection would otherwise occupy the CI
      // job for GitHub's default 6-hour limit, and a DNS blip is
      // indistinguishable from a broken link unless we separate the two.
      //
      // Retry the statuses GitHub's throttle actually returns. Three attempts
      // with growing backoff, because the observed shape is a throttle that
      // tightens under repeated requests from the same IP — a run that walks
      // ~200 URLs from one runner IP is exactly the pattern that provokes it.
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
          method: 'HEAD',
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        status = res.status;
        if (!RETRY_STATUSES.has(status) || attempt >= RETRY_DELAYS_MS.length) break;
        await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      }
    } catch (e) {
      detail = ` (network error, not a verdict on the link: ${e.message})`;
      networkErrors++;
    }
    // A 200 on the issue-form route does not prove the template exists — GitHub
    // answers 200 for a bogus `?template=` too. Resolve the template FILE over
    // the network instead: raw.githubusercontent.com returns 404 for a missing
    // one (measured 2026-11-16: 01-new-finding.yml -> 200, a deleted form ->
    // 404). Skipping it and exiting 0, which this did until now, meant the one
    // contributor-funnel link in the repo was never verified by the required
    // `cross-links` check.
    if (tmpl) {
      let tplStatus = 0;
      try {
        for (let attempt = 0; ; attempt++) {
          const res = await fetch(
            `https://raw.githubusercontent.com/${REPO}/main/${tmpl}`,
            { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(20_000) },
          );
          tplStatus = res.status;
          if (!RETRY_STATUSES.has(tplStatus) || attempt >= RETRY_DELAYS_MS.length) break;
          await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
        }
      } catch (e) {
        console.log(`NET  ${url}  (template fetch failed: ${e.message})`);
        networkErrors++;
        unverified.push(`${url} (template fetch failed, not a verdict)`);
        continue;
      }
      const tplVerdict = classifyStatus(tplStatus);
      if (tplVerdict === 'unverified') {
        console.log(`WAIT ${url}  (template ${tmpl} -> HTTP ${tplStatus} — server declined to answer)`);
        unverified.push(`${url} (template HTTP ${tplStatus})`);
        continue;
      }
      const tplOk = tplVerdict === 'ok';
      console.log(`${tplOk ? 'ok  ' : 'FAIL'} ${url}  (template ${tmpl} -> HTTP ${tplStatus})`);
      if (!tplOk) problems.push(`${url} → issue template ${tmpl} returned HTTP ${tplStatus}${where}`);
      continue;
    }
    // A transient status, a network failure, or any other non-definitive
    // answer is not a verdict about the LINK — only about the server. It is
    // printed and counted as UNVERIFIED, never failed.
    const verdict = classifyStatus(status);
    if (verdict === 'unverified') {
      console.log(`WAIT ${url}  (${status === 0 ? 'no response' : `HTTP ${status}`} — not a broken link)`);
      unverified.push(`${url} (${status === 0 ? 'no response' : `HTTP ${status}`}${detail})`);
      continue;
    }
    console.log(`${verdict === 'ok' ? 'ok  ' : 'FAIL'} ${url}`);
    if (verdict === 'broken') problems.push(`${url} → HTTP ${status}${detail}${where}`);
    continue;
  }

  // --- Offline mode: resolve against a sibling clone, and additionally
  // require the target to be git-TRACKED. A file that exists in a working tree
  // but is untracked or gitignored 404s on GitHub — that is precisely the
  // breakage this gate exists to catch.
  if (!haveSibling) {
    unverified.push(url);
    console.log(`SKIP ${url}  (no sibling clone; pass --online to verify over the network)`);
    continue;
  }
  // An `?template=` URL does have a file to check offline — the issue form
  // itself. GitHub's HTTP status can't prove it exists, but the sibling clone can.
  const tmpl = templateTarget(url);
  if (tmpl) {
    const tplAbs = join(SIBLING, tmpl);
    const tplTracked = spawnSync(
      'git',
      ['-C', SIBLING, 'ls-files', '--error-unmatch', tmpl],
      { encoding: 'utf8' }
    );
    if (!existsSync(tplAbs)) {
      console.log(`FAIL ${url}`);
      problems.push(`${url} → issue template not found in sibling clone: ${tmpl}${where}`);
      continue;
    }
    if (tplTracked.status !== 0) {
      console.log(`FAIL ${url}`);
      problems.push(`${url} → ${tmpl} exists locally but is not git-tracked${where}`);
      continue;
    }
    console.log(`ok   ${url}  (template checked: ${tmpl})`);
    continue;
  }

  // A repo-root URL has no file path to stat offline. Check the clone is
  // actually the repo we think it is, rather than passing it silently.
  if (path === null) {
    const remote = spawnSync('git', ['-C', SIBLING, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    });
    const rightRepo = remote.status === 0 && remote.stdout.trim().includes(REPO);
    console.log(`${rightRepo ? 'ok  ' : 'FAIL'} ${url}  (no file path; sibling origin checked — the page itself is not verifiable offline)`);
    if (!rightRepo) problems.push(`${url} → sibling clone's origin is not ${REPO} (${remote.stdout.trim() || 'unknown'})${where}`);
    continue;
  }
  const target = join(SIBLING, path);
  if (!existsSync(target)) {
    console.log(`FAIL ${url}`);
    problems.push(`${url} → no such path in sibling clone: ${path}${where}`);
    continue;
  }
  const tracked = spawnSync(
    'git',
    ['-C', SIBLING, 'ls-files', '--error-unmatch', path.replace(/^\//, '')],
    { encoding: 'utf8' }
  );
  if (tracked.status !== 0) {
    console.log(`FAIL ${url}`);
    problems.push(`${url} → ${path} exists locally but is not git-tracked (would 404 on GitHub)${where}`);
    continue;
  }
  console.log(`ok   ${url}`);
}

console.log('');

if (problems.length) {
  console.error(`links:check FAILED — ${problems.length} broken cross-repo link(s):\n`);
  for (const p of problems) console.error(`  ${p}`);
  console.error(
    '\nOnly a 404/410 is a broken link. Transient statuses (429/5xx) and network\n' +
    'failures are reported as UNVERIFIED, because the server declining to answer\n' +
    'is not evidence that the target moved.'
  );
  console.error(
    '\nIf the target was renamed on the research side, update every reference here.'
  );
  process.exit(1);
}

if (unverified.length) {
  console.log(
    `\nlinks:check PASSED — but ${unverified.length} link(s) were NOT verified.\n` +
    '  Those links are unproven, not good.'
  );
  for (const u of unverified) console.log(`    - ${u}`);
  console.log(
    (ONLINE
      ? '\n  Either the server declined to answer (429/5xx — GitHub throttles the CI\n' +
        '  runner) or the link is an issue-template route, which GitHub answers 200\n' +
        '  for whether or not the template exists. Re-run, or clone the research\n' +
        '  repo alongside this one and run `npm run links:check` without --online.'
      : '\n  Run with --online to verify them over the network.')
  );
  process.exit(0);
}

console.log('links:check PASSED — every cross-repo link verified.');

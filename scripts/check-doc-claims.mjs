#!/usr/bin/env node
/**
 * Assert that prose in the docs agrees with the repository.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
 *
 * On 2026-12-03 the docs still said the 780G was "the pump this repo is waiting
 * on", three weeks after it started serving live data. Nothing caught it,
 * because every existing check verifies code, versions or links — none reads a
 * sentence. A version can be right in all five carriers while a paragraph on the
 * same page says the opposite.
 *
 * The site (loopwise.uk) learned this the expensive way: its claim checker is
 * what noticed 11 of 29 published claims had drifted. This is the same idea for
 * the prose a user actually reads here.
 *
 * ── WHAT IT CHECKS ───────────────────────────────────────────────────────
 *
 * Only claims that can be decided from the repository itself, with a quoted
 * reason. A claim that cannot be machine-checked is not added — and per the
 * site's rule, a thing that cannot be checked should not be stated as fact.
 *
 * Each rule is a regex that must NOT match (a phrase that would only appear if
 * the doc were stale), or must match a file whose contents are the ground truth.
 *
 * Exit 0 clean · 1 findings · 2 could not check (never silently pass).
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;

/** Files a user or contributor reads. Code comments are not policed. */
const DOCS = [
  'README.md',
  'USER-GUIDE.md',
  'CONTRIBUTING.md',
  'ROADMAP.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'WHATS-NEW.md',
  'docs',
];

/** Directories never worth scanning. */
const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage']);

function collect(path, out = []) {
  const abs = join(ROOT, path);
  let st;
  try {
    st = statSync(abs);
  } catch {
    return out;
  }
  if (st.isDirectory()) {
    for (const entry of readdirSync(abs)) {
      if (SKIP.has(entry)) continue;
      collect(join(path, entry), out);
    }
    return out;
  }
  if (extname(abs) === '.md') out.push(path);
  return out;
}

/**
 * A stale phrase: if this appears in a current-facing doc, the doc is wrong.
 *
 * `when` narrows the check. Several ROADMAP entries are a HISTORICAL record of
 * what was true at that release, and rewriting them would destroy the record —
 * those are matched only if the surrounding text does not mark them as history.
 */
const STALE_PHRASES = [
  {
    re: /the pump this repo is waiting on/i,
    why: 'the 780G has been in use since 27 November 2026, not awaited',
  },
  {
    re: /waiting (?:on|for) the pump to arrive/i,
    why: 'the pump arrived 12 November 2026 and has run live since 27 November',
  },
  {
    re: /has never been executed against a live CareLink account/i,
    why: 'the bridge has run against a live CareLink account since 2 December 2026',
  },
  {
    re: /no hardware has run this yet/i,
    why: 'a 780G + Instinct has run this since 27 November 2026',
  },
  {
    re: /engines\.node\s*>=\s*20/i,
    why: 'package.json declares engines.node >=22.12.0',
  },
  {
    re: /CI (?:runs|on) .{0,12}Node 20/i,
    why: 'the CI matrix is Node 22 and 24',
  },
  {
    re: /Guardian 4 or Simplera sensor is what this is (?:built|being built) for/i,
    why: 'the validated sensor is an Abbott Instinct; Guardian 4 and Simplera are untested',
  },
];

/** Standalone TODO markers left in user-facing docs. */
const TODO_RE = /\b(TODO|FIXME|XXX)\b/;

function main() {
  let files;
  try {
    files = DOCS.flatMap((d) => collect(d));
  } catch (err) {
    console.error(`could not read the docs tree: ${err.message}`);
    return 2;
  }
  if (!files.length) {
    console.error('no markdown found — refusing to report a pass on nothing');
    return 2;
  }

  const findings = [];

  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    const lines = text.split('\n');

    for (const [i, line] of lines.entries()) {
      for (const { re, why } of STALE_PHRASES) {
        if (!re.test(line)) continue;
        // A line that explicitly frames itself as history is a record, not a
        // claim. ROADMAP keeps its v0.1.x wording on purpose.
        if (/historical|at the time|was expected|as of v0\./i.test(line)) continue;
        findings.push({ file: rel, line: i + 1, text: line.trim().slice(0, 100), why });
      }

      // Only a marker that is the AUTHOR's own note — a TODO inside a quoted
      // excerpt (`\`SomeFile.java:294\``) describes someone else's code and is
      // part of the evidence, not an unfinished thought.
      const quoted = /`[^`]*\.[a-z]{2,4}:\d+`/.test(line);
      if (TODO_RE.test(line) && !quoted) {
        findings.push({
          file: rel,
          line: i + 1,
          text: line.trim().slice(0, 100),
          why: 'unresolved marker in user-facing documentation',
        });
      }
    }
  }

  if (findings.length) {
    console.error(`doc-claims: ${findings.length} stale claim(s)\n`);
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line}`);
      console.error(`    ${f.text}`);
      console.error(`    -> ${f.why}\n`);
    }
    return 1;
  }

  console.log(`doc-claims: ${files.length} file(s) checked, no stale claims`);
  return 0;
}

process.exitCode = main();

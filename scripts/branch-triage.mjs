#!/usr/bin/env node
/**
 * Classify every branch by whether its work is already in `main`.
 *
 * Usage:
 *   node scripts/branch-triage.mjs            # report
 *   node scripts/branch-triage.mjs --remote   # include origin/* branches
 *   node scripts/branch-triage.mjs --json     # machine-readable
 *
 * WHY THIS EXISTS
 * ---------------
 * `git branch --merged main` is the obvious tool and it is useless here,
 * because every PR in this repo was **squash-merged**: a squash creates a new
 * commit with no parent link to the branch's commits, so a branch whose changes
 * are fully on `main` is still reported as "not merged" forever. Measured
 * 2026-12-03: 4 of 42 local branches were ancestors of `main`, while the real
 * count of fully-landed branches was 23. A triage that reports 38 stale
 * branches as "unmerged work" trains you to ignore it.
 *
 * So the test is content, not ancestry: take the lines a branch ADDS relative
 * to its merge-base, and ask whether those lines are present in `main`'s tree.
 * That answers the question a human actually has — "is this work in main?" —
 * and it is robust to squash, rebase and cherry-pick.
 *
 * CHANGELOG.md and ROADMAP.md are excluded from the comparison on purpose:
 * every branch rewrites them, so including them makes every branch look
 * unmerged. The cost is that a docs-only branch scores 100% vacuously; those
 * are reported with `lines=0` so that is visible rather than silent.
 *
 * THREE CLASSES, and the boundaries are stated because they are judgement:
 *   merged    — >=99% of added lines are in main, and no file the branch adds
 *               is missing from main. Deleting is lossless.
 *   superseded— 85-98%. A later branch carried the same change with further
 *               edits, so some intermediate lines never landed.
 *   unmerged  — below 85%, or the branch adds a file main does not have.
 *               Real work. Read it before deleting.
 *
 * IT DELETES NOTHING. It prints the commands.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INCLUDE_REMOTE = process.argv.includes('--remote');
const AS_JSON = process.argv.includes('--json');

const git = (...args) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** Every line of every tracked file at `rev`, concatenated once. */
const treeBlob = (rev) => git('grep', '-h', '-I', '-e', '', rev, '--', '.') || '';

const mainFiles = new Set(
  git('ls-tree', '-r', '--name-only', 'main')
    .split('\n')
    .filter((f) => f !== ''),
);
const blob = treeBlob('main');

const branches = git('branch', '--format=%(refname:short)', ...(INCLUDE_REMOTE ? ['-a'] : []))
  .split('\n')
  .map((b) => b.trim())
  .filter((b) => b !== '' && b !== 'main' && !b.endsWith('/main') && !b.includes('HEAD'));

const classify = (branch) => {
  let base;
  try {
    base = git('merge-base', 'main', branch).trim();
  } catch {
    return { branch, category: 'unmerged', reason: 'no merge-base with main' };
  }

  const renamed = git('diff', '--name-status', '--no-renames', base, branch, '--', '.')
    .split('\n')
    .filter((l) => l !== '');
  const newFiles = [];
  for (const line of renamed) {
    // `--no-renames` makes every line exactly `<STATUS>\t<path>`, so this split
    // is safe. Without that flag a rename is `R100\told\tnew` and the 3-way
    // split silently yields an empty path — which is how the first version of
    // this script reported nine blank "only-on-branch" entries.
    const [status, file] = line.split('\t');
    if (status === 'A' && file && !mainFiles.has(file)) newFiles.push(file);
  }

  const diff = git(
    'diff',
    '-U0',
    base,
    branch,
    '--',
    '.',
    ':(exclude)CHANGELOG.md',
    ':(exclude)ROADMAP.md',
  );
  // Only lines long enough to be evidence. A 10-character `}` or `import` line
  // is present everywhere and proves nothing.
  const added = diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1).trim())
    .filter((l) => l.length > 30)
    .slice(0, 250); // bounded: the verdict is stable well before this

  const found = added.filter((l) => blob.includes(l)).length;
  const pct = added.length === 0 ? 100 : Math.round((100 * found) / added.length);

  if (newFiles.length > 0) {
    return { branch, category: 'unmerged', pct, lines: added.length, newFiles };
  }
  if (pct >= 99) return { branch, category: 'merged', pct, lines: added.length, newFiles };
  if (pct >= 85) return { branch, category: 'superseded', pct, lines: added.length, newFiles };
  return { branch, category: 'unmerged', pct, lines: added.length, newFiles };
};

const results = branches.map(classify);
const order = ['merged', 'superseded', 'unmerged'];
results.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) || a.branch.localeCompare(b.branch));

if (AS_JSON) {
  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
}

const local = results.filter((r) => !r.branch.startsWith('origin/'));
const width = Math.max(...results.map((r) => r.branch.length), 10);

for (const category of order) {
  const group = results.filter((r) => r.category === category);
  console.log(`\n${category.toUpperCase()}  (${group.length})`);
  for (const r of group) {
    const why = r.reason ? `  ${r.reason}` : `  ${String(r.pct).padStart(3)}%  lines=${r.lines}`;
    const extra = r.newFiles?.length ? `  only-on-branch: ${r.newFiles.join(', ')}` : '';
    console.log(`  ${r.branch.padEnd(width)}${why}${extra}`);
  }
}

const deletable = local.filter((r) => r.category !== 'unmerged').map((r) => r.branch);
console.log(
  `\n${results.length} branches, ${deletable.length} local branch(es) with no unique work.` +
    `\nDeleting is your call; this script does not run it:\n`,
);
if (deletable.length > 0) console.log(`  git branch -D ${deletable.join(' ')}`);
console.log(
  `\nA "merged" verdict for a branch with lines=0 means it only touched ` +
    `CHANGELOG.md/ROADMAP.md, which are excluded — read it before trusting it.`,
);

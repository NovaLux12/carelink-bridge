# Release automation: what fits this repo, and what does not

Written 2026-12-03 as research for the maintainer. Nothing here has been
released or tagged. The configs it describes are in the tree but **no workflow
calls them**, so they are inert until a human wires them up.

---

## The question

The maintainer suggested `release-please`. The honest answer is that
release-please solves a problem this repo does not have, and would damage the
one thing it does have. What follows is the evidence, then what I'd do instead.

---

## 1. What release-please actually does

`googleapis/release-please-action` is at **v5.0.0** (2026-04-22; the README still
shows `@v4` examples, which is how you end up on the old one). v5's only
breaking change over v4 is the Node 24 runtime. It bundles release-please
17.6.0.

It reads **Conventional Commits** on the default branch, computes a semver bump,
and keeps one open "release PR" that:

- bumps `package.json` **and** `package-lock.json` (the `node` strategy's
  `PackageLockJson` updater writes both `version` and `packages[""].version`,
  which is exactly the pair `check-version-sync.mjs` guards — so the two would
  not conflict),
- **rewrites `CHANGELOG.md`**, prepending a generated entry,
- on merge, tags the commit and creates the GitHub Release.

It does not publish to npm, so `"private": true` is fine. That part of the
maintainer's instinct was correct.

### Does it conflict with the hand-written CHANGELOG?

This is the decisive question, and the answer is a measured yes.

`src/updaters/changelog.ts` finds the first match of
`/\n###? v?[0-9[]/` and inserts the generated entry **above** it. Run against
this repo's actual CHANGELOG.md, that first match is at index 465, inside:

```
record, not reconstructed.

## [Unreleased]

_Nothing yet._

## [0.5.7] — 2026-11-30
```

So the entry lands above `## [Unreleased]` — i.e. it does not just append, it
reorders the top of the file, and from then on the file has two authors with
different voices.

That would be survivable if the two were equivalent. They are not:

| Release | Hand-written section | Commits release-please would have seen |
|---|---|---|
| 0.5.7 | 36 non-empty lines, 345 words | 2 commits: `chore: redact…`, `fix: a constant payload offset…` |
| 0.5.6 | 23 lines, 257 words | 2 commits |
| 0.5.5 | 30 lines, 275 words | 3 commits |
| 0.5.4 | 30 lines, 289 words | 4 commits |

A generated entry for 0.5.7 would be roughly:

```
### Bug Fixes
* a constant payload offset must not beat a configured IANA zone ([#234](…))
```

and every measured fact in the real entry — the `GMT+00:00` constant, the three
host timezones, the precedence rule and why a payload IANA zone still wins, the
mutation-checked test count — would be gone. That prose *is* the product here.
The CHANGELOG is the only place the reasoning behind a medical-data fix is
recorded, and it is written deliberately, not generated.

**Verdict: release-please must not own CHANGELOG.md.** `skip-changelog: true`
exists, and the config in this tree sets it.

### Does the 0.x convention survive?

The CHANGELOG header says *"0.x: minor = phase, patch = fixes within a phase"*.
release-please's default would turn a `feat:` into a **minor** bump — i.e. a new
*phase* — which is a much bigger claim than "a feature landed". The escape hatch
is `bump-patch-for-minor-pre-major: true`, which maps `feat:` → patch while
`< 1.0`. Combined with `bump-minor-pre-major: true` that gives:

| commit | bump |
|---|---|
| `fix:`, `perf:`, `revert:` | patch |
| `feat:` | **patch** (matches "patch = fixes within a phase") |
| `type!:` / `BREAKING CHANGE:` | minor → the next phase |

That is a defensible encoding of the convention. But it also means the version
is decided by commit subjects, and measured over the last 100 commits on `main`,
only 44 are `fix:` and 8 are `feat:` — the rest are `docs:`, `ci:`, `test:`,
`release:`, `deps:`, plus two non-conventional subjects. `feat:` appearing 8
times while the CHANGELOG shows three phases means the prefixes do not currently
carry the phase signal. Someone would have to change how they write commits for
this to be reliable, and the tool would then be encoding a decision the
maintainer makes in prose today.

### The blocker: it cannot coexist with `release.yml`

> **⚠ SNAPSHOT, 2026-12-03.** This document is the research record that led to
> the release-automation decision. Two of its statements have since been
> overtaken and are corrected inline below: `release.yml` is no longer a single
> job, and `docs/OPERATIONS.md` has been merged. Read it for the REASONING; for
> the current procedure use CONTRIBUTING.md §"Releasing".

`release.yml` triggers on `push: tags: ['v*.*.*']`, verifies ancestry, checks the
CHANGELOG section, re-runs typecheck/test/build/dist, and then runs
`gh release create`.

> **Updated 2026-12-04.** It is now **two jobs**, not one: `verify`
> (`contents: read`, runs `npm ci` and the whole gate) and `publish`
> (`contents: write`, `needs: verify`, whose only step is `gh release create` and
> which runs no install). The point was to stop a write-scoped token existing in
> a job that executes `npm ci`. Also, all `uses:` are SHA-pinned and
> `sha_pinning_required` is on at the repository level.

release-please creates the tag **and** the release itself. The only lever that
sounds like it decouples them, `skip-github-release`, does not: per
[#1295](https://github.com/googleapis/release-please/issues/1295) (open since
2022) and [#1561](https://github.com/googleapis/release-please/issues/1561), it
"only absolves release-please of its duty to handle the tagging" — it still
needs the release object to find the last released SHA. #1561 documents the
resulting deadlock verbatim: *"There are untagged, merged release PRs
outstanding - aborting"*. The option exists for repos that already tag
elsewhere, and it is known to wedge.

So the realistic options are:

- **Replace `release.yml`** with release-please. You would lose the ancestry
  check, the CHANGELOG-section check, and the `dist/` entrypoint check on the
  tagged commit — three checks that each caught a real defect — or have to
  reimplement them as `extra-files`/custom steps inside a release-please run.
- **Run alongside**, with release-please creating the tag and `release.yml`
  failing on `gh release create` because the release already exists.

Neither is better than the current workflow. This is where "nothing is out of
scope" meets "this does not fit", and the honest answer is the second one.

---

## 2. What I'd do instead — and did

Every release defect in this repo's history is a **mechanical step done by hand,
incompletely**, not a missing changelog generator:

- v0.1.1, v0.1.2 — `package.json` left at 0.1.0.
- v0.3.0 — announced with a date, no tag, `package.json` at 0.2.0.
- v0.5.4 — `carelink_bridge/config.yaml` and the HA Dockerfile's `FROM` left at
  0.5.3, so an app published under that release would have installed the
  previous version's code.
- `[Unreleased]` left comparing `v0.5.3...HEAD` for four releases, so it listed
  already-released changes while `0.5.4`–`0.5.7` had no link definition at all.

The first two are now guarded by `check-version-sync.mjs`; the last two were
guarded by nothing. So:

**`scripts/release-prepare.mjs`** (`npm run release:prepare -- --version X.Y.Z`)
rewrites all five carriers and then verifies with the repo's own guard. It
refuses to run unless the hand-written CHANGELOG section already exists with ≥3
non-empty lines — the prose gate is first, before any file is touched, because
the prose is the part a machine must not write. It does not commit, tag, or push.

**`check-version-sync.mjs --release`** extends the existing guard to the HA pin,
the Dockerfile `FROM`, and the CHANGELOG link block. Release-path only, because
those three are necessarily *stale* during the bump PR and correct at tag time.
`release.yml` runs it as its own step.

Falsified rather than assumed — all four mutations were run and observed red:

| mutation | result |
|---|---|
| `config.yaml` version → 0.5.6 | `config.yaml version: 0.5.6 != 0.5.7` |
| Dockerfile `FROM` → 0.5.6 | `Dockerfile FROM tag: 0.5.6 != 0.5.7` |
| `[Unreleased]` → `v0.5.3...HEAD` | `compares from 'v0.5.3...HEAD' but the newest section is 0.5.7` |
| delete `[0.5.5]:` link def | `'## [0.5.5]' has no '[0.5.5]:' link definition` |

and the first real run of `--release` immediately caught the live drift in
`CHANGELOG.md` (the four missing link definitions and the stale `[Unreleased]`),
which is fixed in the same commit.

`release-prepare.mjs` was run end-to-end against a throwaway copy with a
hand-written 0.6.0 section: dry-run touched nothing, the real run rewrote only
the 8 affected lines of `package-lock.json` (out of 2881), and the post-write
verification passed. Its failure paths were run too — no `--version`, a
non-semver version, a non-increasing version, and a missing CHANGELOG section
all exit 1 with a specific message.

### If you still want release-please for the *tag*

`release-please-config.json` and `.release-please-manifest.json` are in the tree,
set to `skip-changelog: true` (prose stays hand-written), `skip-github-release:
true` (configured but **known to wedge** — see #1561), and both pre-major bump
flags so `feat:` stays a patch. They are **not wired to any workflow** on
purpose. If you decide to adopt it, the workflow is:

```yaml
name: release-please
on:
  push:
    branches: [main]
permissions:
  contents: write
  pull-requests: write
jobs:
  release-please:
    runs-on: ubuntu-latest
    steps:
      - uses: googleapis/release-please-action@v5
        with:
          # A PAT, not GITHUB_TOKEN: releases created with GITHUB_TOKEN do not
          # trigger other workflows, so release.yml would never run on the tag.
          token: ${{ secrets.RELEASE_PLEASE_TOKEN }}
```

…and then `release.yml`'s `gh release create` step has to go, which is the trade
described above. **Recommendation: do not adopt.** The manifest files are there
so the decision is reversible in one PR, not so it is half-taken.

---

## 3. Prioritised plan

| # | Item | Why it helps | Effort | Risk | Adopt? |
|---|---|---|---|---|---|
| 1 | `check-version-sync --release` + `release.yml` step | Catches the v0.5.4 class (HA pin, image `FROM`) and the stale `[Unreleased]`/link block. Both were invisible to every check. | done | low | **yes** (committed) |
| 2 | `scripts/release-prepare.mjs` + `npm run release:prepare` | Automates the 5-carrier bump that was done by hand and forgotten 3 times. Refuses without the prose section; cannot commit or tag. | done | low | **yes** (committed) |
| 3 | Fix the live CHANGELOG link block | `[Unreleased]` listed 4 releases of already-shipped changes. Caught by #1 on its first run. | done | none | **yes** (committed) |
| 4 | `npm run verify` → `scripts/ci-local.sh` | The script existed and was referenced by **nothing** — not README, not CONTRIBUTING, not the PR template. One command instead of six. | done | none | **yes** (committed) |
| 5 | PR template: red-then-green proof, invariants | The template asked for `npx tsc --noEmit` (weaker than `npm run typecheck`) and never asked for the failure evidence the repo's own reviews demand. | done | none | **yes** (committed) |
| 6 | `.nvmrc`, `.gitattributes` | `.nvmrc`: `engines.node` said 22.12.0 but nothing pinned it locally. `.gitattributes`: nothing stopped a CRLF checkout from changing what the anchored regexes in the guards match. | done | low | **yes** (committed) |
| 7 | README → ADR index | 13 ADRs were reachable only by knowing `docs/adr/` exists. | done | none | **yes** (committed) |
| 8 | `npm run branches:triage` (content-based branch classifier) | `git branch --merged` says 4 of 42 are merged; the real answer is 19. Every PR is squash-merged, so ancestry never matches. The script classifies by whether the added lines exist in `main`. | done | low | **yes** (committed) |
| 9 | Delete the 19 merged + 5 superseded local branches | 31 local branches for ~7 with real content. Run the tool; it prints the command and deletes nothing. | 5 min | none | **yes** (run locally) |
| 10 | `docs/OPERATIONS.md` | Written on `docs/post-audit-update` (235 lines: the 2026-12-02 incident, how to read `/healthz`), never merged, and linked from nowhere. **✅ DONE — merged, and linked from `README.md` and `USER-GUIDE.md`.** | 2 min | low | done |
| 11 | `origin/fix/carepartner-stale-200` | **✅ DONE — merged in v0.5.8 (#295).** `src/carelink/client.ts` now gates on `payloadAge()` and keeps the freshest stale payload as a floor. Historically: **The most important unmerged item.** `src/carelink/client.ts` returned the first carepartner endpoint that answered HTTP 200 without checking whether the payload contained *current* data — and a device family that backend doesn't know gets 200 with records frozen at pairing day. The branch gates acceptance on the payload's own clock and keeps the newest stale payload as a floor, so it can only improve. 397 lines, 5 behavioural tests, 2 of which fail unfixed. | review | med | **yes** — review and merge |
| 12 | `AGENTS.md` / `CLAUDE.md` un-gitignore | Currently ignored with the rationale "the maintainer may keep them locally". A repo whose ADR index says "future maintainer (human or AI)" and which ships 65k of ARCHITECTURE reasoning would benefit from a committed entry-point file. | 30 min | low | **ask** — it is a policy choice, not a bug |
| 13 | Require `image` in branch protection | CONTRIBUTING says it is not a required context since 2026-11-16, so a red `image` does not block a merge. Settings-only; cannot be done from a PR. | 1 min | low | **yes** — maintainer action |
| 14 | CODEOWNERS granularity | `*  @NovaLux12` is correct for a solo maintainer; no change needed. | — | — | **no** |
| 15 | Dependabot: group `github-actions` minor+patch | npm already groups; actions did not. Measured #182–#186: five PRs for five one-line edits. | done | none | **yes** (committed) |
| 16 | release-please | Solves a problem this repo does not have, damages the CHANGELOG, and cannot coexist with `release.yml`. | — | high | **no** |
| 17 | Lint config | Deliberate absence, documented in CONTRIBUTING. A linter's first finding would be the prose-comment style that is the point. | — | — | **no** |

## 4. Gaps I could not close offline

- **Whether `image` should be a required context** is a repository-settings
  change. I can see CONTRIBUTING says it is not required; I cannot see the live
  config without a token.
- **Dependabot's current open PR count** — same reason.
- **Whether `docs/whats-new-plain-english` and `docs/whats-new-backdated` are the
  same work.** Both add `WHATS-NEW.md`, both have zero lines present in `main`,
  and both are checked out in worktrees (`/tmp/wt/whatsnew`). They look like two
  attempts at one document; picking between them is editorial.
- **Whether `release/v0.4.0`'s 23% of unmatched lines matter.** It is a release
  branch whose content was superseded by later releases; deleting it destroys
  the only record of that release's commit ordering, but the tag `v0.4.0` holds
  the tree.

---

## 5. Branch classification

**Run `npm run branches:triage` — that is the authoritative answer. What follows
is a snapshot with its date, and the reason a snapshot decays.**

42 local branches and 44 remote existed when this started. `git branch --merged
main` reported 4 of 42 as merged, which is wrong: every PR here was
**squash-merged**, so a squash creates a commit with no parent link to the
branch's commits, and a fully-landed branch shows as "unmerged" forever. A
triage reporting 38 stale branches as "unmerged work" trains you to ignore it.

`scripts/branch-triage.mjs` classifies by **content** instead: the lines a branch
adds relative to its merge-base, tested for presence in `main`'s tree. Robust to
squash, rebase and cherry-pick. Three classes:

- **merged** — ≥99% of added lines are in `main` and no file the branch adds is
  missing there. Deleting is lossless.
- **superseded** — 85–98%. A later branch carried the change with further edits.
- **unmerged** — below 85%, or the branch adds a file `main` does not have.

`CHANGELOG.md` and `ROADMAP.md` are excluded, because every branch rewrites them
and including them makes every branch look unmerged. The cost: a branch that
only touched those scores 100% vacuously, so those print `lines=0` — read one
before trusting it.

### Why this section is a snapshot, not a list

`main` moved **four commits** while this research was in progress, and two
branches classified as live work an hour earlier were merged in that window
(#282, #284). Any hardcoded list here would be wrong within a day, so the tool
is the deliverable and the list is an example. Snapshot at 2026-12-03:

```
MERGED (19):      chore/redact-clinical-figures  ci/macos-job
                  docs/changelog-{latest,main,mmol-arithmetic}
                  docs/empty-account-baseline     feat/doctor-deep
                  fix/marker-glucose-semantics    fix/untrack-node-modules
                  release/v0.4.1  release/v0.5.0   research/{226,237,250,258,259,279}
                  work/docker-latest  work/sea-spike

SUPERSEDED (5):   docs/v052-accuracy-audit  fix/limits-and-offset
                  work/ci-hardening  work/docs-sweep  work/ha-addon

UNMERGED (7):     docs/post-audit-update      0%  -> adds docs/OPERATIONS.md
                  docs/whats-new-backdated    0%  -> adds WHATS-NEW.md
                  backup/lane-gaps-bad-base  78%
                  ci/publish-image           76%
                  docs/v053-accuracy         67%
                  release/v0.4.0             78%
```

### The unmerged ones, and what to do

| Branch | What it is | Verdict |
|---|---|---|
| `origin/fix/carepartner-stale-200` | Stale-200 gate for the carepartner fallback. 397 lines, 5 tests, 2 failing unfixed. `main` still does `return resp.data` on any 200 without checking whether the payload holds *current* data — and a device family the legacy backend doesn't know gets 200 with records frozen at pairing day. | **Merge this.** Highest-value item in this whole report. |
| `origin/docs/point-at-canonical-research` | The same commit plus one docs change. Superset. | Merge, or drop in favour of the above. |
| `origin/fix/flex-detection-upstream` | Ancestor of the above plus the BLE fix already cherry-picked into `main`. Strictly subsumed. | Delete. |
| `docs/post-audit-update` | 235 lines of `docs/OPERATIONS.md` (the 2026-12-02 incident, how to read `/healthz`), plus CHANGELOG/CONTRIBUTING/README hunks that now conflict. | Take the file, not the branch. |
| `docs/whats-new-plain-english`, `docs/whats-new-backdated` | Both add `WHATS-NEW.md`; neither is on `main`; both are checked out in worktrees. Two attempts at one document. | Editorial call. |
| `backup/lane-gaps-bad-base`, `release/v0.4.0`, `ci/publish-image`, `docs/v053-accuracy` | Historical. Content landed by other means; the tags hold the trees. | Delete. |

### Remote branches

29 remote branches were fully merged at snapshot time. Deleting a remote branch
is a public act and the maintainer's call, so the script prints the local
command only. If wanted:

```bash
# after reviewing: npm run branches:triage -- --remote
git push origin --delete <branch>...
```

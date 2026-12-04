# Contributing

Thanks for considering a contribution. This fork exists
because the upstream maintainer stepped back and someone
with a 780G needed working code. We want it to stay small,
focused, and easy to review.

## Before you start

**Read [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) first.**
It explains the code, the data model, the test architecture,
and the cross-cutting concerns (auth, retry, token storage)
that the codebase is built around. A PR that conflicts with
the architecture is a longer review than a PR that fits it.

If your change is a **new architectural choice** (a new
failure-handling policy, a new login strategy, a new
dependency), write an ADR in `docs/adr/` first. The
[index](./docs/adr/README.md) explains the format.

## Workflow

1. Open an issue first for anything non-trivial (small typo
   fixes don't need an issue).

   **Is it a bridge bug or a vendor observation?** This bridge is a
   *client*; most interesting problems are not its bugs. If Medtronic
   changed something — a route exists/doesn't, a version list moved, a
   new country, a changed status code, a renamed field — file it in
   **[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research)**,
   the research repo that maps and continuously re-verifies this
   surface, using its
   [new-finding form](https://github.com/NovaLux12/carelink-api-research/issues/new?template=01-new-finding.yml).
   Its weekly drift sweep is what catches a change before it becomes a
   bridge outage. Issues on this repo are for bridge behaviour. The test:
   *if Medtronic did nothing, would it still be broken?* Yes → bridge
   issue. No → research finding.
2. Fork the repo, create a branch.
3. Make the change.
4. Run `npm run verify`. That runs **exactly** the steps `ci.yml` runs —
   typecheck (both tsconfigs), the suite, `build`, the dist-entrypoint check,
   the bundle (which builds *and executes* it), and the
   package.json/package-lock.json guard. A green `npm test` is a weaker claim:
   each of the other four has caught a defect the suite stayed green through.
   (`npx tsc --noEmit` on its own does not typecheck test files — use the
   script.)
5. Open a PR against `main`. CI runs on Node 22 and 24.
6. Wait for review. We'll try to respond within a week.

`.nvmrc` pins 22.12.0, the floor `engines.node` declares. `nvm use` picks it up;
CI's `ci (22)` leg runs on that major.

Nothing in this repo needs a native toolchain, a database or a network.
`npm ci && npm run verify` is the whole setup, and it works offline except for
the `cross-links` job.

## Ground rules

These are not negotiable:

- **No scope creep in PRs.** If your change is large, split
  it. PRs over 200 lines get extra review scrutiny. A bug
  fix, a refactor, and a new feature are three PRs, not one.
- **No silent private changes.** Anything in this fork that
  diverges from upstream must be clearly explained in the
  PR description. The PR template has an explicit section
  for this.
- **Tests for behaviour changes.** Bug fix? Add a regression
  test. New feature? Add a test that exercises it. Refactor
  with no behaviour change? Don't open the PR (see
  "out of scope" below).
- **A regression test must fail on the old code.** A test that
  passes before and after the fix is documentation, not a guard.
  Prove it: stash or revert the source change, run the test, watch
  it go red with the *specific* wrong value (not just "throws"),
  then restore. If it cannot be made to fail, say so in the PR and
  explain why — sometimes the defect is genuinely unobservable from
  a unit test, and that is a finding in itself. This is the rule
  that would have caught several defects the suite was green
  through.
- **Run the CI steps, not just the tests.** `./scripts/ci-local.sh`
  runs exactly what `.github/workflows/ci.yml` runs. `npm test`
  alone is a weaker claim: CI also builds `dist/`, proves the
  entrypoints the Dockerfile and systemd unit name actually
  resolve and load, builds and *executes* the single-file bundle,
  and checks `package.json` and `package-lock.json` agree. Each of
  those has caught a real defect that typecheck + test stayed green
  through.
- **Don't change the treatment `_id` derivation casually.** The id
  *is* the de-duplication key. Any change re-inserts every
  historically stored treatment as a new row on the next poll,
  because the re-send carries a new id for an event already there.
  If a fix needs a new scheme, it needs a migration plan (or a
  dual-id bridge) in the same PR. See #237 for the analysis.
- **Don't introduce new dependencies without justification.**
  Each one is a security review cost. See
  [ADR 0005](./docs/adr/0005-dependency-minimalism.md) for
  the policy and the current dependency count.
- **No new architectural decisions without an ADR.** If
  you're adding a retry strategy, an auth path, a config
  knob, a failure mode — write the ADR in the same PR.
  ADRs are cheap; the absence of one is expensive for the
  next maintainer.

## Code style

- TypeScript strict mode (already enabled in `tsconfig.json`).
- ESM (`"type": "module"` in `package.json`).
- No lint config yet — keep the code readable on its own
  merits. (If a real lint config would catch the kind of
  bug we've actually shipped, propose it as an ADR; don't
  add a "while I'm here" prettier config.)
- Prefer updating existing files over creating new ones.
- Prefer boring code over clever code. This is medical data.

## Commit messages

- Imperative mood ("Fix X", not "Fixed X").
- Reference the upstream PR or issue when applicable.
- One commit per logical change. Squash before review.

## Branch protection

`main` is protected. Every change goes through a PR with
required CI checks (the job was renamed from `test` to `ci` in
[#45](https://github.com/NovaLux12/carelink-bridge/pull/45), and
the required contexts follow the job name).

⚠ **The required contexts and the CI matrix are a pair that drifts.** They are
`ci (22)`, `ci (24)` and `cross-links` — matching the `[22, 24]` matrix plus the
`cross-links` job. Verified against the live branch-protection config 2026-11-29
(`gh api repos/NovaLux12/carelink-bridge/branches/main/protection --jq
'.required_status_checks.contexts'`). This
is recorded because it *had* drifted: until 2026-11-14 the required contexts
were `ci (20)` and `ci (22)` while the matrix was `[22, 24]` (Node 20 was
dropped when the floor moved to 22.12, ADR 0007), so `ci (20)` never reported
and `ci (24)` did not gate merges — a PR could sit blocked on a check that could
not run. Whenever the matrix or the job list changes, update the required
contexts in repository settings in the same change, or the protection silently
stops covering the new legs. Note that `enforce_admins` is on, so even the
maintainer cannot push directly. See
[ADR 0008](./docs/adr/0008-branch-protection-enforce-admins.md) for the
rationale.

**`image` is new and is not yet a required context** (added 2026-11-16, in the
same change that added the job). Until it is added to the branch-protection
config it runs and can fail, but a red `image` does not block a merge. It has
to be added by a maintainer with admin rights on the repo settings — it cannot
be changed from a PR.

## Testing with real CareLink data

You can run the unit tests (`npm test`) without a CareLink
account — they use mocked fixtures. To run the bridge
against a real account, you'll need:

- A CareLink account with a connected pump.
- A Nightscout instance.
- Then `npm run login` followed by `npm start`.

**Real-data testing is at your own risk** and may violate
Medtronic's Terms of Service. Don't commit your
`logindata.json`; don't paste your real CareLink username
or Nightscout API secret in issues or PRs.

If you find a bug that only shows up against real data, the
most useful thing you can do is:

1. Add a sanitised fixture to `test/samples.ts`. Strip **your username, account
   IDs, patient identifiers — and `deviceSerialNumber`.** That last one is the
   one the source code explicitly warns about: the `Device identity` log line
   writes it verbatim and is not redacted, so a fixture built by copying a real
   payload will carry a persistent hardware identifier unless you remove it.
2. Write a regression test against the fixture.
3. Open the PR with the test failing, then the fix
   making it pass.

That gives the next maintainer something to test against
without needing their own real pump.

**If the real-data probe taught you something about the vendor
surface** — not just about this bridge — that belongs in the research
repo too. File it via its
[new-finding form](https://github.com/NovaLux12/carelink-api-research/issues/new?template=01-new-finding.yml)
and cite the `findings-log/` path it lands in from your PR, so the
finding is pinned rather than only described. The bridge's own
vendor claims live in
[`docs/vendor-api/README.md`](./docs/vendor-api/README.md), which records
which finding each source comment rests on.

## Releasing (maintainers)

Version metadata must stay in sync — v0.1.1 and v0.1.2
shipped with `package.json` still at `0.1.0`
(`git show v0.1.1:package.json` and `v0.1.2` both read
`"version": "0.1.0"`, while the tags were `v0.1.1` and
`v0.1.2`). v0.1.3 was the fix: it reads `0.1.3` and matches its
tag. So the drift was **v0.1.1–v0.1.2**, and v0.1.3 closed it —
which is why
[#17](https://github.com/NovaLux12/carelink-bridge/issues/17)
was filed against the gap and this checklist exists.

**The same drift happened again, in a worse form, and was closed on 2026-11-12.**
The v0.3.0 and v0.4.0 *code* merged over months while `package.json` stayed at
`0.2.0` and no tag was cut, so `ROADMAP.md` said "Shipped 2026-09-09" for a
version that did not exist anywhere in git or on the releases page. Anyone
reading the roadmap to decide what they were running was misled.

The rule that came out of it, and which the v0.3.0 release was cut to satisfy:
**"shipped" means a tag exists.** If the code is on `main` but untagged, the
roadmap must say so in those words, and cutting that tag is the next release's
job — not a later phase's.

For every release:

1. **Write the CHANGELOG prose first.** A `## [X.Y.Z] — YYYY-MM-DD` section with
   at least three non-empty lines. This cannot be automated and it is the one
   step everything else depends on: `release.yml` extracts this section verbatim
   as the GitHub release body, and refuses to publish a section with fewer than
   three lines.
2. **Run `npm run release:prepare -- --version X.Y.Z`.** It rewrites every
   version carrier — `package.json`, both fields in `package-lock.json`,
   `.release-please-manifest.json`, `carelink_bridge/config.yaml`, the HA
   Dockerfile's `FROM` tag, and the CHANGELOG's `[Unreleased]`/compare-link
   block — then verifies the result with `check-version-sync.mjs --tag vX.Y.Z
   --release`. It refuses to run before the CHANGELOG section exists, and it
   does **not** commit, tag or push.

   Those six files are together because every historical release defect was one
   of them being forgotten: v0.1.1/v0.1.2 shipped with `package.json` at 0.1.0;
   v0.5.4 shipped with the HA pin still reading 0.5.3, so an app published under
   it would have installed the previous version's code; `[Unreleased]` still
   compared `v0.5.3...HEAD` four releases later, so it listed already-released
   changes; and v0.5.8 was tagged and published while
   `.release-please-manifest.json` still read `0.5.7`, so the next release would
   have been computed from a stale base (#329). Doing them by hand is how that
   happened. `npm run verify:sync` compares all six, so a missed one fails CI
   rather than being discovered at the next release.
3. **Run the vendor-surface regression suite: `npm run drift:check`.**
   It executes
   [`regression/hurl/run.sh`](https://github.com/NovaLux12/carelink-api-research/blob/main/regression/hurl/run.sh)
   from a sibling clone of the research repo, and needs `hurl` and `jq`
   installed. **Do this before you tag** — a non-zero exit means Medtronic
   moved something under us, and tagging a release that is already broken
   would make the tag the published record of it.

   Two things to know before you run it. It **sends live traffic to
   Medtronic's production servers** — 109 requests across twelve
   hosts, two seconds apart, read-only apart from two pinned POSTs. That
   is the research repo's deliberate probing budget, and running it more
   than once per release is not free politeness. And it needs a network
   round trip, so a **network failure is not drift**: the sweep's own
   rule is that only two consecutive reds count, because CI network
   failures look exactly like vendor drift.
   If it fails, re-run once; if it fails again, read
   [`docs/vendor-api/README.md`](./docs/vendor-api/README.md), decide with
   the evidence, and only then proceed.
4. **Run `npm run verify`.** This is the same gate CI enforces
   (`scripts/ci-local.sh` — typecheck, the full suite, build, the dist-entrypoint
   check, the bundle smoke, version sync, and the docs-claims check). Tagging
   without it means the tag is the first thing to discover a red suite.
5. Merge those changes via PR like any other. Every PR here is **squash-merged**,
   so the branch HEAD is not the commit that lands on `main`.
6. **Get onto the merge commit before you tag** —
   `git checkout main && git pull` — then
   `git tag vX.Y.Z && git push origin vX.Y.Z`.
   Tagging your local branch HEAD instead tags a commit that is not on `main`,
   which `release.yml`'s ancestry check rejects. That check exists because a tag
   on an unreviewed branch can otherwise move the published `:latest` image.
7. **Do not run `gh release create`.** The `Release` workflow
   (`.github/workflows/release.yml`) runs on the tag push and creates the
   GitHub release itself, taking the notes from the CHANGELOG section — so the
   notes cannot disagree with the CHANGELOG. Running `gh release create` by
   hand first makes that step fail on a release that already exists, and the
   hand-typed notes are exactly what the workflow exists to prevent. Watch the
   run instead: `gh run watch`.
8. Check ROADMAP.md — a phase marked "shipped" must have
   a matching tag and release.
9. If a new architectural decision was made in this
   release, the ADR should already exist in `docs/adr/`.
   Confirm the index table is up to date.

**What is enforced by automation, and what is not.** This matters because the
enforced items fail loudly and the unenforced ones fail silently, and the
silent ones have caused every historical release defect.

| Step | Enforced? | Where |
|---|---|---|
| package.json / package-lock version agree | yes | `ci.yml` ("versions agree") |
| package.json version == the tag | yes | `release.yml` **and** `docker.yml` — a mismatch fails before any image is published |
| HA app `version:` and Dockerfile `FROM` == the tag | yes | `release.yml` (`check-version-sync.mjs --release`) |
| CHANGELOG `[Unreleased]`/compare links are current | yes | `release.yml` (`check-version-sync.mjs --release`) |
| Tag is `vX.Y.Z` | yes | `release.yml` |
| Tag commit is an ancestor of `main` | yes | `release.yml` |
| CHANGELOG has a non-empty `## [X.Y.Z]` section | yes | `release.yml` (literal match, so `## [0X4Y2]` cannot stand in for `0.4.2`) |
| typecheck / test / build on the tagged commit | yes | `release.yml` |
| The published image actually runs | yes | `docker.yml` smoke job (pulls back from the registry) |
| `latest` means "current release" | yes | `docker.yml` — suppressed on dispatch, and asserted on the registry |
| **`npm run drift:check` (step 3)** | **no** | nothing runs it. It needs a sibling clone of the research repo, `hurl` and `jq`, and it sends live traffic to Medtronic, so it is deliberately not in CI. **This is the one release step a machine cannot catch for you.** |
| ROADMAP/ADR consistency (steps 7–8) | no | review only |

Anything in the table marked "no" is a judgement call you are making, not a
check that ran. If you skip step 3, say so in the release notes rather than
leaving the next maintainer to assume it passed.

## What we won't accept

- Closed-loop insulin logic (out of scope; this is a data
  bridge). See [ROADMAP.md](./ROADMAP.md#out-of-scope-explicitly).
- Features that replace official CareLink safety
  notifications. The bridge surfaces CareLink's existing
  alarms; we don't add new alarm sources.
- Reformatting / refactoring with no behaviour change
  (no "while I'm here" rewrites).
- New dependencies for trivial functionality. See
  [ADR 0005](./docs/adr/0005-dependency-minimalism.md).
- New architectural choices without an ADR. See "Ground
  rules" above.

## How to ask a question

Open a [question issue](https://github.com/NovaLux12/carelink-bridge/issues/new?template=question.yml)
— don't email, don't DM. Issues are searchable and the
answer benefits the next person.

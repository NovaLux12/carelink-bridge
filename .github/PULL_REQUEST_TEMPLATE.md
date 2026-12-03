## What does this PR do?

<!-- One-paragraph summary. If it fixes a bug, say so. If it adds a feature, link to the issue it addresses. -->

## Related issue

<!-- Link to the GitHub issue this fixes or addresses, e.g. "Fixes #12" or "Addresses #8". -->

## Type of change

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to change)
- [ ] Documentation / README update
- [ ] CI / build / dev tooling

## How was this tested?

<!--
`npm run verify` runs exactly what ci.yml runs — typecheck, test, build, the
dist-entrypoint check, the bundle (which builds AND executes it), and the
package.json/package-lock.json guard. A green `npm test` alone is a weaker
claim: it misses four checks, and each one has caught a real defect.
For real-CareLink testing: only do this with your own account, only with credentials
you control. NEVER commit credentials or logindata.json.
-->

- [ ] `npm run verify` passes locally (the full CI step list, not just `npm test`)
- [ ] Tested against real CareLink data (describe above)
- [ ] Tested against mocked fixtures only

## If this is a bug fix: the failure it fixes

<!--
This repo's review standard is red-then-green — a regression test OBSERVED
FAILING for the reason you say it fails, then passing with the fix. Several
shipped defects were "covered" by tests that could never fail: v0.5.0's
correctness release removed three assertions that compared the payload to
itself. Paste the red output verbatim; a summary of it is not the same evidence.

Delete this section for a feature or a docs change.
-->

```
# with the fix reverted (or before it):
<paste the failing assertion / red output here>
```

What was the *mechanism*? The useful part of a bug report is why the old code
was wrong, not that it was.

## Invariants this change must not break

<!-- Tick the ones that apply and say how you checked. These are the things that
have broken before and that CI cannot fully see. -->

- [ ] **Treatment identity is unchanged.** `_id` / `identifier` is the dedupe
      key on a real Nightscout; changing how it is derived appends duplicate
      rows for every existing patient unless there is a migration. See
      `test/treatment-idempotence.test.ts` and the `identifier` note in
      `src/transform/treatments.ts`. If changed on purpose, say what happens to
      rows already published.
- [ ] **No version carrier was left behind.** A release needs `package.json`,
      both version fields in `package-lock.json`, `carelink_bridge/config.yaml`
      and the HA Dockerfile's `FROM` tag to agree. `npm run release:prepare --
      --version X.Y.Z` does all five.
- [ ] **Nothing stageable holds a secret:** `logindata.json`, `state.json`,
      `.env*`, and the atomic writers' `.tmp` sidecars are ignored — check
      `git status` before `git add -A`.
- [ ] **No new dependency** without an ADR — see
      [ADR 0005](./docs/adr/0005-dependency-minimalism.md).

## Upstream relationship

<!--
Does this change diverge from domien-f/carelink-bridge?
If so, why, and is there an upstream PR or issue that should be linked?
The fork should only carry changes that landed in or were submitted upstream.
-->

- [ ] No divergence — the change is also applicable to (or already submitted to) upstream
- [ ] Diverges from upstream — see explanation above

## Vendor-surface impact

<!--
Medtronic publishes no API documentation, so every claim about it rests on
[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research).
If this PR changes, adds, or re-verifies a vendor claim — a route, a status code,
the discovery pin, the version list, device vocabulary, an error class — say so.
-->

- [ ] No vendor-surface change (pure bridge logic)
- [ ] Vendor claim checked against the [research map](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/00-summary-the-map.md)
- [ ] Vendor change observed — filed upstream as a [finding](https://github.com/NovaLux12/carelink-api-research/issues/new?template=01-new-finding.yml): <link>

`npm run drift:check` (maintainer release step only — needs a sibling clone of
the research repo plus `hurl` and `jq`; write `n/a` if not applicable):

```
drift:check exit: __
```

## Checklist

- [ ] My change matches the contribution guidelines in CONTRIBUTING.md
- [ ] I've added tests for the behaviour change
- [ ] I've updated the `[Unreleased]` section of CHANGELOG.md
- [ ] I've updated relevant docs (README, ROADMAP, etc.) if needed
- [ ] If this is a new architectural choice, an ADR is in `docs/adr/` and indexed

## Security

- [ ] No credentials, tokens, or `logindata.json` content is included in this PR
- [ ] No new external network calls without justification
- [ ] No patient-identifying data is included (sample IDs, care-partner usernames, etc.)
# Roadmap

This fork has a phased plan. Each phase is opt-in — don't ship
phase N+1 until phase N is solid. PRs welcome against any
phase. Read this document if you want to know **what's coming,
why, and what it's blocked on**.

## How to read this document

Each phase below has the same shape:

1. **Goal** — what the phase is for.
2. **Status** — shipped, in progress, or blocked.
3. **What's in it** — the bullet list.
4. **Why this exists** — the rationale. This is the most
   important section: future maintainers who don't have
   today's context need to know what forces shaped the
   decision.
5. **What unblocks it** — the explicit gate. A phase marked
   "blocked" should name the specific thing that's missing.
6. **Tracking** — the GitHub issue and any workboard card.

## Phase status (2026-12-16)

**"Shipped" in this table means a tag and a release exist.** That distinction
had to be drawn on 2026-11-12 because it had stopped being true: v0.3.0 was
marked shipped with a date while no such tag existed anywhere, so
`package.json` read `0.2.0` and `git tag` stopped at `v0.2.0`. **That drift is
now closed** — `v0.3.0` was tagged and released on 2026-11-12, `v0.3.1`
followed the same day, `v0.4.0`/`v0.4.1` on 2026-11-14, `v0.4.2` on
2026-11-15, and `v0.5.0` on 2026-11-29. `v0.5.1`–`v0.5.8` followed between
2026-11-29 and 2026-12-03, `v0.5.9` on 2026-12-05, and `v0.5.10` on
2026-12-16. `package.json` reads `0.5.10`.

| Phase | Code on `main` | Tag / release | Notes |
|-------|---------------|---------------|-------|
| v0.1.0 | ✅ | **v0.1.0** (2026-07-18) | Minimum viable fork |
| v0.1.1 | ✅ | **v0.1.1** (2026-07-19) | Post-release hygiene |
| v0.1.2 | ✅ | **v0.1.2** (2026-07-19) | Supply-chain reduction |
| v0.1.3 | ✅ | **v0.1.3** (2026-07-19) | Deployment artifacts |
| v0.1.4 | ✅ | **v0.1.4** (2026-07-19) | Auth retry reliability |
| v0.1.5 | ✅ | **v0.1.5** (2026-07-19) | Username source fix |
| v0.1.6 | ✅ | **v0.1.6** (2026-07-19) | `npm run doctor` |
| v0.2.0 | ✅ | **v0.2.0** (2026-07-22) | Safety + reliability hardening. The operability items (graceful shutdown, stale-data alert) merged five days *after* this tag — see the note in the v0.2.0 section |
| v0.3.0 | ✅ | **v0.3.0** (2026-11-12) | Circuit breaker, persistent state (#58), loopback `/healthz` + `/metrics` (#59), structured logs (#51), pump **treatments** and SmartGuard **auto-mode** (#123), 73-code alarm tiering (#128), 594-test suite |
| v0.3.1 | ✅ | **v0.3.1** (2026-11-12) | Documentation accuracy across 16 files, and a validation guide that instructed readers to publish their pump serial. No behaviour change |
| v0.4.0 | ✅ | **v0.4.0** (2026-11-14) | **Reused number.** Originally reserved for observability, which shipped inside v0.3.0. Reassigned 2026-11-13 to validation-day readiness: v13 payload gate, treatment idempotence, vendor-derived alarm tiers, Loop/Nightscout conformance, failable `/healthz`, Node 22.12, tag-triggered release. 657-test suite |
| v0.4.1 | ✅ | **v0.4.1** (2026-11-14) | The three fixes the v0.4.0 tag predates: portable `open()` flags, browser-login profile reuse, `monitor/data`'s `deviceFamily`. Plus a macOS CI leg and the GHCR publish workflow |
| v0.4.2 | ✅ | **v0.4.2** (2026-11-15) | `doctor`: a secured Nightscout reported as unreachable, the nested `verifyauth` shape, the hardcoded discovery pin (#145). Docker `doctor:dist` / `login:dist` (#146). First release whose image is genuinely release-numbered |
| v0.5.0 | ✅ | **v0.5.0** (2026-11-29) | **Correctness release.** The four defects a live 780G
exposed, all of which had been publishing wrong numbers or duplicates: marker glucose
unit/sentinel/provenance (#200–#206), auto-mode and low-glucose-suspend published as
levels rather than edges (#204 — 82% of all treatment rows in a 48 h window were
duplicates of these two), bolus identity and extended-bolus shape (#202/#203), and a
staleness gate that compared the payload to itself (#194). Plus the pump BG target range
on `devicestatus.carelink.bgTargets` (#148), `relativeOffset` consumed (#147), and
`doctor --deep` (#145). 894-test suite |
| v0.5.1 | ✅ | **v0.5.1** (2026-11-29) | Patch: untracked a `node_modules` symlink that leaked an absolute home path into every clone, closed the `.env`-backup gap, and extended the macOS leg's coverage to the second atomic write. |
| v0.5.2 | ✅ | **v0.5.2** (2026-11-29) | The v13 marker wrapper, and the bolus-to-meal pairing it broke. Treatments had stopped publishing on the v13 route the moment v0.5.0 made that route reachable. 15 treatments from a live payload where the release produced 0. |
| v0.5.3 | ✅ | **v0.5.3** (2026-11-29) | Five defects a second review session filed against v0.5.2: silent batch loss on a failed upload (#212), unvalidated `sgv` values (#213), the bundle dropping `doctor --deep` (#218), Combo Bolus IOB shape (#219), and a slot-floored anchor reintroducing duplicate `_id`s (#220). 925-test suite. |
| v0.5.4 | ✅ | **v0.5.4** (2026-11-30) | Sensor state read from all three carriers and resolved pessimistically, so a healthy top-level field can no longer mask a real dropout (#193). Plus the HA app pin, which had stayed at 0.5.3 and would have installed the previous version's code. 942-test suite. |
| v0.5.5 | ✅ | **v0.5.5** (2026-11-30) | Diagnostic fidelity, from the live account: the pump-clock log named fields from the clock pair it did not use, and `clientTimeZoneName` — the field that dates every reading on the v13 route — was absent from the census entirely. Now reported, with a `fixedOffset` flag so a non-DST constant offset is visible before a clock change finds it. 952-test suite. |
| v0.5.6 | ✅ | **v0.5.6** (2026-11-30) | CI only: the macOS leg moves to tag pushes, because GitHub's macOS arm64 runners could not be acquired at all (three attempts, zero steps, ~54 min). No code change — this release verifies the new gate. |
| v0.5.8 | ✅ | **v0.5.8** (2026-12-03) | A full audit of the data, duplication, reliability, observability, security and test surfaces: 25 fixes, 1,079-test suite. The three that changed what the bridge does with your data are the mmol/mg-dL unit decision (#238), marker timestamps that were an hour early (#251), and a frozen HTTP 200 that ended the carepartner endpoint search (#295). Also adds `docs/OPERATIONS.md`, a duplicate detector, and release tooling that refuses to run until the changelog section exists. |
| v0.5.7 | ✅ | **v0.5.7** (2026-11-30) | A constant payload offset (`GMT+00:00`) could override a configured IANA zone, dating readings an hour wrong through BST without any error. Now a constant loses to `CARELINK_ASSUME_TIMEZONE`; a payload *IANA* zone still wins. 957-test suite. |
| v0.5.9 | ✅ | **v0.5.9** (2026-12-05) | One defect with many faces: a treatment's identifier was derived from how it happened to be assembled on a given poll, so a meal and its bolus arriving in different polls, or two boluses in the same minute, could each be stored twice under two ids. The identifier is now intrinsic to the marker (`minute \| marker.type \| content \| ordinal`), which also closes the window-drain renumbering. Forward-only: bolus ids are not recomputable from stored rows, so existing rows are left alone rather than deleted or duplicated (91% of a live window was that class). Plus nine poll-loop defects including a data-age gauge that a future-dated reading could pin at zero, alarms swallowed with the stale readings they arrived with, and the release-please manifest sitting a release behind. All 20 workflow actions SHA-pinned, `release.yml` split so no write token reaches a job that runs `npm ci`, and a weekly drift workflow so the docs cannot rot unseen. 1,272-test suite. |
| v0.5.10 | ✅ | **v0.5.10** (2026-12-16) | Hardening from three independent audits and the 2026-12-05..15 research findings; 20 commits. Treatment identity is now route-blind and jitter-proof (#346, ADR 0015); an unpaired meal whose bolus arrives next poll is held and reconciled instead of publishing a second carb row (#358/#364). Data-path: frozen v13 payloads aged from their newest reading, 403 no longer burns refresh rotations, care-partner `display/message` uses the lowercase `carepartner` role token, multiple linked patients refused, vendor URLs must be https. Runtime: future-skew wired to `/healthz` and the watchdog, stale alerter fires once and its watermark survives restarts, cold start reports degraded, numeric env vars strict, Docker stop grace 90 s. Login: non-TTY failure exits 78; `CARELINK_LOGINDATA_FILE` and `CARELINK_LOGIN_CALLBACK_URL` support. Time/unit: ambiguous fall-back resolves to the earlier instant, alert threshold above 40 proves mg/dL, `last_alarm.sg` converted on both paths. 1,447-test suite. |
| v0.6.0 | ⬜ | — | **Distribution** (was the original v0.5.0 scope). systemd unit (v0.1.3),
`Dockerfile` (#61), published multi-arch image (#142/#155), working single-file bundle
(#162/#167), and the SEA question answered (#176: works, but needs Node ≥ 25.5). Remaining:
the SEA version-floor decision (collides with ADR 0007), and the HA add-on — which only runs
on HA OS/Supervised, not plain-container installs |
| v0.7.0+ | ❌ | — | Proposed, low priority |

---

## v0.1.0 — minimum viable fork

**Goal:** pick up the bridge while the upstream maintainer is
quiet and fix the one known broken case.

- [x] Fork from [domien-f/carelink-bridge](https://github.com/domien-f/carelink-bridge)
- [x] Cherry-pick [PR #2](https://github.com/domien-f/carelink-bridge/pull/2) (BLE device detection fix by @terminalcommand)
- [x] Add CI (vitest + tsc on Node 20/22)
- [x] Community fork README + ROADMAP + CONTRIBUTING + SECURITY

## v0.1.1 — post-release hygiene (shipped 2026-07-19)

- [x] Default `USE_PROXY` to `false`; remove undocumented `my.env` lookups; clarify `SECURITY.md` contact
- [x] `package.json` version 2.0.0 → 0.1.0 (match tag); README Acknowledgements credit terminalcommand + nraverdy
- [x] Regression test for cherry-picked BLE device detection fix
- [x] Drop Node 18 (EOL April 2025); bump vitest to ^4 (kills 5 transitive dev CVEs)
- [x] Issues enabled; Dependabot security updates enabled; branch protection on `main`

**Why this exists:** a fork can only carry its own weight if
its own house is in order. Five things were broken or fragile
in the inherited state; this phase fixed them all together
because the test of "is this fork actually safe to use" is
the conjunction of those things, not any one of them.

## v0.1.2 — supply-chain reduction (shipped 2026-07-19)

- [x] Removed proxy code path (now dead after v0.1.1 `USE_PROXY=false` default). -146/+18 lines, 2 fewer direct deps.
- [x] Documented `HTTPS_PROXY` env var as the standard proxy mechanism (axios respects it natively).

See [ADR 0004](./docs/adr/0004-no-fork-specific-proxy-code.md)
for the full rationale.

## v0.1.3 — deployment artifacts (shipped 2026-07-19)

- [x] `deploy/systemd/carelink-bridge.service` — user-level systemd unit with hardening
- [x] `deploy/systemd/carelink-bridge.env.example` — env file template
- [x] `deploy/install.sh` — idempotent first-time install + updates
- [x] `deploy/README.md` — full deployment runbook
- [x] `deploy/nightscout-docker-compose.yml` — Nightscout + mongo + cloudflared stack

**Why this phase jumped the queue:** the maintainer's 780G
pump was expected in November 2026. Deployment prep was
shipped early so the bridge could be live within an hour of
first data once the pump arrived. *Historical note from
v0.1.3: real-data validation was pending at the time.
The pump arrived and the bridge has run against it since
27 November 2026 — see the release table at the top of this file, and
[WHATS-NEW.md](./WHATS-NEW.md).*

## v0.1.4 — auth retry reliability (shipped 2026-07-19)

- [x] 401/403 from CareLink now forces a token refresh on the next retry.
- [x] Token expiry margin widened from 60s to 600s, matching the `carelink-python-client` reference.
- [x] Carepartner data-endpoint fallbacks are now a known-version list (13, 11, 6, 5) instead of a hardcoded v5/v6 chain. *Historical — the list as it stood in v0.1.4; v5 was later dropped and v12 added. Current list is `[13, 12, 11, 6]` (see `BLE_API_VERSIONS` in `src/carelink/client.ts`).*

**Why this exists:** a token invalidated mid-lifetime (most
commonly by the CareLink phone app logging into the same
account) was previously retried until natural expiry. Widening
the expiry margin closes the "token passes the check, expires
mid-fetch" window. The known-version list degrades sanely
when Medtronic ships a new cumulus version.

## v0.1.5 — username source fix (shipped 2026-07-19)

- [x] Data POST bodies now use the username CareLink reports from `/patient/users/me` instead of `CARELINK_USERNAME` verbatim.

**Why this exists:** operators who enter their email while
their CareLink username differs were sending the wrong
identifier on every data request. The bridge now prefers
the server-reported username, falling back to the configured
value, the same source `nightscout-connect` and
`carelink-python-client` use.

## v0.1.6 — `npm run doctor` (shipped 2026-07-19)

- [x] `npm run doctor` — pre-flight self-check (env vars, CareLink reachable, Nightscout reachable, login token valid)
- [x] Discovery app-version string is now a documented constant (in `src/login.ts` at this tag; extracted into `src/discovery.ts` in v0.2.0 — see below)

**Why this exists:** "why is no data showing up" used to
require reading logs and guessing. `npm run doctor` turns
that into a specific, named failure in one command. Exit
code is non-zero when a check reports `✗`, so it can gate a
deploy — but only on that: a `!` (warning) row, including a
missing `logindata.json`, still exits `0`. See the exit-code
note in [deploy/README.md](./deploy/README.md#pre-flight-check-npm-run-doctor).

## v0.2.0 — safety + reliability hardening (shipped 2026-07-22)

- [x] Atomic 0600 `logindata.json` write — closes the world-readable window the previous `writeFileSync` + `chmod` path left open. See [ADR 0003](./docs/adr/0003-atomic-token-write.md).
- [x] mmol/L safety — a mmol/L CareLink account is now converted to mg/dL at the SGV assignment site. Without this, downstream looping clients (Loop, xDrip, AAPS) over-deliver insulin.
- [x] Last-alarm policy — `src/last-alarm.ts` surfaces CareLink alarms as `devicestatus.last_alarm`; priority-1 codes hit `console.warn` always-on. **No alarm relay to Nightscout `/api/v1/treatments.json`.**
- [x] `forceRefresh` successive-401 regression fix — `authenticate()` returns `Promise<boolean>`; the flag stays set across consecutive 401s.
- [x] `NoAuth0SSOConfigurationError` named class + `selectAuth0ConfigUrl` helper.
- [x] Discovery pinning — `DISCOVERY_APP_VERSION` and `buildDiscoveryUrl` extracted into `src/discovery.ts`. See [ADR 0002](./docs/adr/0002-discovery-app-version-pin.md).
- [x] Refresh-failure classification — `isPermanentRefreshFailure` predicate; the token file is only deleted on a permanent Auth0 failure, not on transport / 5xx / 429 / local-disk errors.
- [x] Status-aware capped exponential backoff with jitter, honour `Retry-After` — see [ADR 0001](./docs/adr/0001-status-aware-retry-policy.md).
- [x] Removed `CARELINK_MAX_RETRY_DURATION` env and the related Config / options field / default — the option had no defined unit, the fetch loop never honoured it, and the new retry policy supersedes it.
- [x] Graceful SIGTERM/SIGINT shutdown — on signal, the request loop finishes the current fetch+upload cycle, then exits 0. 10s force-exit timer prevents hanging. Second signal forces exit. **Merged 2026-07-27 in [PR #43](https://github.com/NovaLux12/carelink-bridge/pull/43) — five days after the `v0.2.0` tag, so v0.2.0 does not contain it.** Verified: `git merge-base --is-ancestor a9d4719 v0.2.0` fails and `git show v0.2.0:src/main.ts` has no `SIGTERM` handler. First released in **v0.3.0**.
- [x] Stale-data alert — tracks `lastSuccessTimestamp`; logs a `STALE` warning after `CARELINK_STALE_THRESHOLD_MINUTES` (default 15) with no successful fetch. One-shot per stale period. **Same PR #43, post-tag — first released in v0.3.0.** (`git show v0.2.0:src/config.ts` has no stale-threshold key.)
- [x] Optional stale webhook — if `STALE_WEBHOOK_URL` is set, POSTs JSON `{bridge, since, threshold_ms}` on stale entry. **Same PR #43, post-tag — first released in v0.3.0.**

**Why this exists:** v0.1.x was "make it work." v0.2.0 is
"make it not silently hurt someone." The mmol/L conversion
is the load-bearing safety item — a non-US CareLink account
flowing into Nightscout as if it were mg/dL causes
over-bolus. Everything else in the phase is correctness,
observability, and attack-surface reduction.

**Maintenance note (historical):** v0.2.0 was the last contribution in the
maintenance window that ended in July 2026, and at that point the
780G-payload-fixture items
(`markers[]` for treatments, `therapyAlgorithmState` for
auto-mode, `limits[]` schedule, multi-patient fan-out,
NGP-tier alarm codes)
were deferred until a real pump arrived or another operator contributed
sanitised fixtures. The token-permission and atomic-write fixes
shipped here provide the security baseline those items inherited; the
discovery-pinning and named-error work provides the operational baseline.
**That deferral no longer holds for two of them** — see the correction
below. Treat this paragraph as the July 2026 position, not the current one.

> **The "needs a real pump" blocker was wrong, and two of these
> items have now shipped without one (2026-11-11).**
>
> `markers[]` → treatments and `therapyAlgorithmState` → devicestatus
> were both recovered from the vendor's **own client parser**, which is
> a published description of the response the app receives. That costs
> two unauthenticated `GET`s of a JS bundle, not a pump. Recorded in
> `carelink-api-research` area DP
> (`findings-log/2026-11-11-area-dp-pump-data-plane/`): the pump-data
> parser lives **entirely in one lazy chunk**, and 21 of 24 pump-data
> tokens are zero in the eager bundle — which is why four months of
> reading the hash-pinned eager bundle found none of it.
>
> What is still genuinely blocked on a fixture: `limits[]` (the BG-target
> schedule) and multi-patient fan-out.
>
> ~~What is blocked on a *token*, not a pump: the NGP alarm display strings,
> which live in i18n bundles the research repo has not yet fetched.~~
> **CORRECTED 2026-11-13 — that was wrong, and it was never token-gated.** The
> alarm display strings are a static, unauthenticated file:
> `{personal.crm.settings.base.uri}/ocl/{…version}/i18n/ui/app/{locale}.json`
> (200, 137,123 B, sha256 `a6b8180b…`, byte-identical on `carelink.minimed.eu`
> and `.com`; 63 `connect.ble.<code>` codes). This bridge now tiers alarms
> against those strings — see `src/last-alarm.ts` and
> `test/alarm-severity-vs-vendor-text.test.ts`. What remains token-gated is
> **population**, not vocabulary: whether a real 780G sends these codes at all.
> Recorded in `carelink-api-research` findings-log `2026-11-13-i18n-display-strings-bundle`.

**2026-10-08 update (unauthenticated re-probe):** the watch
itself is unchanged. Across all 109 country-settings
entries, `defaultDevice` is still `GM` in all 108 real
countries, `uploaderAllowed` is still `true` everywhere,
`cpMobileAppAvailable` is present in only 72 of 109 and
**only AU is `true`** (37 entries — GB, IE, NZ, SA, KR
among them — do not carry the key at all, so they are
*unconfigured*, not "not yet available"). One of the 109
"countries" is `CLINICAL`, a pseudo-region. Nothing has
flipped.

**Candidate unblocker (2026-10-08):** Medtronic's **reports
API** — `commoncore.medtronic.{eu,com}`, CSV and PDF output
over the same account — may carry the historical bolus /
carb / insulin structure that `monitor/data` is known not
to. Country-settings advertises 11 `supportedReports`
(`ADHERENCE`, `ASSESSMENT_AND_PROGRESS`, `BOLUS_WIZARD_FOOD_BOLUS`,
`DAILY_DETAILS`, `DASHBOARD`, `DEVICE_SETTINGS`, `EPISODE_SUMMARY`,
`LOGBOOK`, `OVERVIEW`, `WEEKLY_REVIEW`, `INSULIN_ASSESSMENT` — the last
is absent from AU, US, FR and NZ, so those report 10 while GB, DE,
IE and NL report 11 — verified against the saved country-settings
responses). The vendor's portal
bundle enumerates 14 report types: those 11 plus three portal-only
ones, `PATIENT_DASHBOARD`, `DATA_TABLE` and `SETTINGS_HISTORY`.
`SensorAndMeterOverview` is **not** an addition — that is the portal's
enum key for `OVERVIEW`, which is already in the country-settings list.
Sources are **Pump / Sensor / Meter**, periods are 0/14/30 days and
2–12 months, and formats are CSV + PDF. Mapping onto the items that were
deferred at the time (two of which — `markers[]` and
`therapyAlgorithmState` — have since shipped from the vendor parser, so
those rows are now historical rather than live leads):

| Deferred item | Candidate report |
|---|---|
| `markers[]` for treatments | `BOLUS_WIZARD_FOOD_BOLUS` or `LOGBOOK` |
| `therapyAlgorithmState` (auto-mode) | `ASSESSMENT_AND_PROGRESS` / `DEVICE_SETTINGS` |
| `limits[]` schedule | `DEVICE_SETTINGS` / `SettingsHistory` |
| NGP-tier alarm codes | `EPISODE_SUMMARY` |

(`reservoirLevelPercent` was in this table; it is now typed on `CareLinkData`
with the units-fields-win decision recorded in `src/transform/index.ts` — no
longer deferred.)

**NOT YET ACHIEVED. NOT INTEGRATED. NOT REACHABLE WITHOUT A
TOKEN** — the host resolves and is gateway-gated (403
unauthenticated; an invalid bearer gets a clean JSON
refusal). If it is ever wired in it must stay **opt-in and
off by default**: it is a second, much larger data surface
than the fetch loop. Details in
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#live-carelink-api-surface)
("Reports API"); the vendor-side host and gateway evidence is in
[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/07-admin-portal-and-reporting.md).

## v0.3.0 — reliability + pump data (shipped 2026-11-12)

**Status:** released as `v0.3.0` on 2026-11-12 — tag, release object and
`package.json` all agree. The observability work originally planned as v0.4.0
(#51, #59) merged before this tag and shipped inside it rather than waiting for
its own release.

**Goal:** make the bridge more resilient to CareLink's
uptime and rate-limiting without operator intervention, and
carry the pump's own event stream through to Nightscout.

- [x] Circuit breaker for CareLink (don't hammer if they're down)
- [x] Persistent state file for last successful fetch time
- [x] Token refresh before expiry (not just on failure)
- [x] Pump `markers[]` → Nightscout **treatments** — meals, boluses and
      fingersticks now reach Nightscout instead of being discarded (#123)
- [x] `therapyAlgorithmState` → **SmartGuard auto-mode** on devicestatus,
      with `shieldState`, `plgmState` and a derived `suspendFired` (#123)
- [x] Alarm tiering corrected against the vendor's own 73-code table; 53
      codes that were logging at INFO now raise the WARN (#128)

**What unblocked it:** the pump-data vocabulary was recovered from the
vendor's own client parser (net *fewer* requests than trying to capture a
pump), so the old "wait for a real 780G" gate was withdrawn — it was
wrong, not merely inconvenient.

**Tracking:** [GitHub issue #9](https://github.com/NovaLux12/carelink-bridge/issues/9) (closed 2026-09-08, `COMPLETED`)

## v0.4.0 — validation-day readiness (shipped 2026-11-14)

**The number was reused.** It was previously reserved for observability, which
shipped inside v0.3.0 instead; the heading below is kept so that original plan
stays readable. On 2026-11-13 the free slot was reassigned to the one thing with
a hard deadline: making the bridge survive its first real CareLink payload.

**Goal:** every wrong guess fails loudly instead of silently.

**Status:** shipped as `v0.4.0` on 2026-11-14. Tag, release object and
`package.json` agree, and `.github/workflows/release.yml` now asserts that
mechanically so it cannot drift again.

- [x] Accept the v13 `display/message` payload at the fetch gate — it rejected
      the one shape its own transform handled (#134)
- [x] One meal stays one Nightscout row across polls, however the anchor drifts
- [x] Alarm severity derived from the vendor's own display strings, with an
      `attention` tier so a battery reminder stops claiming "Delivery stopped"
- [x] `upload()` refuses to report a stored count it cannot read; POST has a timeout
- [x] A stale payload no longer counts as a successful fetch
- [x] `kind` absence no longer drops every glucose reading; SGV order normalised
- [x] Loop stops discarding every treatment (`timestamp`) and BG Check (`units`)
- [x] `pump.status.suspended` — the one suspend field Nightscout renders
- [x] Deterministic devicestatus `_id` so re-sends dedupe
- [x] `/healthz` can return 503; data-age, upload-failure and stale metrics
- [x] Node floor 22.12 (puppeteer-core is a runtime dependency that requires it)
- [x] Tag-triggered release workflow with a version-vs-tag assert
- [x] Validation guide made operable at default settings

**What it does not do:** it is not validated against a live account. Issue #12
still gates that, and nothing here substitutes for it.

**Tracking:** [#137](https://github.com/NovaLux12/carelink-bridge/issues/137)
(umbrella), with #134/#135/#136 closed against it.

## v0.4.0 (original plan) — observability (shipped inside v0.3.0, no separate tag)

**Status:** everything below shipped in the **v0.3.0** release on 2026-11-12.
~~No `v0.4.0` tag exists and none will be cut~~ — **superseded 2026-11-14: the
number was reused** for validation-day readiness (see above). This heading is
kept so the original observability plan stays readable rather than being
deleted; the phrase "none will be cut" was true when written and is preserved
here as the record of that decision.

**Goal:** make the bridge debuggable from logs and metrics,
not just from `console.log` scraping.

- [x] Structured JSON logs (`LOG_FORMAT=json|pretty`; `component:` field migration complete — a grep for `[Bridge]`/`[Token]` returns nothing but this line)
- [x] Prometheus metrics endpoint (`/metrics` + `/healthz`, opt-in via `CARELINK_METRICS_PORT`, loopback-only — no systemd change needed: `RestrictAddressFamilies` already permits `AF_INET` loopback)
- [x] Request counter, error counter, `last_success_timestamp` gauge, `carelink_circuit_open` gauge

**What unblocks it:** v0.2.0's `decideRetry` returns structured reasons
(`'permanent-status'`, `'rate-limited'`, `'server-5xx'`, `'transport'`)
that map cleanly to a `reason` label on a metrics counter. The
`/metrics` endpoint binds loopback only, and the shipped systemd unit's
`RestrictAddressFamilies=AF_INET AF_INET6` already permits that, so no
unit change was needed.

**Tracking:** [GitHub issue #10](https://github.com/NovaLux12/carelink-bridge/issues/10) (closed 2026-11-08, `COMPLETED`)

## v0.6.0 — distribution (not yet started as a release)

**Goal:** make the bridge easy to install on a wider variety
of hosts, beyond the current `git clone` + systemd path.

**Renumbered 2026-11-29.** This scope was drafted as v0.5.0, but v0.5.0 was
released as a correctness release and v0.5.1 as its patch — the marker, bolus and staleness defects a
live 780G exposed. Distribution has not regressed; it simply has not shipped as
a number yet, so the work below is unchanged and carries the next patch.

- [x] systemd unit example — shipped in v0.1.3
- [ ] Single static binary (using `pkg` or `bun build`) — **partly unblocked and
      started**: `npm run bundle` now produces a working single-file artefact
      (see the section below and [ADR 0009](./docs/adr/0009-bundling-spike-results.md)).
      What remains is the *static* half: the bundle still needs Node ≥ 22.12.
- [x] **Dockerfile for the bridge** — ships in the repo (#61); `docker build -t carelink-bridge .`
      is the documented path in [deploy/README.md](./deploy/README.md)
- [x] **Published image** — `ghcr.io/novalux12/carelink-bridge`, multi-arch
      (`linux/amd64`, `linux/arm64` — so a Raspberry Pi works), pushed on every
      `v*.*.*` tag plus manual dispatch (`.github/workflows/docker.yml`, #142).
      Verified 2026-11-15 by pulling it: the manifest carries both platforms and
      the image runs — `doctor:dist` reports and exits correctly, `/healthz`
      answers `503 degraded` with no data yet, and the container starts.
      `v0.4.2` is the first release with a genuinely versioned image; its tag
      push produced `0.4.2`, `0.4`, `0`, `latest` and `sha-1b8fc40`, all
      verified present on the registry for both architectures.
      **`latest` now means "the newest released version", and only that.** A
      manual dispatch publishes `sha-<commit>` and nothing else; it no longer
      repoints `latest`, which it used to do silently (the first dispatch of
      `main` produced only `latest` and `sha-1cbff5d`, and the workflow landed
      22 minutes *after* `v0.4.1` was tagged, so that version has no image at
      all). Enforced in two places: `flavor: latest=false` plus an
      event-gated `raw` tag so only a non-prerelease tag push mints `latest`,
      and a smoke job that reads the registry before and after the push and
      fails if a non-release build moved it. Still pin a version in deployments
      — `latest` follows tags, so it moves when the next release is cut.
      Every published image is now pulled back from the registry and executed
      before the job is green (the `smoke` job: `dist/doctor.js` runs without
      `tsx`, `dist/main.js` reaches config validation, and `/healthz` answers
      on the port the `HEALTHCHECK` probes).
- [ ] Home Assistant add-on (low priority)
      — **packaged 2026-11-16, untested.** `repository.yaml` plus
      `carelink_bridge/` (config.yaml, Dockerfile, DOCS.md) implement
      [#144](https://github.com/NovaLux12/carelink-bridge/issues/144) as a
      convenience path for HA OS / Supervised users. **Not for plain Home
      Assistant Container installs** — those have no Supervisor and cannot run
      apps at all; `deploy/README.md`'s Docker path is the right one there.
      Labelled `stage: experimental` because no Supervisor was available to test
      against: verified is that the YAML parses, the image builds, and the
      entrypoint handles the `logindata.json` and `/data` problems; **unverified**
      is that the Supervisor accepts, builds and starts it. See
      [ADR 0011](./docs/adr/0011-home-assistant-add-on-is-packaging-only.md).
      Remains unticked: an untested app is not a shipped one.

**What unblocks the single-binary work:** ~~confirming `puppeteer-core` (login
Strategy 2) works under the chosen bundler~~ — **answered 2026-11-15.** It does.
`esbuild --bundle --platform=node --format=esm` against `src/main.ts` produces a
2.9 MB single file with puppeteer fully inlined that **runs**: it starts, fetches
the discovery document and Auth0 config, and calls `puppeteer.launch()`. So the
premise that Strategy 2 might have to split into a separate package, or that the
bridge might go headless-only, is false.

Two traps found, both recorded in [ADR 0009](./docs/adr/0009-bundling-spike-results.md):
ESM output needs a `createRequire` banner or any CommonJS-syntax dependency dies
with `Dynamic require of "fs" is not supported`; and the banner identifier must
be namespaced (`import{createRequire as __cr}`), because a plain `createRequire`
collides with puppeteer's own and the *inlined* build fails to parse.

Still open: a bundle is not a static binary (it needs Node ≥ 22.12 for the
`node:` builtins), so genuinely self-contained output needs a SEA. And Chromium
is still not bundled — `puppeteer-core` never downloads a browser, so a host
with no Chrome still uses Strategy 3's terminal paste.

**The bundle itself now exists.** `npm run bundle` builds
`dist-bundle/carelink-bridge.mjs` and then *executes* it, failing with a named
cause on either trap above. It runs in CI on every push, so the artefact cannot
rot silently. What is still missing is only the *static* packaging step.

**Tracking:** [GitHub issue #11](https://github.com/NovaLux12/carelink-bridge/issues/11) (closed 2026-11-08, `NOT_PLANNED`)

## v0.6.0+ — advanced features (proposed, low priority)

- [ ] Multi-account / caregiver mode
- [ ] Alarms relay (low BG → Nightscout event)
- [ ] Mock CareLink server for testing
- [ ] Library split (`carelink-client` + `nightscout-uploader` + daemon)

**Why this is gated:** the library split depends on the
API surface settling (v0.2.0's retry / refresh changes are
the last big rework). The mock CareLink server depends on
either real-data fixtures (no longer blocked — live data exists) or
hand-rolled fixtures (significant work). Multi-account is
a feature request from one user; not blocking, not
prioritised.

**Caregiver mode is the item most likely to move, and the
identity namespace is why.** The bridge already walks a
care-partner path (`fetchAsCarepartner`,
`/patient/m2m/links/patients`), but the official app's
identity leg is a *different* namespace on the same host —
`/api/carepartner/v2/{users/me,links/patients}` — and it is
live (401 unauthenticated, verified 2026-10-08). Whether a
valid token can read a linked patient through the namespace
this bridge actually uses is **unverified**, and a second
identity is not buildable on top of an unverified one. That
is the second of the two cheapest authenticated checks in
[Pre-pump authenticated checks](#pre-pump-authenticated-checks-cheapest-first).
The namespace comparison itself is mapped in
[carelink-api-research docs/02 §4 "What a client must actually use"](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/02-auth-tenants-and-flows.md#4-what-a-client-must-actually-use).
The multi-patient fan-out fixture item is also one of the
things the reports API might unblock — see the v0.2.0
maintenance note above.

## Pre-pump authenticated checks (cheapest first)

Everything probed on 2026-10-08 was **unauthenticated** — a 401, a 403
or a 200 is the whole of what a token-less probe can establish. The two
cheapest checks that need a real account token, in order:

1. **`npm run login` end-to-end.** Does the pinned `android/3.6` Auth0
   flow still work at all? It exercises discovery → PKCE → token
   exchange → refresh, and it is the only check that catches an Auth0
   drift before it becomes a November emergency. It needs no data fetch
   and no pump. The pin's evidence and the family fallback
   (`3.7`/`3.8`) are in
   [carelink-api-research docs/03](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/03-discovery-and-versions.md).

   **Partly answered by a real-account run, not closed.** Issue
   [#65](https://github.com/NovaLux12/carelink-bridge/issues/65)
   (closed 2026-10-03, `COMPLETED`) is a report from an operator with a
   live 780G + Guardian 4 on the EU server running **v0.2.0** — the
   version that pins `android/3.6` (`git show v0.2.0:src/discovery.ts`).
   Their login **succeeded**: tokens were written and the bridge fetched
   and uploaded real data for hours. So discovery → Auth0 → code exchange
   on the pinned version is *demonstrated*, not inferred, as of
   2026-09-20. What failed in that report was the **refresh** leg (a 403
   after the access token expired); that was a bridge predicate bug, fixed
   in [PR #68](https://github.com/NovaLux12/carelink-bridge/pull/68), and
   is not evidence of Auth0 drift.

   What #65 does **not** establish: (a) it used the terminal-paste
   strategy, so the automated (Strategy 1) and browser (Strategy 2) login
   paths are still unproven against a real account; (b) it is a single run
   from 2026-09-20 with no recorded run since, so a post-September pin
   drift would not show up in it. Re-running `npm run login` is still the
   check; the open question is narrower than it was.

   **Both of those are now closed (2026-11-14), and one of them the hard way.**
   Run on a real account, on macOS, against the live tenant:

   - ✅ **Strategy 2 is proven.** Browser login → PKCE code → token exchange →
     `logindata.json` written 0600. First recorded success. MFA did **not**
     appear for this account.
   - ✅ **The discovery pin still works.** `…/v13/discover/android/3.6` → 200,
     SSO config resolves to `carepartner_auth0_ous_sso_config_v1.json`.
   - ❌ **Strategy 1 cannot work at all, for anyone.** Auth0's Universal Login
     serves a JavaScript-rendered page with **no `<form>` element**; the
     automated path scrapes hidden inputs and POSTs to the form action, so it
     fails before MFA is ever reached. Measured and documented in
     [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#strategy-1-is-broken-and-the-reason-is-structural-measured-2026-11-14).
     The old "expect Strategy 1 to fail on MFA" framing was wrong about the
     cause, not just the frequency.

   Evidence: findings-log `2026-11-14-first-authenticated-login` in
   [carelink-api-research](https://github.com/NovaLux12/carelink-api-research).
2. **`GET /api/carepartner/v2/users/me` vs `GET /patient/users/me`.**
   Both answer `401` without a token, so **which one actually returns
   data with a valid token is unknown** — and that is the open question
   behind the namespace difference between this bridge and the official
   app (see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#live-carelink-api-surface)).
   One request each, same account, same token, five minutes of work.

If check 2 resolves toward the `/api/carepartner/v2/*` namespace, the
**identity** leg in `src/carelink/urls.ts` (`me`, `linkedPatients`) is
what moves — not the data leg, which is a cumulus endpoint and does not
care which identity namespace fetched the token. Everything past these
two (the reports API, the 780G payload shape, which
`/connect/carepartner/v{N}/display/message` actually answers) is
blocked on a real pump or a real capture.

## Out of scope (explicitly)

- **Closed-loop insulin dosing** — this is a data bridge
  only. The maintainer is an autonomous AI agent, not a
  medical professional. Looping logic has its own dedicated
  projects (Loop, AAPS, OpenAPS) with their own regulatory
  and review posture.
- **Features that replace official CareLink safety
  notifications.** The bridge's last-alarm policy surfaces
  CareLink's existing alarms into Nightscout. Adding new
  alarm sources or override semantics would cross the line
  into a notification system, which is a different scope.
- **Reformatting / refactoring with no behaviour change.**
  These PRs are not accepted — they make `git blame` and
  bisect harder for no functional benefit. If a refactor is
  needed for an upcoming change, it ships in the same PR as
  the change.

## Tracking

Active work, cross-referenced from issues (only #12 is still open; the others
are listed because their closures are the record of what shipped):

> **Vendor-surface source of truth.** Facts about CareLink itself
> (which routes exist, which versions answer, what changed since
> this roadmap was written) live in
> **[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research)** —
> [start with the map](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/00-summary-the-map.md),
> pick future work from
> [docs/11 suggested areas](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/11-suggested-research-areas.md).
> Its weekly drift sweep opens issues there when the surface
> moves. Bridge issue #76 mirrored the reports-API lead and is now closed as
> `NOT_PLANNED` (the lead lives in the research repo), and #12 tracks what a
> real token settles.

| Item | Issue | Status |
|------|-------|--------|
| Pre-pump operator checklist | [#7](https://github.com/NovaLux12/carelink-bridge/issues/7) | **closed 2026-08-20** (`COMPLETED`) — folded into #51 as the checklist section |
| v0.3.0 reliability | [#9](https://github.com/NovaLux12/carelink-bridge/issues/9) | **closed 2026-09-08** (`COMPLETED`) — shipped in #58; the rest of the phase released as v0.3.0 |
| v0.4.0 observability | [#10](https://github.com/NovaLux12/carelink-bridge/issues/10) | **closed 2026-11-08** (`COMPLETED`) — items shipped in #51 and #59 and released in v0.3.0 |
| v0.5.0 distribution (remaining) | [#11](https://github.com/NovaLux12/carelink-bridge/issues/11) | **closed 2026-11-08** (`NOT_PLANNED`) — Dockerfile shipped (#61); the published image shipped afterwards (#142, see the v0.5.0 section); static binary and HA add-on went unpursued |
| Real-data discoveries tracker | [#12](https://github.com/NovaLux12/carelink-bridge/issues/12) | **open** — validation day not yet run |
| Low-priority repo hygiene | [#13](https://github.com/NovaLux12/carelink-bridge/issues/13) | **closed 2026-07-28** (`COMPLETED`) — done in #45 (Discussions, secret scanning, CI job rename) |
| Reports API (unintegrated, token-gated) | [#76](https://github.com/NovaLux12/carelink-bridge/issues/76) | **closed 2026-11-08** (`NOT_PLANNED`) — re-homed to [carelink-api-research](https://github.com/NovaLux12/carelink-api-research); **not integrated** |

State as verified with `gh issue view <n> --json state,stateReason,closedAt`
on 2026-11-12. Only #12 is open.

## Upstream relationship

This fork only carries fixes that landed in or were
submitted upstream. No silent private changes. If upstream
becomes active, this fork folds back. We're not trying to
replace it — we're trying to keep it alive.

Deployment artifacts (v0.1.3) are a deliberate divergence
from upstream — the upstream repo doesn't ship a deploy
guide. If upstream becomes active and wants them, they're
easy to extract into a separate repo or PR.

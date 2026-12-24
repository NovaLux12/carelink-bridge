# Changelog

All notable changes to this fork are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
(0.x: minor = phase, patch = fixes within a phase).

Entries before v0.1.0 describe the upstream history this fork carries.
Written retroactively on 2026-07-19; dates are taken from the git/tag/release
record, not reconstructed.

## [Unreleased]

### Security — CodeQL code-scanning alert backlog (2026-12-24)

Ten open CodeQL alerts on `main`: nine fixed here, one dismissed with a reason.

- **No shell in the browser opener (`src/login.ts`, alert 11,
  `js/command-line-injection`, critical).** `openBrowser()` ran a shell command
  string of the form ``exec(`${cmd} "${url}"`)`` on the OAuth authorize URL,
  which is assembled from the vendor's Auth0 SSO response. It now builds an argv
  array for `execFile`
  (`browserOpenCommand()`, exported and tested) — no shell interprets the URL.
  Windows opens through `rundll32 url.dll,FileProtocolHandler` with the
  normalised URL as a single argv element, NOT `cmd /c start`, which re-parses
  `&` (present in every authorize query) and `%VAR%`. `which` lookup likewise
  moved to `execFileSync('which', [name])`.
- **The release-prepare script no longer builds a regex from `--version`
  (`scripts/release-prepare.mjs`, alerts 1/2 `js/regex-injection`, 8/9
  `js/incomplete-sanitization`).** The version is matched as a literal line
  prefix (`scripts/changelog-section.mjs`), so no pattern is constructed from
  the argument and no hand-rolled escaping is needed.
- **The Nightscout `api-secret` digest is SHA-512, not SHA-1 (`upload.ts`,
  `doctor.ts` ×2, `scripts/find-duplicate-treatments.mjs`, alerts 4–7
  `js/weak-cryptographic-algorithm`).** Nightscout has accepted SHA-512 since
  14.2.0 (`lib/server/enclave.js` `isApiKey()` — SHA-1 or SHA-512); verified on
  the live 15.0.9 on 2026-12-24 across status/verifyauth/entries/treatments/
  devicestatus. The header still authenticates any other client sending SHA-1.
  `apiSecretDigest()` is the single helper the uploader and doctor share.
- **Dismissed, not changed: alert 10, the SHA-1 treatment identifier
  (`src/transform/treatments.ts`).** The id is
  `carelink-marker-` + `sha1(...)[:24]` and is Nightscout's dedupe key; changing
  the hash would re-mint every stored treatment row and re-insert the whole
  history (ADR 0014/0015). Its input is internal marker data, not a secret.
  A collision would need ~2^48 chosen markers, none of which is under attacker
  control.

### Fixed — upstream freeze accounting (#370)

- **A frozen-but-reachable CareLink upstream no longer trips the circuit
  breaker.** When CareLink answers 200 with a complete payload whose clocks
  say publishing stopped (measured live 2026-12-18/19: 14 episodes, worst
  payload age 181 min, research #400), each refusal was counted as a fetch
  failure: `consecutiveFailures` climbed past 130, the breaker throttled
  real polls to ~1/min, and `/healthz` reported `degraded` — indistinguishable
  from a network/token outage. Refusals are now their own state
  (`UpstreamStaleTracker`): polling continues at the normal interval,
  `consecutiveFailures` stays 0, `/healthz` reports `upstream-stale` with
  `freezeConsecutiveStale` / `freezeEpisodes` / `freezeMaxAgeMinutes`, and
  `/metrics` gains `carelink_fetches_total{result="stale"}`,
  `carelink_upstream_freeze_episodes_total` and
  `carelink_upstream_freeze_max_age_minutes`. The refusal itself is
  unchanged — a hours-old payload is still never published as current, and
  a frozen payload still never logs `Success!`. Unusable-body and thrown
  failures still feed the breaker exactly as before.

## [0.5.10] — 2026-12-16

A hardening release from three independent audits of the live 780G bridge and
the research findings through 2026-12-15. Twenty commits since v0.5.9.

**No breaking changes to configuration.** No re-login, no schema change. One
behaviour a care-partner account will notice: `display/message` now uses the
lowercase `carepartner` role token the route actually accepts.

### Doc/comment consistency follow-up (2026-12-16)

- **Finish the 401-only refresh comment sweep.** `src/retry-policy.ts`'s header
  and `docs/adr/0001-status-aware-retry-policy.md` now say 403 is
  route-not-served and fails fast without rotating, with only the auth path's
  401 handling separate. The `assertVendorUrl`/`assertVendorHost` doc blocks in
  `src/vendor-hosts.ts` and the `fetchDisplayMessage` doc block in
  `src/carelink/cumulus.ts` sit on the functions they document, and the
  `freshness.ts` clock-pair comment no longer claims `/healthz` covers legacy
  clock-field skew (it surfaces reading-timestamp skew).

### Deferral residual fixes (2026-12-15 transform audit)

- **A delayed partner bolus no longer republishes carbs under a second id.**
  When a deferred standalone Carb Correction was already emitted on poll 2 and
  its bolus becomes pair-eligible on poll 3 (still within the 90 s pairing
  tolerance), the paired row is now an insulin-only `Correction Bolus` under the
  bolus anchor; carbs appear once and the bolus anchor still prevents duplicate
  insulin at the 24 h window edge. `emittedUnpairedIds` is returned, merged and
  persisted only for standalone rows the treatments POST echoed (a failed or
  short-echoed write records nothing, so the next poll re-offers the carbs),
  and is capped at 200 like `knownUnpairedIds`.
- **Old standalone meals are emitted immediately instead of being held.**
  A marker more than 60 minutes older than the payload anchor (the first
  sighting after a restart or long outage, near the rolling-window edge) used to
  be held for a second sighting it might never get; it now emits on first
  sighting, matching pre-#358 behaviour for the edge.
- **`identityOf()` comment corrected**: the minute floor keeps the measured
  :29–:31 family stable but a ±1 s restatement across :59↔:00 can still split
  the id; the limitation and the re-keying cost of moving the boundary are now
  stated instead of claiming the wobble cannot cross it.

### Runtime/observability fixes (2026-12-15 audit 3)

- **The #308 future-skew signal is now wired from `advanceDataAge()` into
  metrics, `/healthz` and the watchdog.** `main.ts` passed only the clamped
  watermark to `metrics.setNewestReading()`, dropping `futureSkewUntilMs`, so
  `carelink_reading_future_skew_seconds` stayed 0, `/healthz` stayed `ok` and
  `decideStale()` never saw `futureDated` for a pump up to 26 h fast. The skew
  instant is now carried into `advanceDataAge()`, stored with
  `setReadingFutureSkewUntil()`, and passed as the watchdog's
  `futureSkewMsOverride`.
- **A cold start with zero accepted uploads no longer reports `/healthz` ok.**
  `evaluateHealth()` now distinguishes an omitted readings field (old callers)
  from an explicit `null` (`main.ts` always passes it; null means no reading
  has ever reached Nightscout). A fresh fetch clock with an explicitly null
  reading verdicts `degraded`, so Docker HEALTHCHECK and monitors go red while
  no glucose is stored.
- **The Docker deploy path carries a stop grace above the 60 s shutdown
  backstop.** `Dockerfile` declares `STOPSIGNAL SIGTERM` and documents
  `--stop-timeout 90`; compose's bridge service sets `stop_grace_period: 90s`;
  README run commands include `--stop-timeout 90`. Docker's default 10 s would
  SIGKILL a 30 s Nightscout POST mid-upload, reintroducing #317 truncation.
- **Numeric env vars are parsed strictly with bounds.** `CARELINK_INTERVAL=5m`
  (or `300s`, decimals, negatives, zero) now fails startup instead of silently
  becoming 5 s / 300 s / spinning the loop; any positive whole number is still
  accepted (the live deployment's deliberate 20 s interval is preserved).
  `CARELINK_STALE_THRESHOLD_MINUTES`, `CARELINK_SGV_LIMIT`,
  `CARELINK_CIRCUIT_THRESHOLD`, `CARELINK_CIRCUIT_COOLDOWN_S` and
  `CARELINK_METRICS_PORT` are validated too.
- **`doctor --write-test` only reports cleanup verified gone when the
  confirmation GET returns an array.** An object, HTML page, string or null
  body now fails the check and names the throwaway row id, matching the
  read-back step's discriminator.

### Time/unit correctness fixes (2026-12-15 audit)

- **Ambiguous fall-back times resolve to the earlier instant.** For a repeated
  hour such as 2026-10-25T01:05 Europe/London, the local wall-clock seeded as
  UTC sits after the transition, so the old solve returned the later occurrence
  (01:05Z) rather than the first (00:05Z) — dating the first pass an hour into
  the future.
- **The IANA offset solve keeps sub-second components exact.** `offsetAt()`
  formatted the raw instant, leaving milliseconds in the offset and adding them
  again on each solver pass (`12:00:00.021` became `12:00:00.063`). It now
  truncates to whole seconds.
- **A payload's own alert threshold above 40 is decisive mg/dL evidence.**
  Previously a payload declaring `MMOL_L` over mg/dL readings with a low limit
  of 68 could pass the unit guard when most severe-low readings were <=40, and
  publish 35 as 631. The threshold check now overrides the reading majority.
- **The v13 marker future-date gate uses wall-clock now.** On the route with no
  device clock, comparing a marker against the newest SGV slot + 2 min dropped
  genuine meals/boluses 2–5 min after the newest reading. The gate now bounds by
  `max(anchor, now)` (with an injectable `nowMs` for tests/replay).
- **`devicestatus.last_alarm.sg` is converted from mmol/L to mg/dL.** It was
  documented as normalised but left at its raw value (e.g. 3.4 instead of 61)
  on genuine mmol payloads.

### Test coverage hardening (2026-12-15 audit)

- **Pinned treatment-identity sha1 vectors** so a hash/scheme change cannot
  silently re-mint stored treatment rows; added the legacy MEAL `value`
  fallback test, a real two-object additive MEAL test, the
  `carelink_last_success_timestamp_seconds` metric test, a configured
  `/healthz` threshold test, a 204-with-body test, whitespace-role rejection,
  non-default complete-file version bounds for persistent state, SHA-1
  api-secret header assertions on the doctor write path, and a static guard
  that `main.ts` feeds devicestatus content changes into the recency filter.
  The defensive same-reference unpairedIds dedupe line retains its own test.

### Data-path and transport safety (2026-12-15 audit 2)

- **Frozen v13 `display/message` payloads are now aged from their newest
  reading.** v13 omits `lastMedicalDeviceDataUpdateServerTime`, so `payloadAge()`
  and `transform()` used to call every sgs-only 200 fresh — a three-hour-old
  payload logged `Success!` and never pressured the breaker. Both now age the
  newest reading against `currentServerTime` when the legacy clock pair is
  absent; a frozen payload is refused and counted as a failed fetch. The
  fallback is skipped when `sMedicalDeviceTime` is present because that legacy
  reading time needs the pump offset.
- **Fetch-layer freshness now uses the transform's one-sided rule for future
  skew.** A negative age (device clock or reading timestamp ahead of
  `currentServerTime`) is reported raw but is not treated as staleness, so a
  fast pump clock cannot count failed fetches toward the breaker while the
  transform publishes the same payload; `/healthz` remains the future-skew
  signal. Tests pin the one-sided rule and the legacy half-clock shape
  (`sMedicalDeviceTime` present, no device-update clock) on both layers.
- **`last_alarm.sg` is converted to mg/dL on the refused-payload path too.**
  The mmol→mg/dL conversion moved into `evaluateLastAlarm()` via a caller
  normaliser, so `alarmOnRefusedPayload()` / `alarmOnlyDeviceStatus()` publish
  the same 61 mg/dL as the fresh `deviceStatusEntry()` instead of raw 3.4.
- **A 403 no longer burns refresh-token rotations.** CareLink answers 403 for a
  route a host does not serve (`urls.ts` probe table); only 401 now forces a
  token refresh, while 403 fails fast with its status preserved instead of
  rotating twice per poll.
- **A care-partner account with several linked patients is refused instead of
  fetching patient[0].** Both the legacy and `display/message` paths (and doctor
  deep) now fail with a message naming the usernames and asking for
  `CARELINK_PATIENT`; a single selected patient is reported once via a visible
  warning rather than only the quiet-gated verbose log.
- **Vendor-supplied URLs must be `https://` as well as on a vendor hostname.**
  `assertVendorUrl()` rejects cleartext `http://` discovery/Cumulus and BLE
  endpoints before any Bearer token or username is sent.
- **Tightened tests** for the v13 stale payload client accounting, mmol alarm on
  both paths, 403 no-refresh, https guards, and multi-patient refusal.

### Runtime wiring and doctor env agreement (2026-12-15 audit)

- **Breaker failures from 200-with-unusable/stale payloads are persisted
  immediately (#315).** `client.fetch()` records the failure and returns the
  payload rather than throwing, so `main.ts` now calls `persistState()` on both
  the `shape !== 'ok'` and `transformed.stale` branches. Previously `state.json`
  kept `consecutiveFailures: 0` for the whole outage, and a supervisor restart
  restored zero and prevented the breaker from staying open.
- **`doctor` reads the same env spellings as the daemon for its config
  checks.** After `checkConfig`, `runDoctor`, `checkRegion`,
  `checkAccountIdentity` and `checkCumulusData` now go through
  `configuredEnvRaw()` for `NS`, `WEBSITE_HOSTNAME`, `CARELINK_USERNAME`,
  `CARELINK_PATIENT` and `MMCONNECT_COUNTRYCODE`/`MMCONNECT_LANGCODE`, so
  lowercase or Azure `CUSTOMCONNSTR_` spellings no longer pass `loadConfig`
  while doctor reports the NS URL, region or username missing. `API_SECRET`
  keeps its pre-existing `API_SECRET`/`api_secret` spellings in `runDoctor`
  (both work); `CUSTOMCONNSTR_API_SECRET` is accepted by `loadConfig` and
  `checkConfig` but is not read by `runDoctor`, which emits no API-secret row
  in that configuration rather than reporting it missing — a known exception
  kept for the CodeQL line-stability fix.

### Runtime/doctor/config reliability fixes (2026-12-15 audit)

- **A stale feed now alerts once, not every poll, and the data-age watermark
  survives a restart.** `main.ts` wires the extracted `createStaleAlerter()`
  state machine and no longer clears the stale flag/gauge on every successful
  fetch (only on a genuine feed recovery). It also restores
  `newestAcceptedReadingTimestamp` from `state.json` into the metrics clock at
  startup and persists it when Nightscout accepts a reading, closing the
  post-restart `/healthz ok` blind spot during a Nightscout write outage.
- **`doctor --deep` no longer calls an expired access token a region mismatch.**
  When the token row says an expired token has a refresh token available, a
  401/403 from `/users/me` or `display/message` now says the token is expired
  and that doctor does not refresh it, instead of claiming the region or track
  is wrong.
- **`checkRegion` warns instead of failing when `MMCONNECT_COUNTRYCODE` is
  unset.** Defaulting the country to `gb` made a correct `MMCONNECT_SERVER=US`
  deployment fail and told the operator to switch to the EU host.
- **`checkConfig` agrees with `loadConfig` and `runDoctor`.** It reads the same
  key spellings (`key`, lowercase, `CUSTOMCONNSTR_`) and accepts
  `WEBSITE_HOSTNAME` as the Nightscout base URL, so doctor no longer reports a
  configuration missing that the daemon accepts.
- **Docker `HEALTHCHECK` handles the documented headless mode.** With
  `CARELINK_METRICS_PORT=0` it exits healthy instead of treating the string
  `"0"` as a truthy port and probing port 0 forever.

### Login: the last interactive step can now be removed, and a missing login fails loudly (#341)

Measured on the live deployment (2026-12-04): with no credential the unit
reported `active (running)` forever, sitting at a `readline` prompt that would
never be answered — while holding no token and issuing no requests. Three
separate causes, three fixes.

- **`CARELINK_LOGINDATA_FILE` sets where the token is read and written**, so a
  container can keep `logindata.json` inside a persistent directory volume
  (`/data/logindata.json`) and survive rebuilds. A bind-mounted single *file*
  still cannot work — refresh renames a temp file over it and that returns
  `EBUSY` — which is why an override path was needed rather than a mount.
- **`findBrowserPath()` checks well-known absolute paths on Linux before
  `PATH`** (`/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`,
  `/usr/bin/chromium-browser`, `/usr/bin/chromium`, `/usr/bin/microsoft-edge`,
  `/snap/bin/chromium`), and the unit now has `/snap/bin` in its
  `Environment=PATH`. Previously the browser strategy
  worked from a login shell and could not be attempted under systemd, because
  Chromium is a snap that was not on the unit's `PATH`.
- **`CARELINK_LOGIN_CALLBACK_URL` supplies the OAuth redirect URL**, so strategy
  3 needs no prompt, prints no URL and opens no browser. It is a two-run flow by
  necessity: a code is bound to the PKCE challenge of the run that issued the
  authorize URL, so the verifier is parked beside the token
  (`logindata.json.pending-login.json`, 0600, 15-minute expiry, deleted on
  success) and a second run redeems the code with it. With no TTY and no callback
  URL the login now throws immediately — and `prompt()` rejects on readline
  close/EOF, so it cannot hang on any input.
- **A login that cannot be obtained non-interactively exits 78** with a message
  naming the token path and both remedies, and the unit sets
  `RestartPreventExitStatus=78`. `Restart=on-failure` with `StartLimitBurst=5`
  would otherwise relaunch it five times in five minutes, POSTing the username
  and password to Auth0 on every attempt. A transient network/discovery error
  still exits 1 and follows the normal retry path.

No change to strategy 1: Auth0's Universal Login is JavaScript-rendered and
serves no `<form>` element, so it cannot be scraped into working
(`carelink-api-research` `findings-log/2026-11-14-first-authenticated-login` §4).
The docs now say plainly that the login cannot be made fully headless, and list
the two supported non-interactive paths instead.

### Changed

- **Device identity now resolves the model from the fields a live payload
  actually carries** (#347; research areas CQ, CZ, DN, DO, 2026-12-15). An
  authenticated patient payload was measured carrying **no** `deviceModel` and
  **no** `sensorModel` — only `modelNumber` (`MMT-1885`), `sensorProductModel`
  (`SKU-`) and `pumpModelNumber`. `deviceIdentity()` tries those three after the
  two classic fields, so `MMT-1885` classifies BLE through the existing
  `MMT1885` prefix without a new table row, and `DEVICE_IDENTITY_KEYS` logs the
  three new keys so the `Device identity` line is not silent on that shape.
  No stored-data change: this selects which data endpoint is used, and it
  selects the same one for every shape that already worked.
- **`isBleDevice()` handles comma-separated family/model lists** (research
  areas BQ, BZ). Medtronic's own portal treats these fields as lists — it
  passes `sensorModel.split(",")` into its resolver, item by item. The bridge
  concatenated them, so `"PARADIGM, BLE_MINIMED"` normalised to one
  unmatchable token and a list-valued field was a silent false-negative. Items
  are now trimmed and any match wins. A value with no comma behaves exactly as
  before, and `NO_SENSOR` is still vetoed per item.
- **Docker is the primary install, and `puppeteer-core` is now optional**
  (#342). The browser fallback (CAPTCHA/MFA) loads `puppeteer-core` only when
  it is reached, so a headless install and the container no longer carry it as
  a required dependency. Nothing changes for an install that already has it.
- **Loopwise Health branding removed from the repository** (#343). No
  behaviour change; the fork is described by its own name and links.
- **Treatment identity is route-blind and jitter-proof** (#346). See
  [ADR 0015](./docs/adr/0015-intrinsic-route-blind-treatment-identity.md) —
  the same insulin dose now canonicalises into one content slot, so the display
  and legacy routes produce one preimage for one bolus, absent/zero extended
  fields normalise together, and `identityOf` floors to the minute so a ±1 s
  wobble at :30 cannot cross a bucket. `created_at` still keeps the pump's
  second. This closes the remaining duplicate-dose class from #237.

### Docs

- **`/patient/v2/configuration/public` is no longer "69 keys on all three
  hosts"** (#347). As of 2026-12-10 `carelink-trials.minimed.com` carries **75**
  top-level keys and a **distinct** device-family map (`fd3a41ffb7b8` against
  `8ce419a22fd3` on EU/`.com`, differing in `SIMPLERA`, `SIMPLERACC`,
  `SIMPLERACCOLID`). All 16 family names and `CC880` remain on all three hosts,
  so the matcher is unaffected — recorded as a dated correction, not a silent
  rewrite.
- **ADR 0002 amended** (2026-12-15): the `v11` discovery base is
  **host-dependent** — `.com` `v11 3.6` is the legacy 99-country 2-entry
  document while `.eu`/`-trials` `v11 3.6` are the 109-country 3-entry one; at
  `v13 3.6` all three hosts are byte-identical. The pin (`android/3.6`) and its
  guards are unchanged, which is why this is an amendment rather than a
  superseding ADR.
- **`maxAutoBasalRate` and `basal` comments corrected** (areas CM, EK, EU).
  `maxAutoBasalRate` is fetch-time metadata that moved within a day across five
  reads (2.3859 → 2.4635 → 2.4489 U/h) and does not match the pump's printed
  max basal of 2.40; what sets it is undetermined. The same live payload
  carried `basal: null`, so "present on a real NGP payload" was too strong a
  claim. Comments only — no behaviour change.
- **`AUTO_BASAL_DELIVERY` note extended** (areas CA, CB, CC, CG, EK): its live
  shape is observed (`dataValues` = `{bolusAmount, maxAutoBasalRate}`, 159/159
  markers; `AUTO_MODE_STATUS` = `{}`), its semantics remain unresolved, a
  within-window marker gap is **durable** (CB's back-fill positive is withdrawn
  by CC — no back-fill, do not read a gap as pending), and the Nightscout basal
  write path stays gated. No behaviour change.
- **Treatment-record limits disclosed** (areas EX, RECON, EW): the bridge
  publishes no basal series (SmartGuard auto-basal measured ~28.5 U/day, ~35 %
  of daily insulin, absent from Nightscout) and published correction bolus rows
  carry the pump's co-delivered basal quantum, reading ~0.2 U high per event
  while meals match. Documented in README, USER-GUIDE and OPERATIONS; **no
  subtraction fudge** — the quantum's origin is unresolved.
- **OPERATIONS maintenance note** for the announced vendor window (2026-12-18
  17:00–17:45 GMT), including the correction that `206 "Upgrade application"` is
  a retired-route signal, not a version floor, and the BLE_X observation that
  `GET /patient/connect/data` answers 204 empty (area DV).

### Fixed

- **A meal row is no longer duplicated when its bolus arrives on the next poll
  (#358).** A standalone MEAL marker whose bolus is not yet in the payload is
  held on its first sighting (`knownUnpairedIds` in `mapMarkers`/`transform`).
  If the bolus arrives in that next payload the paired `Meal Bolus` is emitted
  once under the bolus-anchored identifier (#330), so no `Carb Correction` row
  was ever published for Nightscout to keep beside it. If the meal is still
  alone on the next poll it is emitted as a `Carb Correction` under its
  remembered identifier. `main.ts` persists the bounded identifier list in
  `state.json`, so a restart between the two polls keeps that identity;
  standalone bolus rows are not deferred and keep their existing #330 identity.
  Callers that omit `knownUnpairedIds` keep the old immediate-emit behaviour.
- **Care-partner accounts work on `display/message` again** (#352). The route
  accepts only the lowercase token `carepartner` as its body `role`; the
  `/users/me` values `CARE_PARTNER_OUS` and `CARE_PARTNER` both answer HTTP 400,
  which sent every care-partner fetch down the legacy fallback path (where the
  BLE route's wall-clock timestamps land shifted by the patient's UTC offset and
  markers are dropped as future-dated). `cumulusBodyRole()` now maps the whole
  care-partner family to `carepartner`, and the linked-patient lookup runs on
  that mapped token so `patientId` is still sent. `doctor --deep` uses the same
  mapping and resolves the linked patient when `CARELINK_PATIENT` is unset.
- **Transport hardening**: a refused discovery cumulus host is no longer cached
  before validation (it was re-POSTed the token on every fetch after the first);
  the BLE endpoint gets the same vendor-host guard as the care-partner route;
  a frozen-but-reachable 200 is counted as a failed fetch in one place for
  every route (bounded by the payload's own clock) instead of being undone by
  `recordSuccess()`; the care-partner version loop preserves the last HTTP
  error (so 401 still refreshes and 429 keeps `Retry-After`); and `forceRefresh`
  is consumed by one attempt so a 401 followed by a 5xx rotates the refresh
  token once, not twice.

## [0.5.9] — 2026-12-05

A correctness release across the transform, the poll loop and the release path.
Every fix below has a regression test that fails against 0.5.8, and each was
reproduced against the built `dist/` before it was changed.

**No breaking changes to configuration.** One change IS visible in stored data:
identifiers for events after this deploy are derived differently (see below), so
read that section before deploying.

### Read this first: treatment identifiers change

The identifier on every newly published treatment is now derived from the marker
itself rather than from the pairing outcome — `sha1(minute | marker.type |
intrinsic content | ordinal)`. Three inputs left the hash: `eventType`, `carbs`
and emission position. That is what stops the same physical event being stored
twice under two ids.

**Existing rows are not migrated, and cannot be.** For bolus rows the new inputs
are not present in the stored document, so the value is not recomputable; 91% of a
live window was this class. The scheme is therefore forward-only: events after the
upgrade carry a correct identifier, events already stored keep theirs. No deletes,
no duplicate doses. See #331 for the four options considered.

### Data correctness

- **A `255` sentinel on a mmol/L payload was published as 4595 mg/dL** (#324).
  The value gate ran before the ×18 conversion, so the sentinel was inside the
  plausibility ceiling. Now tested against the declared unit before converting;
  a real 41 mmol/L DKA reading still publishes (739 mg/dL).
- **Non-SG rows could flip a payload's unit** (#306). `CAL`/`BG` rows in `sgs[]`
  were excluded from publication but still counted as evidence for the
  mmol-vs-mg-dL majority vote. On a short payload five of them outvoted two real
  readings. The majority-of-population protection that catches a genuinely
  mislabelled payload is preserved.
- **A zoneless value bound to the host time zone** (#307). When the clock anchor
  carried an explicit offset, a zoneless reading or marker was parsed in the
  host's zone — 9 hours apart between a London and a Tokyo host for the same
  payload. The error cancelled when the anchor was also zoneless, which is why it
  was never seen live; that case is deliberately unchanged.
- **The `relativeOffset` fallback re-dated a reading by a second** (#325) when the
  anchor's sub-second residue crossed .5 s. Latent: requires a reading with no
  parseable time string.

### Treatment identity

- **A meal published before its bolus was datable was stored twice** (#301) —
  once as `Carb Correction`, again as `Meal Bolus` — so COB counted the carbs
  twice. Now one identifier across both.
- **`nearestBolus()` chose one bolus and consumed another** (#302), misattributing
  the dose when two boluses fell in the same minute.
- **One bolus within 90 s of two meals went to whichever meal came first** (#303),
  so reordering the wire array changed which meal got the insulin.
- **Same-minute siblings got their `occurrence` from emission position** (#304,
  #237), so a sibling draining out of the rolling window renumbered the survivor
  and Nightscout stored the dose again.
- **Index-carrying boluses paired by exact slot** (#305), splitting one meal+bolus
  into two rows on a one-slot shift.
- **A mid-delivery square-wave bolus was dropped** (#312), and `bolusSplit()`
  fabricated a programmed extended tail once fast delivery had started.

### The poll loop

- **A future-dated reading pinned the data-age gauge at zero** (#308) and could
  hold the stale watchdog down for up to 26 hours.
- **`staleNotified` was cleared on every successful poll** (#309), so a
  reading-age stall re-sent the same warning and webhook every poll.
- **The accepted-reading watermark lived only in memory** (#311), so after a
  restart a bridge whose writes were all failing reported healthy indefinitely.
- **A future `lastSuccessTimestamp` on restore was accepted verbatim** (#314),
  pinning the fetch-age watchdog after a backwards clock step.
- **Breaker failures from a 200-with-unusable-payload were never persisted**
  (#315). At the default 300 s interval the cooldown expires between polls, so a
  restart reset the count and the breaker never stayed open for the whole outage.
- **A partially-accepted Nightscout echo committed the whole batch** (#316).
- **The 10 s shutdown backstop fired during a healthy 15 s request** and an
  in-flight stale webhook was not drained (#317).
- **A changed devicestatus payload was suppressed at a frozen device clock**
  (#320), so a new alarm never reached Nightscout when the pump clock had not moved.
- **A future-dated reading was offered twice** when wall time reached it (#328),
  because the prune removed it from the future set without adding it to the
  ordinary set.

### Alarms

- **A critical alarm was dropped with the stale readings it arrived with** (#321).
  `transform()` returned before the alarm was evaluated, so a `STOP USING PUMP`
  produced no alarm line at all. The stale verdict now stands and the alarm is
  evaluated independently of it.
- **The glucose an alarm fired at was dropped** (#323). `lastAlarm.sg` was typed,
  observed on the wire, and read by nothing — "Urgent Low" with no indication of
  how low.
- **The reservoir pill rendered the raw percent** (#322), so a malformed value
  showed as `250%` beside a validated `reservoirPercent` of `undefined`.

### Auth and diagnostics

- **`CumulusUpgradeRequiredError` told operators to change a setting that cannot
  help** (#326). `206 "Upgrade application"` is a retired ROUTE, not a version
  floor — raising `CARELINK_APP_VERSION` returns the same 206 at any value. The
  message now says so, and a 400 whose body mentions "upgrade" no longer
  masquerades as a 206.
- **Any 4xx without `Retry-After` deleted `logindata.json`** (#319), including
  `408`, `425` and `429`. A deletion also incremented no metric.
- **A consumed refresh token could be replayed after a restart** (#327), which
  Auth0 answers by revoking the whole token family.

### Release path

- **The release-please manifest sat a release behind** (#329): v0.5.8 was tagged
  and published while the manifest still read 0.5.7, so the next release would be
  computed from a stale base. `release-prepare.mjs` now writes it in the same
  operation as `package.json`, and `check-version-sync.mjs` compares them.

### Supply chain

- **All 20 `uses:` across the four workflows are pinned to commit SHAs**, and
  `sha_pinning_required` is on at the repository level, so a tag-pinned action is
  now rejected rather than trusted.
- **`release.yml` no longer grants `contents: write` to a job that runs
  `npm ci`.** It is split `verify` → `publish`; the write token is scoped to a
  job whose only step is `gh release create`, and it runs no install.
- **`docker.yml` gained the ancestry check `release.yml` always had.** A tag on an
  unreviewed branch could previously move `:latest`.
- **Docker base image is tracked by dependabot**, and branch deletion on merge is
  on, so merged branches stop accumulating.

### Documentation and CI

- **Two relative links were live 404s on `main`** — `ROADMAP.md` and
  `deploy/README.md` both pointed at `docs/adr/0010-…` for a file that is `0011-…`.
  `links:check` only ever resolved cross-repo URLs, so nothing caught it. It now
  resolves relative `.md` links too.
- **ADR 0008 listed a pre-Node-22 required check** two matrix bumps after Node 20
  was dropped. `docs:claims` now catches stale required-check names.
- **A weekly `drift` workflow** runs the link, claim and version checks on a
  schedule, so the suite is no longer silent when the repo is quiet.
- **CodeQL default setup is enabled**, issue templates no longer allow blank
  issues, and a `config.yml` routes vulnerabilities to a private advisory rather
  than a public issue.

## [0.5.8] — 2026-12-03

A hardening release across the whole pipeline. Every fix below was found by a
full audit of the data, duplication, reliability, observability, security and
test surfaces, and every one has a test that fails against the previous code.

**No breaking changes.** No schema change, no new required configuration, no
Nightscout field rename, no re-login. The one config-visible change is
`CARELINK_SGV_LIMIT` defaulting to 288 instead of 24 — a no-op for any
deployment that already sets it.

Three fixes changed what the bridge DOES with your data, and are worth reading
even if you read nothing else: the unit decision (#238), the marker timestamp
(#251), and the frozen-200 endpoint search (#295).

### Fixed

Seven of these changed what the bridge DOES with your data:

- **One unset-sentinel slot re-labelled a whole mmol/L payload as mg/dL, so
  every reading was published 18x too low.** The unit decision asked whether the
  single LARGEST value in a payload exceeded 40, and re-labelled the whole
  payload on that answer. A payload containing one `sg: 255` slot — the vendor's
  own "no value here" sentinel — published 6.5 and 7.2 where the truth was 117
  and 130: a flat line of lethal hypos, acted on by any low-glucose logic
  downstream. The decision is now a strict majority of the payload's values, and
  the unset sentinels are excluded from the evidence before any aggregate.
  (#238, PR #261)

- **A marker `dateTime` carrying its own offset had the pump offset subtracted
  from it, dating meals up to an hour early.** That field is a full ISO string
  with its own offset, so it is already an exact instant. The reading path has
  always checked for an explicit offset first; the marker path never did, so
  identical provenance was treated two ways and IOB/COB decayed from the wrong
  start whenever the pump clock was off. (#251, PR #262)

- **A marker glucose above the 40 mmol ceiling was published raw as mg/dL.**
  39.9 mmol became 719 mg/dL but 41 mmol became 41 mg/dL — a fabricated severe
  hypo, on exactly the reading where the number matters most. The ceiling only
  ever caught DKA fingersticks, because a genuinely mislabelled payload is
  rejected upstream. (#253, PR #274)

- **`limits[]` BG targets kept their mmol values under a confident
  `units: 'mg/dL'` label**, publishing a 3.9 mmol low target as 3.9 mg/dL while
  the scalar limits on the same payload correctly became 70. (#254, PR #277)

- **The data-age gauge advanced before the upload.** A Nightscout rejecting
  every write left `carelink_data_age_seconds` near zero, `carelink_stale` 0 and
  `/healthz` reporting `ok` while the graph was flat. The clock now advances only
  for readings Nightscout actually accepted — it means "fresh in Nightscout",
  which is the only freshness worth alerting on. (#244, PR #271)

- **The stale watchdog re-armed on every accepted fetch and named the wrong
  cause.** On the incident shape — every fetch 200, readings 30 min old — it
  fired a warning and a webhook on every poll (~180/hour), each saying "no
  successful fetch" while fetches were succeeding, each dated seconds ago
  instead of 30 minutes. Measured: 5 warnings and 5 webhooks in 5 polls, where
  the truth is 1 each. (#243, PR #272)

- **The stall-reset path recorded forwarded timestamps before the upload**, so a
  failed POST after a clock-jump resync lost those readings permanently — the
  one path that exists to stop losing data was the one losing it. (#257, PR #275)

- **A frozen HTTP 200 ended the carepartner endpoint search.** `fetchAsCarepartner()`
  returned the first endpoint version answering 200. A legacy (v6) endpoint that
  has not been taught about a device family answers 200 with the last records it
  ever held — frozen at pairing day — so the newer endpoints the app uses were
  never reached, and the bridge logged "Success!" every interval while uploading
  nothing. Freshness is now judged from the payload's own clock pair; a stale
  payload is kept as a floor so the change can only improve on the old behaviour.
  (PR #295)

Reliability and safety:

- **A refresh that succeeded but could not be saved replayed the consumed
  token.** The write error's `E*` code was classified as "transport", so the
  retry re-read the stale file and re-sent a refresh token Auth0 had already
  consumed — answered `invalid_grant`, treated as permanent, file deleted. A
  transient full disk became a revoked credential and a manual re-login.
  Measured: `sent refresh tokens: ['old-refresh', 'old-refresh']`. (#243, PR #270)

- **The token-refresh POST had no timeout.** It calls the global `axios`, whose
  timeout is 0, and it runs inside the poll loop — so a stalled token endpoint
  blocked every subsequent poll indefinitely with the service still reporting
  `active`. (#241, PR #269)

- **A 200 with an empty body counted as a circuit-breaker success**, so a vendor
  host answering `{}` forever reported `consecutiveFailures: 0` during a total
  outage and kept polling at full rate with no backoff. (#255, PR #273)

- **`circuitOpenUntil` had no upper clamp on restore**, so a backwards clock
  step could pin the breaker open for the size of the skew. (#256, PR #273)

- **One unparseable `sMedicalDeviceTime` threw the whole transform**, losing the
  entries, treatments and devicestatus from every poll while the field stayed
  garbled. (#252, PR #274)

- **`sleep()` leaked a 500 ms timer on every poll** (~4,300/day), because it
  cleared its abort watcher only from inside the callback and nothing ever sets
  the flag. `sleep()` moved to its own module so it could be tested at all.
  (#248, PR #267)

Security and hygiene:

- **A refresh-token failure logged the upstream body verbatim when it was a
  string**, leaking a live refresh token into journald at error level. Redaction
  matches key names and returns strings unchanged. Only the shape and the
  vendor's `error` code are logged now. (#242, PR #263)

- **The atomic writers' `.tmp` sidecars were not gitignored**, and they carry the
  full token set while they exist — a crash between open and rename left a
  live-token file at a stageable path. `.dockerignore` also finally gets the
  `.env.*` rules `.gitignore` has had for months. (#245, PR #264)

- **The `255` sentinel was applied to sensor MINUTES**, dropping the "Sensor
  remaining" pill when 4h15m was left. 255 is only a sentinel in hours. (#244,
  PR #265)

- **`CARELINK_SGV_LIMIT` defaulted to 24 (2 hours)** while the deployment needs
  288. The limit is applied before de-duplication, so anything it discards is
  unrecoverable — a fresh deploy silently capped the bridge to the newest 2 h.
  (#247, PR #266)

- **A wrapped `{metadata, patientData}` envelope was reported as "empty or
  invalid data"**, sending a reader after a dead vendor endpoint when the real
  condition was an unwrap missing on that route. (#260, PR #278)

- **`identifier` is sent explicitly, because that is the dedupe key in use.**
  `carelink-marker-<24 hex>` is 40 chars, so Nightscout's `normalizeTreatmentId()`
  moves it out of `_id` into `identifier` and deletes the `_id` — the opposite
  of what every comment and test in this repo asserted. That rehoming depends on
  `UUID_HANDLING` defaulting to true and being set nowhere; were it ever false,
  the dedupe key would silently move and every poll would append duplicates.
  Additive on 15.0.9: no migration, no behaviour change. (#240, PR #282)

- **Credentials can no longer be sent to a non-Medtronic host.** Three paths
  took their request target from a vendor *response* — the SSO hostname (carrying
  the username and password), the cumulus base (carrying the Bearer token) and
  the BLE endpoint (carrying the username) — and nothing checked any of them. A
  hostname allowlist now refuses, with a message naming the host and the call
  site. The certificate pin remains dead code deliberately: a pin that cannot be
  verified offline must never become a login gate. (#259, PR #284)

- **A meal and its bolus straddling a minute boundary became two documents.**
  Pairing was keyed on the marker's minute, and the pump restates each marker's
  second independently — so a breakfast at `:19:29` with its bolus at `:20:31`
  shared no bucket, the pair failed to match, and one event published as
  `Carb Correction` + `Correction Bolus`, with the bolus counted twice by COB
  and IOB. No id scheme could fix it (it changes the document COUNT, not an id),
  so the pairing now takes the CLOSEST bolus within 90 s. (#239, PR #290)

- **A stop request truncated the poll it was meant to let finish.** The signal
  handler resolved the top-level promise directly, so `process.exit(0)` raced an
  in-flight upload — which can take 30 s against a 15 s systemd timeout. A
  signal now only requests the stop; the loop finishing is what exits, with a
  second signal and a 10 s backstop still able to force it. (#279, PR #289)

- **That fix had two gaps, both closed.** The abort flag `sleep()` polls was
  never set anywhere, so a signal during the inter-poll delay still waited the
  full 300 s interval — far past systemd's 15 s timeout, so the process was
  SIGKILLed and the graceful path never ran. And the forced paths exited 1 under
  `Restart=on-failure`, so a stop looked like a crash and the service was
  relaunched. Every stop path now exits 0. (#279, PR #293)

- **Two readings sharing a timestamp could publish a different value depending
  on the vendor's array order.** With `a.date - b.date` alone, ties kept wire
  order, and both the trend arrow and `.slice(-limit)` read position — so the
  same two readings could publish 200 or 100 as "latest". Now tie-broken by
  value, matching `cumulus.ts`. (#258, PR #283)

### Known issues

Raised, substantiated, and deliberately **not** fixed. Each has a reason.

- **#237, #239, #240 — the treatment identity scheme.** Three mechanisms can
  still mint a second `_id` for an event already stored, or depend on a dedupe
  key the receiving Nightscout discards.

  **They are not fixed because any change to the id derivation re-inserts every
  historically stored treatment as a new row** — the id *is* the dedupe key, so
  the next poll's re-send of CareLink's rolling window looks brand new for every
  meal in it. A naive fix corrupts the record on upgrade. Needs a migration
  route agreed first: a dual-id bridge, a one-off migration of stored values, or
  a version-prefixed identity with the old prefix kept as an alias.

- **#259 — the certificate pinning control is dead code.** `checkDiscoveryCertificates()`
  is exported and called by nothing, while credentials go to a hostname taken
  from an unvalidated response. Not fixed because the fix must fail closed and a
  wrong pin breaks every login; a host allowlist is the safer narrow change.

- **#279 — graceful shutdown exits immediately** instead of waiting for the
  in-flight poll, despite logging "max 10s". Extracting it for testability needs
  injected `exit`/clock, which is a design change rather than a move.

- **#226 — historical duplicate cleanup.** Re-checked 2026-12-03: the live record
  holds 125 rows with 125 distinct identifiers, so there is no backlog to clean.
  A later, more careful query did find **one** duplicate — a BG Check on
  2 December stored twice, one second apart — which the first check missed
  *by construction*, because duplicates are exactly the pairs with DIFFERENT
  identifiers. Re-scoped to `npm run find:duplicates`, a read-only detector that
  deletes nothing and distinguishes "none found" from "could not check".

- **#250, #258 — test gaps where the code is correct.** No behaviour is wrong
  today; these are coverage.

## [0.5.7] — 2026-11-30

### Fixed

- **A constant payload offset could override a configured IANA zone, dating
  readings an hour wrong through British Summer Time.** The live v13
  `display/message` payload sends `clientTimeZoneName: "GMT+00:00"` — a
  **constant**, not a zone. A constant cannot follow DST: it is right in winter,
  an hour wrong in summer, and it parses **without error**, so the failure is
  silent.

  Measured with `transform()` under three host timezones, with the conduit clock
  pair absent so the zone path decides: `GMT+00:00` dated a BST reading an hour
  late, while `Europe/London` was correct.

  `resolveReadingTime()` now lets a configured `CARELINK_ASSUME_TIMEZONE` win
  **only** when the payload's zone is a constant. A payload **IANA** zone still
  wins over the config, because that is real information about the patient's
  zone and config must not override it. Precedence is unchanged in every other
  case — constant with no config, and no zone at all, both behave exactly as
  before.

  This is not "trust config over data": a constant offset is not a zone name at
  all, so there is nothing to trust. It is a strictly weaker statement than an
  IANA name, from either source.

### Corrected

- **The DST warning was overstated, and is now measured rather than assumed.**
  With the conduit clock pair present — which the live payload always has —
  `parsePumpTime()` binds the zoneless string using the host zone and subtracts
  a *measured* offset. In BST the host is +1 and the offset is +1, so they
  cancel, and the zone name never decides. Verified correct under `TZ=UTC`,
  `Europe/London` and `America/New_York`. The constant only mattered on the
  no-pair path, which is the path this release fixes.

  The `timeBasis.fixedOffset` flag now carries a note saying it is **not** a
  problem on its own: read it together with `hasDeviceClockPair`.

### Added

- `test/timezone-precedence.test.ts` — 5 tests pinning both directions, including
  the negative case (no config = an hour out) so the reason for the rule is
  recorded rather than assumed. Mutation-checked: disabling the new branch
  fails the configured-zone test.

### Changed

- Suite count 952 -> 957 passing (3 skipped).

## [0.5.6] — 2026-11-30

### Changed

- **The macOS CI leg runs on tag pushes only** (#229). GitHub's macOS arm64
  runners could not be acquired: measured on the v0.5.5 commit, three attempts
  across ~54 minutes each executed **zero steps**, ending "The job was not
  acquired by Runner of type hosted even after multiple attempts". Not a timeout
  and not a failure — no runner was ever assigned. Running it on every push
  bought an hour of red and delivered no coverage, and because `macos` is not a
  required check the PR went green anyway, so the only effect was noise.

  It is now gated on `startsWith(github.ref, 'refs/tags/v')`, which puts the
  platform-specific syscalls on the exact commit a release points at. Linux
  coverage (`ci (22)`, `ci (24)`, `image`) is unchanged on every PR.

  Knock-on effects, handled rather than discovered later: `ci.yml` now triggers
  on tags so the leg can run there at all; `image` is skipped on tags because
  `docker.yml` already publishes and smoke-tests the pulled image; `cross-links`
  is skipped on tags because it measures drift on a different repo and would add
  a flake to the one run that cannot be retried cheaply.

  **Trade, stated:** a macOS-only regression can now merge and sit on `main`
  until the next tag. Accepted because the class of bug this catches — hardcoded
  POSIX constants — is not introduced by routine changes, and it now surfaces at
  the release rather than never.

### Note

No code change. This release exists to verify the new gate: the run it produces
should contain `ci` and `macos` only.

## [0.5.5] — 2026-11-30

### Fixed

- **The pump-clock diagnostic named the wrong fields, and hid the one that
  mattered** (#12). `guessPumpOffset()` printed `data.sMedicalDeviceTime` and
  `data.currentServerTime` unconditionally, while the label beside them
  correctly read `conduit`. On the v13 `display/message` route
  `sMedicalDeviceTime` is **absent**, so the line read:

  ```
  Guessed pump timezone +0000 (conduit pair; drift 0.0 min; pump time: "undefined"; …)
  ```

  — claiming the conduit pair while printing a field from the pair it did not
  use. `PumpClockReading` now carries the `deviceTime`/`serverTime` that
  actually produced the offset, so the log cannot contradict itself. This is
  the line validation day reads to decide whether the offset is trustworthy.

- **`clientTimeZoneName` was invisible in the payload census.** It never
  appeared in the logged field list, on exactly the route that depends on it
  entirely — v13 carries no device clock pair, so every reading's date goes
  through the zone path. The census now reports a `timeBasis` block:
  the zone name verbatim, whether it is a constant offset, whether the device
  clock pair arrived, and whether `CARELINK_ASSUME_TIMEZONE` is configured.

  The `fixedOffset` flag is the load-bearing part. Measured live 2026-11-29,
  this account's payload sends **`"GMT+00:00"`** — a constant offset, not an
  IANA zone. It does not follow DST, so the correct date today is an accident of
  GMT. The census now says so out loud rather than leaving it to be discovered
  as an hour-shifted graph after a clock change.

### Added

- `test/diagnostic-fidelity.test.ts` — 10 tests. Mutation-checked: blanking the
  recorded timestamps fails 3 tests, and dropping `timeBasis` from the logged
  signature fails the log-line test. Both observed red, then restored.

### Changed

- Suite count 942 -> 952 passing (3 skipped).

## [0.5.4] — 2026-11-30

### Fixed

- **Sensor state was published from the one field that could lie about it**
  (#193). The bridge read `data.sensorState` — the top-level field — and nothing
  else. One live capture carried `sensorState: "NO_ERROR_MESSAGE"` at the top
  level while `lastSG.sensorState` on the **same payload** said
  `NO_DATA_FROM_PUMP`, so a pump that was not supplying sensor data looked
  healthy in Nightscout. State is now resolved from all three carriers in order
  of authority — `lastSG.sensorState`, the per-slot `sgs[].sensorState` census,
  then the top-level field — and **pessimistically**: the worst observed state
  wins, so 287 healthy slots cannot outvote one real dropout. A disagreement
  between carriers is logged with both values rather than resolved silently.
  `connect.sensorState` is now optional, because a payload can carry none of
  the three; it previously had to promise a string it might not have.

  Not changed here, and stated rather than implied: **`sgs[287]` selection is
  already correct** — readings are sorted ascending, `sg <= 0` and
  non-finite values are dropped, and the trend is only attached when the newest
  slot carries a real reading. And nothing infers "sensor connected" from the
  presence of `sensorDurationHours`, which the issue's third finding correctly
  identified as unsafe.

- **The HA app pinned a stale image.** `carelink_bridge/config.yaml` and
  `config.yaml`'s `FROM` tag both read `0.5.3`, so an app published under this
  release would have installed the previous version's code — the silent drift
  ADR 0011 names. Both now `0.5.4`, verified after the image was published.

### Added

- `test/sensor-state-provenance.test.ts` — 10 tests. Mutation-checked: reverting
  the emit site to `data.sensorState` fails the devicestatus assertion, and
  reordering the precedence to put the top-level field first fails the
  agreement test. Both observed red, then restored.

### Changed

- Suite count 932 -> 942 passing (3 skipped).

## [0.5.3] — 2026-11-29

### Fixed

- **A failed Nightscout POST permanently lost that batch** (#212). The recency
  filter recorded each timestamp as forwarded **while selecting it**, and the
  POST happened afterwards, so a Nightscout restart, a proxy 502 or the 30 s
  timeout punched a hole in the CGM series that never healed — CareLink
  re-served the same rolling window, the timestamps were already recorded, and
  they were suppressed until they aged out entirely. The only recovery was a
  process restart, and no metric counted it. Measured: poll1 offers 2, the
  upload fails, poll2 offers 0. The filter now exposes `commit(delivered)` and
  `main.ts` commits only what the transport accepted; Nightscout upserts, so a
  re-send is an update.

- **Only the numeric `0` was filtered out of `sgv`** (#213). `sg === 0` was the
  whole validation, so `"0"`, `null`, `NaN`, negatives and numeric strings were
  all published as readings — a gap disguised as data, and `NaN` downstream.
  Values are now coerced and gated (finite, positive, ≤ 1000 mg/dL), dropped
  with a count, and reported once per poll.

- **The bundle and SEA dispatcher dropped doctor's arguments** (#218), so
  `doctor --deep` printed the unauthenticated banner, ran zero authenticated
  rows, and still exited 0 with "All checks passed". `--bogus` also no-opped
  instead of exiting 2. Fixed, and the bundle build now fails if either
  regression returns — the smoke test previously ran `doctor` with no flags,
  which is why packaging could not see it.

- **A Combo Bolus published the whole dose in `insulin`** (#219), the only field
  Nightscout's IOB plugin reads. A 2 U immediate + 3 U over 2 h dose showed
  5 U on board at t=0: +3.00 U over-stated for the first hour, then −3.00 U
  under-stated by t+180 min. Now written as Care Portal writes it — `insulin`
  the immediate part, `enteredinsulin` the total, `relative` in units/hour —
  which also makes the record readable by AAPS's combo branch, which requires
  `enteredinsulin`. **Not fully closed:** Nightscout's `iob.js` reads none of
  these extra fields, so its own IOB pill still counts the immediate part only.

- **`relativeOffset` markers were dated off a slot-floored anchor** (#220), up
  to 299.999 s early by exactly the anchor's sub-slot residue — which changes
  every fetch, so `treatmentId()` minted a new `_id` each poll and Nightscout
  kept both rows. That is the duplicate-treatment defect the offset branch was
  added to remove. The offset now uses the raw anchor; slot arithmetic keeps the
  grid-aligned one.

## [0.5.2] — 2026-11-29

### Fixed

- **Treatments stopped publishing on the v13 route, because the bridge only ever
  understood one marker shape.** Meals, boluses and glucose checks vanished while
  the log said `Fetch succeeded`.

  The two routes send different markers. Legacy (`connect/data`, and the BLE
  fallback) sends a FLAT marker with `index`, `dateTime`, `amount` and
  `relativeOffset`. v13 (`POST {cumulus}/display/message`) sends a WRAPPED one:

  ```
  { type: 'MEAL', timestamp: '2026-11-29T09:08:21',
    data: { dataValues: { amount: 30 }, resourceValues: { ... } }, views: [...] }
  ```

  No `index`, no `dateTime`, every value nested and typed as a string.

  This was invisible for the life of the v13 path because the path never ran:
  `fetchDisplayMessage()` threw on `/users/me returned no username` and fell back
  to the legacy route on every fetch. v0.5.0 fixed that username bug, which made
  v13 reachable — and the first live fetch reported:

  ```
  Dropped 16 marker(s) that could not be dated (no usable anchor)
  treatmentCount: 0
  ```

  Three faults, all now fixed and measured on the live payload:

  1. **The wrapper was never unwrapped.** `src/transform/markers.ts` flattens
     `data.dataValues` onto the marker, coerces the numeric strings
     (`"5.6"` → `5.6`) and maps a calibration's `unitValue` onto `value`.
  2. **The mapper rejected any marker without a numeric `index`** before it
     could consult the time at all. Index now has to be present *or* a
     resolvable time, and the bolus-to-meal pairing bucket keys on whichever the
     marker has — on v13 one event's meal and bolus share a `timestamp` to the
     second, so pairing is exact.
  3. **v13 dates markers with `timestamp`, not `dateTime`.** Zoneless local
     wall-clock, resolved through `resolveReadingTime` so it binds to the
     payload's `clientTimeZoneName` and never the host's.

  Verified against a real payload: **15 treatments from 23 markers** (4 Meal
  Bolus with carbs and insulin paired, 6 BG Checks, 3 low-glucose-suspend
  onsets), where the released code produced 0.

  Note what this says about `AUTO_MODE_STATUS` on v13: `dataValues` is EMPTY —
  the route carries no `autoModeOn` at all. Nothing depends on it (the state is
  published from `devicestatus.pump.autoMode`), but it is recorded in
  `markers.ts` so nobody later reads the absence as an accident.

## [0.5.1] — 2026-11-29

### Fixed

- **`node_modules` was tracked as a symlink to an absolute path in the
  maintainer's home directory, and it shipped in v0.5.0.** Every clone created
  `node_modules -> /home/<user>/projects/carelink-bridge/node_modules`: dangling
  on any other machine until `npm ci` replaced it, and publishing a username and
  directory layout in a public repo.

  Two failures lined up. `.gitignore` carried `node_modules/` — with a trailing
  slash, which matches a **directory** and not a symlink of the same name, so
  the rule read as covering the path while missing it. And a worktree had
  `ln -s <abs path> node_modules`, which `git add -A` staged. Nothing in CI
  looked at what was **tracked**; the pipeline only ever asked whether the tree
  compiled.

  The symlink is untracked, `.gitignore` now has a bare `node_modules` line as
  well as the directory form, and `test/repo-hygiene.test.ts` asks git what is
  tracked so this cannot recur.

- **`.env` backups were stageable.** `*.env` covers `.env`, but a backup named
  `.env.bak-<date>` does not end in `.env`, so `git add -A` would have staged
  the CareLink username, password and Nightscout API secret. Added `.env.*` and
  `*.env.*`, with the same hygiene test asserting a backup is ignored.

- **The macOS CI leg did not cover the second atomic write.** The job exists
  because of `open()` flag portability, and it runs exactly one test file —
  `test/atomic-write.test.ts` — which exercised `writeLoginDataAtomic` only.
  `savePersistentState` had the same defect, and on macOS it is worse: it holds
  consecutive-failure count, circuit-open time and last-success timestamp, so
  the failure resets the circuit breaker on every restart, silently. Two tests
  added to the file the macOS leg actually runs.

### Changed

- **Distribution moved to v0.6.0.** It was drafted as v0.5.0, but v0.5.0 was
  spent on the correctness release and v0.5.1 on this patch. Nothing about that
  work has regressed; it simply has no number until it ships. Advanced features
  shift to v0.7.0+.

## [0.5.0] — 2026-11-29

### Added

- **`doctor --deep`: an authenticated pre-flight that can diagnose the five
  failures the project lists** (issue #145). The default run still needs no
  account, no token and no network beyond discovery; `--deep` is opt-in and adds
  four rows after the unauthenticated ones:
  - `CareLink token (deep)` — a missing/unrecoverable token is a `✗`. MFA is
    explicitly reported as *not attemptable* (a pre-flight that posted
    credentials would risk tripping CAPTCHA), never claimed as a pass.
  - `CareLink account (/users/me)` — the account's **role**, and whether the
    account's own country (token claim + `/users/me`) is served by the region
    `MMCONNECT_SERVER` selects. This is the per-account question the
    unauthenticated region row cannot answer.
  - `CareLink data (display/message)` — a real data call. Names `204` (wrong
    role/patientId), `206 Upgrade application` (app version below the floor), a
    401/403 (region/track), and reports **which endpoint generation answered**
    from the URL actually called.
  - `CareLink newest SGV` — the reading's age, compared against the same
    `STALE_DATA_THRESHOLD_MINUTES` constant `transform()` refuses on. The only
    check that can see **stale but 200**.
- **`--deep --write-test`** writes ONE throwaway Nightscout `devicestatus` row,
  reads it back, deletes it by `_id` filter and verifies it is gone. Off unless
  asked; never touches a treatment or entry. Nightscout semantics were measured,
  not assumed (see the `_id` note under Fixed).

### Changed

- **A missing or undecodable `logindata.json` is now a `✗`, not a `!`** — and
  therefore exits non-zero. `deploy/README.md` advertised doctor as a pre-start
  gate, but the check most likely to be wrong (no token at all) reported a
  warning and exited 0, so the gate passed on a box that could not
  authenticate. An expired-but-refreshable access token stays a `!`: that is the
  normal between-fetches state and failing it would make doctor red on a working
  install. `deploy/README.md` and `USER-GUIDE.md` are updated.
- `206 {"message":"Upgrade application"}` now raises the named
  `CumulusUpgradeRequiredError` (a `CumulusHttpError` subclass, so existing
  handlers still catch it) instead of the generic "rejected the request". It
  names the `appVersion` that was sent, which is what distinguishes a stale
  `CARELINK_APP_VERSION` from the vendor raising its floor.
- **The pump's BG target range is now published, on
  `devicestatus.carelink.bgTargets`** (#148). `limits[]` was typed but never
  emitted, blocked on "no response shows a schedule populated". A live 780G +
  Instinct capture on 2026-11-29 settles it — two entries, identical, with
  `highLimit: 0` meaning "no high target configured" and `lowLimit: 68`. `0` is
  emitted as an ABSENT field, never as a target. The values are always mg/dL
  even though the same payload declares `bgUnits: "MMOL_L"`, so nothing is
  converted: the payload's own `sgBelowLimit: 50` and `sgs[].sg` (up to 310)
  prove the scale, exactly as `isMmolL()` already reasons.
  `highLimit`/`bgHighLimit`/`bgLowLimit` are supported; the scalars are absent
  from both captures, so they are a fallback only.
  **Not** written to the Nightscout `profile` collection: `lib/server/profile.js`
  `create()` inserts, and `last()` — behind `GET /api/v1/profile/current` —
  returns the newest, so a bridge POST would become the ACTIVE profile with two
  correct targets and no `sens`/`carb ratio`/`basal`/`dia`, which is strictly
  worse than leaving it alone.
- **`relativeOffset` and per-reading `sensorState` are consumed** (#147).
  Measured against a live payload: `anchor + relativeOffset` agrees with the
  reading's own ISO `datetime` to within **+1.0 s** (288 of 288 readings, all 25
  markers) and is **poll-invariant to 0 ms**; the slot-index inference the
  bridge used as its primary was out by min **+3 s / median +139 s / max +287 s**
  on the same markers. So `relativeOffset` is now PREFERRED for markers and the
  slot arithmetic is the fallback; on the reading path the offset is used only
  when a reading's own time string does not parse, since its +1 s bias would
  otherwise shift the whole series off the pump's 5-minute grid. Per-slot
  `sensorState` is summarised on `connect.sensorStateCounts` — 10 of 288 live
  readings were `NO_DATA_FROM_PUMP`, all with `sg: 0`, so a gap in the graph can
  now be told apart from a bridge-side skip.

### Fixed

- **The v13 `display/message` route was unreachable on a live account.** Two
  independent faults, both measured 2026-11-29 against a real 780G account, both
  silent — the bridge looked healthy because it fell back to the v6 BLE endpoint
  on every fetch:
  - `GET /patient/users/me` returns **no `username` field** (keys: accountId,
    accountSuspended, country, cpRegistrationStatus, firstName, id, language,
    lastName, loginDateUTC, mfaEnabled, mfaRequired, needToReconsent, role).
    `fetchDisplayMessage` threw `returned no username` and never called the
    route. journald showed one warning per fetch, e.g.
    `display/message failed, falling back to the legacy data path` →
    `GET data (BLE) …/carepartner/v6/display/message`. It now falls back to the
    configured `CARELINK_USERNAME`, which the route accepts.
  - The `/users/me` role `PATIENT_OUS` is **refused with HTTP 400** by
    `display/message`. Measured by varying only the body's `role`: `PATIENT` and
    `patient` → 200 with 288 readings; `PATIENT_OUS` / `patient_ous` → 400
    `{"message":"Bad Request"}`. `cumulusBodyRole()` maps the PATIENT family to
    `PATIENT`; care-partner roles pass through unchanged because no care-partner
    account was available to measure.
- **The v13 payload's timestamps and zone name were both unresolvable.** The
  zero-device-offset path (which the v13 shape always takes — it carries no
  `sMedicalDeviceTime`/`currentServerTime`) returned `NaN` for every reading:
  - `clientTimeZoneName` is **`"GMT+00:00"`**, a fixed offset, not an IANA name;
    `Intl.DateTimeFormat` throws on it. `fixedOffsetZoneMs()` now handles the
    fixed-offset spellings arithmetically before Intl is consulted.
  - readings arrive as `"2026-11-29T21:00:00"`, and appending `" UTC"` to that is
    rejected by `Date.parse`. The separator is normalised first, so both the ISO
    and the legacy spelled-out form resolve.
- `CareLink reachable` / region / track rows probe the URL built by
  `buildDiscoveryUrl()`, so moving `DISCOVERY_APP_VERSION` moves doctor with
  login rather than leaving it on a hardcoded `android/3.6` (the rest of #145).

### Fixed (existing entries below)

- **`clock_drift_minutes` was reporting upload latency as pump clock error.**
  Two faults compounded, neither visible as an error:
  - **The preferred clock pair read a field the pump does not send.**
    `lastConduitUpdateServerDateTime` is a name from xDrip's Java model and is
    absent from **8 of 8** live payloads, so the conduit pair always fell through
    to the device pair. The field the wire actually carries is
    `lastConduitUpdateServerTime` (epoch ms). `lastMedicalDeviceDataUpdateServerTime`
    is its alias — identical on every capture — and is accepted as a fallback.
  - **The device pair's server half is CDN-cached.** `currentServerTime` led the
    request instant by **28–205 s** across five captures, while device→server
    transit is **1.3–1.6 s**. The residual published as drift was therefore
    mostly cache age.

  Measured on the same payload: the device pair gave `-206313 ms → -3.4 min`; the
  conduit pair gives `-502 ms → 0.0 min`. On the live database this had put
  `clock_drift_minutes` between **0.1 and 4.7** on **226 of 227** devicestatus
  rows, on a pump whose clock is clean to about a second.
- **Negative sub-minute drift rendered as `-0`.** A small negative residual — the
  normal case, since the device clock sits a second behind the server — computed
  to `-0`, which prints as `-0.0` and fails `Object.is(-0, 0)`. Normalised.

- **Alarm timestamps were the CLEAR time, up to half an hour late.**
  `lastAlarm.datetime` is the moment an alarm was acknowledged, not the moment it
  fired — verified live 2026-11-28: it is byte-identical to
  `notificationHistory.clearedNotifications[].dateTime`, and `lastAlarm` carries
  no trigger time at all. The real moment exists only in `notificationHistory` as
  `triggeredDateTime`. Observed lag 3 s to 36 m 27 s (median 133.5 s, n=10), plus
  a 12-day outlier. A hypo suspend cleared after a long recovery was therefore
  published as having begun when it ended. `evaluateLastAlarm()` now takes the
  payload, resolves the trigger by `referenceGUID` (falling back to `instanceId`),
  publishes that as `datetime`, and preserves the clear time as a new optional
  `clearedAt` so the lag stays visible. When the alarm has aged out of the ~24 h
  retention, the clear time is kept rather than invented.
- **Code 808 rendered as "Unknown alarm code 808".** Observed on a live 780G
  alongside messageId `BC_SID_MAXIMUM_2_HOUR_SUSPEND_TIME_REACHED_CHECK_BG`, arriving
  immediately after two low-glucose suspends. ⚠ The vendor alias table maps
  `808 -> 807` *"Basal Delivery Resumed. Check BG"* — adopting it would describe a
  two-hour insulin suspension as a reassuring recovery, so the payload is taken as
  authoritative and the conflict is recorded in situ. Tiered `attention`: visible,
  without asserting a delivery state the payload cannot confirm.
- **`lastAlarm` now types the fields the wire actually sends.** `messageId`,
  `referenceGUID`, `instanceId`, `sg` and `alertSilenced` were being discarded, so
  "Urgent Low Sensor Glucose" lost the reading that explains it (`sg: 52`).
  `pumpDeliverySuspendState` is typed but documented as **dead on this generation**
  — false on every alarm in all eight payloads, including events named
  `INSULIN_DELIVERY_SUSPENDED`.

- **Readings CareLink backfills were dropped permanently; the recency filter now
  forwards by a bounded window instead of a high-water mark.** `display/message`
  returns a fixed 288-slot (~24 h) ring buffer and fills empty slots
  retrospectively — measured on a live GB 780G + Instinct account on 2026-11-28, a
  slot absent from the 10:25 poll was present at 10:36. The filter forwarded an
  item only when `t > mark`, which cannot express "already sent", so any reading
  published behind an already-forwarded one was discarded for ever. Measured
  cost over 24 h: **8 of 235 readings (3.4%) never reached Nightscout**, two of
  them at or below the 4.0 target — with 0 fetch failures and 0
  restarts, so nothing else was reporting a problem. The same defect explains
  why backfill appeared to work sometimes: a late arrival passed whenever it
  happened to still be newer than the mark. `makeRecencyFilter()` now keeps the
  set of forwarded timestamps and forwards anything not in it that is newer than
  `now - DEFAULT_FORWARD_WINDOW_MS` (6 h); eviction and the forwardable test use
  the same bound, so eviction cannot re-post a window. The stall reset now
  re-anchors that floor, without which a backwards clock jump of more than the
  window would suppress the feed for ever — the first implementation of this was
  a no-op and the DST test caught it. A one-hour DST fall-back no longer needs
  the reset at all. Design: [ADR 0012](./docs/adr/0012-forward-window-not-high-water-mark.md).

- **A mmol/L payload that mislabels itself wrote readings 18× too high, and
  `sensorDuration*` was being read as age when it is time REMAINING.**
  Four defects, all observed on a live GB 780G + Instinct account on its first
  day (evidence: `carelink-api-research`
  `findings-log/2026-11-27-display-message-field-semantics`).
  - **Unit declarations are now checked against the payload's own values.**
    A response declaring `"bgUnits":"MMOL_L"` carried `sgs[].sg` 160/148/145 with
    `sgBelowLimit: 50` and `limits[].lowLimit: 68` — mg/dL magnitudes. Believing
    the label multiplied 145 by 18.0182 and published 2613 mg/dL for a true
    8.05 mmol/L; Nightscout then rendered that 2613 back as 145 mmol/L, an 18×
    overstatement of a reading already at the top of the range.
    `unitDeclarationIsImplausible()` treats any declared-mmol payload carrying a
    value, limit or threshold above 40 as mg/dL wearing the wrong name, and logs
    the limit that gave it away. `MMOL_PLAUSIBILITY_CEILING = 40`.
    *(Corrected 2026-11-29 — this entry previously read "multiplied a true
    8.1 mmol/L into 253", which is not an arithmetic relationship: 8.1 mmol/L is
    146 mg/dL, and 253 was the value the error produced after division, not
    before it. Issue #191, and the issue's own correction proposed yet another
    wrong pair. Every figure above is derived with the code's own
    `MMOL_L_TO_MGDL = 18.0182`, not 18.)*
  - **Marker times come from the pump's own `dateTime`, not a slot index.**
    Index-derived times drifted 166 s between two polls of an unchanged marker,
    and because `treatmentId()` hashes the timestamp every poll minted a fresh
    `_id` — one meal became a new treatment row each cycle. `resolveMarkerTime()`
    prefers `dateTime` and drops markers dated beyond anchor+2 min.
  - **A zero-amount bolus is no longer indistinguishable from a missing amount.**
    `INSULIN(zero amount)` (a prime, a cancelled bolus) and `INSULIN(no amount)`
    (the amount was not where we looked) carried the same counter string, so an
    insulin loss could be misread as a prime. `statedZero` separates them.
  - **`sensorDurationHours` / `sensorDurationMinutes` are time REMAINING, not
    elapsed.** They were documented as "sensor age". Observed: 21163 minutes
    (352.7 h) about 7.5 h after insertion, against 360 h of 15-day wear — as
    remaining that places insertion at the right minute. Rendering it as age puts
    an expiry alarm on a sensor fitted that morning. Also recorded: the pump omits
    the pair entirely when it loses the sensor while `sensorState` stays
    `NO_ERROR_MESSAGE`, so a missing value means the LINK is down.
- **`pump.reservoir_display_override` is emitted** so the pill reads `256U · 85%`
  instead of a bare `256U` beside an unlabelled battery percentage — two numbers
  with nothing to say which is which. The raw `reservoir` and `reservoirPercent`
  are unchanged for anything computing from them.
- **Deliberately NOT published as treatments: two pump state markers.** Both were
  previously emitted as a Note per fetch — 82% of every treatment row in a 48 h
  window. Measured 2026-11-29 on a live 780G:
  - **`AUTO_MODE_STATUS`** produced 647 identical `SmartGuard auto-mode OFF`
    notes in 48 h (median gap 299 s — one per CGM slot). `autoModeOn` is a
    LEVEL, re-asserted on every payload, so each poll minted a fresh `_id` and
    Nightscout appended another row. It is already published correctly and
    cheaply on `devicestatus.pump.autoMode.shieldState`, so the note is dropped
    entirely and the marker is counted instead. Issue #204.
  - **`LOW_GLUCOSE_SUSPENDED`** produced 74 notes for **5 real suspend episodes**
    — the first episode alone wrote 30+ at ~5-minute intervals. Only the ONSET
    is an event, and a marker cannot express its own onset (every marker inside
    an episode says `deliverySuspended: true`), so the transition is tracked
    across payloads and persisted in `state.json`; a restart mid-episode
    therefore does not re-publish one. Issue #204.


- **CI verified that things were BUILT, not that they WORKED — four gaps closed.**
  Each one was falsified locally (broken on purpose, observed red) before the
  check was trusted.
  - **Nothing read `dist/`.** Deleting `dist/main.js`, `dist/doctor.js` and
    `dist/login.js` after a successful `npm run build` left `typecheck`, `test`
    and `bundle` all green — the tests import `src/` and esbuild reads `src/`,
    so no step had ever looked at the build output. `scripts/verify-dist.mjs`
    now asserts the entrypoints exist, that every `dist/*.js` path named by
    `package.json`, the systemd unit and the Dockerfile resolves, and that
    `dist/main.js` loads its own module graph (it must reach its own
    `Missing CARELINK_USERNAME`, not an `ERR_MODULE_NOT_FOUND`). Runs in the
    Node matrix, on macOS (where the atomic-write bug shipped from) and in the
    release job.
  - **The Dockerfile was built but never exercised.** `scripts/verify-image.sh`
    runs inside the image and asserts `node dist/doctor.js` and
    `npm run doctor:dist` reach the config row (exit 1, not 127), the CMD
    entrypoint loads, `node_modules/.bin/tsx` is absent, the image is non-root
    and still has its HEALTHCHECK. A new `image` job builds and runs it on every
    PR. This is the class of bug that published an image where `npm run doctor`
    died with `tsx: not found`.
  - **The version-drift guard was bypassable.** It compared only the lockfile's
    top-level `version`. Setting `packages[""].version` — the field npm's own
    resolver reads — to a stale value left it green, and `npm ci` did not
    object either. Widening a dependency range was also invisible: `qs:
    ^6.17.1` → `^6.0.0` passes `npm ci` because the locked 6.17.1 satisfies
    both. `scripts/check-version-sync.mjs` compares version, `packages[""]`,
    name, dependency and devDependency range maps and `engines.node`, and takes
    `--tag` on the release path.
  - **`links:check` could not fail on the one link it could not check, and a
    zero-result scan passed.** Online mode SKIPped `?template=` links (GitHub
    answers 200 for a bogus template) and exited 0, so the contributor-funnel
    link was never verified by the required `cross-links` job; it now resolves
    the template file over `raw.githubusercontent.com`, which 404s correctly
    (falsified with a renamed form). A scan that found no cross-repo URLs at all
    also exited 0; that is now a failure.

- **The single-file bundle resolved its data files outside its own directory.**
  Every module that needed `logindata.json` / `state.json` hardcoded how far up
  the package root was — `'..'` from `dist/main.js`, `dist/login.js` and
  `dist/doctor.js`, and `'..', '..'` from `dist/carelink/client.js`. All four
  were right for compiled source and all four were wrong in the bundle, which
  has no `dist/` at all. Measured: a bundle at
  `/tmp/bundletest/carelink-bridge.mjs` looked for the token at
  `/tmp/logindata.json` from login and **`/logindata.json`** from the API client
  — the filesystem root — so a bundled deployment could authenticate and then
  fail every fetch as though it had no token. Resolution now goes through
  `src/data-paths.ts`, which takes the bundle case from a build-time define
  (`__CARELINK_BUNDLED__`) and otherwise walks to the nearest `package.json`.
  A structural test scans `src/` so a fifth hand-rolled path cannot reappear.

### Added

- **`npm run verify:dist` / `verify:sync` / `verify:image`** — the three CI
  checks above, runnable locally. `verify:image` needs a built image
  (`docker build -t carelink-bridge:ci .` first).

- **`doctor` cross-checks your region.** A new `CareLink region` row compares
  the country (`MMCONNECT_COUNTRYCODE`, default `gb`) against the region
  `MMCONNECT_SERVER` selects, using the discovery document's unauthenticated
  `supportedCountries` table — no extra request, since it is the document the
  reachability check already fetched. This catches the misconfiguration nothing
  else could: a GB account pointed at the US host gets a `200` from discovery,
  so every existing row stayed green, and the account then failed in a way that
  read like a bad password. Costs nothing when correct, `✗` + exit 1 when not.
  An unreadable or unknown country is a `warn`, never a `fail`.
- **`npm run bundle`** — builds `dist-bundle/carelink-bridge.mjs` (3.0 MB, with
  `puppeteer-core` inlined) and then *executes* it, failing with a named cause
  on either bundling trap recorded in ADR 0009. The artefact carries the same
  three commands as the source build — run, `doctor`, `login` — because it is
  built from `src/bundle-main.ts` rather than `main.ts`, which does not import
  either CLI module. The build asserts both subcommands exist, so a bundle
  without `doctor` (the same gap #146 closed for Docker) fails the build. It
  runs in CI, so the artefact cannot rot silently. See
  [ADR 0009](./docs/adr/0009-bundling-spike-results.md).

### Research

- **The single-binary blocker was false.** `puppeteer-core` does survive
  bundling: `esbuild --bundle --platform=node --format=esm` produces a 2.9 MB
  single file with puppeteer inlined that runs and reaches
  `puppeteer.launch()`. Strategy 2 does not need splitting into a separate
  package, and the bridge does not need to go headless-only. Recorded in
  [ADR 0009](./docs/adr/0009-bundling-spike-results.md) with the two traps —
  ESM needs a `createRequire` banner, and the banner name must be namespaced or
  it collides with puppeteer's own in the inlined build. Issue #143.
- **The payload census now asks about the scalar BG targets**
  (`bgHighLimit` / `bgLowLimit`), so validation day answers the cheap half of
  #148. Both are still absent from every capture taken since, so they remain a
  fallback behind the `limits[]` schedule rather than the primary source — see
  the emitted `devicestatus.carelink.bgTargets` entry under Added.
- **A manual `workflow_dispatch` of the Docker workflow repointed `latest` at an
  unversioned build of `main`,** so `latest` meant "newest build" rather than
  "newest release" and any deployment tracking it silently jumped to a commit
  nobody had released. Two independent causes, both confirmed by running
  `docker/metadata-action` v5.9.0's own `Meta` class against the workflow's tag
  block: the unconditional `type=raw,value=latest` matched on a dispatch, and
  metadata-action independently adds `latest` to every `type=semver` entry on a
  tag push, so the old block emitted `latest` *twice* on a release and could not
  have suppressed it on a dispatch even if the `raw` gate had been right. Now
  `flavor: latest=false` disables the implicit one and the `raw` entry is gated
  on `github.event_name == 'push' && !contains(github.ref_name, '-')`. Verified
  for three refs: `v0.4.2` → `0.4.2, 0.4, 0, latest, sha-…`; `v0.5.0-rc.1` →
  `0.5.0-rc.1, sha-…` (no `latest`); `workflow_dispatch` on `main` →
  `sha-…` only.
- **A tag whose `package.json` said something else published a mislabelled
  image.** `release.yml` has checked tag-vs-`package.json` since the
  v0.1.1/v0.1.2 drift, but the two workflows run in parallel, so a tag `v0.5.0`
  against a tree reading `0.4.2` pushed `0.5.0`, `0.5`, `0`, `latest` over the
  old code seconds before the release job failed. `docker.yml` now runs the same
  check as its first step, before anything is built. Measured: `v0.4.2` passes,
  `v0.5.0` against the current tree exits 1 with the mismatch named.
- **`release.yml` matched the CHANGELOG section with an unescaped regex.**
  `grep -qE "^## \[${TAG}\]"` treats `.` as any character, so a section headed
  `## [0X4Y2]` satisfied the check for tag `0.4.2` and the release body was
  then extracted from that section. Both the check and the extraction now match
  a literal prefix. Measured on three fixtures: the literal match passes only
  the genuine section and fails both the typo'd heading and the empty one.
- **Nothing ever executed the published image.** The runtime stage's missing
  `tsx` (#146) shipped green because building an image was treated as proof it
  worked. `docker.yml` now has a `smoke` job that pulls the pushed image back
  from GHCR and runs `dist/doctor.js` (asserting the report and exit code 1,
  and that no module is missing), `dist/main.js` (asserting it reaches config
  validation), and `/healthz` inside a running container (asserting the
  `HEALTHCHECK` port answers). It also reads `:latest` before and after the
  push and fails if a non-release build moved it.

## [0.4.2] — 2026-11-15

### Fixed

- **`npm run doctor` reported a correctly-secured Nightscout as unreachable.**
  `/api/v1/status.json` is not public on a default Nightscout —
  `AUTH_DEFAULT_ROLES=denied` makes an unauthenticated request return `401`, so
  doctor called a healthy server `✗ unreachable` and then returned early,
  skipping the API-secret check that would have proved it was fine. The
  reachability probe now sends the hashed secret, a `401`/`403` is reported as
  *reachable but unauthorised* (one root cause, one `✗`, not two), and a bare
  `401` with no secret configured still fails closed. Measured against a live
  Nightscout 15.0.9: two `✗` → two `✓`; a wrong secret still exits `1`.
- **A correct `API_SECRET` was reported as rejected.** Nightscout 15 returns a
  nested `{message:{…,message:"OK"}}` from `/api/v1/verifyauth`; the old
  `String(message)` produced `"[object Object]"`, which never contains `"OK"`.
  Both the nested and the older flat shape are now read.
- **`doctor` hardcoded the discovery pin** (`.../discover/android/3.6`) instead
  of importing `DISCOVERY_APP_VERSION`, so moving the pin changed what login
  probed and not what doctor probed (#145). It now uses `buildDiscoveryUrl()`
  and names the pin in its output.
- **Docker users had no `doctor` or `login`.** The runtime stage runs
  `npm ci --omit=dev` and those scripts invoked `tsx`, a devDependency, so both
  failed with `sh: 1: tsx: not found` (exit 127) — verified against the
  published image. Added `doctor:dist` / `login:dist` running `node dist/…`,
  which the build stage already compiles (#146).

### Changed

- `deploy/README.md` no longer claims the compose file still carries the `:ro`
  token mount (it does not), and documents that the container's `login:dist`
  has no browser — the first login stays on the host.
- `CONTRIBUTING.md` recorded the branch-protection contexts as broken; the live
  config is `ci (22)`, `ci (24)`, `cross-links`, matching the `[22, 24]` matrix.
  Rewritten to keep the drift rule rather than the stale status.
- `ROADMAP.md` v0.5.0 now marks the published image done, and records that the
  workflow landed after `v0.4.1` was tagged, so `latest` is an unversioned
  build of `main` until the next tag.
- **`CHANGELOG.md`'s compare-link block was two releases stale.** `[Unreleased]`
  still pointed at `compare/v0.3.1...HEAD`, and `[0.4.0]` / `[0.4.1]` had no
  entries at all, so every version link on the page led to the wrong diff.
  All four are now present and point at the right boundaries.

## [0.4.1] — 2026-11-14

**A patch, because v0.4.0's own headline claim was undermined one commit later.**

v0.4.0's stated purpose was that the silent failure modes were gone. Checking
the two subagent handoff reports afterwards found three integration gaps that
had landed *after* the tag — and one of them was a metric that lied in exactly
the scenario it was added to catch. Shipping a tag whose purpose is contradicted
by one commit on `main` is the release-hygiene failure this repo has already been
bitten by twice (v0.1.1, and v0.3.0 marked shipped while untagged).

### Fix — `carelink_stale` did not track the stale watchdog

The gauge was set only on the stale-**payload** branch, where CareLink serves a
payload that is itself hours old. The commoner condition — **every fetch
failing**, so no payload arrives at all — fires the STALE warning and the webhook
while the gauge still reads `0`.

A gauge reporting healthy while the watchdog is shouting is worse than no gauge,
and it is precisely the "flat green graph means nothing" failure the metric
exists to fix.

The predicate is now `decideStale()` in `src/stale-watchdog.ts`, called by
`checkStale()`. It is a separate module because `src/main.ts` is a top-level
script that starts a fetch loop on import and therefore cannot be unit-tested —
the same shape as the v0.4.0 gate defect, where the file that decides health was
the only one with no coverage.

`decideStale()` returns **`null`, never `false`**, when there has never been a
successful fetch: a null must not be read as "fine" (`/healthz` reports that case
as `degraded`), and a backwards clock step clamps to `0` rather than a negative
age that would never fire.

### Fix — the Docker compose file could never refresh a token

`deploy/nightscout-docker-compose.yml` bind-mounted `logindata.json` `:ro`.
`writeLoginDataAtomic()` writes a temp file and `rename()`s it over the
destination, and a rename onto a bind-mounted **file** is `EBUSY` regardless of
the `:ro`/`:rw` flag — measured on both, plus `EBUSY` on `unlinkSync` against the
`:ro` mount. So once the access token expired, every fetch failed with a bare
errno and the bridge never re-logged in, because the file was still sitting
there.

`deploy/README.md` was corrected in v0.4.0; the compose file it ships was not.
The mount is now commented out with the measurement attached, rather than
shipped as a line that looks harmless.

### Fix — `install.sh` contradicted itself

Its header comment said `Node.js >= 20` while the runtime check two lines below
correctly required `22.12`. The check was right; the comment was wrong, and it is
the one a re-reader sees first.

665 tests / 46 files. `npm run links:check` PASSED.

## [0.4.0] — 2026-11-14

**This release is validation-day readiness.** It is not a feature release: it is
the set of changes that make the bridge survive its first real CareLink payload,
and make every remaining wrong guess fail loudly instead of silently.

> **Nothing in this release was validated against a live CareLink account.**
> The bridge has still never talked to one. What shipped here is unit-provable
> only. The 780G is expected within the month, and after that first fetch every
> item below stops being a pull request and becomes a production incident.

The organising principle: every defect found was one of three shapes — a value
that defaulted to something plausible, a success reported without verifying the
effect, or a shape assumption that had never met the wire. 594 green tests had
proved nothing about the payload, because `src/main.ts` — the file that decides
whether a fetch succeeded — had **zero test coverage**.

### Fix — the v13 payload was rejected by the only gate that mattered

`src/main.ts` decided a fetch was valid with
`if (!data?.lastMedicalDeviceDataUpdateServerTime)`. The v13 `display/message`
route **never sends that field** — `src/transform/index.ts` said so in a comment,
and `test/ble-payload-shape.test.ts` built its v13 fixture by deleting it, so the
two halves of the bridge disagreed about the shape they handled.

Measured: the gate returned `false` for a payload that `transform()` converted
into 2 entries + 1 devicestatus + 1 treatment. On the exact device this fork's
v0.3 line targets, the bridge fetched good data, logged `Empty or invalid data
from CareLink`, incremented `failure`, uploaded nothing, and tripped the stale
watchdog. Now delegates to `isUsablePayload()` (`src/payload-shape.ts`), pinned
by `test/payload-gate.test.ts`.

### Fix — one meal became one Nightscout row per poll

`treatmentId()` hashes a marker's derived millisecond, and that millisecond
inherited whatever sub-slot residue the anchor carried.
`lastMedicalDeviceDataUpdateServerTime` is never slot-aligned (real fixtures
carry residues of 170,381 ms and 275,436 ms), so one physical meal at index 280
then 279, with 7 s of anchor jitter across two polls, hashed to two different
`_id`s:

```
poll1  carelink-marker-7890e2…  created 11:25:00.381Z
poll2  carelink-marker-5633cf…  created 11:25:02.881Z
```

Nightscout dedups treatments on `_id` alone, so each poll appended another row —
and its IOB/COB sums then counted that insulin and those carbs twice, in the app
people dose from. The anchor is now quantised to the 300 s slot in
`mapMarkers()`. `test/treatment-idempotence.test.ts` fails on the previous code.

### Fix — alarm severity now follows the vendor's own strings

The tiering was inferred from *group* membership: any non-critical vendor group
meant "delivery stopped". Measured against the vendor's own display strings, that
was wrong in both directions.

- **12 codes that are battery or notification messages fired a priority-1
  `[LastAlarm] Delivery stopped`** — `006 Pump Battery Out Limit`,
  `011`/`073 Replace Pump Battery Now`, `051 Bolus Stopped`,
  `062 New notification received from CareLink` and others. Added an `attention`
  tier: these still WARN, in the vendor's own words, without claiming basal has
  stopped.
- **`809`/`810` — "Suspend On Low. Delivery Stopped. Check BG" — were tiered
  `other`, i.e. silent by default.** They are the NGP-era suspend alarms and are
  exactly what a SmartGuard pump raises when it takes basal away.
- All 116 codes now carry the vendor's text. `ALARM_TEXT` previously disagreed
  with the vendor on every code it shipped.

Source: `https://carelink.minimed.eu/crm/ocl/15.5/i18n/ui/app/en.json` — 200,
`application/json`, 137,123 B, sha256 `a6b8180b87c022d6…`, byte-identical on
`carelink.minimed.com`, 63 `connect.ble.<code>` keys. This was **never
token-gated**; the research repo had recorded it as blocked on a clinician token
and that is now corrected there. `test/alarm-severity-vs-vendor-text.test.ts`
pins every code's text against the bundle.

Corrects a figure from the working notes: **10** codes carry the phrase "Delivery
Stopped", not 11. `024` is not one of them — it reads "Critical Pump Error. Stop
Pump Use. Use Other Treatment", which is stricter and tiers `stop_using_pump`.

### Fix — upload honesty, and a stale payload no longer counts as success

- A **200 with a non-array body reported the SENT count as stored.** Against a
  Nightscout behind a proxy/SSO answering `200 text/html` with a login page, the
  old code claimed success for a payload that was never written. It now throws.
- The POST had **no timeout** (axios defaults to none), so a stalled Nightscout
  blocked the fetch loop indefinitely. Now 30 s.
- A **stale payload was counted as a successful fetch**, which reset the very
  watchdog that exists to catch it — a pump that stopped syncing looked healthy.
  `transform()` now returns a stale verdict and the loop refuses to advance the
  success clock.
- The comment claiming the upload log reported what was *stored* was false:
  Nightscout's response is the request echoed back (`treatments.js:163` returns
  `objOrArray`; `devicestatus.js:159,170` returns `statuses` including copies it
  did not insert), so that branch is unreachable. Corrected rather than left as a
  comfortable lie in a medical-data path.

### Fix — glucose readings that were silently dropped or mis-ordered

- **`kind` was a guess.** `sgv.kind !== 'SG'` dropped the reading, but `kind` has
  never been observed on `display/message`. Measured: no `kind` → 0 entries;
  `kind: "sg"` → 0 entries. A total, silent glucose outage from a field-name
  assumption. Absence is now accepted; only a *known* non-SG token (`CAL`,
  `BG`, …) is rejected.
- **SGV order was never normalised.** On a descending payload the trend was
  attached to the *oldest* reading, and `.slice(-limit)` kept the oldest `limit`
  readings and discarded the newest. Measured with limit 2: kept `[100, 90]`,
  dropped `200`. Now sorted ascending, with the trend gate moved onto the newest
  *slot* so a trailing `sg: 0` sentinel still suppresses it.

### Fix — the Nightscout fields consumers actually read

- **Loop was discarding every treatment this bridge uploaded.** LoopKit's
  `NightscoutTreatment.init?` is failable and requires `entry["timestamp"]`,
  which Nightscout never synthesises. The bridge emitted `created_at` only, so
  every meal, bolus and carb correction returned nil — a Loop user saw a CGM with
  no insulin history. AAPS masked it by falling back
  `date ?: mills ?: timestamp ?: created_at`.
- **Loop also discarded every `BG Check`** — `BGCheckNightscoutTreatment` requires
  `units`, now emitted as `mg/dL`.
- **`pump.status.suspended` is now published** — the ONE suspend field Nightscout
  renders. `pump.js` `updateStatus()` reads it as a **boolean** and, with
  `prefs.warnOnSuspend` on, raises a real Nightscout WARNING ("Pump Suspended").
  The bridge previously wrote only `autoMode.suspendFired`, which returns zero
  hits anywhere in that repo. Set from `medicalDeviceSuspended === true` or
  `suspendFired === true`; absent otherwise, never asserted as "Normal".
- **devicestatus now carries a deterministic 24-hex `_id`**, so re-sends dedupe.
  Without one Nightscout ran `insertMany` on every POST, and the recency filter is
  in-memory, so every restart re-inserted too — ~288 docs/day of growth.

### Added — observability that can actually go red

`/healthz` returned `200 {"status":"ok"}` unconditionally: circuit open,
never-succeeded, twelve hours stale — all "ok". The Docker `HEALTHCHECK` and any
uptime monitor could detect a dead *process* but never a bridge that had silently
stopped receiving data. It now returns 503 for anything but healthy:

```
healthy         HTTP 200  status=ok        staleFor=null
stale 40min     HTTP 503  status=stale     staleFor=2400
circuit open    HTTP 503  status=degraded  staleFor=null
never succeeded HTTP 503  status=degraded  staleFor=null
```

A separate `liveness` field keeps "container up, data dead" distinguishable from
"container down". New metrics, all with closed label sets: `carelink_data_age_seconds`
(age of the newest READING, not of the fetch — a successful fetch of an hour-old
payload looked identical to a fresh one in every other counter),
`carelink_upload_failures_total{endpoint,reason}` where `discarded` is its own
reason for the 200-that-stored-nothing case, and the `carelink_stale` gauge.
`incTokenRefresh` had **zero call sites** in `src/` while being documented in
USER-GUIDE.md and rendered in the exposition — a panel that could never move. Now
wired, and verified moving.

### Changed — the Node contract

`engines.node` was `>=20.0.0`. `puppeteer-core@25` is a **runtime** dependency
(imported eagerly by `src/login.ts`, which `src/main.ts` imports) and requires
Node ≥ 22.12, so advertising Node 20 was a false claim: it produced `EBADENGINE`
warnings on every CI run and hard-fails under `--engine-strict`. Node 20 also went
EOL 2026-04-30. Floor is now `>=22.12.0`, matrix `[22, 24]`, and
`deploy/install.sh` compares major *and* minor (a major-only check accepted
22.0–22.11, which the dependency also refuses).

ADR 0007 claimed Node 20 "cannot run the suite". It can — CI ran 594 passing
tests on 20.20.2 on every push. Amended with the correction stated and the
original text kept.

### Changed — release plumbing

- **A tag push ran no workflow at all.** `ci.yml` triggers on branches only, so
  tagging was the one moment nothing was checked — the release object was a
  hand-typed string on a commit nothing re-verified. New
  `.github/workflows/release.yml` asserts: tag is semver, `package.json` **and**
  `package-lock.json` agree with it, the commit is an ancestor of `main`, a
  non-trivial CHANGELOG section exists, then typecheck/test/build, then
  `gh release create --notes-file`.
- `"private": true` — the name `carelink-bridge` is unclaimed on npm, and
  `npm pack` shipped 113 files with **zero from `dist/`** while `main` pointed
  at `dist/index.js`.
- CI: `permissions: contents: read`, a concurrency group (v0.3.1's branch ran a
  full duplicate matrix three times in twelve minutes), timeouts, `npm run build`
  (the artefact operators actually run was never built in CI), and a
  package.json-vs-lockfile version assert — the one release step `npm ci` cannot
  catch.

### Fixed — documentation that would strand the reader

- **`docs/validation-day-instinct.md` was inoperative as written.** Its whole
  procedure depends on three log lines that are all verbose-only, gated by
  `CARELINK_QUIET`, which defaults to `true` — and the document never mentioned
  it. A reader following it exactly saw an empty journal. Also had two undefined
  shell variables (`$NS`, `$HASHED`) in its final `curl`.
- `USER-GUIDE` recommended `apt install nodejs`, which ships Node 18 on every
  Debian/Ubuntu/Pi OS stable and is now refused by the installer; and recommended
  nvm, which cannot work against a unit hardcoding `ExecStart=/usr/bin/node`
  (fails `203/EXEC` with nothing naming the cause). `.env` now explicitly
  `chmod 600`.
- `deploy/README` said to run `npm run login` from `deploy/`, where there is no
  `package.json`. It also advertised `npm run doctor` as a deploy gate, but a
  missing `logindata.json` exits **0**.
- Both `.env` templates were missing keys the other had.
  `CARELINK_ASSUME_TIMEZONE` is the one that bites: absent it, an unzoned
  reading is parsed as UTC and a UK user in BST gets every value shifted an hour,
  with a warning that is invisible at default verbosity.
- ROADMAP had no `v0.3.1` row and still claimed `package.json` read `0.3.0` —
  the same drift the 0.3.1 doc sweep was meant to kill.

657 tests / 45 files. `npm run links:check` PASSED.

## [0.3.1] — 2026-11-12

### Fix

**`docs/validation-day-instinct.md` told readers to publish their pump serial
number.** The guide described the device-identity log line as *"redacted"* and
then instructed *"Copy it verbatim into the issue."* It is not redacted:
`DEVICE_IDENTITY_KEYS` in `src/carelink/client.ts` includes
`deviceSerialNumber`, and the snapshot prints raw values. Anyone following that
page during validation day would have pasted a persistent hardware identifier
into a public GitHub issue.

The page now states plainly that the line is NOT redacted, names the key to
remove, and the source comment no longer justifies the behaviour with *"a device
family name is not a secret"* — true of the family names, false of the serial in
the same array. The code change is comment-only; no behaviour changed.

This is a **patch release rather than an edit to v0.3.0** on purpose: the
defective instruction is inside the v0.3.0 tag, and moving a published tag would
rewrite what an existing release points at. The correction ships forward.

### Everything else in this release is documentation

Sixteen prose files were audited against the running code and corrected. Notable
among them: every "what it uploads" description that predated treatments and
auto-mode; `npm run doctor`'s output symbols and closing line; two error messages
that were never emitted; "both version numbers should be 20 or higher" (only
Node's is — npm is 11.x on Node 24); the access-token lifetime, which is
refreshed inline rather than ~30 days in the background; `BLE_API_VERSIONS`
listed as `[13, 11, 6, 5]` when it is `[13, 12, 11, 6]`; SECURITY.md's "no
inbound network listeners", false since the loopback metrics server landed; the
module map, which omitted six modules; the test table, which omitted 17 of 40
files; and ROADMAP's v0.2.0 row, which credited that tag with work that landed
five days after it.

One correction went the other way. A draft audit claimed the write path's
symlink protection was unimplemented. It is implemented — `fs.renameSync` replaces
the directory entry rather than following the link, verified by replicating the
syscall sequence against a symlinked file. ADR 0003 now explains the mechanism
accurately instead of saying the write "refuses", which it does not: it silently
replaces, and an operator who symlinked the file into a backup directory should
know that.

594 tests / 40 files. `drift:check` 85 passed, 0 failed.

## [0.3.0] — 2026-11-12

**This release is the one that carries the pump data.** Before it, the bridge
reached Nightscout as a CGM with no insulin history: `markers[]` — every meal,
bolus and fingerstick — was parsed and thrown away. It also pulled the
observability and reliability work that had merged but was never tagged
(v0.3.0/v0.4.0 in `ROADMAP.md`), which is why this release closes both.

Headline changes:

- **Pump events become Nightscout treatments** — `markers[]` → `Meal Bolus`,
  `Correction Bolus`, `Carb Correction` and `BG Check`, with a deterministic
  `_id` so CareLink's rolling re-send updates rather than duplicates (#123).
- **SmartGuard auto-mode becomes devicestatus** — `therapyAlgorithmState` →
  `pump.autoMode` with `shieldState`, `plgmState` and `suspendFired` (#123).
- **Alarm tiering corrected against the vendor's own table** — the model had
  been built from a third-party dictionary and left **53 of the vendor's 73
  codes** logging at INFO instead of raising the WARN (#128).
- **Circuit breaker, persistent state, structured logs, `/healthz` + `/metrics`**
  — merged earlier, released here.

594 tests across 40 files. `npm run drift:check` green: 85 vendor assertions, 0
failed. The entries below carry the full detail.

### Publish pump events as Nightscout treatments, and SmartGuard auto-mode as devicestatus (#123)

Before this change the bridge posted two Nightscout documents per fetch —
`entries` and `devicestatus` — and silently discarded `markers[]`, which is where
CareLink puts every meal, bolus and fingerstick. A working pump therefore reached
Nightscout as a CGM with no insulin history. The research repo calls this the
single largest "available but unused" gap, and `ROADMAP.md` had it deferred
until "a real pump arrives".

**That blocker was wrong.** Both this and `therapyAlgorithmState` were recovered
from the vendor's own client parser, which is a published description of the
response the app receives — two unauthenticated `GET`s of a JS bundle, not a
pump. The reason four months of searching found nothing is structural: the
pump-data parser lives **entirely in one lazy chunk**, and **21 of 24** pump-data
tokens are zero in the hash-pinned eager bundle the repo had been reading
(`carelink-api-research` area DP).

Added:

- `src/transform/treatments.ts` — `markers[]` → Nightscout treatments.
  - A `MEAL` and its `INSULIN` at the same `index` become **one `Meal Bolus`**
    carrying both carbs and insulin; an unpaired `INSULIN` is a
    `Correction Bolus`; a meal with no bolus is a `Carb Correction`.
  - `BG_READING` / `BG` / `CALIBRATION` become `BG Check` with
    `glucoseType: 'Finger'`.
  - Marker times are derived as `anchor − (287 − index) × 300_000 ms`. **A
    marker array with no usable anchor is refused, not dated** — emitting
    `Date.now()` there would stamp every historic meal with the fetch time,
    which is the same defect this bridge already carries a correction for on
    the CGM path.
  - `_id` is a deterministic hash of `(time, eventType, carbs, insulin)`, so
    CareLink's rolling 24 h re-send **updates** rather than appending a
    duplicate meal every poll.
  - `AUTO_BASAL_DELIVERY` and `AUTO_MODE_STATUS` are **counted and logged, not
    mapped**: the vendor's own client never handles them either, so inventing a
    treatment shape would be fabrication.
- `therapyAlgorithmState` → `devicestatus.pump.autoMode`, carrying
  `shieldState`, `plgmState` and a derived `suspendFired` boolean.
  `plgmLgsState` is the Low-Glucose-Suspend state — `SUSPEND_FIRED_PLGM` /
  `SUSPEND_FIRED_LGS` mean the pump has stopped delivering. Values pass through
  verbatim because the vocabularies were recovered from the parser, never from a
  captured payload, so an unrecorded value is possible and is data rather than
  corruption.

**The alarm safety contract is unchanged and still enforced.** Several NGP codes
mean *"Critical Pump Error. Stop using pump"*; those must never be auto-published
as treatments. The guard in `test/last-alarm.test.ts` was written as a blanket ban
on the string `treatments` in `src/`, which was correct while nothing posted
there. It is now **scoped to what it protects**: a reviewed list of files that may
mention treatments, plus assertions that none of them carries an alarm into one
and that the mapper is blind to alarm fields. Plant-tested — adding an alarm read
to the mapper fails the suite.

### Correct the device-family matcher against Medtronic's published vocabulary (#95)

Medtronic publishes the complete device-family vocabulary, unauthenticated, at
`GET /patient/v2/configuration/public` — the same host the bridge already talks
to. #93 added the six Minimed Flex *model* prefixes and, alongside them, guessed
the family token as a `FLEX` substring match.

The published document settles it: `personal.device.family.to.model.mapping`
lists sixteen families, and `system.settings.transfer.feature.config.device.mapping`
independently maps `"CC880"` to the display name `"MiniMed™ Flex"`. So **CC880 is
the Flex family**, and the six models #93 added do appear under it.

- `isBleDevice()` now matches the exact published token `CC880`, so a
  **family-only** payload — the hard case, since `monitor/data` returns
  `deviceFamily` while `medicalDeviceFamily` is undefined on the patient path —
  is detected without relying on `deviceModel` being present. Before this, a
  `CC880` payload returned false and reproduced #91's silent zero-data fetch.
- The `FLEX` substring match is **kept**, as a fallback for the display-name
  spelling the vendor also publishes (`"Minimed™ Flex"`), on the same reasoning
  that `SIMPLERA_SYSTEM` may arrive as `"Simplera™ system"`. Audited against all
  sixteen published families: none contains `FLEX`, so no real device is
  misrouted today. Detection of `CC880` never depended on it — that token has
  no `FLEX` in it. The residual looseness (a substring match also accepts
  nonsense like `REFLEX`) is documented rather than eliminated, and is not
  pinned as a contract, so a later contributor can tighten the matcher.
- **New test pins the whole published vocabulary** — all sixteen families, each
  with its expected verdict and a stated reason. `CC840`, `EAGLE`, `GST`, `NMX7`,
  `NMX8`, `GM` and `INSTINCT` are deliberately left unmatched: nothing confirms
  they are BLE-paired, and routing a non-BLE device down the BLE endpoint is its
  own silent failure. The table exists so that a family Medtronic adds later is a
  decision someone makes, rather than a gap that surfaces weeks later as "the
  bridge uploaded nothing".

Caveat, unchanged: this is Medtronic's published *configuration*, not an
observation of a `monitor/data` response. It establishes the vocabulary, not
which field carries it or in what casing. #81 stays open until a token confirms.

### Minimed Flex detection (#91)

- The Flex (MMT-8062/8063/8082/8083/8084/8085, "Minimed Flex") is now
  BLE-detected by model prefix and by the `FLEX` family token. Reported
  live upstream (domien-f/carelink-bridge#3): silent zero-data fetch after
  a 780G-to-Flex upgrade, the exact failure mode of undetected BLE. Both
  spellings are INFERRED from Medtronic's portal bundle, unverified on
  the wire.
- The `FLEX` match is deliberately a substring test, unlike the `BLE`
  token (prefix-only, since `BLE` is a substring of ordinary words).
  Audited: `FLEX` is not a substring of any other known family value.
  The reasoning is recorded next to the code so a future reviewer does
  not "fix" it back.
### Test-infra and logger/config safety (#87, #88, #89, #90)

- [#87] — CI now typechecks `test/` too, via `tsconfig.test.json`. Previously
  neither `npx tsc --noEmit` nor CI could see a type error in any test file —
  which is how a TS2322 in a test went unnoticed. The override has to restate
  both `include` and `exclude`, because the base config excludes `test/`, and
  it sets `rootDir: "."` because the base sets `rootDir: "src"`. Verified by
  injecting a type error into a test file and watching CI's new step fail.
  Clean today, so this only stops the next one.
- [#88] — `logger.ts` redaction widened to `authorization` / `bearer` /
  `api-key` / `credentials` / `passwd` / `cookie` spellings and made recursive:
  sensitive keys are redacted at any nesting depth, through objects and arrays.
  Cycles terminate (`[CIRCULAR]`); a *shared* reference is rendered once per
  occurrence, because only the current ancestor path is tracked — not every
  object seen. Non-plain values (`Date`, `Error`, `Buffer`) pass through
  untouched rather than being flattened to `{}`. Plus the module's first direct
  test coverage: every sensitive spelling, nested redaction, shared-reference
  and array-of-array shape, cycle survival, 2000-deep nesting, benign fields
  untouched, both formats, gating, and the JSON record shape. The walk reads own
  enumerable keys with no prototype check, so class instances and cross-realm
  objects are redacted too, and it neutralises the ways a value can smuggle
  itself past the walk:
  - functions are dropped, and an **inherited** `toJSON` is replaced — the
    `#private`-field class whose `toJSON` returns its secret has no own keys,
    so `JSON.stringify` would otherwise invoke it after redaction;
  - a throwing getter or `ownKeys` trap — including a `toJSON` getter — yields
    `[UNREADABLE]` instead of
    propagating out of `warn()`, which matters because `warn()` is called from
    error handlers;
  - nesting past 100 levels yields `[MAX_DEPTH]` rather than a `RangeError`;
  - a typed array is handed to `JSON.stringify` intact, but a NON-index own
    key attached to one is redacted like any other field — a bare `Uint8Array`
    has no `toJSON`, so JSON.stringify would otherwise emit it verbatim;
  - a payload `JSON.stringify` rejects (BigInt) degrades to
    `log_stringify_error` **while keeping `ts`/`level`/`msg`** — a bare error
    flag with no level and no message is untriageable, which is the one moment
    the log matters;
  - `Buffer`/typed arrays pass to `JSON.stringify` intact instead of collapsing
    to `{"0":117,...}`.

  Key-NAME matching remains best-effort, and the legacy `log()` helper takes
  positional arguments rather than a fields object so it does not redact at
  all — both now stated in USER-GUIDE rather than implied away.
- **Docs corrected rather than left absolute**: the "secrets are never emitted"
  line in USER-GUIDE, "no PII" in the ARCHITECTURE module map, and the
  `npx tsc --noEmit` verification step in both ARCHITECTURE and CONTRIBUTING
  (now `npm run typecheck`, which is what CI runs) all overstated what the code
  does. `.env.example` documents the `CARELINK_QUIET` coercion too.
- [#89] — first direct coverage for `src/config.ts`: required-var errors,
  safety-relevant defaults, `LOG_FORMAT` fallback, and the `CUSTOMCONNSTR_`
  fallback. The `CARELINK_QUIET` truthiness table is pinned as current
  behaviour, and the guide row now says plainly what that behaviour is: only
  the literal `false` turns verbose logging on, so `0`/`no`/`yes` mean quiet
  and an empty value counts as unset.
- [#90] — documented that verbose mode logs the full upload payload: the
  `CARELINK_QUIET` settings row and the `LOG_FORMAT` row now say so, and
  `src/nightscout/upload.ts` carries the warning. Deliberate debug facility,
  silent by default — documented, not removed.


### Payload-schema typings (#82, #83, #85)

Three fields the `RecentData` payload carries, taken from the reference
client's model classes (**INFERRED** from third-party source — unverified
on the wire):

- [#82] — `pumpBatteryLevelPercent`: the transform now prefers it over
  `medicalDeviceBatteryLevelPercent`, falling back only when it is 0 or
  absent (mirroring the reference client's `getDeviceBatteryLevel()`).
  Previously a device reporting only the new field surfaced 0% battery.
  Older devices sending only the medical-device field are unchanged.
  Both values are also passed through on the `connect` mirror.
- [#83] — `reservoirLevelPercent`: typed on `CareLinkData`. The Nightscout
  `pump.reservoir` output deliberately keeps using the units fields
  (`reservoirRemainingUnits ?? reservoirAmount`), because the percent is
  quantised, the units are rounded, and downstream looping clients read
  the units value. Removed from the ROADMAP's pump-gated deferred list:
  the blocker was a missing type, not a missing pump.
- [#85] — `sensorState` and `relativeOffset` typed per-reading on
  `CareLinkSG`. Typing only: the transform does not consume them yet, and
  SGV timestamp semantics are unchanged. `relativeOffset` is recorded as
  the natural input for the whole-hour pump-offset rounding — that
  investigation is a separate change, not this one.

### 2026-10-08/09 research pass (previous entry, retained)

A research pass into CareLink's live API surface, followed by the fixes
it produced. The branch is one squashed commit carrying both the code and
the documentation changes, so this entry covers both.

The underlying evidence for this pass — and every claim in it — is filed in
the sister research repo,
**[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research)**
([start with the map](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/00-summary-the-map.md),
dated findings in
[`findings-log/`](https://github.com/NovaLux12/carelink-api-research/tree/main/findings-log)).
That repo is re-verified continuously, so a drift found after this entry
should be reported there, not here.

Every CareLink fact below was verified live on 2026-10-08 unless it is
labelled **INFERRED** (from a third-party client or Medtronic's own
published assets) or **UNVERIFIED** (needs a real CareLink credential).
For orientation, the code changes this pass produced, one line each:

- [#73] — case-insensitive, normalised BLE family matching that also
  reads `deviceModel` / `sensorModel`, with the portal's model table
  documented as an offline fallback.
- [#74] — dual data-host fallback for the legacy `connect/data`
  endpoint: configured host first, sibling second, the first 200 with a
  non-empty body wins, and the configured host's error is re-thrown when
  every candidate fails.
- [#75] — the discovery pin guard now gates on the cumulus track rather
  than on the mere presence of the `Auth0SSOConfiguration` key, and fails
  closed when `baseUrlCumulus` is absent.
- [#77] — the `certificates[]` change tripwire plus the header
  documentation. Recording and asserting the live `x-cum-signature` value
  is **deliberately deferred** — see
  [ADR 0002](./docs/adr/0002-discovery-app-version-pin.md).

Behaviour changes in this pass, stated plainly (both are intended and
tested — "nothing changes" holds only for configurations that return
data, which are byte-identical):

- **CP entries without `baseUrlCumulus` now fail closed at discovery.**
  `selectAuth0ConfigUrl()` throws `NoAuth0SSOConfigurationError` instead
  of resolving the URL when the entry carries no (or a non-string)
  `baseUrlCumulus`. No live probed document does this — the field is
  present on every document probed (android/1.0 … 10.0, both hosts,
  VERIFIED live 2026-10-09) — so this changes nothing that returns data
  today, and turns a future shape change into a named error instead of a
  silent resolve. ([#75])
- **A configuration that returns an empty body now spends one extra
  request on the sibling host.** A configuration that returns data is
  unchanged (exactly one request, sibling untouched); when the
  configured host answers `200 + {}` — exactly what
  `msgType=last24hours` returns for a pump with no data in 24h — the
  legacy branch now tries the sibling host before answering. ([#74])

What follows is what the probe established and where it is now written
down.

The CareLink facts below come from a read-only, unauthenticated, low-rate
probe (~500 requests, no credentials, nothing written to Medtronic) — the
2026-10-08 sweep, which is what "verified live" refers to. "401 / 403"
means *the path exists*; that is all a token-less probe can establish.
A few statements rest instead on Medtronic's public portal bundle, on a
third-party client, or on the 2026-10-09 re-probe, and those are labelled
**INFERRED** / **UNVERIFIED** or re-dated where they appear.

### Changed

- **Discovery version matrix corrected** — the matrix in
  `src/discovery.ts` and
  [ADR 0002](./docs/adr/0002-discovery-app-version-pin.md) was a partial
  subset recorded 2026-07-19. The live matrix is **23 cells, all HTTP
  200**, and the enumeration is **open-ended** (`android/10.0` still
  returns 200), so the table is a snapshot rather than a bounded set.
  `android/3.5` now returns
  `UseSSOConfiguration=Auth0SSOConfiguration` but sits on cumulus
  **v11** — a near miss, not a fallback. `android/3.1` is cumulus
  **v6**, a track nobody had recorded. `android/3.9` and `3.10` are new
  cells. **3.6 / 3.7 / 3.8 remain the only cells that are Auth0 *and*
  cumulus v13**, so the `android/3.6` pin is unchanged and still
  correct. ([#78])

- **The discovery URL documented as two orthogonal axes** —
  `/connect/carepartner/{basePath}/discover/android/{version}` varies on
  the base path (which **tenant**) and the app version (which
  **cumulus**) independently. `v11` is not "an older API": it serves the
  **trials** tenant, with all three regions (US, EU, CLINICAL) pointing
  at `*-trials` hosts and `baseUrlCumulus` at `…trials…/v13` for every
  region. `v13` is the patient API; `v12` is 401 and `v14`–`v20` are 403.
  The eu/com split in `buildDiscoveryUrl()` is recorded as
  **effectively cosmetic**, because `clcloud.minimed.eu`, `.com` *and*
  `clcloud-trials.minimed.com` return a byte-identical document (same
  sha256, differing only in the `x-cum-signature` header) that carries
  all three regions — `login.ts` picks one by `region`. ([#78])

- **ADR 0002's "What reverses it" rewritten, and the guard it asked for
  now exists** — a guard that checks only the presence of the
  `Auth0SSOConfiguration` key is a **silent pass**: the selector exists
  on `android/3.5`, which is a v11 cell and therefore unusable, so
  bumping the pin onto it produced a healthy-looking login and a nameless
  failure at the data call ([#75]). Any guard, comment, or test that
  protects the pin must also check the **cumulus track** —
  `baseUrlCumulus` **ending in** `/connect/carepartner/v13`; a substring
  check on `/v13` would admit `.../v131` — not merely the presence of the
  config key.
  `selectAuth0ConfigUrl()` in `src/login-errors.ts` now asserts the v13
  track and fails closed when `baseUrlCumulus` is absent. ([#78], [#75])

- **Live CareLink API surface documented** in
  [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#live-carelink-api-surface)
  — host families (which are the patient API, which are not), the
  metadata-vs-data host split, and the three live namespaces.
  `carelink.*` serves the `/patient/*` metadata; `clcloud.*` serves the
  `/connect/carepartner/*` data and answers 403 for most `/patient/*`
  paths; `commoncore.medtronic.{eu,com}` is the **reports** API on
  **`medtronic.eu`, not `minimed.eu`** — which is why sweeps limited to
  `*.minimed.*` never found it. `carelinkhp.minimed.eu` is an Angular
  SPA, not an API; `commoncore.minimed.*` is a *different* host and
  currently 502. ([#78])

- **Region naming documented as three-way** — the discovery `CP[]`
  entries say `EU`, country-settings says `OUS`, and the SSO
  `client.audience` says `carepartner.patient.ous`. Three names, one
  tenant. `MMCONNECT_SERVER=EU` and `resolveServerName()` match the
  discovery naming, which is consistent but easy to miss. ([#78])

- **README disclaimer tightened** — the intro no longer claims the bridge
  logs in "the same way the official CareLink app does". That holds for
  the **data** leg only: the official app's identity leg is
  `/api/carepartner/v2/*` (the `baseUrlCareLink` its own discovery
  document declares), while this bridge calls bare `/patient/*`. Both
  answer 401 unauthenticated, so which one returns data with a valid
  token is **unverified**. ([#78])

- **Unauthenticated `/patient/*` endpoints documented** —
  `/patient/configuration/system/personal.cp.m2m.enabled` answers 200
  with no credentials and no headers, on `carelink.*` only (`clcloud.*`
  403s the same path). Nearby siblings
  (`…mobileEnabled`, `…device.ble.enabled`, `…uploaderAllowed`,
  `…cgm.ioxEnabled`) all 404, so it is one exposed key, not a wildcard.
  The bridge does not call it, and a 401 on it must not be treated as
  fatal. `/patient/countries/settings` is also public and is already
  relied on for `blePereodicDataEndpoint`. ([#79])

- **Device identification documented** — the API returns `deviceModel`
  and `sensorModel` (sentinel `"NO_SENSOR"`) alongside the
  `deviceFamily` / `medicalDeviceFamily` strings. Only the `*Family`
  strings reach the Nightscout payload (`src/transform/index.ts`); the
  model fields are consumed for BLE endpoint selection only.
  Model-code tables from Medtronic's own portal bundle are recorded as a
  **fallback** only, because the live `deviceModelMapping` /
  `deviceToFamilyMapping` is server-driven and must not be hardcoded.
  **Unverified (vendor bundle, not a wire observation):** the bundle
  defines `SIMPLERA_SYSTEM = "Simplera™ system"`, a mixed-case display
  string, so family matching normalises both sides instead of doing a raw
  `includes()`. ([#78])

- **`/connect/pde/v3/*` is 403, not 401 — a correction of a correction** —
  the original 2026-10-08 probe returned **403**
  `{"message":"Missing Authentication Token"}`; the research note then
  recorded it as 401; and a later review round "corrected"
  [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) from 403 (right) to
  401 (wrong) by trusting the note rather than re-probing. **Re-probed
  twice on 2026-10-09: 403, identical both times.** The distinction is
  load-bearing for this doc: on `clcloud.*` a 403 with that body is a
  **gateway-level rejection** (the host does not route the path to a
  CareLink-app auth check at all), which is a different thing from the
  app-level **401 `{"error":{"type":"InvalidToken","group":"AUTH"}}`**
  the bridge's own endpoints return. `/patient/users/me` on `clcloud.*`
  behaves identically to `pde/v3`. ([#78])

- **Pre-pump watch recorded as unchanged** — all 109 country-settings
  entries swept: `defaultDevice` is still `GM` in all 108 real
  countries, `uploaderAllowed` is still true everywhere,
  `cpMobileAppAvailable` is present in 72/109 with **only AU `true`**,
  and 37 entries (GB, IE, NZ, SA, KR and others) do not carry the key at
  all — *unconfigured*, not "not yet available". One of the 109
  "countries" is `CLINICAL`, a pseudo-region. ([#78])

### Added

- **Reports-API lead for the deferred fixtures** —
  **NOT YET ACHIEVED. NOT INTEGRATED. Token-gated.**
  `commoncore.medtronic.{eu,com}` serves CSV + PDF reports over the same
  account; country-settings advertises 11 `supportedReports` and
  Medtronic's portal bundle enumerates 14 — the same 11 plus three
  portal-only types, `PATIENT_DASHBOARD`, `DATA_TABLE` and
  `SETTINGS_HISTORY` (sources Pump / Sensor /
  Meter; periods 0/14/30 days and 2–12 months). Recorded as a candidate
  source for the v0.2.0 deferred 780G fixtures, and if it is ever wired
  in it must stay **opt-in and off by default**. ([#76])
- **"Pre-pump authenticated checks" section in [ROADMAP.md](./ROADMAP.md)** —
  the two cheapest token-bearing checks are `npm run login` end-to-end,
  then `GET /api/carepartner/v2/users/me` against
  `GET /patient/users/me` on the same account and token.

### Notes

- **Verified vs inferred, explicitly.** Status codes, the 23-cell
  matrix, the two-axis base-path behaviour, the byte-identical
  discovery document, and the country-settings sweep are all
  **live-verified** 2026-10-08. The device tables, report catalogue and
  `hcp/*` map come from **Medtronic's own public portal bundle** — a
  public asset fetched without auth, but not a wire observation. The
  claim that `clcloud.*/patient/connect/data` is *needed* for EU
  accounts comes from a **third-party client** (xDrip+ PR #3859) and is
  labelled **inferred / unverified** everywhere it is used; it is why
  the sibling host is tried as a *fallback* (configured host first) and
  not as a switch.
- A hardcoded key present in the vendor's public bundle is
  **not reproduced in this repository**; it is tracked privately with
  the probe notes.
- Internal-only hostnames found during passive certificate-transparency
  enumeration are deliberately **not** recorded in this repo — they
  carry no operational value for this bridge and are reconnaissance
  data.
- Two probes, one disagreement, **settled on 2026-10-09**: the
  2026-10-08 pass recorded the `Auth0SSOConfiguration` key present on
  every version probed, which was a probe artifact (a `//` fallback
  returning the truthy string `"-"`). The 2026-10-09 re-probe found the
  key **absent** on the v2/v11 cells, which carry the legacy
  `SSOConfiguration` key instead. It does not change the design —
  `android/3.5` resolves an Auth0 URL on a v11 entry under either
  reading, so a resolved URL proves nothing about the data-plane track.
  [ADR 0002](./docs/adr/0002-discovery-app-version-pin.md) carries the
  settled record; the header comment in `src/discovery.ts` states the same
  position.

## [0.2.0] — 2026-07-22

### Added

- **Atomic 0600 `logindata.json` write** — `writeLoginDataAtomic` in
  `src/carelink/token.ts` opens the temp file with `O_CREAT|O_EXCL|O_WRONLY`
  and `mode(0o600)`, fsyncs, then renames atomically. Closes the
  world-readable window between temp create and chmod that umask-022
  boxes had. `tightenLoginDataIfLoose` runs on the `loadLoginData` read
  path so an older bridge with a pre-existing 0644 file is closed
  without a one-shot migration step.

- **P0.1 mmol/L safety** — `src/transform/index.ts` detects
  `bgunits`/`bgUnits` of `MMOL_L` (with casing fallbacks) and converts
  `sg` to mg/dL at the SGV assignment site via
  `Math.round(sg * 18.0182)`. Without this, a mmol/L CareLink
  account flowing into Nightscout is interpreted as mg/dL by
  downstream looping clients (Loop, xDrip, AAPS) and over-delivers
  insulin. Asserted numerically: `5.5 mmol/L → 99 mg/dL`,
  `2.0 → 36`, `22.2 → 400`.

- **P0.2 lastAlarm policy** — `src/last-alarm.ts` plus
  `NightscoutLastAlarmAnnotation` in `src/types/nightscout.ts`. CareLink
  alarms surface as `devicestatus.last_alarm` with
  code/datetime/text/severity. Priority-1 codes (paradigm
  delivery-stopped 4/5/6/16/43/61) hit `console.warn` always-on,
  irrespective of verbose mode. **No alarm relay to Nightscout
  `/api/v1/treatments.json`** — verified by an absence-grep test over
  `src/`. NGP-tier codes are intentionally empty pending a
  sanitised 780G fixture.

- **forceRefresh successive-401 regression fix** — `authenticate()`
  now returns `Promise<boolean>` (true iff `refreshToken` actually
  ran). `fetch()` only clears `forceRefresh` when authenticate did NOT
  refresh. The pre-fix code re-sent a dead token across consecutive
  401s because the flag was unconditionally reset every iteration.
  The successive-401 test pins the fix: a 401 immediately after a
  successful refresh+401 still triggers a second `refreshToken`
  call.

- **P3 trend `NONE` → `{trend: 4, direction: 'Flat'}`** — matches
  Nightscout convention and every other CGM source's flat (xDrip,
  nightscout-connect). Tested against the real `missingLastSgv`
  fixture in `test/samples.ts` (with the trailing sg=0 entry
  dropped at the test site so the production guard for "trend
  attaches only when the most recent SG is real" is honoured).

- **`NoAuth0SSOConfigurationError` named class +
  `selectAuth0ConfigUrl` helper** — the named error is
  grep-distinguishable in journald. The helper throws it on missing
  `Auth0SSOConfiguration` in the discovery entry, carrying the
  diagnostic context (region, appVersion) for operators. The
  helper's behaviour is tested directly against a synthetic
  `DiscoveryCpEntry` shaped like the v3.4 / v4.0 no-Auth0 tracks.

- **Discovery pinning** — `DISCOVERY_APP_VERSION` and
  `buildDiscoveryUrl(isUS)` extracted into `src/discovery.ts`. The
  version string and the URL template
  (`/connect/carepartner/v13/discover/...`) are testable
  constants; a future contributor who edits either cannot
  silently regress the bridge to a no-Auth0 track (3.4 / 4.0).

- **Refresh-failure classification** — `isPermanentRefreshFailure`
  predicate in `src/refresh-failure.ts` distinguishes permanent
  (HTTP 400 + `invalid_grant` / `invalid_client`) from recoverable
  (5xx, 429, transport, anything not matching the OAuth contract).
  The catch in `authenticate()` is split: one try for
  `refreshToken` (classified), one for `writeLoginDataAtomic`
  (always retain + rethrow so a local disk failure doesn't nuke
  the token). 18-test suite covers the three behaviours plus
  defensive defaults (null, undefined, plain Error, etc.).

- **Status-aware capped exponential backoff with jitter, honour
  `Retry-After`** — `decideRetry` in `src/retry-policy.ts`
  classifies each failed attempt: permanent 4xx fail fast, 429
  honours `Retry-After` (numeric or HTTP-date) up to a cap, 5xx
  and transport errors retry with full-jitter exponential backoff
  (capped). The pre-fix fixed 2s/4s/8s path is replaced. The
  401/403 path is short-circuited before `decideRetry` so the
  existing force-refresh cycle still runs. Two integration
  tests pin the wiring: 429 + `Retry-After: 25` — advance 10s,
  assert no retry (the fixed 2s/4s/8s path would have retried
  here); advance 20s more, assert the retry fired. 404 — one
  call, not three.

### Changed

- The systemd unit now uses systemd's `%h` specifier instead of a hardcoded
  home-directory path, so it is portable across machines and accounts with no
  editing — install into `~/carelink-bridge` and it resolves to the running
  user's home. (This also removes the maintainer's own paths from the shipped
  artifacts.)

### Removed

- **`CARELINK_MAX_RETRY_DURATION` env, the `Config.maxRetryDuration`
  field, the `CareLinkClientOptions.maxRetryDuration` field, and
  the `DEFAULT_MAX_RETRY_DURATION` constant** — the option had no
  defined unit, the fetch loop never honoured it, and the fix-path
  is the status-aware policy in `src/retry-policy.ts`.

### Notes

- This is expected to be the last contribution in the current
  maintenance window. The 780G-payload-fixture items
  (`markers[]` for treatments, `therapyAlgorithmState` for auto-mode,
  `limits[]` schedule, multi-patient fan-out,
  `reservoirLevelPercent` snap-points, NGP-tier alarm codes) are
  deferred until a real pump arrives (currently expected November
  2026) or another operator contributes sanitised fixtures. Project
  maintenance continues passively — issue reports and security
  advisories are still monitored. The token-permission and
  atomic-write fixes shipped here provide the security baseline
  the deferred items will inherit; the discovery-pinning and
  named-error work provides the operational baseline.
- The PR references for the new items are intentionally left as
  plain bullets rather than `([#N])` because the GitHub PR/issue
  numbers are not yet assigned. When the PR is opened, replace
  the inline rationale with the assigned number to match the
  existing convention.

## [0.1.6] — 2026-07-19

### Added

- `npm run doctor` — a pre-flight self-check that validates `.env`
  completeness, decodes and reports the login token's validity/expiry,
  and confirms CareLink and Nightscout are reachable with an accepted
  `API_SECRET`, without fetching pump data. One request each to two hosts,
  safe to run repeatedly. Exit code is non-zero for a `✗` check so it can gate
  a deploy (a `!` warning row does not change it — corrected 2026-11-16 against
  `doctorCli()`). First item of the v0.2.0 operability set ([#8]). ([#28])

### Changed

- The discovery app-version string (`android/3.6`) is now a documented,
  named constant in `src/login.ts`. Live probing showed Medtronic's discovery
  endpoint returns a different config per version — only 3.6/3.7 carry the
  Auth0 SSO config this flow needs, while 3.4 and 4.0 return no-Auth0 tracks —
  so a well-meaning "bump to a newer number" would silently break login. The
  no-SSO-URL error now names the version string as the likely cause. ([#27])

## [0.1.5] — 2026-07-19

### Fixed

- Data POST bodies (BLE and carepartner) now use the username CareLink reports
  from `/patient/users/me` instead of `CARELINK_USERNAME` verbatim, falling
  back to the configured value. Operators who enter their email while their
  CareLink username differs no longer send the wrong identifier on every data
  request. A verbose-mode log notes when the two differ. ([#25])

### Notes

- Round 2 of the auth-flow research validated the automated-login page
  scraping against Medtronic's live Auth0 Universal Login (field names,
  hidden fields, submit action all match) and confirmed nightscout-connect
  uses the same data-endpoint family. Findings: [#12 round-2 comment].

## [0.1.4] — 2026-07-19

### Fixed

- A 401/403 from the CareLink API now forces a token refresh on the next
  retry. Previously a token invalidated mid-lifetime (most commonly by the
  CareLink phone app logging into the same account) was retried until its
  natural expiry, stalling the bridge. ([#22], closes [#21])

### Changed

- Token expiry margin widened from 60s to 600s, matching the
  carelink-python-client reference, so a token passing the check cannot
  expire mid-fetch. ([#22])
- Carepartner data-endpoint fallbacks are now derived from a known-version
  list (13, 11, 6, 5) instead of a hardcoded v5/v6 replace-chain, adding the
  v13 generation that Medtronic's app discovery config now advertises and
  degrading sanely for unknown future versions. ([#23])

### Notes

- Round 1 of the auth-flow research validated the implementation against
  Medtronic's live discovery/SSO/OpenID configs: the Auth0 migration is
  complete for US and EU, the config shapes match our types field-for-field,
  and PKCE S256 is explicitly supported. Findings: [#12 round-1 comment].

## [0.1.3] — 2026-07-19

### Added

- `deploy/` directory: hardened user-level systemd unit, idempotent
  `install.sh`, Nightscout + MongoDB + cloudflared docker-compose stack, and
  a full deployment runbook. ([#6])
- Maintainer release checklist in CONTRIBUTING.md so version metadata cannot
  drift silently again. ([#18], closes [#17])

### Fixed

- Pump timezone offset now rounds to the nearest 15 minutes instead of whole
  hours. Users in half/quarter-hour timezones (+05:30 India, +09:30 central
  Australia, +05:45 Nepal, −03:30 Newfoundland) previously had every SGV
  timestamp skewed by up to 30 minutes. Pump clocks off by more than 7.5
  minutes are no longer silently rounded away. ([#20], closes [#15])
- systemd unit grants `ReadWritePaths` at directory level; the previous
  per-file bind mounts would have blocked deletion of `logindata.json` on
  refresh-token expiry (unlink EBUSY), silently defeating the stale-token
  recovery path. The `.env` write grant (never needed) was dropped.
  ([#19], closes [#16])
- CONTRIBUTING.md no longer claims CI runs on Node 18; `package.json` version
  synced with the release tag. ([#18], closes [#17])

## [0.1.2] — 2026-07-19

### Removed

- All fork-specific proxy code (`loadProxyList`, `createProxyAgent`,
  `ProxyRotator`, the `https.txt` proxy-list file, and the `USE_PROXY` env
  var), along with the `https-proxy-agent` and `socks-proxy-agent`
  dependencies. Pure attack-surface reduction: −146/+18 lines, two fewer
  supply-chain deps. ([#4])

### Changed

- Outbound proxying is now done via the standard `HTTPS_PROXY` /
  `ALL_PROXY` env vars, which axios respects natively; documented in the
  README. ([#4])

## [0.1.1] — 2026-07-19

### Security

- `USE_PROXY` defaults to `false`. A previous version silently routed all
  CareLink traffic (OAuth tokens, CGM data) through proxies listed in an
  undocumented `https.txt` file if it existed. Undocumented `my.env` config
  lookups removed. SECURITY.md gained a durable security-decisions section
  explaining each choice and what would justify reversing it.

### Added

- Regression test for the cherry-picked BLE device detection fix, locking in
  the `deviceFamily || medicalDeviceFamily` fallback from upstream PR #2.
- Acknowledgements crediting @terminalcommand and @nraverdy.
- Dependabot security updates, issues, and branch protection on `main`
  (required CI checks, `enforce_admins`).

### Changed

- Dropped Node 18 (EOL 2025-04-30); CI matrix is now Node 20 + 22.
- vitest bumped to ^4, clearing five transitive dev-dependency CVEs.
- `package.json` version corrected from the inherited `2.0.0` to `0.1.0` to
  match the tag line.

## [0.1.0] — 2026-07-18

Minimum viable community fork of
[domien-f/carelink-bridge](https://github.com/domien-f/carelink-bridge),
picked up while upstream is quiet.

### Added

- Cherry-picked [upstream PR #2] by @terminalcommand: BLE device detection
  for patient accounts. The patient `monitor/data` endpoint reports the
  device family as `deviceFamily`, not `medicalDeviceFamily`; without the
  fallback, 780G, Guardian 4, and Simplera devices fell through to a legacy
  endpoint that returns empty data.
- CI workflow (`tsc --noEmit` + vitest).
- Community fork README notice, ROADMAP.md, CONTRIBUTING.md, SECURITY.md.

## Pre-fork upstream history

Carried in this repository's git history from
[domien-f/carelink-bridge](https://github.com/domien-f/carelink-bridge):

- **2026-06-11** — BLE device detection fix for patient accounts (the change
  later formalized as [upstream PR #2] and credited above).
- **2026-02-16** — BLE device support and country/language configuration
  (upstream #1).
- **2026-02-13** — Initial upstream implementation: CareLink mobile-app OAuth
  (three-strategy login), pump/CGM fetch, Nightscout transform and upload.

[Unreleased]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.10...HEAD
[0.5.10]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.9...v0.5.10
[0.5.9]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.8...v0.5.9
[0.5.8]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.7...v0.5.8
[0.5.7]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/NovaLux12/carelink-bridge/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/NovaLux12/carelink-bridge/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/NovaLux12/carelink-bridge/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/NovaLux12/carelink-bridge/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/NovaLux12/carelink-bridge/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/NovaLux12/carelink-bridge/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/NovaLux12/carelink-bridge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.6...v0.2.0
[0.1.6]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/NovaLux12/carelink-bridge/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/NovaLux12/carelink-bridge/releases/tag/v0.1.0
[#4]: https://github.com/NovaLux12/carelink-bridge/pull/4
[#6]: https://github.com/NovaLux12/carelink-bridge/pull/6
[#8]: https://github.com/NovaLux12/carelink-bridge/issues/8
[#15]: https://github.com/NovaLux12/carelink-bridge/issues/15
[#16]: https://github.com/NovaLux12/carelink-bridge/issues/16
[#17]: https://github.com/NovaLux12/carelink-bridge/issues/17
[#18]: https://github.com/NovaLux12/carelink-bridge/pull/18
[#19]: https://github.com/NovaLux12/carelink-bridge/pull/19
[#20]: https://github.com/NovaLux12/carelink-bridge/pull/20
[#21]: https://github.com/NovaLux12/carelink-bridge/issues/21
[#22]: https://github.com/NovaLux12/carelink-bridge/pull/22
[#23]: https://github.com/NovaLux12/carelink-bridge/pull/23
[#25]: https://github.com/NovaLux12/carelink-bridge/pull/25
[#27]: https://github.com/NovaLux12/carelink-bridge/pull/27
[#28]: https://github.com/NovaLux12/carelink-bridge/pull/28
[#12 round-1 comment]: https://github.com/NovaLux12/carelink-bridge/issues/12#issuecomment-5016844704
[#12 round-2 comment]: https://github.com/NovaLux12/carelink-bridge/issues/12#issuecomment-5016878393
[#73]: https://github.com/NovaLux12/carelink-bridge/issues/73
[#74]: https://github.com/NovaLux12/carelink-bridge/issues/74
[#75]: https://github.com/NovaLux12/carelink-bridge/issues/75
[#76]: https://github.com/NovaLux12/carelink-bridge/issues/76
[#77]: https://github.com/NovaLux12/carelink-bridge/issues/77
[#78]: https://github.com/NovaLux12/carelink-bridge/issues/78
[#79]: https://github.com/NovaLux12/carelink-bridge/issues/79
[upstream PR #2]: https://github.com/domien-f/carelink-bridge/pull/2

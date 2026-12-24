# Architecture

This document is for **contributors** — people reading or modifying
the bridge's code. If you want to install and run the bridge, see
[USER-GUIDE.md](../USER-GUIDE.md). If you want to ship a release,
see [CONTRIBUTING.md](../CONTRIBUTING.md).

## System overview

```mermaid
flowchart LR
  subgraph ext["External systems"]
    CL["Medtronic CareLink Cloud<br/>(OAuth + data APIs)"]
    NS["Operator's Nightscout<br/>(sgv + devicestatus + treatments endpoints)"]
  end
  subgraph bridge["carelink-bridge (this project)"]
    direction TB
    LOGIN["login.ts<br/>(3 OAuth strategies)"]
    FETCH["carelink/client.ts<br/>(fetch loop, retry, refresh)"]
    TRANSFORM["transform/index.ts<br/>(SGV, devicestatus, alarms, treatments)"]
    UPLOAD["nightscout/upload.ts<br/>(POST with API secret)"]
  end
  CL -- "OAuth2 / PKCE<br/>tokens in logindata.json" --> LOGIN
  LOGIN --> FETCH
  FETCH -- "HTTPS GET<br/>(tokens from logindata.json)" --> CL
  CL -- "CareLinkData JSON" --> FETCH
  FETCH --> TRANSFORM
  TRANSFORM --> UPLOAD
  UPLOAD -- "HTTPS POST<br/>sha512(API_SECRET) header" --> NS
```

The bridge is a **fetch-and-upload daemon**. It owns two long-lived
files, both beside each other:

- `logindata.json` — the OAuth tokens (atomic 0600 write, ADR 0003)
- `state.json` — `lastSuccessTimestamp`, so the stale-data alert survives a
  restart instead of re-arming from zero (`src/persistent-state.ts`)

An earlier revision of this paragraph said *"a single file"*. That was true
until persistent state landed; it is no longer accurate.

By default there is no inbound network listener; the bridge only
initiates outbound HTTPS. Setting CARELINK_METRICS_PORT opts into a
loopback-only observability server (/healthz + /metrics, src/observe-server.ts).

## Module map

```
src/
├── main.ts                  # Entry point: load config, ensure login, fetch loop (wires logger + metrics)
├── config.ts                # .env → typed Config (includes LOG_FORMAT)
├── doctor.ts                # `npm run doctor [--deep [--write-test]]` — pre-flight self-check
├── discovery.ts             # CareLink discovery app-version pin (ADR 0002)
├── login.ts                 # Three-strategy OAuth login flow
├── login-errors.ts          # Named error classes for Auth0 / identity-endpoint failures
├── filter.ts                # Recency filter — only upload new entries
├── last-alarm.ts            # CareLink alarm → Nightscout annotation (73-code vendor tiering)
├── logger.ts                # Structured logger: pretty (default) or json (LOG_FORMAT=json); redacts credential-looking field KEYS
├── metrics.ts               # Prometheus counters/gauges + renderPrometheus() (incl. carelink_circuit_open)
├── observe-server.ts        # Opt-in loopback /healthz + /metrics server (node:http, CARELINK_METRICS_PORT)
├── refresh-failure.ts       # Classify Auth0 refresh failures (recoverable vs permanent)
├── retry-policy.ts          # Status-aware retry (ADR 0001)
├── circuit-breaker.ts       # Closed/open/half-open breaker for CareLink fetch failures
├── persistent-state.ts      # `state.json` beside logindata: lastSuccessTimestamp survives restart
├── payload-census.ts        # Counts which pump-data tokens a payload actually carried (validation-day aid)
├── payload-shape.ts         # isUsablePayload(): content test for "worth uploading", not one legacy clock field
├── stale-watchdog.ts        # decideStale(): the every-fetch-failing stale decision, extracted so it is testable
├── data-paths.ts            # siblingDataFile(): resolves logindata.json / state.json for dist/ and the bundle
├── bundle-main.ts           # Entrypoint for `npm run bundle`: dispatches run / `doctor` / `login` subcommands
│
├── carelink/                # The CareLink client + token storage
│   ├── client.ts            # CareLinkClient: fetch() loop, BLE/carepartner branch, forceRefresh
│   ├── cumulus.ts           # Cumulus data-plane requests (the pump-data path)
│   ├── token.ts             # LoginData persistence: atomic 0600 write (ADR 0003), JWT helpers
│   └── urls.ts              # EU/US server resolution + URL builders
│
├── nightscout/              # The Nightscout uploader
│   └── upload.ts            # POST entries / devicestatus / treatments, sha512(API_SECRET) header
│
├── transform/               # CareLinkData → Nightscout entries + devicestatus + treatments
│   ├── index.ts             # Main transform: SGVs, devicestatus, mmol/L detection, trend mapping, marker hand-off
│   ├── treatments.ts        # markers[] → Nightscout treatments (Meal Bolus / Combo / Correction / BG Check)
│   ├── markers.ts           # Marker normalisation: the v13 wrapper vs the legacy flat shape
│   ├── reading-offset.ts    # relativeOffset → marker time; per-slot sensorState census
│   ├── bg-targets.ts        # limits[] → devicestatus.carelink.bgTargets
│   ├── pump-offset.ts       # Quarter-hour pump-clock offset guess
│   └── trend-map.ts         # CareLink trend string → Nightscout trend number
│
└── types/                   # Type definitions only — no runtime code
    ├── carelink.ts          # CareLinkData, CareLinkUserInfo, Auth0SSOConfig, LoginData
    ├── nightscout.ts        # NightscoutSGVEntry, NightscoutDeviceStatus, NightscoutTreatment, TransformResult
    └── config.ts            # Config interface (the shape of the loaded .env)
```

`index.ts` in the `src/` root is the module barrel; the fetch loop lives in
`main.ts`.

### Where to start as a new contributor

1. `src/main.ts` — the **fetch loop**. ~585 lines, six top-level
   functions (`persistState`, `checkStale`, `isShuttingDown`, `uploadIfNew`,
   `requestLoop`, `ensureLogin`), the whole top-level flow. Read this first.
   Three things that used to live here were extracted and must not be
   re-inlined: `sleep` (`src/sleep.ts`), `fireStaleWebhook`
   (`src/stale-webhook.ts`) and `handleShutdown` (`src/shutdown.ts`).
2. `src/carelink/client.ts` — the **CareLinkClient class**. The
   `fetch()` method is the entry point; `authenticate()` is the
   refresh logic; the private `fetchAsCarepartner` / `fetchAsPatient`
   / `fetchBleDeviceData` / `fetchConnectData` are the data-fetch
   branches (four, counting the legacy `connect/data` fallback).
3. `src/transform/index.ts` — the **data model transformation**.
   `transform(data, sgvLimit?, opts?)` is the main export — `opts` carries
   `suspendedPreviously`, and the result adds `suspendLevel` so `main.ts` can
   persist the low-glucose-suspend level across restarts; the module also
   exports `describeAutoMode(therapy)` and the `AutoModeSnapshot`
   interface it returns, plus `deviceStatusId()` (the deterministic
   devicestatus `_id`) and `suspendStatus()` (`pump.status.suspended`).
   The rest are module-private helpers.

## End-to-end data flow

```mermaid
sequenceDiagram
  participant Op as Operator (start)
  participant Main as main.ts
  participant Login as login.ts
  participant CL as CareLink Cloud
  participant Client as carelink/client.ts
  participant Trans as transform/index.ts
  participant NS as Nightscout

  Op->>Main: npm start
  Main->>Main: loadConfig() from .env
  Main->>Main: ensureLogin() — does logindata.json exist?
  alt No logindata.json
    Main->>Login: login(isUS, user, pass)
    Login->>CL: GET discovery (v13 track, android/3.6)
    CL-->>Login: Auth0SSOConfiguration
    Login->>CL: OAuth2 / PKCE (one of 3 strategies)
    CL-->>Login: access + refresh tokens
    Login->>Login: writeLoginDataAtomic() — 0600 + atomic rename
  end

  loop Every CARELINK_INTERVAL seconds
    Main->>Client: client.fetch()
    Client->>Client: authenticate() — refresh if needed
    Client->>CL: GET /patient/connect/data or /patient/monitor/data
    CL-->>Client: CareLinkData JSON
    alt 401
      Client->>CL: refresh token
      Client->>CL: retry request
    else 403 (route not served)
      Client-->>Main: fail fast (status preserved; no refresh rotation)
    end
    Client-->>Main: CareLinkData
    Main->>Trans: transform(data, sgvLimit, opts)
    Trans-->>Main: { entries, devicestatus, treatments }
    Main->>Main: filter out already-uploaded (recency filter)
    Main->>NS: POST /api/v1/entries.json
    Main->>NS: POST /api/v1/devicestatus.json
    Main->>NS: POST /api/v1/treatments.json
  end
```

### Recency filter

`src/filter.ts` exports `makeRecencyFilter<T>(timeFn, options?)` — the
generic parameter is inferred from the accessor you pass — which returns
a function that takes an array of items and returns only items that
have not already been forwarded and are still inside a bounded window
(`DEFAULT_FORWARD_WINDOW_MS`, 6 h). `options` carries `label` (for log
lines), `now`, `maxFutureMs` (future-dated readings are forwarded once,
not indefinitely), `stallResetMs` and `forwardWindowMs`. This is
in-memory state — it does not persist across restarts.

**It is a set, not a high-water mark, and that distinction is the fix.**
CareLink fills empty ring-buffer slots retrospectively, so a reading can
arrive *behind* one already forwarded. A mark (`t > newest`) cannot
express "already sent" and discarded those for ever — measured at 8 of
235 readings lost in 24 h (ADR 0012). The set admits them, and the
window is what stops it growing without bound. Eviction and the
forwardable test must use the **same** bound; if eviction were tighter,
the first poll after eviction would re-post a window on every poll.

**Recording is a separate step from selecting, and that is the second fix**
(issue #212). The returned function has a `commit(delivered)` method, and the
caller invokes it only after the transport accepted the batch:

```ts
if (await uploadIfNew(newSgvs, entriesUrl)) filterSgvs.commit(newSgvs);
```

It used to record each timestamp *while selecting it*. A failed POST then lost
that batch permanently: CareLink re-serves the same rolling window, the
timestamps were already recorded, and they were suppressed until they aged out
of the window entirely — measured, poll1 offers 2 items, the upload fails, poll2
offers 0. Nightscout upserts, so a re-send after a failure is an update, not a
duplicate; committing early bought nothing and cost the data.

The consequence for restarts is unchanged in practice: on restart the
set is empty, so the bridge re-uploads the last `CARELINK_SGV_LIMIT`
(288) SGVs and Nightscout de-duplicates by `date+sgv`. So a restart costs
at most one duplicate upload, not duplicate entries in Nightscout.

**The filter holds one assumption it did not hold before:** `timeFn`
must return a **stable** value for the same real-world item across
polls. A timestamp recomputed from a drifting anchor would give one
reading a new identity every poll and re-send it. That is already
mandatory for markers (dated from `dateTime`, then `relativeOffset`, then
slot arithmetic as a last resort) for
the same reason, and the filter now shares it.

### The CareLink fetch branches

`CareLinkClient.fetch()` dispatches based on the account type and
the device family:

1. **BLE device branch** (`fetchBleDeviceData`) — used when
   `deviceFamily`/`medicalDeviceFamily` **or**
   `deviceModel`/`sensorModel` indicates a BLE device
   (780G, Guardian 4, Simplera). POSTs the single
   `blePereodicDataEndpoint` URL from country settings — one endpoint,
   no version fallback.
2. **Carepartner standard branch** (`fetchAsCarepartner`, when the
   monitor check finds no BLE device) — hits the carepartner data
   endpoint at a known list of API versions (`[13, 12, 11, 6]` as
   `BLE_API_VERSIONS` in `src/carelink/client.ts`, via
   `buildEndpointCandidates()`) and tries them newest-first. `v5` is
   **deliberately excluded and must not come back**: `/connect/carepartner/v5/...`
   answers 403 at the router's no-route body (not an auth gate), so it can
   only ever cost a request. `v12` is a candidate rather than a verified
   backend — one request on a path already reached only when `v13` failed,
   the same standing `v11` has. `v6` is POST-only (`GET` is 403, `OPTIONS`
   is 200), which is fine because this bridge POSTs; it is last because it
   is the version the country config hands out and can answer with stale data.
3. **Patient monitor branch** (`fetchAsPatient`) — used for the
   patient's own account (not care-partner). Hits
   `/patient/monitor/data`.
4. **Patient connect branch** (`fetchConnectData`, reached from
   `fetchAsPatient` when `monitor/data` yields nothing) — fallback for
   legacy accounts. Hits `/patient/connect/data?msgType=last24hours`,
   trying the configured data host then its clcloud sibling, taking the
   first 200 with a non-empty body (#74). An unrecognised
   `MMCONNECT_SERVERNAME` yields a single candidate and keeps the
   pre-#74 behaviour. The precedence rule, stated exactly:

   - an empty body never ends the loop, and a throw from one candidate does
     not abort it;
   - if every candidate errored, the error re-thrown is the **configured
     host's**, so an empty body from the sibling cannot mask a recorded
     failure from the configured host (that would record a circuit-breaker
     success and skip `forceRefresh` on a 401 while CareLink was erroring);
   - if nothing errored, the configured host's empty body is returned as
     data — a genuinely empty payload, not a transport failure.

   Both directions preserve what a single-candidate bridge used to do; see
   `test/data-host-fallback.test.ts`.

The `deviceFamily || medicalDeviceFamily` fallback is the upstream fix
from PR #2. Since #73 it lives in `deviceIdentity()`
(`pick('deviceFamily') ?? pick('medicalDeviceFamily')`), not in
`isBleDevice()` — the patient `monitor/data` endpoint reports the family
as `deviceFamily` (not `medicalDeviceFamily`),
and without the fallback 780G / Guardian 4 / Simplera devices
fall through to the legacy endpoint and get empty data.

Since #73 the matcher is **case-insensitive and normalised** (uppercased,
non-alphanumerics stripped) and also accepts `deviceModel`/`sensorModel`.
Both changes were needed: Medtronic's portal defines its family value as
`SIMPLERA_SYSTEM = "Simplera™ system"` — mixed case, which a plain
`includes('SIMPLERA')` misses — and the API returns `deviceModel` and
`sensorModel` (sentinel `"NO_SENSOR"`) alongside the family strings, which
this bridge previously ignored entirely. Which exact spelling the wire uses
is UNVERIFIED (needs a real token), which is why the matcher is deliberately
lenient rather than matching one form. See #73.

## The OAuth login flow

The login flow is the most complex single piece of the code. The
flow is in `src/login.ts`; the discovery pin is in
`src/discovery.ts`; the named error is in `src/login-errors.ts`.

```mermaid
flowchart TB
  start["npm run login"]
  start --> disc["GET discovery URL<br/>(DISCOVERY_APP_VERSION<br/>is pinned)"]
  disc -->|Auth0SSOConfiguration| sso
  disc -->|missing / wrong track| err["throw NoAuth0SSOConfigurationError<br/>(named, grep-distinguishable)"]
  sso --> pkce["Generate PKCE<br/>(S256 code_verifier + code_challenge)"]
  pkce --> s1{"Strategy 1:<br/>automated POST<br/>to Auth0"}
  s1 -->|works| done["writeLoginDataAtomic<br/>(access + refresh tokens)"]
  s1 -->|fails| s2{"Strategy 2:<br/>Puppeteer browser<br/>(CAPTCHA / MFA)"}
  s2 -->|works| done
  s2 -->|fails| s3["Strategy 3:<br/>terminal paste<br/>(print authorize URL,<br/>operator pastes redirect)"]
  s3 --> done
```

`selectAuth0ConfigUrl()` in `src/login-errors.ts` throws
`NoAuth0SSOConfigurationError` on **three** conditions, not only the
missing-config case the diagram labels:

- the entry resolves no Auth0 config URL at all;
- `baseUrlCumulus` resolves to a URL that does **not** end in
  `/connect/carepartner/v13` — issue #75, and `android/3.5` is exactly
  this case: login looks healthy, then the data call fails with no
  named error;
- `baseUrlCumulus` is absent or is not a string, which **fails closed**
  rather than being assumed to be v13.

The cumulus-track gate runs first, because it is the structural
invariant and it can say something the URL-resolution check cannot. The
message names the observed value and the verified fallback family
(`VERIFIED_AUTH0_V13_FAMILY`), so the failure is grep-distinguishable in
journald and points at the constant to inspect.

### Why three strategies

Medtronic's Auth0 tenant supports multiple login paths and the
right one for a given account depends on whether the account has
CAPTCHA / MFA challenges, the operator's IP reputation, and the
Auth0 tenant's current risk model. The three strategies cover the
real failure modes:

- **Strategy 1 (automated):** ⚠ **BROKEN as of 2026-11-14 — see below.**
  Intended to POST credentials straight to Auth0 with no browser. Fast, no
  window.
- **Strategy 2 (browser):** Works when Auth0 challenges the
  request. Uses Puppeteer to open a real browser, the operator
  completes the challenge, the bridge intercepts the OAuth
  redirect. Requires Chrome / Edge / Chromium on the host.
  **This is the only strategy anyone has observed to succeed** (2026-11-14,
  real account, macOS).
- **Strategy 3 (terminal paste):** Works when neither of the
  above is possible. The bridge prints the Auth0 authorize URL,
  the operator opens it in any browser, logs in, copies the
  redirect URL containing the `code=...` parameter, pastes it
  back.

### Strategy 1 is broken, and the reason is structural (measured 2026-11-14)

The old text here said Strategy 1 "works for most accounts without CAPTCHA".
That was never tested and is now known to be false. The chain, measured against
a live account:

```
GET  https://carelink-login.minimed.eu/authorize?…  → 302 /u/login?state=…
GET  /u/login?state=…                              → 200, 95,520 bytes
     <title>Sign in to CareLink™ Personal</title>
     hidden inputs: ['state', 'captcha']
     has password input: true
     has username input: true
     <form> element:  NONE
```

**Auth0's Universal Login renders its form in JavaScript — the served HTML
contains no `<form>` element and no `<form action>`.** `loginAutomated()` works
by scraping `type="hidden"` inputs and POSTing to the form's `action`. With no
form, there is nothing to scrape and nowhere to POST, so the step fails with
*"Could not extract authorization code from redirect chain"* — which is what the
user sees, and which reads like a redirect problem rather than a page-shape one.

This is not account-specific and not a CAPTCHA gate. It cannot work against this
page for anyone. Making it work would mean driving Auth0's JS flow directly
(executing its client bundle, or reimplementing the Universal Login protocol) —
a substantially larger job than the current HTTP scrape, and a moving target.

**Practical consequence:** on a headless host, the login is Strategy 3 or
nothing. On a desktop, Strategy 2. The roadmap's "expect Strategy 1 to fail on
MFA" framing is wrong — it fails *before* MFA is ever reached.

**What that means for a non-interactive start (#341).** Because Strategy 1
cannot work, there is no HTTP-only login to fall back on: a headless instance
cannot authenticate itself. Two things are therefore explicit rather than
implied. The one human step can be moved elsewhere — log in on a machine with a
browser and supply the token file (whose path is `CARELINK_LOGINDATA_FILE`), or
supply the redirect URL as `CARELINK_LOGIN_CALLBACK_URL` so Strategy 3 needs no
prompt. And when neither is available, Strategy 3 throws instead of blocking:
`readline` on a non-TTY stdin never settles, so the process used to report
`active (running)` at a prompt forever while holding no credential (measured
2026-12-04, `findings-log/2026-12-04-recovery-path-is-interactive` §1).
`main.ts` now logs the missing path and exits 78, which the unit's
`RestartPreventExitStatus=78` turns into a stop rather than a restart loop that
re-posts credentials to Auth0.

### The discovery version pin

The string `'android/3.6'` in `src/discovery.ts` is **load-bearing,
not cosmetic**. Medtronic's discovery endpoint returns a different
config per app version, and only some versions carry the
`Auth0SSOConfiguration` URL this flow needs:

- `android/3.5` — **selects** the Auth0 config but sits on cumulus
  **v11**, so it is *not* a usable fallback (see ADR 0002).
- `android/3.6` / `3.7` / `3.8` — Auth0 **and** cumulus v13. The only
  cells that are both; this code uses `3.6`.
- `android/3.9` / `4.x` / `5.0` / `6.0` / `10.0` — cumulus v2, no
  Auth0. A "newer-looking number" is not a better number.

The full 23-cell matrix, the two orthogonal axes of the discovery URL,
and the guard that must check the cumulus track rather than the mere
presence of the config key are in
[ADR 0002](./adr/0002-discovery-app-version-pin.md). The verification
date is in the constant's own header comment. The wider matrix, and the
evidence that probing a newer cell re-derives a known document rather than
revealing a new API, is maintained continuously in the research repo's
[discovery & versions page](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/03-discovery-and-versions.md).

### Discovery-document tripwires (issue #77)

`src/discovery.ts` also exports a change tripwire over the discovery
document's `certificates[]` signer pin list:
`checkDiscoveryCertificates()`, which returns a
`DiscoveryCertificatesReport`; `fingerprintCertificates()`, the sha256
helper; and the two recorded values, `VERIFIED_DISCOVERY_CERT_COUNT` and
`PINNED_DISCOVERY_CERT_FINGERPRINT`. **VERIFIED live 2026-10-09:** the
live list is 8 `{host, cert}` entries, and all 8 carry **one**
certificate pinned for 8 hostnames (carelink.minimed.com,
carelink.minimed.eu, clcloud.minimed.com, clcloud.minimed.eu,
carelink-trials.minimed.com, clcloud-trials.minimed.com,
www.medtronic.com, carelink-content.medtronic.com), so a change detector
has to watch the host set as well as the certificate bytes.

The policy is **warn, never throw**. Medtronic rotating its signer list
is legitimate, so every divergence — absent, unparseable, wrong count,
changed bytes — is reported through `report.warning` for the caller to
log, and none of them aborts the login.

Two things it is **not**:

- **It is not wired into `src/login.ts` yet.** Zero runtime change today:
  the helper is exported and unit-tested, and the call site is
  deliberately left alone to keep the auth path's diff minimal. TLS is
  still what authenticates the transport.
- **It is not a tenant discriminator.** The `certificates[]` block is
  byte-identical across the patient and trials documents (**VERIFIED**:
  identical document sha256 across `clcloud.minimed.{eu,com}` and
  `clcloud-trials.minimed.com`), and unchanged on off-track app
  versions — so it says nothing about which tenant or cumulus track you
  are on. It is also not, and cannot be, verification of the
  undocumented `x-cum-signature` header; that algorithm is unknown.

The fingerprint's canonical form is sha256 over the `[host, cert]` pairs
sorted by host then cert, JSON-serialised — order-insensitive on purpose,
so a reordered array is not a false alarm.
`test/discovery.test.ts` pins `PINNED_DISCOVERY_CERT_FINGERPRINT` to the
value recorded from the live document, so the constant cannot drift
silently.

## Live CareLink API surface

> [!IMPORTANT]
> **The full published map lives at
> [`NovaLux12/carelink-api-research`](https://github.com/NovaLux12/carelink-api-research)**
> — start with its
> [`docs/00-summary-the-map.md`](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/00-summary-the-map.md).
> This section keeps **only what this bridge depends on**, plus the
> corrections that were paid for here. It is not the estate map.

What the research repo has **added or moved** since this section was written —
read it before relying on anything below:

- **`/patient/v2/configuration/public` is unauthenticated** and carries **75 top-level keys** on all three hosts (`carelink.minimed.eu`, `carelink.minimed.com` and `carelink-trials.minimed.com`), including the complete device-family vocabulary. Nothing below knows about it.
  *Corrected 2026-12-10 (#347): the trials host drifted. `carelink-trials.minimed.com` now carries **75** top-level keys (six added: `csr.cl.operations.feature.settings`, `csr.recent.activity.settings`, `personal.daily.achievements.settings`, `personal.patient.preferences.presents`, `pow.device.family.to.model.mapping`, `system.default.report.settings`) and a **distinct** family map — sorted-JSON sha256 prefix `fd3a41ffb7b8`, against `8ce419a22fd3` on EU/`.com`, differing in the three entries `SIMPLERA`, `SIMPLERACC` and `SIMPLERACCOLID`. All **16** family names and `CC880` remain on all three hosts, so the bridge's device-family matcher is unaffected; the earlier "69 keys on all three hosts" wording was true when written and is now stale, not wrong.* See research [`findings-log/2026-12-10-trials-config-drift/FINDINGS.md`](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-10-trials-config-drift/FINDINGS.md). *Converged 2026-12-24 (#374): measurement is now EU `.com` and `-trials` all at **75 top-level keys** and the **same** family map — sorted-JSON sha256 prefix `764fba10488b` — so the 2026-12-10 drift was vendor-side convergence, not a trials-only split, and the divergence described above has closed. All 16 family names and `CC880` are still present, so the matcher remains unaffected.* See research [`findings-log/2026-12-24-trials-map-convergence/FINDINGS.md`](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-24-trials-map-convergence/FINDINGS.md).
- **`/patient/v2/monitor/data` is live, 405 POST-only**, and `/patient/v2/users/me` is 401 — the v2 tree is a real data plane, not just config.
- **`/patient/reports/*` is live on all three patient deployments** — `carelink.minimed.eu`, `carelink.minimed.com` **and** `carelink-trials.minimed.com`, with no region split and byte-identical responses across hosts — so the reports surface behind issue #76 is not `commoncore`-only. `commoncore.medtronic.*` now returns a CloudFront **502 "could not resolve the origin domain name"** — an origin DNS failure, not an absence.
- **There is a patient-facing client** on `carelink.minimed.eu` / `carelink-support.minimed.eu` with 70 `/patient/*` endpoints not in the clinician bundle, and the clinician bundle now replicates across **five** hosts.
- **`/patient/countries` (117 countries) and `/patient/languages`** answer unauthenticated.
- **The 16-family vocabulary is published**, and the vendor's own patient app *declares* **five** tokens (`BLE`, `BLE_X`, `SIMPLERA`, `SIMPLERA_X`, `GUARDIAN`) but passes only **three** to `startsWith` — `BLE`, `SIMPLERA`, `GUARDIAN`; `BLE_X` and `SIMPLERA_X` are inert, since `"BLE_X".startsWith("BLE")` already holds. `CC880` is not among them. This bridge's matcher is deliberately wider (normalised `BLE`/`SIMPLERA` prefixes plus the exact published token `CC880`) because it must classify, not mirror the app's read. See [`docs/05-devices-and-vocabulary.md`](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/05-devices-and-vocabulary.md).


Everything in this section was **verified live on 2026-10-08** against
`clcloud.minimed.{eu,com}` and `carelink.minimed.{eu,com}` with a
read-only, unauthenticated, low-rate probe (~1.2s between requests, no
credentials, nothing written to Medtronic). Without a token the only
status-free signal available is the response code, so **401 / 403 means
"this path exists and is reachable"** and 404 means it does not — with the
one sharp exception spelled out under the `pde/v3` row below: on
`clcloud.*` a **403 with `{"message":"Missing Authentication Token"}` is a
gateway-level rejection**, not an app-level auth check.
Anything that could not be probed without credentials is labelled
**inferred** or **unverified**; anything sourced from a third-party
client's source code is labelled as such and is never stated as
Medtronic fact.

### Research deltas since 2026-12-05 (2026-12-15)

Research findings landed through 2026-12-15 after v0.5.9 (2026-12-05).
Only the ones that touch something this bridge does, or a claim this page
makes, are recorded here. Each is dated and cites the finding; nothing below
changes the bridge's documented behaviour unless it says so.

**Discovery: the `v11` base is host-dependent, the pin is not.** The 2026-11-11
reading of "`v11` = the trials tenant" (ADR 0002) was too tidy, and area BV
closed it with 69 committed cell records:

- `clcloud.minimed.com` **`v11` `3.6`** returns the **legacy 99-country,
  2-entry** document (18,105 B).
- `clcloud.minimed.eu` **and** `clcloud-trials.minimed.com` at the **same**
  `(v11, 3.6)` return the **current 109-country, 3-entry** clinical/trials
  document (20,345 B, identical to each other).
- At `v13` `3.6` all **three** hosts return the same 109-country document
  (`f8488626…`, 20,256 B) — that cell is byte-identical across hosts.
- Tails `3.4` and `3.5` are **shared across bases and hosts**: `3.4` is one
  109-country, 19,283 B document on every host and base measured, and `3.5` is
  one 20,256 B document (`192c47c062d71c15…`) at both `v11` and `v13` on all
  three hosts. The base segment is *inert* at those tails and decisive at
  `3.6`. A `.com` `v11` tail sweep also showed the table is non-monotone
  (`3.5` → 109-class, `3.6`–`3.9` → 99-class).
- **Consequence for the bridge: none.** It pins `android/3.6` on the `v13`
  base, which is the one cell where the host makes no difference. See the
  [ADR 0002 amendment](./adr/0002-discovery-app-version-pin.md#amendment-2026-12-15--the-v11-base-is-host-dependent-and-the-pin-is-not)
  and research areas [BV](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-bv-country-split/FINDINGS.md), [CY](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cy-v11-tails/FINDINGS.md), [CP](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cp-v11-base/FINDINGS.md), [DK](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-dk-v13-tails/FINDINGS.md).

**The live patient payload carries no `deviceModel` and no `sensorModel`.**
Measured 2026-12-15 on a live 780G + Instinct account, 64 top-level keys:
`sensorModel` **absent**, `deviceModel` **absent**, and instead
`sensorProductModel = "SKU-"` (bare, no comma, stable across two samples 30.5 s
apart), `modelNumber = "MMT-1885"`, `medicalDeviceFamily = "NGP"`,
`sensorType = "OEM"`. So the two fields the matcher's doc comment describes as
"the model numbers" are not the ones the payload actually uses. `deviceIdentity()`
therefore falls back through `modelNumber`, `sensorProductModel` and
`pumpModelNumber` after `deviceModel`/`sensorModel`; `MMT-1885` then classifies
BLE through the existing `MMT1885` prefix. See research areas [CQ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cq-sensormodel-payload/FINDINGS.md), [CZ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cz-devicemodel-live/FINDINGS.md), [DN](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-dn-sensorproductmodel-reader/FINDINGS.md), [DO](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-do-pumpmodelnumber-reader/FINDINGS.md).

**Vendor portals split comma-separated model lists; the bridge now does too.**
The clinic portal receives `sensorModel` lists and passes
`sensorModel.split(",")` into its resolver item-wise (with **no** per-item
`.trim()`, so a space after the comma drops the second code — area BQ). No
committed capture carries a comma-bearing `sensorModel` value (area BZ,
negative), so this is a hazard the vendor's code path has, not an observed
wire value. `isBleDevice()` splits comma-separated family and model strings
and matches **any** item, trimming each; a value with no comma behaves exactly
as before. See research areas [BQ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-06-area-bq-comma-trimming/FINDINGS.md) and [BZ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-bz-sensormodel-comma/FINDINGS.md).

**`maxAutoBasalRate` is fetch-time metadata, and not the printed max basal.**
Five reads on record (2.3859 U/h on 2026-12-06; 2.4635 twice on
2026-12-14 23:52–23:53Z; 2.4489 twice on 2026-12-15) show it **moving within a
day** — 2.4635 → 2.4489 across 27 minutes — so it is re-stamped onto the whole
returned window at fetch time, not read from each marker. It does not equal the
pump's printed Max basal of **2.40** U/h, and what sets it (a rolling TDD, a
scheduled recalc, a settings change) is **undetermined**: no committed body
assigns it and no pump-settings snapshot was captured beside a fetch. The
bridge does not use the value for anything; the comment on the type now says so
rather than calling it "the highest basal the pump will accept". The same
2026-12-15 `display/message` payload carried **`basal: null`** and no
pump-setting field of any kind — so `basal` being "present on a real NGP
payload" is too strong a claim; the field stays typed for the
manual-mode/basal-carrying shape. See research areas [CM](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cm-maxautobasal-source/FINDINGS.md), [EK](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-ek-display-message-fields/FINDINGS.md), [EU](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-eu-maxautobasal-setter/FINDINGS.md).

**`AUTO_BASAL_DELIVERY`'s shape is observed, its semantics are not — and gaps
are durable.** A live 2026-12-15 capture (area EK §3) recorded **159/159**
`AUTO_BASAL_DELIVERY` markers carrying `dataValues` of exactly
`{bolusAmount, maxAutoBasalRate}`, and `AUTO_MODE_STATUS` carrying `{}`; what
`bolusAmount` *means* as delivered basal, and the v13 marker's 5-minute slot,
remain unestablished (CD/CE/CA). The bridge still deliberately does not map
anything it cannot represent truthfully (see `src/transform/treatments.ts`).
Two related corrections, both load-bearing if anyone revisits it:

- **Markers do not back-fill.** Area CB's positive ("markers arrive late into
  an earlier gap") is **withdrawn by area CC**: across three captures the
  marker set *advances* with the ~24-hour window — new slots at the leading
  edge, old ones at the trailing edge, **0** added inside an already-covered
  window. So a within-window gap is a **durable absence** for as long as that
  slot stays in the window; it must not be read as "pending", and it still
  does not license calling it zero delivery (the gap's meaning is UNDETERMINED,
  area CA).
- **The write path stays shut.** Area CG's conclusion (G1–G5: truthful
  representation is not viable until the meaning of an absent marker and of
  `bolusAmount` settle) still holds; no Nightscout basal write path ships.

See research areas [CC](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-06-area-cc-marker-window-advance/FINDINGS.md) and [CG](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-06-area-cg-basal-representation/FINDINGS.md).

**Published correction doses run ~0.21 U high per event, and basal is not
published at all.** The pump's own 2026-12-13/14 DataTable (areas EX/RECON)
puts each auto-correction sent to Nightscout **0.211 U (13 Dec, 39/39) or
0.205 U (14 Dec, 27/27)** above the amount the pump records as delivered; meals
match exactly. The difference is a co-delivered basal quantum the pump books in
its basal column. Because the bridge publishes no basal series, Nightscout's
treatment bolus total overstates the bolus split by that constant per
correction while the two errors broadly cancel in total insulin. **Do not
subtract a fudge constant** — its origin is unresolved, and an invented
correction to a dosing field would be worse than documenting it. Area EW/ER
also measured a mean **28.5 U/day** of SmartGuard auto-basal (~35% of daily
insulin, ~1.19 U/h) that reaches Nightscout only as an un-mapped
`AUTO_BASAL_DELIVERY` marker. See research areas [EX](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-ex-report-totals/FINDINGS.md), [RECON](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-recon-datatable-accounting/FINDINGS.md) and [EW](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-ew-daily-auto-basal/FINDINGS.md).

**`lastAlarm`: an audit of what this bridge and xDrip actually read.** Area BO
found **no** named client corpus outside one patient lazy chunk names
`lastAlarm` at all, and no corpus reads any of its nine unread members as an
alarm property; area CS's consumer audit confirms this bridge reads only
`referenceGUID`, `instanceId` and `sg` from `lastAlarm`, while `version` and
`pnpId` have **no defined semantics** anywhere observed (they are declared in
`src/types/carelink.ts`, which is not the same as being read). Nothing to
change: the audit *confirms* the current shape rather than correcting it. See research areas [BO](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-bo-lastalarm-members/FINDINGS.md) and [CS](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cs-consumer-reads/FINDINGS.md).

### Host families — which ones are the patient API

| Host | What it is | Patient API? |
|------|------------|--------------|
| `carelink.minimed.{eu,com}` | The **metadata** host — `/patient/*` identity + config. | **Yes — what this bridge uses** |
| `clcloud.minimed.{eu,com}` | The **cumulus** host — `/connect/carepartner/*` data and discovery. Serves the `/patient/*` paths too, but 403s nearly all of them. | **Yes (data leg)** |
| `carelink-trials.minimed.com` | The **trials** tenant. All three regions point here from the `v11` discovery base path — see [ADR 0002](./adr/0002-discovery-app-version-pin.md). | **No — different tenant** |
| `commoncore.medtronic.{eu,com}` | The **reports** API (`reports-broker/v1/ocl`, `reports-metadata/v1/ocl`). Token-gated. | **No** — clinician/report surface |
| `carelinkhp.minimed.eu` | The clinician / HCP portal: an Angular SPA that returns HTML for every path. | **No — not an API** |
| `carelink-content.medtronic.com` | `baseUrlCms` in the discovery document. An S3 bucket (403 AccessDenied on list). | **No** |
| `commoncore.minimed.{eu,com}` | A **different** host from `commoncore.medtronic.*`. Currently 502 on every path. | **No** |
| `clcloudsnp.minimed.{eu,com}` | Static-resource server. | **No** |
| `carelink-support.minimed.{eu,com}` | Support pages — 404 on the discovery path. | **No** |
| `carelink-subject.minimed.com` | A 301 redirect to `carelink-trials.minimed.com` (marketing alias). | **No** |

Several `carelink-*` / `clcloud-*` names resolve to Medtronic-internal
IP addresses and hang on the TLS handshake — those are the CloudFront
origins, not publicly reachable. Additional internal-only hostnames are
resolvable via public certificate-transparency logs; they are
**out of scope** for this bridge and are deliberately not enumerated
here.

**The `medtronic.eu` domain gotcha.** The reports API and a **second
Auth0 tenant** live on `medtronic.eu`, **not** `minimed.eu`:
`carelink.`, `carelink-login.`, `carelink-support.`, `clcloud.` and
`commoncore.` all have live siblings on that domain. Host sweeps
limited to `*.minimed.*` never see them — which is exactly how
`commoncore.medtronic.eu` stayed invisible. The second Auth0 tenant
(`carelink-login.medtronic.eu`, issuer `https://carelink-login.medtronic.eu/`)
advertises an otherwise identical OAuth policy but with a **different
JWKS `kid` set** from the `minimed.*` tenants. It is **not** referenced
by the minimed discovery document, so the bridge has no reason to touch
it; it is recorded here so a future host sweep does not mistake it for a
duplicate of the `minimed.*` tenant.

### Metadata vs data: which host serves what

| Path | `carelink.minimed.{eu,com}` | `clcloud.minimed.{eu,com}` |
|------|-----------------------------|----------------------------|
| `/patient/users/me` | **401** `InvalidToken` | 403 |
| `/patient/users/me/profile` | **401** | 403 |
| `/patient/monitor/data` | **401** | 403 |
| `/patient/m2m/links/patients` | **401** | 403 |
| `/patient/dataUpload/recentUploads` | **405** (POST-only) | 403 |
| `/patient/connect/data` | **401** | **401** |
| `/patient/m2m/connect/data/gc/patients/{username}` | **401** | **401** |
| `/patient/countries/settings?…` | **200** (public) | 403 |
| `/patient/configuration/system/…` | **200** (public) | 403 |
| `/api/carepartner/v2/{users/me,links/patients}` | **401** | — |
| `/connect/carepartner/{v11,v13}/display/message` | — | **401** `Authentication failure` |
| `/connect/carepartner/v6/display/message` (GET) | — | **403** — POST-only (`OPTIONS` 200), not an auth gate |
| `/connect/pde/v3/*` | — | **403** `Missing Authentication Token` |

**Reading:** the *metadata* endpoints live only on `carelink.*`; the
two *data* endpoints (`connect/data`, `m2m/…/gc/patients/*`) are served
by **both** hosts. So the bridge's choice of `carelink.minimed.eu` for
everything is valid — nothing it calls is host-wrong.

**PDE row, and why it names one version:** only `/connect/pde/v3/*` was
requested live; it answered **403**
`{"message":"Missing Authentication Token"}`. The wider `v{1..4}` range in
an earlier revision of this table came from the `baseUrlPde` values
*declared* inside saved discovery documents, not from requests ever made
to `v1`, `v2` or `v4`, so nothing is claimed about those paths.

**The 403 is a gateway-level rejection. Do not read it as "exists and
needs a token."** Re-probed twice on 2026-10-09 (**VERIFIED**), the same
answer both times: on `clcloud.*` a 403 carrying
`{"message":"Missing Authentication Token"}` means the host **does not
route the path to a CareLink-app auth check at all**. That is a different
thing from the bridge's own endpoints, which answer the app-level
**401 `{"error":{"type":"InvalidToken","group":"AUTH"}}`** on
`carelink.*` when a path exists but the token is missing or invalid.
`/patient/users/me` on `clcloud.*` behaves identically to `pde/v3` — 403
with the same body — and so does `/patient/monitor/data` and
`/patient/m2m/links/patients`, which is why the table marks them 403
rather than 401. So for this row the honest statement is "reachable, but
not by this host", not "exists and is token-gated".

This row was corrected **twice in the wrong direction** and is recorded
that way on purpose: the original 2026-10-08 probe returned 403, the
research note then recorded 401, and a later review round "corrected" the
doc from 403 (right) to 401 (wrong) by trusting the note. It is marked
VERIFIED because it was re-probed, not because four rounds agreed on it.

**Inferred, not verified:** the claim that `clcloud.*/patient/connect/data`
is a drop-in alternative to the `carelink.*` host for an EU account. xDrip+
moved both data endpoints to `clcloud.minimed.eu` unconditionally
(third-party source, PR #3859) on the report that the old cloud data
endpoint no longer works outside the US. Both hosts answer 401
unauthenticated, so nobody with EU credentials has confirmed it. On this
branch the legacy `connect/data` fetch tries **both** hosts — configured
host first, sibling second, via `dataHostCandidates()` in
`src/carelink/urls.ts` (the URL-builder pair `connectDataCandidates()`
maps that host list to full URLs) — taking the first 200 with a non-empty
body; an empty body never ends the loop. A throw from one candidate does
not abort it either, and when every candidate has failed the error that
is re-thrown is the configured host's — so an empty body from the sibling
host must not mask a recorded failure from the configured host. Which
host actually carries EU data is still a **November validation item**,
not a finding.

A host is only a valid *sibling* candidate when it is recognisably
`carelink.*` or `clcloud.*` on `minimed.eu`/`minimed.com`; an operator
pointing `MMCONNECT_SERVERNAME` at their own reverse proxy yields no
sibling and keeps the single-host behaviour.

### The three live namespaces

Three conventions are simultaneously live and they differ only in the
**identity** leg:

1. **This bridge (and xDrip's legacy path)** — `carelink.minimed.{eu,com}/patient/*`
   for metadata, `clcloud.minimed.{eu,com}/connect/carepartner/v{N}/display/message`
   for data.
2. **xDrip's current `cloudServer()`** — `clcloud.minimed.{eu,com}/patient/*`
   (third-party client choice, not a Medtronic recommendation).
3. **The official CareLink app** — `carelink.minimed.{eu,com}/api/carepartner/v2/*`
   for identity, which is what the discovery document declares as
   `baseUrlCareLink`, plus the same cumulus `display/message` data leg.

The hybrid `/api/carepartner/v2/patient/*` 404s. **Unverified:** which
namespace actually returns data with a valid token — both answer 401
unauthenticated, and the question cannot be settled without credentials
(see [ROADMAP.md](../ROADMAP.md) for the cheap authenticated checks).

### Region naming: three names, two tenants

The non-US tenant is spelled differently by every source that mentions
it:

| Source | Value |
|--------|-------|
| discovery `CP[].region` | `US` / **`EU`** / `CLINICAL` |
| country-settings `region` | **`OUS`** (GB also reports `bgUnits: MMOL_L`) |
| SSO config `client.audience` | `carepartner.patient.us` / **`carepartner.patient.ous`** / `carepartner.patient.cl` |

`EU` and `OUS` are the same tenant under two names. `MMCONNECT_SERVER=EU`
and `resolveServerName()` in `src/carelink/urls.ts` match the discovery
naming, which is consistent — but anyone reading a country-settings or
SSO response will see `OUS` and may not connect the two.

**Do not read that `bgUnits` parenthetical as a units claim.**
Country-settings `bgUnits` is a **per-country display preference**, not
the account's unit (**VERIFIED live 2026-10-09**): AU, GB, IE, NL and NZ
report `MMOL_L` and the US reports `MG_DL`, but **DE and FR report
`MG_DL`** despite being mmol/L countries — re-probed with `language=de`,
so it is not a language artifact. The account's real unit comes from the
**data payload**, which is why `src/transform/index.ts` reads
`data.bgunits ?? data.bgUnits` and never consults country settings. The
v0.2.0 mmol/L conversion therefore keys off what CareLink actually sends,
not off which country the operator is in.

### Unauthenticated endpoints

Two `/patient/*` paths answer **200 without any authentication** on
`carelink.*` (issue #79):

- **`/patient/countries/settings?countryCode=XX&language=YY`** — the
  bridge already relies on this: it is where `blePereodicDataEndpoint`
  (the BLE data path) comes from. Verified 200 unauthenticated.
- **`/patient/configuration/system/personal.cp.m2m.enabled`** — returns
  `{"value":"true"}`. Nearby siblings
  (`personal.cp.m2m.mobileEnabled`, `personal.device.ble.enabled`,
  `personal.cp.uploaderAllowed`, `personal.cgm.ioxEnabled`) all 404, so
  it is one specific exposed key, not a wildcard. Host-specific:
  `clcloud.*` 403s the same path.

**The bridge must not treat a 401 on either of these as fatal — it does
not call `/patient/configuration/system/*` at all**, and there is no
bridge need for it. The value is a feature flag, not patient data. The
only reason it matters is that the namespace does not enforce auth, so
a future key with a sensitive value would be exposed the same way; it
is worth re-probing, not wiring into the fetch loop.

### Device identification

A CareLink data response identifies the device three ways:
`medicalDeviceFamily` (older endpoints), `deviceFamily` (`monitor/data`),
and the model numbers `deviceModel` / `sensorModel` — the last with the
sentinel `"NO_SENSOR"` meaning "no sensor attached". *(Corrected 2026-12-15:
the **live patient payload carries neither model field**. It carries
`modelNumber` (e.g. `MMT-1885`), `sensorProductModel` (e.g. `SKU-`) and
`pumpModelNumber` instead, so `deviceIdentity()` falls back through those three
after `deviceModel`/`sensorModel`. See the research-deltas block above and
areas [CQ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cq-sensormodel-payload/FINDINGS.md),
[CZ](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-cz-devicemodel-live/FINDINGS.md)
and [DO](https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/2026-12-15-area-do-pumpmodelnumber-reader/FINDINGS.md).)* The **Nightscout
side of the bridge never sees the model fields**: `src/transform/index.ts`
reads only the `*Family` strings. The model fields are used for one thing
only — deciding whether the account needs the BLE data endpoint — and
`CareLinkData` does not even declare them (they arrive through its index
signature and are narrowed in one place, `deviceIdentity()` in
`src/carelink/client.ts`).

The model numbers below come from **Medtronic's own portal bundle** (a
public asset, no auth) and are recorded so nobody has to re-derive them:

| Model codes | Device |
|-------------|--------|
| `MMT-1880/1881/1882` | 770G |
| `MMT-1884, MMT-1884XCU, MMT-1885, MMT-1885XCE, MMT-1886, MMT-1886XCE, MMT-1886XCF` | **780G** — in use with a 780G + Instinct since 27 Nov 2026 |
| `MMT-7841` | Guardian 4 Sensor |
| `MMT-5120` | Simplera Sync |
| `MMT-5420` + SKUs 78893/78953/78955/78957/78959/78960-01 | Instinct Sensor |
| SKUs 78954/78956/78958-01 | Instinct Go |
| `MMT-8200`/`8201`, `MMT-6500`/`6501`, `MMT-8400`/`8401`, `gm4_snapshot` | Guardian 4 / Simplera **systems** + the guardian-4 sentinel — **INFERRED** from Medtronic's portal bundle, **not** a wire observation |
| `CSS-7200/7201` | Guardian Connect |
| `MMT-8062/8063/8082-8085` | "Minimed Flex" (previously unseen family) |
| `MMT-1906/1907/1908`, `MMT-8162/8163` | NMX7, NMX8 |

**Do not hardcode these model numbers as the authoritative list.** The
live `deviceModelMapping` / `deviceToFamilyMapping` the vendor's own
client fetches at runtime is server-driven, so any static table —
including the bridge's `BLE_DEVICE_MODELS` prefix list — is a fallback
for when only the family or model string is available.

**Unverified (from the vendor bundle, not from a live wire payload):**
the portal defines `SIMPLERA_SYSTEM = "Simplera™ system"` — a
mixed-case display string — and the family value may arrive on the wire
as either the display string or the enum key. `isBleDevice()` therefore
normalises both sides (uppercased, non-alphanumerics stripped) before
matching, which makes the match lenient on purpose: `"Simplera™ system"`,
`"SIMPLERA_SYSTEM"` and `"simplera"` all match. The specific shape the API
sends cannot be settled without a token.

### Reports API (unverified, token-gated) — NOT YET ACHIEVED

**Status: NOT YET ACHIEVED. Not integrated. Not reachable without a
token.** Recorded here because it is the most promising lead for the
780G fixture work that live pump data now supersedes.

`commoncore.medtronic.{eu,com}` serves a reports API
(`reports-broker/v1/ocl`, `reports-metadata/v1/ocl`) with CSV and PDF
output over the same account. The report catalogue is discoverable
without a token: country-settings advertises `supportedReports` — 11 codes
for GB/DE/IE/NL/**AU** and 10 for US/FR/NZ (`INSULIN_ASSESSMENT` is the one
that varies; AU carries it, so it is not a plain EU/rest split) — and
the vendor's portal bundle enumerates **14** report-type enum members
(Dashboard, EpisodeSummary, Adherence, SensorAndMeterOverview, Logbook,
DeviceSettings, DailyDetails, AssessmentAndProgress, WeeklyReview,
BolusWizardFoodBolus, InsulinAssessment, DataTable, PatientDashboard,
SettingsHistory — verbatim from the portal bundle's enum). The last three —
`DATA_TABLE`, `PATIENT_DASHBOARD`, `SETTINGS_HISTORY` — are the three with no
`supportedReports` counterpart. How far the portal's enum maps onto the
deferred fixture items is **INFERRED** and is tracked in the
[v0.2.0 maintenance note](../ROADMAP.md).

Verified live: the host resolves and is gateway-gated — unauth 403, a
bearer-less request to the portal's own `/hcp/configuration/public/*`
returns 412, and an invalid bearer returns a clean JSON refusal. The
portal's public JS bundle also ships a hardcoded key present in the
vendor's public bundle, tracked privately; that value is **not**
reproduced in this repository.

Vendor-side detail — the brokers, the AWS gateways behind them, and the
CloudFront origin failure on the metadata broker — is mapped in the
research repo's
[admin portal & reporting page](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/07-admin-portal-and-reporting.md),
with the credential-handling posture in its
[security findings page](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/08-security-findings.md).

If it is ever integrated it must stay **opt-in and off by default** —
this is a second, much larger data surface than the fetch loop and
should not be pulled on every cycle.

## The data model

### From CareLink to Nightscout

```
CareLinkData (src/types/carelink.ts)
  │
  ├── sgs[]          ──transform──▶  NightscoutSGVEntry[]  ──POST──▶  /api/v1/entries.json
  ├── lastSG         ──transform──▶  (folded into entries)
  ├── lastSGTrend    ──transform──▶  trend number on entries[0]
  ├── medicalDeviceFamily, battery, reservoir, etc.
  │                  ──transform──▶  NightscoutDeviceStatus[]  ──POST──▶  /api/v1/devicestatus.json
  ├── lastAlarm      ──transform──▶  NightscoutLastAlarmAnnotation
  │                                    on the device status entry
  ├── activeInsulin  ──transform──▶  pump.iob on the device status entry
  ├── therapyAlgorithmState
  │                  ──transform──▶  pump.autoMode on the device status entry
  │                                    (shieldState, plgmState, suspendFired)
  └── markers[]      ──transform──▶  NightscoutTreatment[]  ──POST──▶  /api/v1/treatments.json
                                       (Meal Bolus / Correction Bolus /
                                        Carb Correction / BG Check)
```

The full mapping is in `src/transform/index.ts`. Notable details:

- **mmol/L detection.** `transform/index.ts` detects
  `bgunits`/`bgUnits` of `MMOL_L` (case-insensitive) and converts
  `sg` to mg/dL at the SGV assignment site
  (`Math.round(sg * 18.0182)`). Without this conversion, a mmol/L
  account flowing into Nightscout is interpreted as mg/dL by
  downstream looping clients (Loop, xDrip, AAPS) and over-delivers
  insulin. This is a load-bearing safety property; the conversion
  is unit-tested in `test/transform.test.ts`.
- **Trend mapping.** CareLink trend strings (`UP_DOUBLE`, `UP`,
  `FLAT`, `DOWN`, `DOWN_DOUBLE`, `NONE`, etc.) map to Nightscout
  trend numbers (1–7) in `src/transform/trend-map.ts`. The
  `NONE → {trend: 4, direction: 'Flat'}` case matches the
  convention used by xDrip and nightscout-connect.
- **Pump-clock offset.** `src/transform/pump-offset.ts` rounds
  the pump-clock / server-clock difference to the nearest 15
  minutes. Real-world UTC offsets are all multiples of 15 minutes
  (+05:30 India, +09:30 central Australia, +05:45 Nepal, -03:30
  Newfoundland); the quarter-hour rounding supports those zones
  while still absorbing up to ±7.5 minutes of pump clock drift.
  The previous whole-hour rounding skewed SGV timestamps by up to
  30 minutes for users in those zones. There is a regression
  test pinning the new behaviour in `test/pump-offset.test.ts`.
- **Last alarm.** `src/last-alarm.ts` converts the most recent
  CareLink alarm into a `NightscoutLastAlarmAnnotation` on the
  device status entry. All 73 vendor codes are tiered into four
  severities — `stop_using_pump`, `delivery_stopped`, `attention`,
  `other` (the `attention` tier shipped in v0.4.0 so a battery
  reminder stops claiming "Delivery stopped") — read from
  the vendor's own parser table and pinned by `test/alarm-vendor-table.test.ts`
  against `test/fixtures/alarm-code-map.json`. **Three** of the four tiers
  (`stop_using_pump`, `delivery_stopped` *and* `attention`) go to `console.warn`,
  always-on irrespective of verbose mode; only `other` is routed through
  the verbose logger. There is no alarm relay to Nightscout's
  `/api/v1/treatments.json`: the safety test scopes that ban to alarms
  rather than to the endpoint, because treatments are now legitimately
  posted from `markers[]`.

### Stale-data threshold

`transform/index.ts` declares `STALE_DATA_THRESHOLD_MINUTES = 20`.
If the most recent SGV in the CareLink payload is older than that,
the data is not uploaded — Nightscout would otherwise show a flat
"last reading 45 minutes ago" trace that isn't useful for looping
decisions.

**Legacy age is measured as `currentServerTime − lastMedicalDeviceDataUpdateServerTime`.**
That distinction is load-bearing and was wrong once: `currentServerTime` is the
only field that answers "what time is it now", and it is honest to roughly
100 ms (measured against three consecutive fetches on a live 780G, 2026-11-29).
`lastConduitUpdateServerTime` cannot be used for it — that is the moment the
conduit last uploaded, i.e. the DATA's own timestamp, so on an offline pump the
difference is ~0 and every payload looks maximally fresh. Measured before the
fix: a payload two hours old was accepted against a 20-minute threshold.

**The v13 `display/message` route omits the device-update clock**, so when
`sMedicalDeviceTime` is absent too (the v13 shape) both `transform()` and the
fetch-layer `payloadAge()` age the payload from its **newest reading** relative
to `currentServerTime`. A legacy half-clock payload (`sMedicalDeviceTime`
present, `lastMedicalDeviceDataUpdateServerTime` absent) is still skipped: its
reading times need the pump offset and must not be measured raw. A future-dated
reading is not stale under the one-sided rule; its skew is reported separately
and `/healthz` degrades rather than treating it as fresh.

**When `currentServerTime` is absent the check is SKIPPED**, and `stale` is left
`undefined` rather than `false`. Both available substitutes are worse than
admitting the age is unknown: the conduit pair is the no-op above, and the local
clock makes every historical fixture and replayed capture read as decades stale.
"Not measurable" is reported as such, never as fresh and never as stale.

The threshold is a constant, not a config var, because
changing it is a behaviour change that should go through code
review.

### The stale watchdog is a SEPARATE mechanism — do not conflate them

The gate above covers one condition: the payload CareLink served is itself old.
It applies on the legacy clock pair and, since #338, on the v13
`display/message` route: v13 carries `currentServerTime` but no device-update
clock, so both the gate and fetch-layer `payloadAge()` age it from its newest
reading. A shape with no usable clock (no `currentServerTime`, or a legacy
half-clock carrying `sMedicalDeviceTime`) is skipped as unmeasurable rather than
called fresh or stale.

Two further conditions are the watchdog's job (`src/stale-watchdog.ts`):

1. every fetch is failing, so no payload arrives at all;
2. every fetch SUCCEEDS and upstream still stops publishing — the 2026-12-02
   incident, where CareLink answered ~1700 polls with a complete 288-slot
   payload while the newest reading stayed 35 minutes old.

The second is why `decideStale()` takes the newest **reading** timestamp as well
as the last successful fetch, and reports the older of the two. A fresh fetch of
a stale reading is a stale feed. Omitting that argument silently restores the
defect — the parameter is optional only for compatibility, and every real caller
must pass it.

For the operator-facing view of these failure modes, see
**[OPERATIONS.md](./OPERATIONS.md)**.

## Error and retry semantics

There are four independent error-handling modules:

| Module | Responsibility | Key export |
|--------|----------------|------------|
| `src/carelink/client.ts` `authenticate()` | Token refresh on 401; the `forceRefresh` flag survives successive 401s. A 403 means route-not-served and fails fast without rotating the refresh token. | `(private) authenticate(forceRefresh): Promise<boolean>` |
| `src/retry-policy.ts` | Status-aware retry classification (fail-fast for permanent 4xx, `Retry-After` for 429, jittered backoff for 5xx and transport). | `decideRetry(error, options): RetryDecision` |
| `src/refresh-failure.ts` | Distinguishes permanent Auth0 refresh failures (HTTP 400 + `invalid_grant` / `invalid_client`) from recoverable ones (5xx, 429, transport, local-disk). | `isPermanentRefreshFailure(error): boolean` |
| `src/circuit-breaker.ts` | Closed/open/half-open breaker over consecutive fetch failures: opens after the threshold, short-circuits while open, allows one probe after the cooldown. | `CircuitBreaker` |

The 401 path is short-circuited before `decideRetry` so the existing
`forceRefresh` cycle still runs; a 403 is treated as route-not-served (the
`urls.ts` probe table answers 403 for unserved versions) and fails fast with
its status preserved rather than burning a token rotation. The token file is
deleted only on a **permanent** refresh failure; recoverable
failures retain the file so the next fetch cycle can re-attempt
refresh. This avoids the failure mode where a transient CareLink
5xx (or a local disk full) deletes the token file and forces a
manual `npm run login`.

The retry policy itself is documented in
[ADR 0001](./adr/0001-status-aware-retry-policy.md).

## Token storage

`logindata.json` contains the OAuth tokens. With those tokens, any
local user on the host can act as the operator against CareLink.

The write path is `writeLoginDataAtomic()` in
`src/carelink/token.ts`. It:

1. Opens a temp file with `O_CREAT | O_EXCL | O_WRONLY` and
   `mode(0o600)`. The mode is set at `open()` time — no
   `chmod-after-create` window.
2. Writes the JSON, `fsync()`s, then `fs.rename()`s the temp file
   over the destination. `rename` is atomic on POSIX; the
   destination either holds the previous tokens or the new ones,
   never partial.
3. **Cannot write *through* a symlink, by construction rather than by
   refusal.** The temp file is created with `O_EXCL` (so a planted
   `logindata.json.tmp` symlink fails the open instead of being written
   through), and the final `fs.renameSync()` **replaces the destination
   directory entry** — it does not follow it. A symlinked
   `logindata.json` is therefore swapped for a fresh regular `0o600`
   file, and whatever the link pointed at is left untouched. The write
   does not error out and does not log; the protection is the rename
   semantics. (Verified by replicating the exact syscall sequence:
   after the rename the victim file still holds its original bytes and
   the destination is no longer a symlink.)

   `state.json` is the one path that *does* refuse outright:
   `savePersistentState()` in `src/persistent-state.ts` `lstat`s the
   destination and throws on a symlink. The token path relies on
   `rename` instead, so do not describe the two as the same mechanism.

The read path (`loadLoginData`) calls
`tightenLoginDataIfLoose()` to bring pre-existing loose files
(mode `0o644` written by an older version) up to `0o600`. It
`lstat`s first and **returns without chmod-ing** if the path is a
symlink, so it never tightens (or touches) a link target. This is
idempotent and runs every load, so an upgrade from a pre-fix
version is closed without a one-shot migration step.

The full threat model and the alternatives considered are in
[ADR 0003](./adr/0003-atomic-token-write.md).

## Configuration

`src/config.ts` loads environment variables into a typed
`Config` object. The operator-facing settings are documented in the
[user guide's settings table](../USER-GUIDE.md#settings).

Exactly two CareLink knobs bypass the typed `Config` — they are read
**directly** from the environment, so do not look for them in
`src/config.ts`: `MMCONNECT_SERVERNAME` (read in
`src/carelink/client.ts`, which is where an operator-pinned hostname
resolves to a `serverName`) and `MMCONNECT_SERVER` (read in
`src/carelink/client.ts`, `src/main.ts`, `src/login.ts` **and
`src/doctor.ts`** — the paragraph's whole purpose is to stop a
contributor looking in `config.ts`, so the list has to be exhaustive).
`MMCONNECT_COUNTRYCODE` / `MMCONNECT_LANGCODE` do **not** bypass it:
they are first-class `Config` fields (`countryCode` / `language` in
`src/types/config.ts`, loaded in `src/config.ts`), and
`src/carelink/client.ts` only re-reads the same env vars as a fallback
for a directly-constructed client, with the same defaults.

Two non-obvious loaders in `src/config.ts`:

- `readEnv` falls back to `CUSTOMCONNSTR_<KEY>` and
  `CUSTOMCONNSTR_<key>` (lowercased). This is an Azure-style
  fallback that lets the bridge run on Azure App Service without
  the operator setting env vars directly. Documented in the
  source; if you're a new contributor wondering why a config
  var works in prod but not locally, this is why.
- `WEBSITE_HOSTNAME` is read as `nsHost` (a separate input from
  `NS`, which becomes `nsBaseUrl`). The Azure App Service
  convention is to inject the site hostname as
  `WEBSITE_HOSTNAME`; the bridge respects it.

## Test architecture

The suite is **79 files / ~1,272 tests** in `test/`, one per source module plus the
cross-module files (`client-circuit.test.ts`, `stale-data.test.ts`,
`integration.test.ts`) that pin behaviour which only exists in the
wiring. The test runner is `vitest run` (CI's `ci` job runs the matrix on
Node 22 and 24 — Node 20 was dropped on 2026-11-13; see
[ADR 0007](./adr/0007-node-20-plus-only.md)). A separate `macos` job builds the
artefact and runs `scripts/verify-dist.mjs` plus `test/atomic-write.test.ts` on
a non-Linux host, because the atomic-write bugs were platform-specific.

| Test file | What it covers |
|-----------|----------------|
| `alarm-severity-vs-vendor-text.test.ts` | Every alarm code's text and severity checked against the vendor's own i18n bundle; the 10 codes whose string says "Delivery Stopped" must be `delivery_stopped`, and a battery reminder must not be |
| `alarm-vendor-table.test.ts` | Every one of the vendor's 73 alarm codes is tiered, read live from `test/fixtures/alarm-code-map.json`; no invented codes; a hand-edit to either side fails |
| `atomic-write.test.ts` | Token file open flags, mode, symlink handling, crash safety, read-path tightening |
| `auto-mode-diagnostics.test.ts` | `CARELINK_DATA_PATH=auto` surfaces the *new* route's failure while re-throwing the legacy error with `response.status` intact |
| `ble-detection.test.ts` | PR #2 family fallback; case-insensitive + normalised family match; `deviceModel`/`sensorModel` prefix table; `NO_SENSOR` sentinel |
| `ble-payload-shape.test.ts` | A BLE payload with `medicalDeviceFamily` absent (#111) does not throw and names the device from `deviceFamily` |
| `bundle-subcommands.test.ts` | The single-file bundle runs each subcommand exactly once, and `--help` runs none — a property of the built artefact, so it executes the real bundle and skips (loudly) when `dist-bundle/` is stale |
| `circuit-breaker.test.ts` | `CircuitBreaker`: issue #9 defaults (5 failures / 60s cooldown), opens on the Nth consecutive failure, one open log per trip, success resets, persisted-state restore (garbage ignored), custom threshold/cooldown |
| `client-circuit.test.ts` | `CareLinkClient` circuit wiring: opens after 5 consecutive failures and short-circuits the 6th, success resets the counter, restores circuit state from persistent storage |
| `clock-drift-annotation.test.ts` | `clock_drift_minutes`: present and non-zero only off the quarter-hour grid, absent (not zero) when there is no device clock or no drift |
| `config.test.ts` | `loadConfig()` env→behaviour mapping (zero direct coverage before #89), incl. the `CARELINK_QUIET` coercion table and safety defaults |
| `cumulus.test.ts` | Cumulus data-plane helpers: base-URL derivation from discovery, `unwrapDisplayMessage`, `CumulusHttpError` |
| `data-host-fallback.test.ts` | Dual data-host candidate order, empty-body handling, error precedence per host (#73/#74) |
| `data-path-guard.test.ts` | Structural guard: no module computes a `logindata.json` / `state.json` path by hand — every consumer must import the shared helper |
| `data-paths.test.ts` | `siblingDataFile()` resolves one path for all four call sites in a compiled build, and keeps the data file beside the `.mjs` in the bundle (never the filesystem root) |
| `device-family-vocabulary.test.ts` | The published 16-family vocabulary audited family by family; every entry has a stated reason, including the ones `isBleDevice()` deliberately rejects |
| `discovery.test.ts` | Discovery URL builder + app-version pin; `certificates[]` tripwire |
| `doctor.test.ts` | `npm run doctor`: config, discovery pin, region cross-check, cumulus track, Nightscout reachability/secret, and `--deep`'s authenticated rows — token, `/users/me` role + account country, real `display/message` (names 204/206 and the answered generation), newest-SGV age, and the throwaway Nightscout write/read/delete cycle |
| `dst-drift.test.ts` | DST behaviour of the pump-clock offset: a ±60 min shift rounds exactly, never to :30 |
| `endpoint-candidates.test.ts` | Carepartner data endpoint version list |
| `filter.test.ts` | Recency filter (forwards a whole window, not a high-water mark — ADR 0012) |
| `force-refresh.test.ts` | `authenticate()` return value + successive-401 regression |
| `integration.test.ts` | 429 + `Retry-After`, 404 fail-fast wiring |
| `last-alarm.test.ts` | Severity mapping, "never silent drop", and the scoped absence guard on alarms reaching treatments |
| `logger.test.ts` | Redaction contract in both `pretty` and `json` formats (zero direct coverage before #88) |
| `login-errors.test.ts` | Named error, `selectAuth0ConfigUrl` helper, and the cumulus-track gate (#75) |
| `metrics-observability.test.ts` | The counters that could not move before #134: `carelink_data_age_seconds`, `carelink_upload_failures_total{endpoint,reason}` with its closed label sets, the `carelink_stale` gauge, and `classifyUploadFailure` mapping a 0-stored error to `discarded` |
| `metrics-upload-labels.test.ts` | Per-endpoint metric labels for all three upload targets — the two-way `includes('entries')` test silently counted treatments as devicestatus |
| `nightscout-conformance.test.ts` | What Loop and Nightscout actually read: `timestamp` on every treatment (Loop discards the treatment without it), `units` on BG Check, `pump.status.suspended` as a boolean (the one suspend field `pump.js` renders), and a 24-hex devicestatus `_id` |
| `observe-server.test.ts` | Opt-in loopback observability server: `/healthz` JSON, `/metrics` exposition with the `carelink_circuit_open` gauge, both endpoints reflect an open circuit, 404 on unknown paths |
| `offset-sanity.test.ts` | The 26 h pump-offset bound: a plausible shift is applied, a clock fault beyond it is not |
| `payload-census.test.ts` | `payloadCensus()` against a predicted 780G payload, plus the shipped shield/PLGM/alarm vocabulary constants |
| `payload-gate.test.ts` | The fetch-loop gate accepts v13 `display/message` (no `lastMedicalDeviceDataUpdateServerTime`) — it previously rejected the payload `transform()` turned into 2 entries + 1 devicestatus + 1 treatment |
| `persistent-state.test.ts` | `state.json` persistence: fresh default when the file is missing, tracked fields round-trip, mode 0600 write + read-path tightening, default on corrupt / wrong-shape input, no `.tmp` sidecar left behind, symlink refusal |
| `poll-cycle.test.ts` | The poll step's decisions: a critical alarm logged and annotated on a payload the staleness gate refused (#321), a trend arrow never attached to a non-newest slot for every sentinel spelling (#313), the LGS onset re-emitted after a failed treatment POST (#310), only the rows Nightscout ECHOED committed (#316), and a changed alarm forwarded at a frozen device clock (#320) |
| `pump-offset.test.ts` | Quarter-hour offset rounding (regression for whole-hour skew) |
| `refresh-failure.test.ts` | Permanent vs recoverable refresh failure classification |
| `retry-policy.test.ts` | Status-aware retry: fail-fast, `Retry-After`, jittered backoff |
| `sensor-duration-units.test.ts` | Both wire spellings for sensor time REMAINING (`*Hours` legacy vs `*Minutes` v13) converted to Nightscout's hours — a 60× error would be a lie in a medical field |
| `stale-data.test.ts` | Stale-data webhook: fires past the threshold, silent within it, once per stale period, recovers on the next successful fetch; graceful-shutdown SIGTERM flag + second-signal force-exit |
| `stale-gauge-tracks-watchdog.test.ts` | `carelink_stale` moves on the watchdog path (every fetch failing) as well as the stale-payload path, via the real `decideStale()` |
| `transform.test.ts` | SGV + devicestatus transform, mmol/L conversion, trend mapping |
| `treatment-idempotence.test.ts` | One physical meal produces one row across polls with a drifting, non-slot-aligned anchor; the `_id` and `created_at` are stable, while genuinely distinct boluses at one slot stay separate |
| `treatments.test.ts` | `markers[]` → treatments: deterministic anchor/`_id`, slot arithmetic, marker→event type mapping, dedupe-stable re-send |
| `trend-map.test.ts` | CareLink trend string → Nightscout trend number, transcribed from `cgm-remote-monitor`'s `DIRECTIONS` and cross-checked against xDrip |
| `upload-response.test.ts` | Nightscout answers 200 while discarding a payload; the response count, not the status, is the success signal |
| `urls.test.ts` | `buildUrls` shape, data-host candidates, unknown-server single-host behaviour |
| `user-info-shape.test.ts` | A 200 from `/patient/users/me` carrying HTML / `[]` / `null` / an error body fails **legibly** instead of returning `{}` as success |
| `username-source.test.ts` | `accountUsername()` prefers server-reported username over `.env` |
| `zoned-reading-time.test.ts` | CareLink wall-clock strings are bound to the payload's `clientTimeZoneName` **when the payload's clock anchor is absolute** — identical instants under any `TZ` (#307). ⚠ When the anchor is *itself* zoneless the old host-bound parse is deliberately kept, because the two offsets cancel; that case was never wrong in a way a user could observe. |

### Fixture strategy

`test/fixtures.ts`, `test/samples.ts` and the JSON in
`test/fixtures/` are the only test fixtures. The convention:

- `fixtures.ts` exports `data(overrides?)` — a function that
  returns a fully-populated `CareLinkData` object. Tests that
  want a "normal" payload call `data()` and then override the
  field under test. The base payload is the historical paradigm
  reference data (2015) carried in the upstream test suite.
- `samples.ts` exports specific named scenarios
  (`missingLastSgv`, `withTrend`) that test the production
  guards around edge cases. The `missingLastSgv` fixture has a
  trailing `sg: 0` entry that the production code must drop
  (real CGM sensors occasionally emit a zeroed reading on
  disconnect); the test pins the drop.
- `fixtures/alarm-code-map.json` is the vendor's own 73-code alarm table,
  vendored from the research repo (area DP, 2026-11-11) so the alarm suite
  is self-contained. It is imported by `alarm-vendor-table.test.ts` — the
  one fixture that is *data to be held to*, not a payload to shape.

### What is NOT unit-tested

The CareLink HTTP calls themselves are not unit-tested. The
bridge's tests run against the local code, not against
`carelink.minimed.eu`. Real-data testing requires a CareLink
account with a connected pump (see
[CONTRIBUTING.md](../CONTRIBUTING.md#testing-with-real-carelink-data));
the project does not have a CI fixture for it, and the maintainer
does not have continuous access to a real pump to build one.

This means **a regression in the CareLink API shape is not
caught by the test suite**. The bridge's response is to add a
new `test/samples.ts` entry when a regression is reported, with
a sanitised real-payload fixture. Of the 780G payload items that were
once listed as uncovered, **`markers[]` → treatments and
`therapyAlgorithmState` → `pump.autoMode` shipped in v0.3.0** — recovered
from the vendor's own client parser, so they are covered by
`treatments.test.ts`, `auto-mode-diagnostics.test.ts` and
`payload-census.test.ts` against *modelled* payloads, not captured ones.
Still genuinely uncovered and tracked in [ROADMAP.md](../ROADMAP.md):
multi-patient fan-out. (The `limits[]` BG-target schedule shipped in v0.5.0 as
`devicestatus.carelink.bgTargets`, covered by `test/bg-targets.test.ts`.) The NGP-tier alarm
**display strings** were listed here as *"blocked on a token, not a pump"* —
**corrected 2026-11-13: they were never token-gated.** They are one
unauthenticated `GET` of `{base.uri}/ocl/{version}/i18n/ui/app/en.json`
(137,123 B, sha256 `a6b8180b…`), and this bridge now tiers alarms against the
vendor's own strings in `src/last-alarm.ts`.

## How to add a regression test

1. Find the source file the bug is in. If the test belongs to a
   new module, create a new `test/<name>.test.ts` following the
   one-file-per-module convention.
2. If you need a `CareLinkData` shape, build it with
   `data(overrides?)` from `test/fixtures.ts` or add a named
   scenario to `test/samples.ts`.
3. The test must defend an **observable contract**. "It doesn't
   throw" is not a contract; "it returns `false` for permanent
   refresh failures" is. Tests that pin a specific bug fix
   should reference the bug in the test name or in a comment.
4. The test must be deterministic. No real network, no real
   filesystem outside the temp dir, no real timers.
5. Run `npm test` and `npm run typecheck` to verify. (`npx tsc --noEmit`
   alone does **not** cover `test/` — see #87.)

## How to add a new feature

1. Open an issue first. The CONTRIBUTING.md policy is "no scope
   creep in PRs" — a feature is a separate PR from a bug fix
   is a separate PR from a refactor.
2. The PR description should answer:
   - What does this PR do? (one paragraph)
   - What is the observable contract? (what does the user see?)
   - How was it tested?
   - Does it diverge from upstream `domien-f/carelink-bridge`?
     (See [CONTRIBUTING.md](../CONTRIBUTING.md).)
3. If the feature is a new capability that requires a new
   runtime dependency, update [ADR 0005](./adr/0005-dependency-minimalism.md)
   in the same PR. The dependency count is the contract.
4. If the feature is a new architectural choice (e.g. a new
   failure-handling policy, a new login strategy), write a new
   ADR in `docs/adr/`. Cross-link from the relevant existing
   ADR if the new one supersedes it.

## Where to look next

- [USER-GUIDE.md](../USER-GUIDE.md) — install, configure, run,
  troubleshoot.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — workflow, scope rules,
  release process.
- [SECURITY.md](../SECURITY.md) — threat model, how to report a
  vulnerability.
- [ROADMAP.md](../ROADMAP.md) — what's shipped, what's gated on
  what, what's out of scope.
- [CHANGELOG.md](../CHANGELOG.md) — version history with PR
  references.
- [deploy/README.md](../deploy/README.md) — Linux deployment
  runbook (systemd, Nightscout + cloudflared).
- [docs/adr/](./adr/) — architectural decision records.

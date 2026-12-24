# Validation day — first real Instinct / 780G account

> **⚠ SUPERSEDED BY EVENTS, 2026-11-27 — read this first.**
>
> This document was written **before** the bridge had ever contacted a live
> CareLink account. That is no longer true: the bridge has been running against a
> real GB 780G + Instinct account since **27 November 2026**, and several payload
> shapes this page calls "derived from community reverse-engineering" have since
> been observed directly.
>
> Everything below is therefore a **historical record of a plan**, not a
> description of current knowledge. Where it disagrees with
> [`ARCHITECTURE.md`](./ARCHITECTURE.md), the `carelink-api-research` findings log,
> or the measured notes in `src/transform/`, the later evidence wins.
>
> The statements in this file that have been **disproven** are marked inline
> below. They are kept rather than deleted so a future reader can see what was
> believed and why it was wrong.

_Status: procedure, not a claim. As of the date above it had not been executed
against a live CareLink account._

## Why this document exists

At the time of writing, the bridge had never talked to a real CareLink account.
Every payload shape it handles was derived from community reverse-engineering and Medtronic's own
published configuration — not from an observed response. On top of that, the
sensor in scope is an **Abbott-made Instinct** (15-day wear, CE-marked for the
780G in Europe in March 2026), and there are community reports that
Instinct-era devices use a data path no third-party client implements.

So the first real fetch is a **discovery** exercise, not a smoke test. The goal
is to answer three questions and write the answers down:

1. Which family/model strings does the cloud actually send?
2. Which endpoint actually returns data for this device?
3. Does the payload shape match what `src/transform/` expects?

## Step 0a — turn the diagnostic lines on (they are OFF by default)

**Do this first, or every step below produces an empty journal.**

The three lines this document is built around — the device-identity line, the
payload census, and `GET data` — are all emitted through `logger.log()` /
`logger.info()`, and **both of those are verbose-only**. They are gated by
`CARELINK_QUIET`, which defaults to **`true`** (`verbose: !readEnvBool('CARELINK_QUIET', true)`
in `src/config.ts`; the gates are in `src/logger.ts`). So on a stock install
none of them is printed, and a reader following this procedure exactly sees an
empty journal with no error to explain it. This document did not say so until
2026-11-14 — the omission made the whole procedure inoperative.

Set it before you start:

```bash
# Foreground (npm start):
CARELINK_QUIET=false npm start

# systemd install — add the line to ~/carelink-bridge/.env, then:
systemctl --user restart carelink-bridge
```

Only the literal `false` enables verbose output: `0`, `no` and `yes` all mean
quiet, and an empty value counts as unset.

Two things to know about what you will now see:

- **`warn` and `error` lines are printed either way** — `CARELINK_QUIET` does
  not silence them. So a journal with warnings but no `info` lines is the
  expected look at the default setting, not proof the fetch never ran.
- **Verbose mode logs the full upload payload** (every glucose value) and the
  identity line unredacted. Turn it back off (`CARELINK_QUIET=true`, or remove
  the line) when validation day is over.

The device-identity and census lines are also deduped on payload *shape*, so
each distinct shape prints once, not once per 5-minute fetch.

## Step 0b — credential-free checks

```bash
npm ci
npm run typecheck
npm test          # expect 614 passing across 43 files
npm run doctor
```

`doctor` is credential-free for the CareLink reachability check. Note what that
check is worth: it prints "Discovery endpoint reachable (EU region)" whenever
the host answers HTTP 200, and both hosts answer 200 for anyone — so it proves
the endpoint is up, **not** that your region is right (the `isUS` split only
selects a hostname, ADR 0002). Nightscout checks need `NS` and `API_SECRET` set.
`doctor` makes no login attempt and no data call, so it cannot tell you that
your account will fail MFA or that the data path answers 204/206.

## Step 1 — log in and let strategy 2 run

Login is three strategies in order: automated POST, Puppeteer browser, terminal
paste. Medtronic has been rolling out MFA, so **expect strategy 1 to fail and
strategy 2 to be the one that works**. That is by design, not a fault. If all
three fail, that is a real finding — file it on the placeholder issue.

## Step 2 — read the identity line FIRST

As of #111 the client logs a device-identity line on every monitor fetch, once
per distinct shape:

```
Device identity from monitor/data (patient): {"deviceFamily":"…","deviceModel":"…","sensorModel":"…"} (BLE match: yes|NO)
```

**This one line answers question 1.**

> ⚠ **That line is NOT redacted.** The bridge prints the *values* of every
> identity key it finds, and `deviceSerialNumber` is one of those keys
> (`DEVICE_IDENTITY_KEYS` in `src/carelink/client.ts`) — so a pump serial number
> appears in the log verbatim whenever CareLink sends it. The bridge already
> writes your pump serial to Nightscout server-side, so it is not a credential,
> but it is a persistent hardware identifier you should not publish.
>
> Before pasting the line into a public issue, **delete the
> `"deviceSerialNumber":"…"` pair** (and anything else you would not put on a
> public page). Paste the rest, and say that you stripped the serial.

### Step 2b — read the payload census line

Immediately after it, the same fetch logs a **payload census** — what the
response actually carried, by field name and enum token:

```
Payload census (display/message): {"present":["activeInsulin","deviceFamily",…],
  "absent":["therapyAlgorithmState","markers",…],
  "autoMode":{"shieldState":"AUTO_BASAL","shieldKnown":true,
              "plgmState":"MONITORING","plgmKnown":true},
  "markerTypes":["BG_READING","INSULIN","MEAL"],
  "counts":{"sgv":288,"markers":14}}
```

**Copy this verbatim too.** It is the single most valuable artefact of the day,
because the bridge's pump-data schema came from Medtronic's own client parser
(`carelink-api-research` area DP) — which proves what the *app* reads, never
that a pump *sends* it. The census turns that inference into an observation.

Reading it:

| What you see | What it means |
|---|---|
| `therapyAlgorithmState` in `present`, `shieldKnown: true`, `plgmKnown: true` | The auto-mode schema is real on your firmware. Nothing to fix. |
| `therapyAlgorithmState` in `present` with `*Known: false` | **A token outside the recorded vocabulary.** This is a finding, not a bug in the bridge — file it with the token value. |
| `therapyAlgorithmState` in `absent` | The object never arrives on your account. The `autoMode` devicestatus block will simply not appear, which is the correct behaviour and worth knowing before you go looking for a fault. |
| `markerTypes` includes `MEAL` / `INSULIN` | Treatments will populate. Check Nightscout for `Meal Bolus` entries. |
| `markerTypes` includes `AUTO_BASAL_DELIVERY` or `AUTO_MODE_STATUS` | Neither is mapped to a treatment — see the note above. Their shape is now observed (2026-12-15): `AUTO_BASAL_DELIVERY` markers carry `dataValues` exactly `{bolusAmount, maxAutoBasalRate}` (159/159 in a live capture) and `AUTO_MODE_STATUS` carries `{}`; what `bolusAmount` means as delivered insulin is still unestablished, so the bridge counts and logs them rather than inventing a treatment. |
| `unknownMarkerTypes` non-empty | A marker type outside the 11-token vocabulary. File the token. |
| `alarm` present with `suppressed: true` | The pump fired a code the vendor's own client refuses to name. Expected for `00-1` and `121`. |

The census is deduped on **shape**, not on counts, so it appears once per
distinct payload shape even though SGV counts change every fetch.

Interpretation:

| What you see | What it means | Next step |
|---|---|---|
| `BLE match: yes` | `isBleDevice()` recognised the family or model. The BLE endpoint is in use. | Step 3 |
| `BLE match: NO` with a family like `CC` / `NGP` / `CGM` / `GUARDIAN` | The documented-vocabulary case from #81 has bitten. Detection failed. | **Stop, do not widen the matcher yet** — Step 4 |
| `deviceFamily` absent entirely, only `deviceModel` | Family vocabulary is moot; model prefix is doing the work. | Check the model against `BLE_DEVICE_MODELS` in `src/carelink/client.ts` |
| Empty `{}` | The payload had none of the identity keys. | Step 4 |

The documented vocabulary (`GUARDIAN`, `NGP`, `CGM`, `CC` — with `CC` reportedly
covering Instinct) and the spellings the matcher accepts (`BLE…`, `SIMPLERA…`,
`CC880`, `FLEX`, plus model prefixes) may not overlap. That is the whole risk.

## Step 3 — confirm which endpoint answered

With `CARELINK_QUIET=false` from Step 0a (without it this grep matches nothing):

```bash
journalctl --user -u carelink-bridge -f | grep -Ei 'GET data|BLE endpoint|identity|connect/data'
```

Which of these appears tells you the path:

- `GET data (BLE) <url>` → the `blePereodicDataEndpoint` path worked
- `GET data <url>` with `monitor/data` → the monitor response was used directly
- `GET data <url>` with `connect/data` → the legacy fallback answered

Then check that glucose actually arrived. Nightscout wants a **hex digest** of
your `API_SECRET` in the `api-secret` header — the bridge sends SHA-512 (accepted
since Nightscout 14.2; SHA-1 is still accepted too), so derive both values from
your `.env` rather than typing them — run this from the directory holding `.env`:

```bash
NS=$(grep -E '^NS=' .env | cut -d= -f2-)
HASHED=$(printf %s "$(grep -E '^API_SECRET=' .env | cut -d= -f2-)" | sha512sum | cut -d' ' -f1)
curl -s "$NS/api/v1/entries.json?count=5" -H "api-secret: $HASHED" | jq '.[].sgv'
```

(`sha512sum` is coreutils, present on any Linux host; on macOS it is
`shasum -a 512`. The hash must be of the secret with no trailing newline —
`printf %s`, not `echo`. Either digest authenticates; SHA-512 is what the
bridge sends.)

**Zero entries with a success log is the failure mode this whole document
exists to catch.** A 200 with an empty or unusable body is not success.

## Step 4 — if detection failed, capture before changing anything

Do not widen `isBleDevice()` on a guess. Routing a non-BLE device down the BLE
endpoint is its own silent failure. Instead:

1. Save the identity line and the endpoint that answered.
2. Capture **one** full payload, redacted, into `test/fixtures/` (that
   directory exists — it currently holds `alarm-code-map.json`; create
   a new file there, do not overwrite the existing one). Strip
   `access_token`, `refresh_token`, `username`, `patientId`, and any
   serial numbers — including `deviceSerialNumber`.
3. Only then decide, with the real family string in hand, whether the fix is:
   - add the family to `BLE_FAMILY_TOKENS` (exact-token match), or
   - add the model prefix to `BLE_DEVICE_MODELS`, or
   - accept that Instinct needs a different data path entirely (see below).

## The Instinct data-path question — corrected 2026-11-08

⚠ **An earlier version of this document said Instinct "uses a Cumulus API that no
third-party client implements". That was wrong, and the correction matters.**
Full evidence: [`instinct-data-path-brief.md`](./instinct-data-path-brief.md).

What is actually true:

- **"Cumulus" is not a new API.** It is the literal key name `baseUrlCumulus` in
  Medtronic's public discovery JSON, and it has carried v11 and now **v13** — the
  same versioned base Guardian-era clients already use. There is no separate
  Instinct transport in that config.
- **A third-party client does implement it, and has since 2026-01-30.** xDrip+
  PR #4330 ("upgrade to v13 api — Support for Instinct sensors") merged with the
  Instinct box ticked, and multiple users confirmed data.
- **What broke Instinct later was a client-version gate, not a new API.** In Aug
  2026 `POST {baseUrlCumulus}/display/message` started rejecting
  `appVersion: "3.6.0"` with `206 {"message":"Upgrade application"}`. Bumping the
  body field restored data; xDrip shipped that as PR #4711 (2026-08-29).

So the work is not "implement a new transport". It is: be on `baseUrlCumulus`
v13 `display/message` and send a body `appVersion`. Both are now implemented
(`src/carelink/cumulus.ts`, `CARELINK_DATA_PATH`).

> **⚠ DISPROVEN 2026-12-04 — the `≥ 3.7` floor does not exist.** Measured against
> a live GB 780G account, `3.6.9`, `3.7`, `99.0.0` and an **absent** field all
> returned `200`. The xDrip PR cited above is a third-party observation, not this
> payload's behaviour. A `206 "Upgrade application"` means the **route** was
> retired — `baseUrlCumulus` moved — and no `CARELINK_APP_VERSION` value can fix
> it. See `src/carelink/cumulus.ts` and issue #326.

The residual risks that remain genuine:

1. **The wire family value is unverified.** Three different fields carry a family
   and the bridge has historically treated them as one:
   `deviceFamily` (`/patient/monitor/data` — zero public captures),
   `medicalDeviceFamily` inside `patientData` (reportedly `CC` for Instinct, one
   hedged secondhand source), and `lastDeviceFamily`
   (`/patient/m2m/links/patients` — reportedly `INSTINCT`). `CC` is not one of
   the 16 published family tokens. **Do not widen the matcher on this** — the
   identity log is what settles it.
2. **Legacy backends answer 200 with stale records.** Accepting the first 200
   ends the search before reaching the right backend, which is why
   `buildEndpointCandidates()` now leads with v13 regardless of what the config
   hands out. A freshness check on the result is still worth doing by hand.
3. **`blePereodicDataEndpoint` is a v6 URL in every country probed** (GB/US/NL/
   DE/IE/AU/CA, 2026-11-08) while the device is v13-era. Treat it as a fallback,
   never the default.
4. **Diagnostic probes must be read-only on the token.** Auth0 rotates refresh
   tokens and reuse detection revokes the whole family: probing locally while the
   deployed bridge refreshes from the same `logindata.json` kills the deployment.
5. **The 780G + Instinct payload shape is unconfirmed.** Every detailed published
   Instinct capture is from **MiniMed Go** (MDI/InPen), not the 780G. Behavioural
   reports say 780G works; no pasted payload exists. Do not assume the two are
   identical.

## Known-fragile spots, in order of what will bite first

1. **The legacy `connect/data` fallback can return 200 with nothing useful.**
   `hasPayload()` guards the sibling-host case, but a genuinely empty body from
   the configured host is returned as-is (deliberate — it preserves single-host
   behaviour). Watch for entries landing as zero.
2. **Pump clock offset.** `src/transform/pump-offset.ts` infers the offset by
   subtracting the server clock from the device clock, newest pair first:
   `lastConduitDateTime` minus `lastConduitUpdateServerTime`, falling back to
   `sMedicalDeviceTime` minus `currentServerTime` (the legacy pair).

   > **⚠ CORRECTED 2026-12-04.** The field is
   > `lastConduitUpdateServerTime` — `lastConduitUpdateServerDateTime` **does not
   > exist on the wire**; it is the name in some community clients. Separately,
   > `currentServerTime` is no longer considered unreliable: measured accurate to
   > ~100 ms, so the "−139 s because it is CDN-cached" note below is stale. The delta is rounded to a quarter hour and rejected
   outright if it exceeds 26 h. If SGV timestamps look skewed by whole or
   half hours, this is the suspect. `relativeOffset` is typed on `CareLinkSG`
   (#85) and is now CONSUMED as a fallback for a reading whose own time string
   does not parse, and as the PREFERRED time for markers ahead of slot
   arithmetic (#147). Measured 2026-11-29: `anchor + relativeOffset` agrees with
   the payload's own ISO `dateTime` to within +1.0 s on 288 of 288 readings and
   all 25 markers, and is poll-invariant to 0 ms, while slot arithmetic is out
   by a median of +139 s. The anchor must be
   `lastMedicalDeviceDataUpdateServerTime`; `currentServerTime` misses by
   −139 s because it is CDN-cached.
3. **Token refresh under continuous operation.** Refresh is reactive (within
   ~1 min of expiry). Whether the refresh_token survives ~30 days of uptime is
   untested.

   > **⚠ SUPERSEDED (#65, then #319).** "Any 4xx without `Retry-After`" was the
   > old rule and it was wrong in both directions: Auth0 returns 401/403 with an
   > empty body when a token is revoked, and a bare 429/408 was being read as a
   > dead credential. The current predicate deletes only on 401/403, or 400/422
   > carrying `invalid_grant`/`invalid_client`. See `src/refresh-failure.ts`.
4. **Rate limiting.** 3 retries with exponential backoff and jitter; 429 honours
   `Retry-After`. CareLink's actual limits are undocumented.
5. **`sensorModel` vs `deviceModel`.** The BLE source prefers `deviceModel` then
   `sensorModel`. If a sensor-only payload carries `sensorModel` and no
   `deviceModel`, detection depends entirely on the model prefix list.

## What to write down

Answer these on the placeholder issue after validation day:

- [ ] The `Device identity from …` line, verbatim
- [ ] Which endpoint logged `GET data`
- [ ] SGV count in Nightscout in the first hour
- [ ] Whether `BLE match` was yes or NO
- [ ] Auth strategy that worked (1/2/3)
- [ ] Any 429s in the first week
- [ ] Whether timestamps landed correctly

The first two close #81 step 1. The rest set the priority order for the
post-arrival work.

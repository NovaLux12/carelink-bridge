# Diagnosing a stalled bridge

The failure modes in this document all share one property: **the process stays
up, the logs look calm, and no data arrives.** That combination is why they cost
time. A crash is easy — systemd tells you. These are not crashes.

Written after a session that spent real hours on the 2026-12-02 incident, where
CareLink answered every one of ~1700 polls with HTTP 200 and a complete, healthy
288-slot payload while the newest reading stayed 35 minutes old.

Read this before you start changing code. Most of it is a checklist, not a story.

---

## The one distinction everything else rests on

> **A successful fetch is not fresh data.**

Every gauge, log line and health endpoint in this bridge used to answer "did the
request succeed". None of them answered "how old is the newest reading", which is
the only question that matters clinically. A bridge can be perfectly healthy at
every layer it reports on and still be delivering nothing.

When something looks wrong, ask in this order:

1. Is the **process** running? (`systemctl is-active`)
2. Is the **fetch** succeeding? (`carelink_fetches_total{result="success"}`)
3. Is the **upstream** offering new data? (`carelink_data_age_seconds`)
4. Is Nightscout **accepting** what we send? (`carelink_upload_failures_total`)
5. Is the **graph** moving? (Nightscout itself — the only ground truth)

A yes at 1 and 2 tells you almost nothing. The incident was green at both.

---

## `/healthz` and `/metrics`

Both are off unless `CARELINK_METRICS_PORT` is set. They bind loopback only.

```
curl -s "http://127.0.0.1:${CARELINK_METRICS_PORT:-8081}/healthz" | jq
curl -s "http://127.0.0.1:${CARELINK_METRICS_PORT:-8081}/metrics" | grep carelink_
```

⚠ The port above is the one **you** set. `CARELINK_METRICS_PORT` defaults to `0`,
which disables the listener entirely; `8081` is the example used throughout this
repo and in the published image. `8080` is not a default anywhere.

### Reading `/healthz`

```json
{
  "status": "ok",                 // ok | stale | degraded
  "liveness": "up",
  "lastSuccessAgeSeconds": 20,
  "staleForSeconds": null,
  "staleThresholdSeconds": 900,
  "dataAgeSeconds": 30,           // or null — see below
  "futureSkewSeconds": 0          // non-zero = the pump clock is ahead of ours
}
```

⚠ **`futureSkewSeconds > 0` forces `degraded`, and that is correct.** A reading
dated in the future has a *negative* age, which used to clamp to zero — so
`/healthz` reported a perfectly fresh feed for data whose age genuinely could not
be measured, while `carelink_data_age_seconds` climbed and the stale watchdog
disagreed with it (#308). `degraded` is the honest verdict here because the bridge
has no age to compare. It is **not** `stale`: a feed two hours ahead has not
stopped publishing, and treating it as stale would fire on every live feed behind
a fast pump clock.

The signature to look for: `"dataAgeSeconds": 0` **together with**
`"futureSkewSeconds": 7200`. A clean age with real skew means "dated ahead of
me", not "arrived this instant".

`status` is decided by the **older of two ages**: how long since the last
successful fetch, and how long since the newest reading was **accepted by
Nightscout**. Precedence is `degraded > upstream-stale > stale > ok` (#370:
a reachable host serving a frozen payload outranks plain staleness).

| Verdict | Means | Look at |
|---|---|---|
| `ok` | Both the fetch and the data are recent | Nothing |
| `upstream-stale` (#370) | CareLink answers 200 but its payload is frozen — the host is reachable (breaker closed, polling at full rate) and publishing stopped | `freezeConsecutiveStale` / `freezeMaxAgeMinutes`; nothing to restart — it backfills on recovery |
| `stale` | A fetch succeeded, but either the fetch or the data is older than the threshold | `dataAgeSeconds` — if it is far larger than `lastSuccessAgeSeconds`, upstream has stopped publishing |
| `degraded` | **No age is available** (no successful fetch yet, or no reading accepted yet) **or the circuit breaker is open** | Credentials, network, circuit state |

**`degraded` is not "a bit worse than stale".** It is the honest "I have no
opinion" state — the bridge has no age to compare against. Note it is also
returned while the breaker is open *even if the fetch worked an hour ago*, so a
bridge that has just tripped reports `degraded`, not `stale`.

⚠ **`dataAgeSeconds: null` is not zero and not fresh.** It means *unmeasurable*:
no reading has been accepted into Nightscout yet. A `200` with an empty `sgs[]`,
or a Nightscout rejecting the entries upload, produces `ok` **plus a null** —
which is why you must alert on null separately rather than treating a missing
number as a good one. The state file is restored across restarts, so "no
successful fetch ever" means *since the state file was created*, not since this
process started.

### The metrics that matter

| Metric | Healthy | What a bad value means |
|---|---|---|
| `carelink_fetches_total{result="success"}` | climbing once per interval | Flat = the loop is not completing |
| `carelink_data_age_seconds` | ≈ your poll interval | **The one to watch.** `-1` = no reading ever seen; large = upstream stalled |
| `carelink_stale` | `0` | `1` = past the threshold |
| `carelink_circuit_open` | `0` | `1` = breaker open, polls are short-circuiting |
| `carelink_upload_failures_total` | flat | Climbing = Nightscout is rejecting writes |
| `carelink_token_refreshes_total{result="failure"}` | flat | Climbing = credentials in trouble |
| `carelink_reading_future_skew_seconds` | `0` | Non-zero = the pump's clock is running ahead of ours. A reading dated in the future used to pin the data-age gauge at zero and hide a dead feed (#308) |

⚠ There is no `carelink_token_refresh_failures_total`. The series is
`carelink_token_refreshes_total` **with a `result` label**; grepping the wrong
name returns nothing and looks like "no failures" rather than "no such series".

`carelink_data_age_seconds = -1` is a **distinct condition** from `0`. `-1`
means "no reading has ever been seen"; `0` means "a reading arrived this
instant". Do not treat them alike, and do not alert on `< 0` as if it were
healthy.

### Upload failure is now part of the verdict

`/healthz` **does** account for upload success since v0.5.8 (#244, #316). The
data-age clock advances only for readings Nightscout actually **echoed back**, so
a Nightscout rejecting every write makes `dataAgeSeconds` climb and the verdict
go `stale`. There is no longer a state where a silent write failure reads as `ok`.

What is *not* exposed is a per-endpoint reason breakdown on `/healthz`; for that
read `carelink_upload_failures_total{endpoint,reason}` on `/metrics`.

---

## Failure modes

### 1. `newSgvCount: 0` on every poll, fetch "succeeding"

**The archetype.** This is what the 2026-12-02 incident looked like:

```
Fetch succeeded { sgvCount: 288, newSgvCount: 0, newDeviceStatusCount: 0, treatmentCount: 12 }
Fetch succeeded { sgvCount: 288, newSgvCount: 0, newDeviceStatusCount: 0, treatmentCount: 12 }
```

Every line is true. `sgvCount: 288` means the payload was complete. `newSgvCount:
0` means none of those 288 readings was one we had not already sent. That is
*exactly* what a healthy idle poll looks like — and *exactly* what a stalled
upstream looks like. The log line cannot tell them apart, and that is the defect.

**How to tell them apart:** look at `carelink_data_age_seconds`, not the log.

- If it is climbing past ~2× your interval → upstream has stopped publishing.
  **Nothing is wrong with your bridge.** CareLink's `display/message` route
  sometimes stops advancing while still answering 200 with the full ring buffer.
  Wait, and check Medtronic's own app.
- If it is flat at ~your interval → the bridge genuinely is up to date. This is
  normal.

**What Nightscout does NOT contain (read this before quoting a total):** the
bridge deliberately publishes **no basal series**. `AUTO_BASAL_DELIVERY`
markers are counted and logged, not mapped, because what their `bolusAmount`
means as delivered insulin is still unestablished; on a SmartGuard 780G a
measured ~28.5 U/day (~35% of daily insulin) is auto-basal and therefore absent
from Nightscout. Correction bolus rows also carry the pump's co-delivered basal
quantum, so each reads ~0.2 U above the pump's own delivered bolus record. Use
the CareLink report for the pump's basal/bolus split.

`newSgvCount: 0` is not evidence of a fault on its own, in either direction.

### 2. Readings arrive but the graph is flat / behind

Check, in order:

1. `carelink_upload_failures_total` — is Nightscout rejecting?
2. Is the **newest reading** recent, or is the bridge re-sending old ones?
   `carelink_data_age_seconds` answers this.
3. Nightscout's own `entries` collection — is the latest document recent?
   If yes, the bridge is fine and the problem is rendering/caching in Nightscout.

Remember the recency filter's **forward window**: a reading the source publishes
late (after something newer) is recovered only while it is inside a bounded
window. Beyond that it is deliberately not sent. The window is not 24 h — check
`DEFAULT_FORWARD_WINDOW_MS` in `src/filter.ts` before concluding a genuinely old
reading "should" have arrived.

### 3. Circuit breaker stuck open

Symptom: `carelink_circuit_open 1`, polls returning instantly, and **a
`Fetch failed` error line every interval** — the loop is not silent. (It logs at
error level each skipped poll, `src/carelink/client.ts` + `src/main.ts`.)

The breaker opens after `CARELINK_CIRCUIT_THRESHOLD` consecutive failures and
closes on the first success after a cooldown. If it stays open far longer than
the cooldown, check in this order:

1. **Is the underlying failure still happening?** Every poll logs `Fetch failed`
   with the reason. A breaker that keeps re-opening is reporting a real problem,
   not a stuck one.
2. **Then suspect a clock jump** — but note this is **fixed as of #256**.
   `circuitOpenUntil` is persisted to `state.json` and used to be restored
   verbatim, so a backwards clock step could pin it open for the size of the
   skew. `CircuitBreaker.restore()` now clamps it to **one cooldown from now**
   (`src/circuit-breaker.ts`), so at worst it costs one cooldown.

**If it is genuinely stuck:** **restart the service.** That is what re-reads and
re-clamps `state.json`. Deleting `state.json` while the process is running does
nothing — the breaker is restored only at startup, so the in-memory one keeps
running. If you delete the file, do it with the service stopped.

### 4. Tokens

- **"Refresh token rejected"** — Medtronic revoked it, or it expired. The bridge
  deletes `logindata.json`. Run `npm run login`. Do not go looking for the file.

  ⚠ **Two different messages, two different situations — read which one you got.**
  - *Refresh token rejected* → the credential is **gone** (deleted on purpose).
    Only a re-login fixes it.
  - *Refusing to replay a refresh token that may already have been consumed* →
    the credential **still exists** and must NOT be deleted. This means a token
    was sent, we did not receive a usable replacement, and the process restarted
    (#327). Re-sending it would make Auth0 revoke the whole family. Run
    `npm run login`; do not delete or edit `logindata.json`, and do not delete
    `logindata.json.pending` to "get past" it — that record is the only thing
    preventing the replay.
  - *Token refresh returned no access_token* → the endpoint answered `200` with a
    body carrying no token (captive portal, proxy error page, vendor change). The
    credential file was **kept, not overwritten**. Fix what is intercepting the
    response; the bridge retries by itself.
- **A refresh that hangs** — **fixed in the token POST (#241)**: it now has a
  **15 s timeout** (`src/carelink/token.ts`). It is no longer possible for a hung
  token endpoint to stop the loop forever, so do **not** start by hunting a
  hanging connection. If polls have stopped, check `carelink_fetches_total` and
  `carelink_circuit_open` first, and the `Fetch failed` log line each interval
  will name the actual cause.
- **A refresh that "succeeds" and then breaks everything** — a 200 response with
  no `access_token` used to overwrite a good `logindata.json`, leaving a file the
  loader refuses. Check that `access_token` is present and non-empty in the file
  after a suspicious refresh.

### 5. Treatments duplicating, or a dose counted twice

Treatments are re-sent on **every poll** by design and rely on a deterministic
id for dedupe. If you see duplicate meal/bolus rows:

1. Is it happening *now*, or is it history? Rows written **before v0.5.9** are
   permanent and are **not** migrated — the new identifier cannot be computed
   from a stored row (ADR 0014). That is expected and is not a fault. Rows
   written **after** v0.5.9 should not duplicate.
2. If it is happening now, capture two consecutive polls' treatment ids for the
   same event. A changing id is the defect — see #237, #239, #240 for the three
   known mechanisms, all closed in v0.5.9.
3. **Do not "fix" it by changing the id scheme** without a migration plan. Every
   stored treatment would be re-inserted as a new row, because the id is the
   dedupe key. This is the single most dangerous change you can make to this
   codebase — which is exactly why v0.5.9 shipped it with ADR 0014 and a
   forward-only decision rather than a migration script.

⚠ On a real Nightscout the dedupe key is **`identifier`**, not `_id`. Version
15.0.9's `normalizeTreatmentId()` moves any non-hex `_id` onto `identifier` and
deletes it, so `_id` is cosmetic. Debug against `identifier` or you are looking
at the wrong field.

### 6. Wrong glucose numbers — too low by a factor of 18

If every reading looks like mmol/L interpreted as mg/dL (6.5 instead of 117),
the payload's **unit decision** went wrong. Historically one odd value in a
payload could flip it for all 288 readings. Check the log for:

```
Payload declares MMOL_L but N of M values exceed 40, which cannot be mmol/L.
```

That warning is correct behaviour *if* N is a majority. If N is 1 or 2 out of
288, the decision is wrong — that is #238.

### 7. Planned CareLink maintenance — **2026-12-18, 17:00–17:45 GMT**

Medtronic's notice: CareLink Personal and associated services (mobile apps,
care partner connectivity) will be unavailable for up to 45 minutes on
**18 December 2026, 17:00–17:45 local (GMT)**, and mobile apps may ask you to
log in again afterwards.

- **Watch the data age, not the unit state.** A 45-minute gap produces `stale`
  on `/healthz`; that is expected. After the window, check whether new readings
  resume before touching anything. **Do not restart the bridge to "fix" an
  upstream outage** — a restart cannot fix it and, if the token was deleted,
  turns a self-recovering gap into a login.
- **If the bridge is stuck at a missing login:** `logindata.json` absent or
  deleted is the signal a human is needed. Run `npm run login` (see §4). A
  `206 {"message":"Upgrade application"}` is a **retired-route** signal, NOT a
  version floor — raising `CARELINK_APP_VERSION` cannot fix it (measured
  2026-12-04: the same 33-byte body at 3.8.0 and 10.0.0). If the `v13` route is
  retired, `v12` serves the identical `{metadata, patientData}` envelope; the
  fallback URL helper exists but is not wired.
- **Readings may back-fill after an upstream freeze; markers do not.** A
  reading that arrives late is still within the bridge's forward window.
  `AUTO_BASAL_DELIVERY` marker gaps are durable — research area CC withdrew the
  earlier "markers back-fill" positive — so a gap in the marker stream must not
  be read as zero delivery or filled by hand.
- **A BLE_X account's `GET /patient/connect/data` answers 204 with an empty
  body** and `monitor/data` answers only the 24-byte identity probe; the data
  outage is on the POST `display/message` side, not the legacy GET fallback
  (research area DV, 2026-12-15).

### 8. Nothing works and `doctor` says everything is fine

`doctor --deep` is an authenticated pre-flight: it proves credentials work and
CareLink is reachable. It **fetches independently, in its own process**, and
does not read `state.json`. So it can be completely green while the running
bridge has ingested nothing for an hour. It answers "can this account be read",
not "is the daemon delivering". Use `/healthz` for the second question.

---

## Reading the log at all

`CARELINK_QUIET` defaults to **true**, which means `logger.info` and `logger.log`
are **silent**. At the default configuration a stalled bridge produces almost no
output. Set `CARELINK_QUIET=false` when diagnosing, and `LOG_FORMAT=json` if you
are feeding it to something.

`logger.warn` and `logger.error` are always emitted. If you are seeing nothing at
all, that is the quiet default, not necessarily health.

---

## Before you change anything

Run the exact CI steps locally first:

```sh
./scripts/ci-local.sh
```

A green `npm test` is **not** the claim CI makes. CI also builds `dist/`, proves
the entrypoints the `Dockerfile` and systemd unit name actually resolve and load,
builds and *executes* the single-file bundle, and checks `package.json` and
`package-lock.json` agree. Each of those has caught a real defect that
typecheck + test stayed green through.

For a change touching glucose values, doses or timestamps, also confirm the new
test **fails on the old code**. A test that passes both ways is documentation,
not a guard.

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
curl -s localhost:8080/healthz | jq
curl -s localhost:8080/metrics | grep carelink_
```

### Reading `/healthz`

```json
{
  "status": "ok",                 // ok | stale | degraded
  "liveness": "up",
  "lastSuccessAgeSeconds": 20,
  "staleForSeconds": null,
  "staleThresholdSeconds": 900,
  "dataAgeSeconds": 30
}
```

`status` is decided by the **older of two ages**: how long since the last
successful fetch, and how long since the newest reading arrived. Precedence is
`degraded > stale > ok`.

| Verdict | Means | Look at |
|---|---|---|
| `ok` | Both the fetch and the data are recent | Nothing |
| `stale` | A fetch succeeded once, but either the fetch or the data is older than the threshold | `dataAgeSeconds` — if it is far larger than `lastSuccessAgeSeconds`, upstream has stopped publishing |
| `degraded` | No successful fetch has ever happened in this process | Credentials, network, circuit state |

**`degraded` is not "a bit worse than stale".** It is the honest "I have no
opinion" state — the bridge has no age to compare against. Treat it as "never
worked", not "temporarily unwell".

### The metrics that matter

| Metric | Healthy | What a bad value means |
|---|---|---|
| `carelink_fetches_total{result="success"}` | climbing once per interval | Flat = the loop is not completing |
| `carelink_data_age_seconds` | ≈ your poll interval | **The one to watch.** `-1` = no reading ever seen; large = upstream stalled |
| `carelink_stale` | `0` | `1` = past the threshold |
| `carelink_circuit_open` | `0` | `1` = breaker open, polls are short-circuiting |
| `carelink_upload_failures_total` | flat | Climbing = Nightscout is rejecting writes |
| `carelink_token_refresh_failures_total` | flat | Climbing = credentials in trouble |

`carelink_data_age_seconds = -1` is a **distinct condition** from `0`. `-1`
means "no reading has ever been seen"; `0` means "a reading arrived this
instant". Do not treat them alike, and do not alert on `< 0` as if it were
healthy.

### Known limitation

`/healthz` does not yet account for **upload** success. A Nightscout that
rejects every write leaves the verdict at `ok` while nothing lands. Until that
is fixed, watch `carelink_upload_failures_total` yourself — see issue #244.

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

Symptom: `carelink_circuit_open 1`, polls returning instantly, one warn line at
trip time and nothing else.

The breaker opens after `CARELINK_CIRCUIT_THRESHOLD` consecutive failures and
closes on the first success after a cooldown. If it stays open far longer than
the cooldown, suspect a **clock jump**: `circuitOpenUntil` is persisted to
`state.json` and was, until #256, restored without an upper bound. A backwards
clock step (NTP correction, DST mishandling) can pin it open for the size of the
skew.

**Quick check:** `jq .circuitOpenUntil state.json` and compare to `date +%s000`.
If it is far in the future, that is the bug — delete `state.json` (you lose only
timestamps and the suspended flag) or wait.

### 4. Tokens

- **"Refresh token rejected"** — Medtronic revoked it, or it expired. The bridge
  deletes `logindata.json`. Run `npm run login`. Do not go looking for the file.
- **A refresh that hangs** — until #241 the token POST had **no timeout**, and it
  runs inside the poll loop. A hung token endpoint stops the loop forever with
  the service still reporting `active`. If the process is up, the log is silent
  and no polls are happening, check for a hanging connection before anything
  else.
- **A refresh that "succeeds" and then breaks everything** — a 200 response with
  no `access_token` used to overwrite a good `logindata.json`, leaving a file the
  loader refuses. Check that `access_token` is present and non-empty in the file
  after a suspicious refresh.

### 5. Treatments duplicating, or a dose counted twice

Treatments are re-sent on **every poll** by design and rely on a deterministic
id for dedupe. If you see duplicate meal/bolus rows:

1. Is it happening *now*, or is it history? Rows written before the current
   identity scheme are permanent; see issue #226.
2. If it is happening now, capture two consecutive polls' treatment ids for the
   same event. A changing id is the defect — see #237, #239, #240 for the three
   known mechanisms.
3. **Do not "fix" it by changing the id scheme** without a migration plan. Every
   stored treatment would be re-inserted as a new row on the next poll, because
   the id is the dedupe key. This is the single most dangerous change you can
   make to this codebase.

### 6. Wrong glucose numbers — too low by a factor of 18

If every reading looks like mmol/L interpreted as mg/dL (6.5 instead of 117),
the payload's **unit decision** went wrong. Historically one odd value in a
payload could flip it for all 288 readings. Check the log for:

```
Payload declares MMOL_L but N of M values exceed 40, which cannot be mmol/L.
```

That warning is correct behaviour *if* N is a majority. If N is 1 or 2 out of
288, the decision is wrong — that is #238.

### 7. Nothing works and `doctor` says everything is fine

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

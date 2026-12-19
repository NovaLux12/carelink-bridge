# 0017 — A frozen-but-reachable upstream is its own failure state, not a fetch failure

## Status

Accepted (2026-12-19, #370).

## Context

From 2026-12-18 15:55 UTC, CareLink's `POST .../carepartner/v13/display/message`
answered HTTP 200 with a complete 288-slot payload whose newest reading stopped
advancing for 22–181 minutes at a time — 14 episodes in ~32 h, backfilling in one
burst on recovery (`carelink-api-research` #400, `findings-log/2026-12-19-frozen-payload-episodes`).
A live probe during an open freeze showed the server clock current, the conduit
clocks (`lastConduitDateTime`, `lastMedicalDeviceDataUpdateServerTime`) frozen at
the last normal upload, the publish offset unchanged, and v12 identical to v13 —
pump→phone upload cadence, not the read path or the cloud clocks.

The bridge's staleness refusal was correct and stays: publishing a hours-old
payload as current would be worse. The defect was the accounting. Issue #338 had
classified a frozen payload as a failed fetch so it could never read as success.
Against a live freeze that fed `circuitBreaker.recordFailure()` on every poll:
`consecutiveFailures` climbed past 130 against a host answering 200 every minute,
the breaker throttled real polls to ~1/min (60 s cooldown), recovery detection
waited up to a minute, and `/healthz` reported `degraded` + `circuitOpen: true` —
indistinguishable from a network/token outage. Nothing recorded freeze episodes, so
the onset was only recoverable by grepping journald for `ageMinutes`.

## Decision

A frozen-but-reachable payload is a third fetch outcome, distinct from success
and failure. `fetch()` records it in `UpstreamStaleTracker`
(`src/upstream-stale.ts`) — consecutive stale polls, completed-episode count,
worst payload age — and never feeds the circuit breaker. Polling continues at
the normal interval. `/healthz` reports `upstream-stale` (precedence:
`degraded > upstream-stale > stale > ok`, HTTP 503 like every non-`ok` verdict)
with `upstreamStale`, `freezeConsecutiveStale`, `freezeEpisodes`,
`freezeMaxAgeMinutes`; `/metrics` gains `carelink_fetches_total{result="stale"}`,
`carelink_upstream_freeze_episodes_total`, and
`carelink_upstream_freeze_max_age_minutes`. Unusable-body and thrown failures
still feed the breaker exactly as before; a fresh payload, an unusable body, or
a thrown failure each end an open freeze episode.

## Consequences

- A freeze no longer throttles polling or masquerades as an outage: health names
  the condition, metrics count episodes, and recovery is caught within one poll.
- `consecutiveFailures` now means connectivity/auth failures and
  unusable-body failures; frozen-but-reachable polls no longer move it
  (they neither increment nor reset it). Alert rules keyed on it therefore
  stay quiet during freezes for the right reason — they should key on
  `status == "upstream-stale"` or the stale fetch rate instead, which is the
  point: the two conditions have different owners and different actions.
- The transform refusal is untouched: a frozen payload is still never published,
  never logs `Success!`, and never advances the success clock. Only the
  accounting changed.
- Reversing this (counting stale polls as failures again) would reintroduce the
  breaker throttle and the `degraded` conflation measured above. Do not — the
  symptom returns silently because every poll still answers 200.

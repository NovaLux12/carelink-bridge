# 0013 — Stay on the v6 data envelope; do not adopt v12/v13

## Status

**Accepted, 2026-11-30.** Closes the open question in
[issue #195](https://github.com/NovaLux12/carelink-bridge/issues/195).

## Context

The vendor serves three payload generations from the same host family. The
research corpus (`carelink-api-research` #248) documented the v12/v13 envelope,
and #195 asked whether the bridge should adopt it.

The issue listed three things v13 would cost:

1. **`pumpModelNumber` leaves `patientData`** and appears under
   `medicalDeviceInformation.modelNumber`.
2. **`sgs[].datetime` becomes `sgs[].timestamp` and the trailing `Z` is
   dropped.** A zoneless parse is local time — correct in GMT, an hour wrong in
   BST, and it parses without error.
3. **`markers` lose extended-bolus delivered and programmed amounts**, plus
   `id`, `index`, `autoModeOn` and `previousDateTime`, replaced by a
   presentation model (`data` + `views`, 104 `iconIdentifier` refs) that is
   ~18% larger and carries less.

It also named the one real gain: **`isBackfill` per reading**, the first
server-side signal distinguishing served-late from served-on-time.

## Decision

**Stay on v6.** The bridge does not adopt the v12/v13 envelope.

Three of the four concerns above are already handled by code that predates this
decision, which is why the balance is not close:

| Concern | Status in this codebase |
|---|---|
| `pumpModelNumber` move | Already read from `medicalDeviceInformation.modelNumber` (`src/transform/index.ts`, `hardware.model` and the `Pump model` pill row). Nothing reads the top-level field. |
| Dropped `Z` on timestamps | `resolveReadingTime()` binds a zoneless string to the payload's own `clientTimeZoneName` and falls back to UTC with a visible log line, or to `CARELINK_ASSUME_TIMEZONE` when set. **This holds when the payload's clock anchor carries an absolute time** (numeric epoch or explicit offset). When the anchor is *also* zoneless the host-bound parse is deliberately retained, because the two offsets cancel — see #307. Covered by `test/zoned-reading-time.test.ts` and `test/marker-shape-v13.test.ts`, including the BST case. |
| Lost extended-bolus detail | The v6 markers the bridge already consumes carry `programmedFastAmount`, `deliveredFastAmount`, `programmedExtendedAmount`, `deliveredExtendedAmount` and `programmedDuration`, and v0.5.3 writes them as `insulin` / `enteredinsulin` / `relative` plus `duration` / `splitNow` / `splitExt` (#219). The v13 presentation model would lose the inputs to that. |
| `isBackfill` (the gain) | Not available on v6. Judged not worth the three losses above. |

The v13 route is still *used* by the bridge — `POST {baseUrlCumulus}/display/message`
is the data path — but it is read as the v6 shape, which is what the endpoint
returns for the accounts this fork serves.

## Consequences

- **No sentinel-map work is needed.** v13 changes sentinel values inconsistently
  within one object (`65535` becomes `255` in some fields and `-1` in others).
  Staying on v6 means the single `UNSET_SENTINELS` set is still correct.
- **`isBackfill` is unavailable.** A reading served late is indistinguishable
  from one served on time, beyond the existing recency filter. If the pump's
  non-monotonic buffer ever becomes a clinical problem, this is the field to
  revisit — and that is the trigger to reopen this decision.
- **Envelope detection must not use `metadata.version`.** It reads `4` in all
  three shapes. Any future adoption must detect by structure.

**What would justify reversing this:** a firmware or account change that stops
serving the v6 shape, evidence that `isBackfill` is needed to keep the CGM
series honest, or a v13 payload that demonstrably preserves extended-bolus
amounts. Absent one of those, adopting v13 trades clinical detail for
rendering hints and two silent traps.

## Notes

Evidence: `carelink-api-research` findings-log/`2026-11-28-v13-envelope`.
Field-survival matrix verified against a live capture (all fields the bridge
depends on survive into `patientData`; only `pumpModelNumber` moves).

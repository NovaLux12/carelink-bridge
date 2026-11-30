import type { CareLinkSG } from '../types/carelink.js';

/**
 * Derive a reading's time from `relativeOffset`, in epoch ms.
 *
 * `relativeOffset` is SECONDS before the payload's own anchor, negative for the
 * past. Returns `undefined` when the pair cannot produce a past instant.
 *
 * MEASURED 2026-11-29 on a live 780G + Instinct, two captures ~5 min apart
 * (issue #147's checklist asked for exactly this comparison):
 *
 *   anchor = lastMedicalDeviceDataUpdateServerTime
 *
 *   derived (anchor + relativeOffset*1000) − reading's own ISO datetime
 *     all 288 sgs[]           +1.021 s   (capture 1)
 *     all  25 markers[]       +1.021 s
 *     all 288 sgs[]           +1.448 s   (capture 2)
 *
 * The residual is the anchor's own sub-second residue plus 1 s
 * (`0.021 s + 1 s`, `0.448 s + 1 s`), i.e. constant WITHIN a payload and never
 * more than a second and a half out. Compare the slot arithmetic, on the same
 * payload and against the same `dateTime` values:
 *
 *   anchor − (287 − index) × 300 s − dateTime   min +3.0 s, median +139.0 s,
 *                                               max +287.0 s  (n = 23)
 *
 * so on this pump `relativeOffset` is right by ~1 s where the slot index is
 * wrong by up to 4.8 minutes.
 *
 * ACROSS POLLS it is also stable, which the slot index is not: for the 310
 * events present in both captures, `floor(anchor/1 s) + relativeOffset × 1000`
 * differed by **exactly 0 ms**. The anchor advances by the poll interval and the
 * offset decreases by the same amount, so the sum holds still. The slot index
 * for the same meal moved 32 slots and 166 s (the measurement recorded on
 * `markerTimeOrOffset`).
 *
 * `anchorMs` is expected to be quantised by `quantiseAnchor()`; the result is
 * nevertheless floored onto the slot grid by the caller so a sub-second shift
 * cannot mint a new treatment `_id`.
 */
export function offsetTime(relativeOffset: unknown, anchorMs: number): number | undefined {
  if (typeof relativeOffset !== 'number' || !Number.isFinite(relativeOffset)) return undefined;
  if (!Number.isFinite(anchorMs)) return undefined;
  // The anchor is snapped to a whole SECOND first, and that is load-bearing for
  // `treatmentId()` rather than cosmetic. MEASURED 2026-11-29, two captures
  // ~5 min apart: using the raw anchor, the derived time for the 310 events
  // common to both payloads moved by **427 ms** between polls — the anchor's own
  // sub-second residue, which differs every fetch. Snapping the anchor to the
  // second first makes that delta **exactly 0 ms** on all 310, at the cost of a
  // constant +1.0 s bias against the reading's ISO `datetime` (still an order of
  // magnitude better than the slot path's median +139 s).
  //
  // The 1 s is not arbitrary: the payload's anchor sits ~1 s after the last
  // slot's boundary, so `anchor + relativeOffset` with the residue kept lands
  // 1.0 s late, and snapping the anchor to the second preserves exactly that.
  const anchor = Math.round(anchorMs / 1000) * 1000;
  const t = anchor + relativeOffset * 1000;
  // A future-dated event is the defect this bridge already corrects for on the
  // CGM path; refuse rather than emit one.
  return t <= anchor ? t : undefined;
}

/**
 * Drop a per-reading `sensorState` census, for the devicestatus `connect` block.
 *
 * MEASURED 2026-11-29: the live payload carries `sensorState` on 288 of 288
 * `sgs[]` entries — `NO_ERROR_MESSAGE` on 278, `NO_DATA_FROM_PUMP` on 10 — and
 * every one of the 10 carried `sg: 0`, the vendor's "no reading in this slot"
 * sentinel that `sgvEntries()` drops.
 *
 * That is the whole value of the field: the top-level `sensorState` is ONE
 * current value, so it cannot say that ten individual slots were empty or why.
 * A reader looking at a gap in the graph otherwise cannot tell a sensor dropout
 * from a pump that was simply out of range.
 *
 * Returns `undefined` when no reading carries the field — absent stays absent,
 * rather than reporting an empty census that looks like "all normal".
 */
export function sensorStateCensus(sgs: CareLinkSG[] | undefined): Record<string, number> | undefined {
  if (!Array.isArray(sgs) || sgs.length === 0) return undefined;
  const counts: Record<string, number> = {};
  let seen = 0;
  for (const sg of sgs) {
    if (typeof sg?.sensorState !== 'string' || sg.sensorState === '') continue;
    seen += 1;
    counts[sg.sensorState] = (counts[sg.sensorState] ?? 0) + 1;
  }
  return seen > 0 ? counts : undefined;
}

/** A resolved sensor state plus where it came from, and any conflict found. */
export interface SensorStateProvenance {
  /** What to publish. Never a claim of health that another field contradicts. */
  state: string;
  source: 'lastSG' | 'top-level' | 'reading';
  /**
   * Present only when two carriers disagreed on the same payload, e.g.
   * `{ lastSG: 'NO_DATA_FROM_PUMP', topLevel: 'NO_ERROR_MESSAGE' }`.
   *
   * Recorded rather than resolved silently, because which field is correct is
   * not settled — one capture carried both, in opposite directions.
   */
  disagreement?: { lastSG: string; topLevel: string };
}

/**
 * Resolve the sensor state for publishing, from the THREE places it appears.
 *
 * WHY THIS EXISTS (issue #193). The bridge read `data.sensorState` — the
 * top-level field — and nothing else. On one live capture that field read
 * `NO_ERROR_MESSAGE` while `lastSG.sensorState` on the SAME payload read
 * `NO_DATA_FROM_PUMP`. The bridge published the optimistic one, so a pump that
 * was not supplying sensor data looked healthy in Nightscout.
 *
 * PRECEDENCE, and why it is pessimistic rather than "most specific":
 *
 * 1. `lastSG.sensorState` — it describes the newest reading, which is the one a
 *    reader is looking at, and it is the field that was pessimistic in the
 *    observed conflict.
 * 2. `sgs[]` per-slot states, via a pessimistic fold — if ANY slot reports a
 *    non-OK state, that is the state, because "some slots had no data" is true
 *    information and "all fine" is not.
 * 3. `data.sensorState` — the top-level field, last, since it was the one that
 *    lied.
 *
 * `NO_ERROR_MESSAGE` is the vendor's "nothing wrong" token and is the only
 * value treated as healthy. Anything else, including an unrecognised token, is
 * surfaced rather than normalised: a token nobody has seen is data.
 *
 * Nothing here infers "the sensor is connected" from the presence of
 * `sensorDurationHours`. That was the third finding in #193 — the pair is
 * omitted on a session-level loss but PRESENT on a transient gap, so its
 * presence is not a connection signal and this function does not read it.
 */
export function resolveSensorState(
  topLevel: string | undefined,
  lastSG: { sensorState?: string } | undefined,
  sgs: CareLinkSG[] | undefined,
): SensorStateProvenance | undefined {
  const HEALTHY = 'NO_ERROR_MESSAGE';
  const top = typeof topLevel === 'string' && topLevel !== '' ? topLevel : undefined;
  const newest = typeof lastSG?.sensorState === 'string' && lastSG.sensorState !== ''
    ? lastSG.sensorState
    : undefined;

  // The per-slot fold only contributes a NON-healthy token; counting the
  // healthy ones here would let a 287-to-1 majority outvote a real dropout.
  const census = sensorStateCensus(sgs);
  const perSlotUnhealthy = census
    ? Object.keys(census).filter((k) => k !== HEALTHY).sort()[0]
    : undefined;

  const disagreement =
    newest !== undefined && top !== undefined && newest !== top
      ? { lastSG: newest, topLevel: top }
      : undefined;

  const candidates: Array<[string | undefined, SensorStateProvenance['source']]> = [
    [newest, 'lastSG'],
    [perSlotUnhealthy, 'reading'],
    [top, 'top-level'],
  ];

  // First non-healthy wins: the worst observed state is the honest one to
  // publish, and a healthy carrier must never mask an unhealthy one.
  const unhealthy = candidates.find(([v]) => v !== undefined && v !== HEALTHY);
  const chosen = unhealthy ?? candidates.find(([v]) => v !== undefined);
  if (!chosen || chosen[0] === undefined) return undefined;

  return { state: chosen[0], source: chosen[1], ...(disagreement ? { disagreement } : {}) };
}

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

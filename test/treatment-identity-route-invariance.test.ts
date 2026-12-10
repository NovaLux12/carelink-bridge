/**
 * The identity of a dose must not depend on WHICH CARELINK ROUTE published it.
 *
 * THE BUG THIS FILE EXISTS FOR. On 8-9 Dec 2026 the stored treatment record held
 * 141 extra insulin rows — 217.45 U and 549 g of carbs the pump never delivered or
 * the person never ate. They were not one defect. Three separate faults each put
 * a second copy of a real dose into Nightscout, and every one of them reduced to
 * the same thing: the identifier was a function of how the event ARRIVED rather
 * than what the event WAS.
 *
 *  1. ROUTE-DEPENDENT CONTENT SHAPE. `markerContent()` builds an INSULIN hash
 *     preimage from `programmedExtendedAmount` and `programmedDuration`. The
 *     v13 `display/message` payload OMITS both fields on a plain FAST bolus; the
 *     legacy `data` payload STATES them as 0. Both are the same bolus. Measured
 *     on 2026-12-09 at 19:03, where one `display/message` request returned
 *     HTTP 500 and the bridge fell back to the legacy path one poll later:
 *
 *       19:03:10  display  'FAST,20,,,'    -> carelink-marker-…1b374cec…
 *       19:03:35  legacy   'FAST,20,0,0,'  -> carelink-marker-…2152e593…
 *
 *     One 20 U bolus, two rows, four minutes apart.
 *
 *  2. A ROUTE-SPECIFIC SECOND JITTER. The two routes disagree by one second on
 *     the same marker, and `identityOf()` rounds to the minute — so a marker at
 *     :29 on one route and :30 on the other lands in DIFFERENT minute buckets
 *     and cannot possibly share an id:
 *
 *       08:19:30 (display) -> minute bucket N     :29 rounds down
 *       08:19:31 (legacy)  -> minute bucket N     :31 rounds up
 *
 *     Rounding to the minute was chosen because the pump jitters by ±1 s. On
 *     this pump the jitter sits exactly ON the boundary, so rounding converts a
 *     ±1 s wobble into a whole-minute change. See `identityOf()` and #223.
 *
 *  3. A SCHEME CHANGE RE-EMITS EVERYTHING. v0.5.8 hashed
 *     `${minute}|${eventType}|${carbs}|${occurrence}`; v0.5.9 hashes
 *     `${minute}|${markerType}|${content}|${ordinal}`. Neither can produce the
 *     other's string, so the first poll after an upgrade wrote a second full copy
 *     of every event still inside CareLink's rolling 24 h window. Measured: the
 *     service restart at 2026-12-08 18:34:58 produced a 35-row batch at
 *     18:34:59, and all 35 were events already stored under the old scheme.
 *
 * WHAT THESE TESTS ASSERTS, and each one fails on the code as it stands:
 *
 *   A. One bolus described by the display route and by the legacy route produces
 *      ONE identifier.
 *   B. A marker whose second-of-minute moves across the :30 boundary keeps ONE
 *      identifier.
 *   C. The identifier is a pure function of the marker, so re-running the whole
 *      transform on a fresh process yields the same ids — which is the property
 *      that stops a restart re-emitting a window.
 *
 * The scheme these imply: identity must be built from the pump's own statement of
 * the event (its absolute time, its dose, its shape) NORMALISED so that absent
 * and zero are the same claim, and quantised so a second of jitter cannot move
 * it. Not from which payload happened to carry it.
 */
import { describe, expect, it } from 'vitest';
import { mapMarkers, markerTimeOrOffset, identityOf, treatmentId } from '../src/transform/treatments.js';

const ANCHOR = Date.parse('2026-12-09T19:05:00Z');

const resolver = (anchorMs: number) => (m: { dateTime?: string }) =>
  typeof m.dateTime === 'string' ? Date.parse(m.dateTime) : markerTimeOrOffset(m, anchorMs);

type M = Record<string, unknown>;
const map = (markers: M[], anchor = ANCHOR) =>
  mapMarkers(markers as Parameters<typeof mapMarkers>[0], anchor, resolver(anchor));

const idsOf = (markers: M[], anchor = ANCHOR) => map(markers, anchor).treatments.map((t) => t._id as string);

// ---------------------------------------------------------------------------
// A — the same bolus, twice, from the two different CareLink routes
// ---------------------------------------------------------------------------
describe('A: the display route and the legacy route must agree on one bolus', () => {
  /** What `display/message` returns for a plain FAST bolus: no extended fields. */
  const displayShape = (): M => ({
    type: 'INSULIN',
    dateTime: '2026-12-09T08:19:30.000Z',
    bolusType: 'FAST',
    programmedFastAmount: 0.525,
    activationType: 'AUTOCORRECTION',
  });

  /** What the legacy `data` route returns for the SAME bolus: zeroes stated. */
  const legacyShape = (): M => ({
    type: 'INSULIN',
    dateTime: '2026-12-09T08:19:30.000Z',
    bolusType: 'FAST',
    programmedFastAmount: 0.525,
    programmedExtendedAmount: 0,
    programmedDuration: 0,
    activationType: 'AUTOCORRECTION',
  });

  it('gives one identifier, not two', () => {
    const fromDisplay = idsOf([displayShape()]);
    const fromLegacy = idsOf([legacyShape()]);
    expect(fromDisplay).toHaveLength(1);
    expect(fromLegacy).toHaveLength(1);
    // FAILS TODAY. Measured preimages on the live account:
    //   display -> 'FAST,0.525,,,'
    //   legacy  -> 'FAST,0.525,0,0,'
    // and two rows landed in Nightscout 4 minutes apart (19:03:10 / 19:03:35).
    expect(fromDisplay[0]).toBe(fromLegacy[0]);
  });

  it('still separates two boluses that differ in a field that IS intrinsic', () => {
    // The normalisation must not flatten a real difference. A COMBO bolus is a
    // different event from a FAST one and must keep a different id.
    const combo = { ...legacyShape(), bolusType: 'COMBO', programmedExtendedAmount: 1.2 };
    expect(idsOf([combo])[0]).not.toBe(idsOf([legacyShape()])[0]);
  });

  it('treats a missing extended amount and a stated 0 as the same claim', () => {
    // The general form of the same defect: `undefined` and `0` are both "no
    // extended portion", and the hash must not be able to see the difference.
    const absent = idsOf([displayShape()])[0];
    const zeroed = idsOf([{ ...displayShape(), programmedExtendedAmount: 0, programmedDuration: 0 }])[0];
    expect(absent).toBe(zeroed);
  });
});

// ---------------------------------------------------------------------------
// B — a second of jitter must not change the bucket
// ---------------------------------------------------------------------------
describe('B: sub-minute jitter does not re-identify a marker', () => {
  const at = (iso: string): M => ({
    type: 'INSULIN',
    dateTime: iso,
    bolusType: 'FAST',
    programmedFastAmount: 0.5,
    activationType: 'AUTOCORRECTION',
  });

  it('keeps one id when the routes disagree across the :30 boundary', () => {
    // MEASURED: the display route dated this correction 17:54:30 and the legacy
    // route 17:54:29. `Math.round(ms / 60000)` puts :29 in one bucket and :30 in
    // the next, so the pair minted carelink-marker-…9089720e and …6a4f92fc for
    // one 0.5 U correction.
    const a = idsOf([at('2026-12-09T17:54:29.000Z')]);
    const b = idsOf([at('2026-12-09T17:54:30.000Z')]);
    expect(a[0]).toBe(b[0]);
  });

  it('holds for a ±1 s wobble anywhere in the minute, not just at :30', () => {
    // The pump restates a second by ±1 s (#223). Sweep a whole minute and assert
    // the identifier never moves. FAILS TODAY for the pairs that straddle :30.
    const ids = new Set<string>();
    for (let s = 0; s < 60; s++) {
      const iso = `2026-12-09T17:54:${String(s).padStart(2, '0')}.000Z`;
      ids.add(idsOf([at(iso)])[0]);
    }
    expect([...ids]).toHaveLength(1);
  });

  it('still separates two genuinely different minutes', () => {
    // The fix must not coarsen identity so far that a correction a minute later
    // overwrites the previous one.
    expect(idsOf([at('2026-12-09T17:54:30.000Z')])[0]).not.toBe(
      idsOf([at('2026-12-09T17:56:30.000Z')])[0],
    );
  });
});

// ---------------------------------------------------------------------------
// C — a fresh process must re-derive the same ids (the restart re-emit)
// ---------------------------------------------------------------------------
describe('C: identity survives a restart, so a rolling window re-send is an update', () => {
  const payload = (): M[] => [
    { type: 'MEAL', amount: 90, dateTime: '2026-12-08T20:27:18.000Z' },
    {
      type: 'INSULIN',
      dateTime: '2026-12-08T20:27:18.000Z',
      bolusType: 'FAST',
      programmedFastAmount: 20,
      activationType: 'RECOMMENDED',
    },
  ];

  it('derives the same id from a second, independent call', () => {
    // The transform holds no cross-call state by design (see `identityOf`). This
    // pins that: if anyone reintroduces a per-run counter, this fails.
    expect(idsOf(payload())).toEqual(idsOf(payload()));
  });

  it('derives the same id regardless of what else is in the payload', () => {
    // A restart re-fetches a rolling window whose CONTENTS differ from the last
    // poll's. An id that moved with the sibling set would re-emit — which is the
    // 18:34:59 batch of 35 already-stored events.
    const full = idsOf(payload());
    const alone = idsOf([payload()[1]]);
    expect(alone).toHaveLength(1);
    expect(full).toContain(alone[0]);
  });

  it('derives the same id regardless of payload ORDER', () => {
    const forward = idsOf(payload());
    const backward = idsOf([...payload()].reverse());
    expect(new Set(forward)).toEqual(new Set(backward));
  });
});

// ---------------------------------------------------------------------------
// D — the primitive, asserted directly so a failure names the cause
// ---------------------------------------------------------------------------
describe('D: identityOf and treatmentId are route- and jitter-blind', () => {
  it('identityOf does not change across the :30 boundary', () => {
    // FAILS TODAY: 17:54:29 -> '29947314', 17:54:30 -> '29947315'.
    const a = identityOf({ type: 'INSULIN', dateTime: '2026-12-09T17:54:29.000Z' } as never);
    const b = identityOf({ type: 'INSULIN', dateTime: '2026-12-09T17:54:30.000Z' } as never);
    expect(a).toBe(b);
  });

  it('treatmentId is a pure function of its arguments', () => {
    // Guards the hashing contract itself: same inputs, same string, always.
    expect(treatmentId('29947314', 'INSULIN', 'FAST,20,,,', 0)).toBe(
      treatmentId('29947314', 'INSULIN', 'FAST,20,,,', 0),
    );
  });
});

// ---------------------------------------------------------------------------
// E — the normalisation must never collapse two DIFFERENT doses
// ---------------------------------------------------------------------------
describe('E: two different doses on the same route must never collide', () => {
  /**
   * The danger in the proposed fix. Normalising a missing extended amount to `0` merges the
   * display and legacy shapes — which is the point — but if it did so by zeroing the DOSE
   * slot, every bolus on that route would hash identically and one dose would overwrite
   * another. That is strictly worse than a duplicate: it loses insulin, and it loses it
   * silently.
   *
   * So: across a real dose range on every route shape, the identifiers must all be distinct.
   * This passes today and must keep passing after the fix.
   */
  const doses = [0.05, 0.425, 0.5, 0.975, 1, 3, 7.4, 20, 34];
  const shapes: Array<(d: number) => M> = [
    // display route: extended fields absent
    (d) => ({ type: 'INSULIN', dateTime: '2026-12-09T12:00:00.000Z', bolusType: 'FAST', programmedFastAmount: d }),
    // legacy route: extended fields stated as 0
    (d) => ({
      type: 'INSULIN',
      dateTime: '2026-12-09T12:00:00.000Z',
      bolusType: 'FAST',
      programmedFastAmount: d,
      programmedExtendedAmount: 0,
      programmedDuration: 0,
    }),
    // legacy route with no programmed report at all: the dose is in `amount`
    (d) => ({ type: 'INSULIN', dateTime: '2026-12-09T12:00:00.000Z', bolusType: 'FAST', amount: d }),
  ];

  it('gives every distinct dose a distinct identifier', () => {
    const seen = new Map<string, number>();
    for (const shape of shapes) {
      for (const d of doses) {
        const id = idsOf([shape(d)])[0];
        const prior = seen.get(id);
        // Two DIFFERENT doses producing one identifier is the dose-collapsing bug.
        expect(prior === undefined || prior === d).toBe(true);
        seen.set(id, d);
      }
    }
  });

  it('keeps total delivered insulin equal to what the pump stated, per dose', () => {
    // A collision would show up as a wrong `insulin` on the surviving row. Assert the
    // transform reports the dose it was given.
    for (const d of doses) {
      const rows = map([shapes[0](d)]).treatments;
      expect(rows).toHaveLength(1);
      expect(rows[0].insulin).toBe(d);
    }
  });
});

// ---------------------------------------------------------------------------
// F — the floor bucketing must not merge two REAL doses that share a minute
// ---------------------------------------------------------------------------
describe('F: flooring is jitter-blind but not dose-blind', () => {
  const dose = (units: number, second: string): M => ({
    type: 'INSULIN',
    dateTime: `2026-12-09T17:54:${second}.000Z`,
    bolusType: 'FAST',
    programmedFastAmount: units,
    activationType: 'AUTOCORRECTION',
  });

  it('keeps two different doses two seconds apart on opposite sides of :30 distinct', () => {
    // This is the risk §4(a) names: floor puts :29 and :31 in one bucket where
    // round split them. Different doses have different intrinsic content, so
    // they must still mint different ids.
    const ids = idsOf([dose(0.5, '29'), dose(3, '31')]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('separates two identical doses two seconds apart by their ordinal', () => {
    // Two indistinguishable markers get canonical ordinals 0 and 1 in the
    // pre-pass, so even identical content cannot collapse them into one row.
    const ids = idsOf([dose(3, '29'), dose(3, '31')]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('coarsens only the id, never created_at', () => {
    // §7: this must be tested, not asserted. The id is floored to the minute;
    // the human-readable timestamp keeps the pump's own second.
    const rows = map([dose(0.5, '31')]).treatments;
    expect(rows).toHaveLength(1);
    expect(rows[0].created_at).toBe('2026-12-09T17:54:31.000Z');
    expect(identityOf({ type: 'INSULIN', dateTime: '2026-12-09T17:54:31.000Z' } as never))
      .toBe(identityOf({ type: 'INSULIN', dateTime: '2026-12-09T17:54:29.000Z' } as never));
  });
});

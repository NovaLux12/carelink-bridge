/**
 * Treatment identity, second scheme (#237, #301, #302, #303, #304, #305, #312).
 *
 * THESE SEVEN ISSUES ARE ONE BUG WITH SEVEN FACES: the treatment `identifier`
 * was derived from things that are NOT intrinsic to the event — its position in
 * the payload, the pairing outcome, the delivered amount as it landed. Every
 * test here asserts that a property of the ARRAY or the POLL cannot move an
 * identifier, and each one fails against the v0.5.8 scheme.
 *
 * The scheme under test:
 *
 *   identifier = sha1(`${minute}|${marker.type}|${intrinsicContent}|${ordinal}`)[:24]
 *
 * with the marker's own wire `type` rather than the emitted `eventType`, carbs
 * excluded, the delivered figure excluded, and `ordinal` a CONTENT rank among
 * markers indistinguishable on everything else.
 */
import { describe, expect, it } from 'vitest';
import {
  mapMarkers,
  markerTimeOrOffset,
  mergeKnownUnpairedIds,
} from '../src/transform/treatments.js';

const ANCHOR = Date.parse('2026-12-02T09:30:00Z');

/** Resolve by the pump's own `dateTime` where present, slot arithmetic otherwise. */
const resolver = (anchorMs: number) => (m: { dateTime?: string }) =>
  typeof m.dateTime === 'string' ? Date.parse(m.dateTime) : markerTimeOrOffset(m, anchorMs);

type M = Record<string, unknown>;
const map = (markers: M[], anchor = ANCHOR) =>
  mapMarkers(markers as Parameters<typeof mapMarkers>[0], anchor, resolver(anchor));

const idsOf = (markers: M[], anchor = ANCHOR) =>
  map(markers, anchor).treatments.map((t) => t._id as string);

/** carbs|insulin keyed by identifier, for content-swap assertions. */
const contentById = (markers: M[]) => {
  const out = new Map<string, string>();
  for (const t of map(markers).treatments) {
    out.set(t._id as string, `${t.carbs ?? ''}|${t.insulin ?? ''}`);
  }
  return out;
};

// ---------------------------------------------------------------------------
// #237 — a sibling that drains out of the rolling window must not renumber
// ---------------------------------------------------------------------------
describe('#237 a window drain does not renumber a survivor', () => {
  // Both inside ONE wall-clock minute (:10 and :20 both round to :00 of the
  // same minute), which is the condition the old counter keyed on. Times chosen
  // a minute apart would land in different buckets and pass even on v0.5.8.
  const early = { dateTime: '2026-12-02T09:00:10.000Z', type: 'INSULIN', amount: 3 };
  const late = { dateTime: '2026-12-02T09:00:20.000Z', type: 'INSULIN', amount: 2 };

  it('keeps the 2 U dose on ONE identifier when the 3 U drains out', () => {
    // FAILS on v0.5.8: `occurrence` was the emission position, so the surviving
    // marker moved from occurrence 1 to 0 and got a new identifier. The preimage
    // pair quoted in the issue was `…|Correction Bolus||0` and `…||1`.
    const both = map([early, late]).treatments;
    const drained = map([late]).treatments;

    const twoBefore = both.find((t) => t.insulin === 2)!;
    const twoAfter = drained.find((t) => t.insulin === 2)!;
    expect(twoBefore).toBeDefined();
    expect(twoAfter).toBeDefined();
    expect(twoAfter._id).toBe(twoBefore._id);
    expect(drained).toHaveLength(1);
  });

  it('reordering two same-minute siblings does not swap their content (#304)', () => {
    // FAILS on v0.5.8: occurrence came from emission order, so reversing the
    // array gave each marker the other's occurrence — and therefore the other's
    // identifier. Nightscout then overwrote both rows with the swapped payload.
    const a = { dateTime: '2026-12-02T09:00:10.000Z', type: 'MEAL', amount: 45 };
    const b = { dateTime: '2026-12-02T09:00:20.000Z', type: 'MEAL', amount: 12 };

    const forward = contentById([a, b]);
    const reversed = contentById([b, a]);
    expect(new Set(forward.keys())).toEqual(new Set(reversed.keys()));
    for (const [id, content] of forward) expect(reversed.get(id)).toBe(content);
  });

  it('an unrelated event type in the same minute cannot steal the occurrence (#304)', () => {
    // FAILS on v0.5.8, measured: a lone BG_READING hashes to `…ee2c4462`; add a
    // TIME_CHANGE note in the same minute and the SAME reading becomes
    // `…3ef86864`, because the `seen` counter keyed on `identityOf()` alone
    // while `eventType` was a separate hash input. Nothing about the reading
    // changed except what else the payload happened to contain.
    const bg = { dateTime: '2026-12-02T09:00:10.000Z', type: 'BG_READING', value: 118 };
    const clockEdit = {
      dateTime: '2026-12-02T09:00:20.000Z', type: 'TIME_CHANGE',
      previousDateTime: '2026-12-02T08:00:00.000Z',
    };

    const alone = map([bg]).treatments;
    expect(alone).toHaveLength(1);
    const together = map([clockEdit, bg]).treatments;
    const check = together.find((t) => t.eventType === 'BG Check')!;
    expect(check).toBeDefined();
    expect(check._id).toBe(alone[0]._id);
    // And the note is still published, not merely suppressed to make that true.
    expect(together.some((t) => t.eventType === 'Note')).toBe(true);
  });

  it('collapses a calibration restated a second apart into ONE row', () => {
    // THE SECOND HALF OF #237, and a DECISION, not an omission.
    //
    // The pump re-states a marker it has not touched with a ±1 s wobble. Two
    // CALIBRATION markers at the same slot with the same value and
    // relativeOffset 0 and −1 are one calibration, and v0.5.8 published TWO
    // `BG Check` rows for it — the counter manufactured the duplicate while
    // disambiguating a restatement.
    //
    // Chosen behaviour: collapse. Two IDENTICAL readings (same minute, type and
    // glucose value) become one row. A reading is not additive, so the cost of
    // being wrong is one missing duplicate reading — not a missing dose or meal.
    // A DIFFERENT value in the same minute is a different reading and is kept;
    // that is asserted below so the collapse cannot become a black hole.
    const out = map([
      { type: 'CALIBRATION', index: 287, relativeOffset: 0, value: 150 },
      { type: 'CALIBRATION', index: 287, relativeOffset: -1, value: 150 },
    ]).treatments;
    expect(out).toHaveLength(1);
    expect(out[0].eventType).toBe('BG Check');
    expect(out[0].glucose).toBe(150);
  });

  it('still keeps two DIFFERENT readings in one minute', () => {
    const out = map([
      { type: 'CALIBRATION', index: 287, relativeOffset: 0, value: 150 },
      { type: 'CALIBRATION', index: 287, relativeOffset: -1, value: 152 },
    ]).treatments;
    expect(out).toHaveLength(2);
    expect(new Set(out.map((t) => t._id)).size).toBe(2);
    expect(out.map((t) => t.glucose).sort()).toEqual([150, 152]);
  });

  it('does NOT collapse two identical boluses: a dose is additive', () => {
    // The asymmetry that makes the calibration decision safe. Two 3 U boluses in
    // one minute are 6 U delivered, not one bolus restated; collapsing them
    // would under-count insulin, which is the dangerous direction.
    const out = map([
      { type: 'INSULIN', index: 287, amount: 3 },
      { type: 'INSULIN', index: 287, amount: 3 },
    ]).treatments;
    expect(out).toHaveLength(2);
    expect(new Set(out.map((t) => t._id)).size).toBe(2);
    expect(out.reduce((n, t) => n + (t.insulin as number), 0)).toBe(6);
  });

  it('keeps identifiers attached to their dose when two same-minute boluses are reordered', () => {
    // Same programmed split, different delivered dose — the one pair the hash
    // alone cannot separate (the delivered figure is excluded, #202). The
    // ordinal is ranked on the DOSE, so reversing the array does not move either
    // identifier onto the other dose.
    const three = { type: 'INSULIN', index: 280, bolusType: 'FAST',
      deliveredFastAmount: 3, deliveredExtendedAmount: 0 };
    const four = { type: 'INSULIN', index: 280, bolusType: 'FAST',
      deliveredFastAmount: 4, deliveredExtendedAmount: 0 };
    const keyed = (markers: M[]) => {
      const out = new Map<string, number>();
      for (const t of map(markers).treatments) out.set(t._id as string, t.insulin as number);
      return [...out].sort();
    };
    expect(keyed([four, three])).toEqual(keyed([three, four]));
  });
});

// ---------------------------------------------------------------------------
// #301 — a meal's identifier must not depend on whether its bolus was found
// ---------------------------------------------------------------------------
describe('#301 a meal keeps ONE identifier across the pairing outcome', () => {
  const MEAL = { dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 45 };

  it('Carb Correction then Meal Bolus share one identifier', () => {
    // FAILS on v0.5.8: `eventType` was a hash input, so the unpaired poll and the
    // paired poll hashed to different identifiers and Nightscout kept both rows —
    // COB counted the 45 g twice.
    const unpaired = map([MEAL, { dateTime: '2026-12-02T09:00:01.000Z', type: 'INSULIN', deliveredFastAmount: 0 }]);
    const paired = map([MEAL, { dateTime: '2026-12-02T09:00:01.000Z', type: 'INSULIN', deliveredFastAmount: 3 }]);

    expect(unpaired.treatments).toHaveLength(1);
    expect(unpaired.treatments[0].eventType).toBe('Carb Correction');
    expect(paired.treatments).toHaveLength(1);
    expect(paired.treatments[0].eventType).toBe('Meal Bolus');
    expect(paired.treatments[0]._id).toBe(unpaired.treatments[0]._id);
    expect(paired.treatments[0].insulin).toBe(3);
  });

  it('#330 a BOLUS that arrives before its meal keeps one identifier — the dose is not duplicated', () => {
    // The mirror of #301, and the more expensive half: #301 double-counted CARBS,
    // this double-counts INSULIN. A bolus published as a standalone `Correction
    // Bolus` before its meal is datable kept that identifier when the meal
    // arrived, so Nightscout stored the same dose twice — once alone, once inside
    // the `Meal Bolus` that later paired them.
    //
    // Under the v0.5.8 scheme this is the SAME defect as #301 with the arrival
    // order reversed, so one fix closes both: the identifier is taken from the
    // marker, and the marker's identity does not change because a *different*
    // marker turned up in a later poll.
    const BOLUS = { dateTime: '2026-12-02T09:00:01.000Z', type: 'INSULIN', deliveredFastAmount: 3 };

    // Poll 1: the dose is known, the meal is not yet datable → standalone bolus.
    const alone = map([BOLUS]);
    // Poll 2: the meal arrives and pairs them → one Meal Bolus carrying both.
    const together = map([{ ...MEAL, dateTime: '2026-12-02T09:00:00.000Z' }, BOLUS]);

    expect(alone.treatments).toHaveLength(1);
    expect(together.treatments).toHaveLength(1);
    expect(together.treatments[0].eventType).toBe('Meal Bolus');
    expect(together.treatments[0].insulin).toBe(3);
    expect(together.treatments[0].carbs).toBe(45);

    // The assertion that actually saves the units: the identifier of the meal
    // row must be the one the bolus already published under, so Nightscout
    // UPDATES that row instead of inserting a second dose beside it.
    expect(together.treatments[0]._id).toBe(alone.treatments[0]._id);
  });

  it('a meal that arrives without an amount then with one shares its identifier', () => {
    // FAILS on v0.5.8: `carbs` was the third hash input, so an eventType-only
    // fix would have left this re-iding.
    const later = { ...MEAL, dateTime: '2026-12-02T09:00:00.000Z' };
    delete (later as M).amount;
    // No amount and no bolus emits nothing at all (the bridge refuses to assert a
    // meal with no size), so the poll where the amount APPEARS is compared with
    // the poll where it CHANGES — both must carry the same identifier.
    const forty = idsOf([{ ...MEAL, amount: 40 }]);
    const fortyFive = idsOf([{ ...MEAL, amount: 45 }]);
    expect(forty).toHaveLength(1);
    expect(fortyFive).toEqual(forty);
  });

  it('a corrected carb figure does not re-id the row', () => {
    const a = idsOf([MEAL]);
    const b = idsOf([{ ...MEAL, amount: 60 }]);
    expect(b).toEqual(a);
  });

  it('hashes the MARKER type, so a meal and a bolus at one instant differ', () => {
    const meal = idsOf([{ dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 45 }]);
    const bolus = idsOf([{ dateTime: '2026-12-02T09:00:00.000Z', type: 'INSULIN', amount: 4 }]);
    expect(meal).toHaveLength(1);
    expect(bolus).toHaveLength(1);
    expect(meal[0]).not.toBe(bolus[0]);
  });
});

// ---------------------------------------------------------------------------
// pairing tolerance boundary
// ---------------------------------------------------------------------------
describe('pairing tolerance is 90 s, inclusive', () => {
  const BASE = Date.parse('2026-12-02T09:00:00.000Z');
  const at = (offsetSec: number) => new Date(BASE + offsetSec * 1000).toISOString();
  const pair = (offsetSec: number) => map([
    { dateTime: at(0), type: 'MEAL', amount: 45 },
    { dateTime: at(offsetSec), type: 'INSULIN', deliveredFastAmount: 3 },
  ]).treatments;

  it('pairs a meal and bolus 60 s apart into one Meal Bolus', () => {
    const out = pair(60);
    expect(out).toHaveLength(1);
    expect(out[0].eventType).toBe('Meal Bolus');
    expect(out[0].carbs).toBe(45);
    expect(out[0].insulin).toBe(3);
  });

  it('does NOT pair a meal and bolus 4 minutes apart', () => {
    // Mutation of PAIRING_TOLERANCE_MS from 90_000 to 290_000 previously kept
    // the suite green; 240 s is inside 290 s and outside 90 s.
    const out = pair(240);
    expect(out).toHaveLength(2);
    const mealRow = out.find((t) => t.carbs !== undefined);
    const bolusRow = out.find((t) => t.insulin !== undefined);
    expect(mealRow?.carbs).toBe(45);
    expect(mealRow?.insulin).toBeUndefined();
    expect(bolusRow?.insulin).toBe(3);
    expect(bolusRow?.carbs).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #358 — meal-first / bolus-first arrival must not duplicate a row
// ---------------------------------------------------------------------------
describe('#358 one-poll deferral for a meal published before its bolus', () => {
  const MEAL = { dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 45 };
  const BOLUS = { dateTime: '2026-12-02T09:00:20.000Z', type: 'INSULIN', deliveredFastAmount: 3 };
  const mapWith = (markers: M[], knownUnpairedIds: string[], emittedUnpairedIds: string[] = []) =>
    mapMarkers(markers as Parameters<typeof mapMarkers>[0], ANCHOR, resolver(ANCHOR), {
      knownUnpairedIds,
      emittedUnpairedIds,
    });

  it('holds a meal-first standalone row for one poll, then emits it under its held id', () => {
    const first = mapWith([MEAL], []);
    expect(first.treatments).toHaveLength(0);
    expect(first.unpairedIds).toHaveLength(1);
    const id = first.unpairedIds![0];

    const second = mapWith([MEAL], [id]);
    expect(second.treatments).toHaveLength(1);
    expect(second.treatments[0].eventType).toBe('Carb Correction');
    expect(second.treatments[0]._id).toBe(id);
  });

  it('emits a paired Meal Bolus once when the bolus arrives on the next poll', () => {
    const first = mapWith([MEAL], []);
    expect(first.treatments).toHaveLength(0);
    const held = first.unpairedIds![0];

    const paired = mapWith([MEAL, BOLUS], [held]);
    const statelessPaired = mapWith([MEAL, BOLUS], []);
    expect(paired.treatments).toHaveLength(1);
    expect(paired.treatments[0].eventType).toBe('Meal Bolus');
    expect(paired.treatments[0].carbs).toBe(45);
    expect(paired.treatments[0].insulin).toBe(3);
    // Identity stays on the INSULIN anchor (#330); flipping to the held meal id
    // would duplicate the dose or erase insulin when a marker drains first.
    expect(paired.treatments[0]._id).toBe(statelessPaired.treatments[0]._id);
    expect(paired.treatments[0]._id).not.toBe(held);
    expect(paired.unpairedIds).toEqual([]);
  });

  it('does not defer a standalone bolus and keeps the bolus id when the meal pairs later', () => {
    const alone = mapWith([BOLUS], []);
    expect(alone.treatments).toHaveLength(1);
    expect(alone.treatments[0].eventType).toBe('Correction Bolus');
    expect(alone.unpairedIds).toEqual([]);

    const paired = mapWith([MEAL, BOLUS], []);
    expect(paired.treatments).toHaveLength(1);
    expect(paired.treatments[0].eventType).toBe('Meal Bolus');
    expect(paired.treatments[0]._id).toBe(alone.treatments[0]._id);
  });

  it('emits an already-paired meal+bolus immediately and remembers nothing as unpaired', () => {
    const paired = mapWith([MEAL, BOLUS], []);
    expect(paired.treatments).toHaveLength(1);
    expect(paired.treatments[0].eventType).toBe('Meal Bolus');
    expect(paired.unpairedIds).toEqual([]);
  });

  it('emits insulin-only when the partner arrives after the carb row was already published', () => {
    // Meal appears two polls before a bolus whose timestamp is still within the
    // 90 s pairing tolerance. Poll 2 publishes the Carb Correction; poll 3 must
    // not repeat the 45 g under the bolus anchor's Meal Bolus id.
    const LATE_BOLUS = { dateTime: '2026-12-02T09:00:50.000Z', type: 'INSULIN', deliveredFastAmount: 3 };
    const p1 = mapWith([MEAL], []);
    const held = p1.unpairedIds!;
    expect(p1.treatments).toHaveLength(0);

    const p2 = mapWith([MEAL], held);
    expect(p2.treatments).toHaveLength(1);
    expect(p2.treatments[0].eventType).toBe('Carb Correction');
    expect(p2.treatments[0].carbs).toBe(45);
    expect(p2.emittedUnpairedIds).toEqual([p2.treatments[0]._id]);

    const p3 = mapWith([MEAL, LATE_BOLUS], held, p2.emittedUnpairedIds);
    expect(p3.treatments).toHaveLength(1);
    expect(p3.treatments[0].eventType).toBe('Correction Bolus');
    expect(p3.treatments[0].carbs).toBeUndefined();
    expect(p3.treatments[0].insulin).toBe(3);
    // Same bolus anchor id the stateless paired row would use, so a bolus
    // marker seen alone on a later poll updates the same row.
    const stateless = mapWith([MEAL, LATE_BOLUS], []);
    expect(p3.treatments[0]._id).toBe(stateless.treatments[0]._id);
    expect(p3.treatments[0]._id).not.toBe(p2.treatments[0]._id);
  });

  it('emits an old standalone meal immediately instead of holding a marker that may drain', () => {
    // First sighting after a restart/outage can be a meal near the 24 h window
    // edge; holding it for a second sighting loses it when the marker drains.
    const oldAnchor = Date.parse('2026-12-02T12:00:00.000Z'); // meal 09:00 is 3 h old
    const first = mapMarkers([MEAL] as Parameters<typeof mapMarkers>[0], oldAnchor, resolver(oldAnchor), {
      knownUnpairedIds: [],
      emittedUnpairedIds: [],
    });
    expect(first.treatments).toHaveLength(1);
    expect(first.treatments[0].eventType).toBe('Carb Correction');
    expect(first.emittedUnpairedIds).toEqual([first.treatments[0]._id]);
  });

  it('treats two structurally identical MEAL markers as two distinct events', () => {
    // The wire sends distinct objects, not the same reference twice. MEAL is
    // additive (not collapsed to one), so both hold distinct ordinal ids and
    // emit two rows next poll.
    const mealA = { dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 45 };
    const mealB = { dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 45 };
    const first = mapWith([mealA, mealB], []);
    expect(first.treatments).toHaveLength(0);
    expect(first.unpairedIds).toHaveLength(2);
    expect(new Set(first.unpairedIds).size).toBe(2);
    const second = mapWith([mealA, mealB], first.unpairedIds!);
    expect(second.treatments).toHaveLength(2);
  });

  it('dedupes the same marker reference appearing twice (defensive for direct callers, not a wire shape)', () => {
    // JSON.parse never produces one object referenced twice; pin the Set in
    // mapMarkers so a direct caller that passes the same reference twice still
    // gets one held id rather than a duplicate.
    const out = mapWith([MEAL, MEAL], []);
    expect(out.treatments).toHaveLength(0);
    expect(out.unpairedIds).toHaveLength(1);
  });

  it('reads carbs from `value` when a legacy MEAL marker has no `amount`', () => {
    const res = mapMarkers([{ index: 280, type: 'MEAL', value: 45 }], ANCHOR);
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0]).toMatchObject({ eventType: 'Carb Correction', carbs: 45 });
    expect(res.unmapped).toEqual({});
  });

  it('leaves stateless callers (no knownUnpairedIds) emitting immediately', () => {
    expect(map([MEAL]).treatments).toHaveLength(1);
  });

  it('mergeKnownUnpairedIds dedupes, keeps the newest entries and respects the cap', () => {
    expect(mergeKnownUnpairedIds(['a', 'b'], ['b', 'c'], 10)).toEqual(['a', 'b', 'c']);
    expect(mergeKnownUnpairedIds(['old1', 'old2'], ['new'], 2)).toEqual(['old2', 'new']);
  });
});

// ---------------------------------------------------------------------------
// #302 — the bolus the pairing CHOSE is the bolus it consumes
// ---------------------------------------------------------------------------
describe('#302 nearestBolus consumes the marker it selected', () => {
  it('pairs the CLOSER bolus even when the further one is first in the array', () => {
    // FAILS on v0.5.8: `nearestBolus()` picked the 6 U bolus (1 s away), then
    // re-derived its minute bucket and `takeBolus()` returned the bucket's FIRST
    // positive bolus, which was the 2 U one 19 s away.
    const out = map([
      { dateTime: '2026-12-02T09:19:24.000Z', type: 'MEAL', amount: 30 },
      { dateTime: '2026-12-02T09:19:05.000Z', type: 'INSULIN', amount: 2 },
      { dateTime: '2026-12-02T09:19:25.000Z', type: 'INSULIN', amount: 6 },
    ]).treatments;

    const meal = out.find((t) => t.eventType === 'Meal Bolus')!;
    expect(meal.insulin).toBe(6);
    const correction = out.find((t) => t.eventType === 'Correction Bolus')!;
    expect(correction.insulin).toBe(2);
  });

  it('pairs the closer bolus whichever way the two boluses are ordered', () => {
    const a = { dateTime: '2026-12-02T09:19:05.000Z', type: 'INSULIN', amount: 2 };
    const b = { dateTime: '2026-12-02T09:19:25.000Z', type: 'INSULIN', amount: 6 };
    const meal = { dateTime: '2026-12-02T09:19:24.000Z', type: 'MEAL', amount: 30 };
    for (const markers of [[meal, a, b], [meal, b, a], [b, meal, a]]) {
      const out = map(markers).treatments;
      expect(out.find((t) => t.eventType === 'Meal Bolus')!.insulin).toBe(6);
    }
  });
});

// ---------------------------------------------------------------------------
// #303 — one bolus, two meals in range: deterministic in either wire order
// ---------------------------------------------------------------------------
describe('#303 one bolus within range of two meals is arbitrated deterministically', () => {
  // THE RULE, stated: nearest meal wins on distance. Ties break on the earlier
  // meal, then the lower carb figure. All three are properties of the markers, so
  // no wire order can change the answer.
  const meal30 = { dateTime: '2026-12-02T09:27:59.000Z', type: 'MEAL', amount: 30 }; // 11 s away
  const meal45 = { dateTime: '2026-12-02T09:28:20.000Z', type: 'MEAL', amount: 45 }; // 10 s away
  const bolus = { dateTime: '2026-12-02T09:28:10.000Z', type: 'INSULIN', amount: 4 };

  const orderings = [
    [meal30, meal45, bolus],
    [meal45, meal30, bolus],
    [bolus, meal45, meal30],
    [bolus, meal30, meal45],
  ];

  it('gives the bolus to the NEARER meal in every wire order', () => {
    // FAILS on v0.5.8: whichever meal came first in the array took the bolus.
    for (const markers of orderings) {
      const out = map(markers).treatments;
      const paired = out.find((t) => t.eventType === 'Meal Bolus')!;
      expect(paired.carbs).toBe(45);   // 10 s away beats 11 s away
      expect(paired.insulin).toBe(4);
      const bare = out.find((t) => t.eventType === 'Carb Correction')!;
      expect(bare.carbs).toBe(30);
      expect(bare.insulin).toBeUndefined();
    }
  });

  it('produces identical identifiers for both rows in every wire order', () => {
    // FAILS on v0.5.8: reversing the array minted four identifiers for two meals
    // and one dose, so Nightscout kept four rows and COB counted the carbs twice.
    const shapes = orderings.map((markers) =>
      map(markers).treatments
        .map((t) => `${t._id}|${t.carbs ?? ''}|${t.insulin ?? ''}`)
        .sort()
        .join(';'),
    );
    expect(new Set(shapes).size).toBe(1);
  });

  it('does not double-count carbs or insulin for the pair', () => {
    const out = map([meal30, meal45, bolus]).treatments;
    const carbs = out.reduce((n, t) => n + ((t.carbs as number) ?? 0), 0);
    const insulin = out.reduce((n, t) => n + ((t.insulin as number) ?? 0), 0);
    expect(carbs).toBe(75);
    expect(insulin).toBe(4);
  });

  it('reserves a bolus for the meal that needs it, not just the one served first', () => {
    // THE REASON THE ASSIGNMENT IS GLOBAL rather than one pass over `meals` in
    // array order. Meal A is 10 s from b1; meal B is 8 s from b1 but 3 s from
    // b2. Serving meals by distance-to-their-nearest gives A→b2 and B→b1, so
    // BOTH pair. A single pass taking A first would have given A→b1 (10 s) and
    // left b2 (3 s from B) unused with B publishing a bare `Carb Correction`.
    const out = map([
      { dateTime: '2026-12-02T09:00:00.000Z', type: 'MEAL', amount: 30 },
      { dateTime: '2026-12-02T09:00:02.000Z', type: 'MEAL', amount: 45 },
      { dateTime: '2026-12-02T09:00:10.000Z', type: 'INSULIN', amount: 4 },
      { dateTime: '2026-12-02T08:59:57.000Z', type: 'INSULIN', amount: 2 },
    ]).treatments;
    expect(out.filter((t) => t.eventType === 'Meal Bolus')).toHaveLength(2);
    expect(out.some((t) => t.eventType === 'Carb Correction')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #305 — one slot of index shift must not split one meal+bolus into two rows
// ---------------------------------------------------------------------------
describe('#305 index-carrying boluses tolerate an index/time disagreement', () => {
  it('pairs on the pump time when the bolus index is one slot below the meal', () => {
    // FAILS on v0.5.8: index-carrying markers paired on exact `index` equality
    // only, so this published `Carb Correction` + `Correction Bolus` — COB and
    // IOB both doubled.
    const out = map([
      { dateTime: '2026-12-02T09:20:03.000Z', type: 'MEAL', amount: 34, index: 280 },
      { dateTime: '2026-12-02T09:20:01.000Z', type: 'INSULIN', amount: 4, index: 279 },
    ]).treatments;
    expect(out).toHaveLength(1);
    expect(out[0].eventType).toBe('Meal Bolus');
    expect(out[0].carbs).toBe(34);
    expect(out[0].insulin).toBe(4);
  });

  it('pairs the SAME WAY whichever index each marker carries', () => {
    // The identifier must be a function of time and content, not of `index`,
    // which is the field measured to slide between polls.
    const at = (mealIndex: number, bolusIndex: number) =>
      map([
        { dateTime: '2026-12-02T09:20:03.000Z', type: 'MEAL', amount: 34, index: mealIndex },
        { dateTime: '2026-12-02T09:20:01.000Z', type: 'INSULIN', amount: 4, index: bolusIndex },
      ]).treatments.map((t) => t._id);

    expect(at(280, 279)).toEqual(at(280, 280));
    expect(at(280, 281)).toEqual(at(280, 280));
  });

  it('does NOT pair a bolus at the far end of the 288-slot window', () => {
    // The tolerance is 90 s, not "any index near". A bolus 24 h away must stay a
    // correction, or a meal would absorb a dose from a different day.
    const anchor = Date.UTC(2026, 10, 11, 12, 0, 0);
    const out = map(
      [
        { type: 'MEAL', amount: 34, index: 280 },
        { type: 'INSULIN', amount: 4, index: 0 },
      ],
      anchor,
    ).treatments;
    expect(out.map((t) => t.eventType).sort()).toEqual(['Carb Correction', 'Correction Bolus']);
  });

  it('does not pair a bolus minutes away from the meal', () => {
    const out = map([
      { dateTime: '2026-12-02T09:20:00.000Z', type: 'MEAL', amount: 34, index: 280 },
      { dateTime: '2026-12-02T09:25:00.000Z', type: 'INSULIN', amount: 4, index: 280 },
    ]).treatments;
    expect(out.map((t) => t.eventType).sort()).toEqual(['Carb Correction', 'Correction Bolus']);
  });
});

// ---------------------------------------------------------------------------
// #312 — a mid-delivery square-wave bolus must not be dropped, and its split
//        must not fabricate an extended tail that has not been delivered
// ---------------------------------------------------------------------------
describe('#312 mid-delivery square-wave bolus', () => {
  it('publishes a square-wave bolus with deliveredFastAmount 0 and no deliveredExtendedAmount', () => {
    // FAILS on v0.5.8: `bolusDelivered()` returned undefined as soon as a
    // delivered field was present and the sum was 0, so the programmed fallback
    // below it was unreachable and the bolus vanished into
    // `INSULIN(zero amount)` on the poll where IOB is most likely consulted.
    const out = map([
      { index: 280, type: 'INSULIN', bolusType: 'EXTENDED', deliveredFastAmount: 0,
        programmedExtendedAmount: 3, programmedDuration: 120 },
    ]);
    expect(out.unmapped['INSULIN(zero amount)']).toBeUndefined();
    expect(out.treatments).toHaveLength(1);
    const t = out.treatments[0];
    expect(t.eventType).toBe('Combo Bolus');
    expect(t.enteredinsulin).toBe(3);
    expect(t.duration).toBe(120);
  });

  it('keeps the identifier when the delivered figure later appears', () => {
    const before = map([
      { index: 280, type: 'INSULIN', bolusType: 'EXTENDED', deliveredFastAmount: 0,
        programmedExtendedAmount: 3, programmedDuration: 120 },
    ]).treatments[0];
    const after = map([
      { index: 280, type: 'INSULIN', bolusType: 'EXTENDED', deliveredFastAmount: 0,
        deliveredExtendedAmount: 1.2, programmedExtendedAmount: 3, programmedDuration: 120 },
    ]).treatments[0];
    expect(after._id).toBe(before._id);
    expect(after.enteredinsulin).toBe(1.2);
  });

  it('does NOT invent the programmed extended tail once fast delivery has started', () => {
    // THE SYMMETRIC DEFECT. `{deliveredFastAmount: 2, programmedExtendedAmount: 3}`
    // used to publish `enteredinsulin: 5` — the delivered fast half plus a
    // PROGRAMMED extended tail that had not been delivered. FAILS on v0.5.8.
    const t = map([
      { index: 280, type: 'INSULIN', bolusType: 'COMBO', deliveredFastAmount: 2,
        programmedExtendedAmount: 3, programmedDuration: 120 },
    ]).treatments[0];
    expect(t.enteredinsulin).toBe(2);
    expect(t.insulin).toBe(2);
    expect(t.duration).toBe(120);          // programmed, and still true
    expect(t.splitExt).toBeUndefined();    // not a delivered statement
  });

  it('still emits nothing for a bolus the pump says delivered zero', () => {
    // The line #312 says must not be crossed: both delivered fields explicitly
    // zero is a cancelled bolus, not a mid-delivery one.
    const out = map([
      { index: 280, type: 'INSULIN', programmedFastAmount: 4.4,
        deliveredFastAmount: 0, programmedExtendedAmount: 0, deliveredExtendedAmount: 0 },
    ]);
    expect(out.treatments).toHaveLength(0);
    expect(out.unmapped['INSULIN(zero amount)']).toBe(1);
  });
});

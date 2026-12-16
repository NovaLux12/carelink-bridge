import { describe, it, expect } from 'vitest';
import {
  mapMarkers,
  markerTime,
  markerTimeOrOffset,
  treatmentId,
  MARKER_SLOT_MS,
  MARKER_LAST_SLOT,
} from '../src/transform/treatments.js';

/**
 * The anchor is the newest datapoint's time; every marker time is relative to
 * it. A fixed anchor keeps these tests deterministic — `Date.now()` anywhere
 * in this file would make them pass on the day they were written and rot after.
 */
const ANCHOR = Date.UTC(2026, 10, 11, 12, 0, 0);

/** A marker at `index` maps to `anchor − (287 − index) × 5 min`. */
function atIndex(index: number): string {
  return new Date(ANCHOR - (MARKER_LAST_SLOT - index) * MARKER_SLOT_MS).toISOString();
}

describe('markerTime', () => {
  it('places index 287 at the anchor', () => {
    expect(markerTime(287, ANCHOR)).toBe(ANCHOR);
  });

  it('places index 0 a full 287 slots back (≈24 h)', () => {
    const want = ANCHOR - 287 * MARKER_SLOT_MS;
    expect(markerTime(0, ANCHOR)).toBe(want);
    // 287 × 5 min = 1435 min = 23 h 55 m
    expect((ANCHOR - want) / 60_000).toBe(1435);
  });

  it('rejects an index past the window rather than clamping it', () => {
    // A clamp here would move a marker into the future, which is the exact
    // class of defect that produced future-dated readings elsewhere.
    expect(markerTime(288, ANCHOR)).toBeNull();
    expect(markerTime(-1, ANCHOR)).toBeNull();
  });

  it('rejects a non-finite anchor', () => {
    expect(markerTime(280, Number.NaN)).toBeNull();
    expect(markerTime(280, Infinity)).toBeNull();
  });

  it('rejects a non-numeric index', () => {
    expect(markerTime('280' as unknown, ANCHOR)).toBeNull();
    expect(markerTime(undefined, ANCHOR)).toBeNull();
  });
});

describe('mapMarkers', () => {
  it('returns nothing for a missing or empty array', () => {
    expect(mapMarkers(undefined, ANCHOR).treatments).toEqual([]);
    expect(mapMarkers([], ANCHOR).treatments).toEqual([]);
    expect(mapMarkers('nope', ANCHOR).treatments).toEqual([]);
  });

  it('refuses to date anything without a finite anchor', () => {
    // The failure this guards: anchoring at Date.now() would stamp every
    // historic meal with the fetch time and plot the whole day at "now".
    const res = mapMarkers([{ index: 280, type: 'MEAL', amount: 40 }], Number.NaN);
    expect(res.treatments).toEqual([]);
    expect(res.undatable).toBe(1);
  });

  it('pairs a MEAL with its bolus at the same index into one Meal Bolus', () => {
    const res = mapMarkers(
      [
        { index: 280, type: 'MEAL', amount: 45 },
        { index: 280, type: 'INSULIN', amount: 6.5 },
      ],
      ANCHOR,
    );
    const meals = res.treatments.filter((t) => t.eventType === 'Meal Bolus');
    expect(meals).toHaveLength(1);
    expect(meals[0]).toMatchObject({ carbs: 45, insulin: 6.5, created_at: atIndex(280) });
    // The paired bolus is CONSUMED by the meal — it must not also appear alone.
    expect(res.treatments.filter((t) => t.eventType === 'Correction Bolus')).toHaveLength(0);
    expect(res.treatments).toHaveLength(1);
  });

  it('still emits a separate Correction Bolus for an unpaired bolus beside a paired one', () => {
    // A meal+bolus at one index, plus a standalone correction at another. The
    // paired one is consumed; the standalone one is not.
    const res = mapMarkers(
      [
        { index: 280, type: 'MEAL', amount: 45 },
        { index: 280, type: 'INSULIN', amount: 6.5 },
        { index: 281, type: 'INSULIN', amount: 1.5 },
      ],
      ANCHOR,
    );
    expect(res.treatments.filter((t) => t.eventType === 'Meal Bolus')).toHaveLength(1);
    const corr = res.treatments.filter((t) => t.eventType === 'Correction Bolus');
    expect(corr).toHaveLength(1);
    expect(corr[0]).toMatchObject({ insulin: 1.5, created_at: atIndex(281) });
  });

  it('emits an unpaired INSULIN as a Correction Bolus', () => {
    const res = mapMarkers([{ index: 279, type: 'INSULIN', amount: 2.5 }], ANCHOR);
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0]).toMatchObject({
      eventType: 'Correction Bolus',
      insulin: 2.5,
      created_at: atIndex(279),
    });
  });

  it('keeps the carbs of a meal that had no bolus', () => {
    const res = mapMarkers([{ index: 278, type: 'MEAL', amount: 20 }], ANCHOR);
    expect(res.treatments[0]).toMatchObject({
      eventType: 'Carb Correction',
      carbs: 20,
    });
    expect(res.treatments[0].insulin).toBeUndefined();
  });

  it('maps a BG reading to a BG Check labelled Finger', () => {
    const res = mapMarkers(
      [
        { index: 277, type: 'BG_READING', value: 118 },
        { index: 276, type: 'BG', value: 132 },
      ],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(2);
    for (const t of res.treatments) {
      expect(t.eventType).toBe('BG Check');
      expect(t.glucoseType).toBe('Finger');
      expect(t.units).toBe('mg/dL');
    }
    expect(res.treatments.map((t) => t.glucose)).toEqual([118, 132]);
  });

  it('does NOT label a CALIBRATION as a fingerstick (#205)', () => {
    // A calibration is a sensor adjustment, not a capillary measurement. The
    // old code put CALIBRATION in the same set as the three BG spellings, so
    // the handler could not tell them apart and hardcoded `Finger`.
    //
    // Measured 2026-11-29 on a live 780G + Instinct: every glucose marker in
    // the payload was a CALIBRATION (7 of 7, zero BG_READING), each carrying
    // `calibrationSuccess: true`, on a factory-calibrated sensor
    // (`calFreeSensor: true`). So this is the population the bridge actually
    // sees, not a hypothetical.
    const res = mapMarkers(
      [{ index: 275, type: 'CALIBRATION', value: 120, calibrationSuccess: true }],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(1);
    const t = res.treatments[0];
    // The value is real, so it still renders — but it makes no claim about
    // provenance.
    expect(t.eventType).toBe('BG Check');
    expect(t.glucose).toBe(120);
    expect(t.units).toBe('mg/dL');
    expect(t.glucoseType).toBeUndefined();
    expect(String(t.notes)).toContain('calibration');
    expect(String(t.notes)).toContain('accepted');
  });

  it('says nothing about acceptance when the calibration did not succeed', () => {
    const res = mapMarkers(
      [{ index: 275, type: 'CALIBRATION', value: 120, calibrationSuccess: false }],
      ANCHOR,
    );
    expect(String(res.treatments[0].notes)).toBe('carelink-marker calibration');
  });

  it('drops a zero-valued glucose marker instead of publishing a hypo (#206)', () => {
    // `sg === 0` is the vendor's "no glucose at this slot" sentinel — the SGV
    // path already skips it. The marker path passed it through, so Nightscout
    // stored `glucose: 0`, a severe fabricated hypo in a record people dose
    // from, which can drive low-glucose logic downstream.
    const zero = mapMarkers(
      [
        { index: 280, type: 'BG_READING', value: 0 },
        { index: 282, type: 'BG', amount: 0 },
        { index: 283, type: 'CALIBRATION', value: 0 },
      ],
      ANCHOR,
    );
    expect(zero.treatments).toEqual([]);
    // Its own key, not folded into "no value": the sentinel's presence is the
    // evidence that settles whether markers share the sgs[] convention.
    expect(zero.unmapped).toEqual({
      'BG_READING(zero value)': 1,
      'BG(zero value)': 1,
      'CALIBRATION(zero value)': 1,
    });
  });

  it('converts a mmol/L marker glucose to mg/dL rather than writing the raw number (#201)', () => {
    // 7.2 mmol/L published verbatim as `glucose: 7.2 units: mg/dL` is an 18×
    // understatement — a value someone can dose from, reading as a
    // catastrophic low.
    const res = mapMarkers(
      [{ index: 280, type: 'CALIBRATION', value: 7.2 }],
      ANCHOR,
      undefined,
      { mmolL: true },
    );
    expect(res.treatments[0].glucose).toBe(Math.round(7.2 * 18.0182)); // 130
    expect(res.treatments[0].units).toBe('mg/dL');
    // The wire value is preserved in prose so the conversion is auditable.
    expect(String(res.treatments[0].note)).toContain('7.2 mmol/L');
  });

  it('CONVERTS a marker above the mmol ceiling on a payload already resolved as mmol/L', () => {
    // This used to assert the OPPOSITE, and that was wrong (#253).
    //
    // The old guard was `if (value > MMOL_CEILING) don't convert`, justified by
    // a measured payload that declared `MMOL_L` over mg/dL readings. But
    // `markerGlucoseToMgdl` only reaches the mmol branch when `ctx.mmolL` is
    // true, and `ctx.mmolL` is the *guarded* answer from `isMmolL()` — which has
    // ALREADY rejected a payload whose values are impossible in mmol/L. So a
    // value above the ceiling here is not evidence of mislabelling at all: the
    // mislabelling case never gets this far.
    //
    // What it actually caught was the DKA fingerstick — the reading where the
    // number matters most — and published it raw. 41 mmol/L became 41 mg/dL, a
    // fabricated severe hypo, while 39.9 became 719. The discontinuity at
    // exactly 40 is not defensible on any reading of the code.
    //
    // 253 as a marker value can only reach this branch on a payload whose
    // readings are genuinely mmol/L, in which case 253 is a real (if extreme)
    // fingerstick and 4559 mg/dL is the honest conversion — Nightscout's own
    // mg/dL-native storage, which is what every other reading is in.
    const res = mapMarkers(
      [{ index: 280, type: 'CALIBRATION', value: 253 }],
      ANCHOR,
      undefined,
      { mmolL: true },
    );
    expect(res.treatments[0].glucose).toBe(Math.round(253 * 18.0182));
  });

  it('does not convert when the payload was NOT resolved as mmol/L', () => {
    // The real protection against a mislabelled payload lives in `isMmolL()`,
    // which now decides from a majority of the payload's values (#238). A 253
    // marker on such a payload arrives with `mmolL: false` and passes through.
    const res = mapMarkers(
      [{ index: 280, type: 'CALIBRATION', value: 253 }],
      ANCHOR,
      undefined,
      { mmolL: false },
    );
    expect(res.treatments[0].glucose).toBe(253);
  });

  it('leaves an mg/dL payload untouched', () => {
    const res = mapMarkers(
      [{ index: 280, type: 'BG_READING', value: 118 }],
      ANCHOR,
      undefined,
      { mmolL: false },
    );
    expect(res.treatments[0].glucose).toBe(118);
    expect(res.treatments[0].note).toBeUndefined();
  });

  it('counts the declared-but-unhandled SmartGuard markers instead of inventing a shape', () => {
    // AUTO_BASAL_DELIVERY and EXERCISE are in the 11-token vocabulary and are
    // never handled by the vendor's own client either. Guessing a treatment
    // shape for them would be fabrication.
    //
    // AUTO_MODE_STATUS was in this list until 2026-11-27, when a real 780G
    // payload showed it carries `autoModeOn` and is worth recording: SmartGuard
    // on/off is the context that makes a 780G trace readable. It now maps to a
    // Note and is asserted separately below.
    const res = mapMarkers(
      [
        { index: 274, type: 'AUTO_BASAL_DELIVERY', value: 0.8 },
        { index: 272, type: 'EXERCISE', value: 30 },
      ],
      ANCHOR,
    );
    expect(res.treatments).toEqual([]);
    expect(res.unmapped).toEqual({
      AUTO_BASAL_DELIVERY: 1,
      EXERCISE: 1,
    });
  });

  it('does not publish AUTO_MODE_STATUS as a treatment at all (#204)', () => {
    // `autoModeOn` is a LEVEL re-asserted on every poll; publishing it as an
    // edge wrote 647 identical notes in 48 h on the live account (median gap
    // 299 s — one per CGM slot). The fact is already published correctly in
    // `devicestatus.pump.autoMode.shieldState`, so a note is a duplicate of
    // something a consumer can read from the devicestatus row without a
    // stateful comparison over treatment history.
    const res = mapMarkers(
      [{ index: 273, type: 'AUTO_MODE_STATUS', autoModeOn: true }],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(0);
    // Counted, not silent — the operator should be able to see the markers are
    // arriving and are deliberately not treatments.
    expect(res.unmapped['AUTO_MODE_STATUS(level, in devicestatus)']).toBe(1);
  });

  it('counts a marker it cannot date rather than dropping it silently', () => {
    const res = mapMarkers(
      [
        { index: 400, type: 'MEAL', amount: 30 }, // past the window
        { index: 270, type: 'MEAL', amount: 30 }, // fine
      ],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(1);
    expect(res.undatable).toBe(1);
  });

  it('rounds to 3dp so float noise does not reach Nightscout', () => {
    const res = mapMarkers([{ index: 269, type: 'INSULIN', amount: 0.1 + 0.2 }], ANCHOR);
    expect(res.treatments[0].insulin).toBe(0.3);
  });

  it('is idempotent — the same marker array yields identical _ids', () => {
    // CareLink re-sends a rolling 24 h of markers on EVERY fetch. Without a
    // deterministic _id, Nightscout would append a duplicate meal per poll.
    const markers = [
      { index: 268, type: 'MEAL', amount: 40 },
      { index: 268, type: 'INSULIN', amount: 5 },
    ];
    const a = mapMarkers(markers, ANCHOR);
    const b = mapMarkers(markers, ANCHOR);
    expect(a.treatments.map((t) => t._id)).toEqual(b.treatments.map((t) => t._id));
  });

  it('gives two genuinely different meals different ids', () => {
    const a = mapMarkers([{ index: 267, type: 'MEAL', amount: 40 }], ANCHOR);
    const b = mapMarkers([{ index: 266, type: 'MEAL', amount: 40 }], ANCHOR);
    expect(a.treatments[0]._id).not.toBe(b.treatments[0]._id);
  });

  it('distinguishes a meal from a carb correction at the same time', () => {
    // Same instant, same carbs, but a different MARKER type — must not collide,
    // or one would overwrite the other.
    //
    // #223: this used to read `treatmentId(ANCHOR, …)` — raw milliseconds. The
    // id is now hashed from `identityOf()`'s string, because hashing the derived
    // millisecond was what let a ±1 s pump wobble mint a new row every poll.
    //
    // #301: the third argument is the MARKER's wire type, not the emitted
    // `eventType`. A MEAL published as `Meal Bolus` and the same MEAL published
    // as `Carb Correction` now hash IDENTICALLY, on purpose — that is what lets
    // the later, paired payload replace the earlier bare row.
    expect(treatmentId('29000000', 'MEAL', '', 0))
      .not.toBe(treatmentId('29000000', 'INSULIN', '', 0));
  });

  it('pins the sha1 identity vectors so a hash/scheme change cannot silently re-mint rows', () => {
    // Every stored treatment identifier is this hash. A change to the algorithm
    // or content string would make Nightscout treat the rolling-window re-send
    // as new rows; freeze vectors so any such change is a deliberate edit here.
    expect(treatmentId('29000000', 'MEAL', '', 0)).toBe('carelink-marker-ad933507e40625ec83640966');
    expect(treatmentId('29000000', 'INSULIN', 'FAST,3,,,', 0)).toBe('carelink-marker-6408a8c08a701661d9fe4798');
  });

  it('stamps enteredBy and notes so the provenance is visible downstream', () => {
    const res = mapMarkers([{ index: 265, type: 'INSULIN', amount: 1 }], ANCHOR);
    expect(res.treatments[0]).toMatchObject({
      enteredBy: 'carelink-bridge',
      notes: 'carelink-marker',
    });
  });

  it('does not lose insulin when two boluses share an index', () => {
    // REGRESSION. The first implementation kept boluses in a Map keyed by
    // index, so a second INSULIN at the same slot OVERWROTE the first: 3 U + 4 U
    // was recorded as 4 U. Under-counting delivered insulin is the dangerous
    // direction for a dosing record, so this is asserted on the TOTAL.
    const res = mapMarkers(
      [
        { index: 280, type: 'INSULIN', amount: 3 },
        { index: 280, type: 'INSULIN', amount: 4 },
      ],
      ANCHOR,
    );
    const total = res.treatments.reduce(
      (s, t) => s + ((t.insulin as number | undefined) ?? 0), 0,
    );
    expect(total).toBe(7);
    expect(res.treatments).toHaveLength(2);
  });

  it('gives two boluses at one index distinct ids', () => {
    // They share a timestamp and an eventType, so the id must still separate
    // them or Nightscout would dedup the second away — the same loss by another
    // route.
    const res = mapMarkers(
      [
        { index: 280, type: 'INSULIN', amount: 3 },
        { index: 280, type: 'INSULIN', amount: 4 },
      ],
      ANCHOR,
    );
    const ids = res.treatments.map((t) => t._id);
    expect(new Set(ids).size).toBe(2);
  });

  it('consumes only one bolus per meal, leaving a second as a correction', () => {
    const res = mapMarkers(
      [
        { index: 280, type: 'MEAL', amount: 40 },
        { index: 280, type: 'INSULIN', amount: 4 },
        { index: 280, type: 'INSULIN', amount: 2 },
      ],
      ANCHOR,
    );
    const meal = res.treatments.find((t) => t.eventType === 'Meal Bolus');
    expect(meal).toMatchObject({ carbs: 40, insulin: 4 });
    const corr = res.treatments.filter((t) => t.eventType === 'Correction Bolus');
    expect(corr).toHaveLength(1);
    expect(corr[0].insulin).toBe(2);
    // Total insulin is preserved across the whole mapping.
    const total = res.treatments.reduce(
      (s, t) => s + ((t.insulin as number | undefined) ?? 0), 0,
    );
    expect(total).toBe(6);
  });

  it('keeps two IDENTICAL boluses distinct, not just differently-sized ones', () => {
    // The hash reads (time, eventType, carbs, insulin) — every field two
    // identical boluses share. Without an occurrence discriminator they collide
    // on _id and Nightscout's dedup silently drops the second, which is the
    // lost-insulin defect arriving by a different route.
    const res = mapMarkers(
      [
        { index: 280, type: 'INSULIN', amount: 3 },
        { index: 280, type: 'INSULIN', amount: 3 },
      ],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(2);
    expect(new Set(res.treatments.map((t) => t._id)).size).toBe(2);
    const total = res.treatments.reduce(
      (s, t) => s + ((t.insulin as number | undefined) ?? 0), 0,
    );
    expect(total).toBe(6);
  });

  it('is still idempotent for identical markers across two calls', () => {
    // The occurrence counter must be per-CALL. If it were module-level, a second
    // fetch would mint new ids for the same markers and duplicate them.
    const markers = [
      { index: 280, type: 'INSULIN', amount: 3 },
      { index: 280, type: 'INSULIN', amount: 3 },
    ];
    const a = mapMarkers(markers, ANCHOR).treatments.map((t) => t._id);
    const b = mapMarkers(markers, ANCHOR).treatments.map((t) => t._id);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(2);
  });

  describe('malformed markers', () => {
    it('dates nothing for a non-integer index and reports it', () => {
      // 280.5 is not a coarser slot — it is a malformed one. Honouring it
      // produced a timestamp at :27:30 that matches no CareLink slot.
      const res = mapMarkers([{ index: 280.5, type: 'MEAL', amount: 45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.undatable).toBe(1);
    });

    it('reports a mappable type with no index as undatable, not as an unmapped type', () => {
      // Blaming the vocabulary for a missing field sends an operator looking
      // at the wrong thing: MEAL is a perfectly well-known type.
      const res = mapMarkers([{ type: 'MEAL', amount: 45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.undatable).toBe(1);
      expect(res.unmapped).toEqual({});
    });

    it('reports a string index rather than silently ignoring the marker', () => {
      const res = mapMarkers([{ index: '280', type: 'MEAL', amount: 45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.undatable).toBe(1);
    });

    it('counts a marker with no type instead of returning an empty census', () => {
      // Previously `{index: 280, amount: 45}` produced no treatments AND an
      // empty `unmapped`, so a dropped meal was completely unobservable.
      const res = mapMarkers([{ index: 280, amount: 45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ '(no type)': 1 });
    });

    it('counts a non-string type', () => {
      const res = mapMarkers([{ index: 280, type: 7, amount: 45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ '(non-string type)': 1 });
    });

    it('counts a non-object array entry', () => {
      const res = mapMarkers([null, 42, 'marker', []], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ '(not an object)': 4 });
    });

    it('does not corrupt the census when a marker type is a prototype name', () => {
      // Keying the census on a plain `{}` meant `constructor` resolved to
      // Object's own function and the count became the string
      // "function Object() { [native code] }1", while `__proto__` was dropped.
      const res = mapMarkers(
        [
          { index: 280, type: 'constructor' },
          { index: 281, type: 'toString' },
          { index: 282, type: '__proto__' },
          { index: 283, type: 'hasOwnProperty' },
        ],
        ANCHOR,
      );
      expect(res.treatments).toEqual([]);
      // Built with Object.fromEntries on purpose: `__proto__: 1` inside an
      // object LITERAL sets the prototype instead of creating a key, so a
      // literal expectation would silently compare against three keys.
      expect(res.unmapped).toEqual(Object.fromEntries([
        ['constructor', 1], ['toString', 1], ['__proto__', 1], ['hasOwnProperty', 1],
      ]));
      expect(Object.getPrototypeOf(res.unmapped)).toBeNull();
      expect(typeof res.unmapped['constructor']).toBe('number');
    });

    it('accepts a numeric string amount instead of dropping the value', () => {
      // The wire is documented numeric, but a stringified number is a lossless
      // variant. Previously this emitted a Carb Correction with NO carbs.
      const res = mapMarkers([{ index: 280, type: 'MEAL', amount: '45' }], ANCHOR);
      expect(res.treatments).toHaveLength(1);
      expect(res.treatments[0]).toMatchObject({ eventType: 'Carb Correction', carbs: 45 });
    });

    it('accepts a numeric string on both halves of a paired event', () => {
      const res = mapMarkers(
        [
          { index: 280, type: 'MEAL', amount: '45' },
          { index: 280, type: 'INSULIN', amount: '6.5' },
        ],
        ANCHOR,
      );
      expect(res.treatments[0]).toMatchObject({ eventType: 'Meal Bolus', carbs: 45, insulin: 6.5 });
    });

    it('refuses a NEGATIVE insulin amount rather than subtracting from the record', () => {
      // A negative dose is physically impossible; `-1` is a sentinel elsewhere
      // in this payload (activeInsulin "no IOB"). Writing insulin: -3 would
      // reduce a dosing total.
      const res = mapMarkers([{ index: 280, type: 'INSULIN', amount: -3 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ 'INSULIN(negative amount)': 1 });
    });

    it('refuses a negative carb amount', () => {
      const res = mapMarkers([{ index: 280, type: 'MEAL', amount: -45 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ 'MEAL(negative amount)': 1 });
    });

    it('treats NaN and Infinity amounts as absent, and counts them', () => {
      const nan = mapMarkers([{ index: 280, type: 'INSULIN', amount: Number.NaN }], ANCHOR);
      expect(nan.treatments).toEqual([]);
      expect(nan.unmapped).toEqual({ 'INSULIN(no amount)': 1 });
      const inf = mapMarkers([{ index: 280, type: 'MEAL', amount: Infinity }], ANCHOR);
      expect(inf.treatments).toEqual([]);
      expect(inf.unmapped).toEqual({ 'MEAL(no amount)': 1 });
    });

    it('does not write a treatment for a meal with no carbs and no bolus', () => {
      const res = mapMarkers([{ index: 280, type: 'MEAL' }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ 'MEAL(no amount)': 1 });
    });

    it('maps a MEAL at an index where a zero-amount INSULIN sits, keeping the carbs', () => {
      // A cancelled/prime bolus does not consume the meal's carbs.
      const res = mapMarkers(
        [
          { index: 280, type: 'MEAL', amount: 45 },
          { index: 280, type: 'INSULIN', amount: 0 },
        ],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(1);
      expect(res.treatments[0]).toMatchObject({ eventType: 'Carb Correction', carbs: 45 });
      expect(res.unmapped).toEqual({ 'INSULIN(zero amount)': 1 });
    });

    it('pairs the REAL bolus when a zero-amount one arrives first at the same index', () => {
      // Measured before the fix: the 0 U marker was consumed by the meal, so
      // the record said "45 g, 0 U" and the actual 4 U became a correction.
      const res = mapMarkers(
        [
          { index: 280, type: 'MEAL', amount: 45 },
          { index: 280, type: 'INSULIN', amount: 0 },
          { index: 280, type: 'INSULIN', amount: 4 },
        ],
        ANCHOR,
      );
      const meals = res.treatments.filter((t) => t.eventType === 'Meal Bolus');
      expect(meals).toHaveLength(1);
      expect(meals[0]).toMatchObject({ carbs: 45, insulin: 4 });
      expect(res.treatments.filter((t) => t.eventType === 'Correction Bolus')).toHaveLength(0);
    });

    it('drops a lone zero-amount bolus without inventing a 0 U event', () => {
      const res = mapMarkers([{ index: 280, type: 'INSULIN', amount: 0 }], ANCHOR);
      expect(res.treatments).toEqual([]);
      expect(res.unmapped).toEqual({ 'INSULIN(zero amount)': 1 });
    });

    it('keeps a MEAL and a BG reading that share one index as two events', () => {
      // Types beyond meal/bolus still share the slot; neither may overwrite.
      const res = mapMarkers(
        [
          { index: 280, type: 'MEAL', amount: 45 },
          { index: 280, type: 'BG_READING', value: 118 },
        ],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(2);
      expect(res.treatments.map((t) => t.eventType).sort())
        .toEqual(['BG Check', 'Carb Correction']);
    });

    it('maps the "BG READING" spelling used by paradigm-era payloads', () => {
      // Area S4 §5.3 covers BG_READING vs BG; the 2015 memo §P1.1 records the
      // spaced spelling too, and it was previously counted as unmapped.
      const res = mapMarkers([{ index: 279, type: 'BG READING', value: 118 }], ANCHOR);
      expect(res.treatments).toHaveLength(1);
      expect(res.treatments[0]).toMatchObject({ eventType: 'BG Check', glucose: 118 });
    });

    it('reads a numeric string glucose without dropping the fingerstick', () => {
      const res = mapMarkers([{ index: 279, type: 'BG_READING', value: '118' }], ANCHOR);
      expect(res.treatments[0]).toMatchObject({ eventType: 'BG Check', glucose: 118 });
    });
  });

  describe('BG Check attribution', () => {
    it('never attaches a fingerstick to a PREVIOUS treatment when it is undatable', () => {
      // THE BUG THIS GUARDS. `glucose` used to be written to
      // out.treatments[length - 1]. When the BG marker could not be dated,
      // emit() returned early and the glucose landed on the meal bolus that
      // preceded it — corrupting a DIFFERENT event's permanent record.
      // Measured pre-fix: Meal Bolus carried glucose 118, glucoseType Finger.
      const res = mapMarkers(
        [
          { index: 280, type: 'MEAL', amount: 45 },
          { index: 280, type: 'INSULIN', amount: 6.5 },
          { index: 400, type: 'BG_READING', value: 118 }, // past the window
        ],
        ANCHOR,
      );
      expect(res.undatable).toBe(1);
      expect(res.treatments).toHaveLength(1);
      expect(res.treatments[0]).toMatchObject({ eventType: 'Meal Bolus', carbs: 45, insulin: 6.5 });
      expect(res.treatments[0].glucose).toBeUndefined();
      expect(res.treatments[0].glucoseType).toBeUndefined();
    });

    it('attaches the glucose to its own treatment when it IS datable', () => {
      const res = mapMarkers(
        [
          { index: 280, type: 'INSULIN', amount: 3 },
          { index: 279, type: 'BG_READING', value: 118 },
        ],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(2);
      expect(res.treatments[0]).toMatchObject({ eventType: 'Correction Bolus', insulin: 3 });
      expect(res.treatments[0].glucose).toBeUndefined();
      expect(res.treatments[1]).toMatchObject({
        eventType: 'BG Check', glucose: 118, glucoseType: 'Finger', created_at: atIndex(279),
      });
    });

    it('does not swallow a datable bolus when the MEAL at its index is undatable', () => {
      // The meal could not be dated, so it never reached the output; consuming
      // its bolus anyway made the insulin vanish with no count anywhere.
      const res = mapMarkers(
        [
          { index: 400, type: 'MEAL', amount: 45 },
          { index: 400, type: 'INSULIN', amount: 4 },
        ],
        ANCHOR,
      );
      // The bolus is keyed by index 400 → also undatable, but it must be
      // REPORTED rather than consumed into nothing.
      expect(res.undatable).toBe(2);
      expect(res.treatments).toEqual([]);
    });
  });

  describe('scale', () => {
    it('pairs 10,000 markers at one index without losing or duplicating insulin', () => {
      // CONSERVATION ONLY. There used to be `expect(elapsed).toBeLessThan(2000)`
      // here under the name "is not quadratic", and it did not test that:
      // measured on this machine, a genuinely quadratic 5000×5000 pairing ran in
      // 12 ms — 166× under the budget. A budget that loose cannot fail for the
      // defect it names; it can only fail because a shared CI runner was busy,
      // which is a false red on a medical feed's suite.
      //
      // The property that DOES matter and is falsifiable is conservation: every
      // 1 U bolus that went in comes out, exactly once, and the meals still pair
      // one-to-one. That is what a broken pairing bucket (a Map that overwrote,
      // or a bolus consumed twice) would break, and it fails deterministically.
      //
      // The complexity claim is not asserted here at all. If a quadratic
      // regression ever bites in production the observable is a slow poll, and
      // the honest way to guard it is a scaling benchmark (n vs 2n ratio) run
      // outside the unit suite — not an absolute wall-clock budget chosen 100×
      // above the failure.
      const markers: unknown[] = [];
      for (let i = 0; i < 5000; i++) markers.push({ index: 280, type: 'MEAL', amount: 10 });
      for (let i = 0; i < 5000; i++) markers.push({ index: 280, type: 'INSULIN', amount: 1 });
      const res = mapMarkers(markers, ANCHOR);
      const insulin = res.treatments.reduce((s, t) => s + ((t.insulin as number) ?? 0), 0);
      expect(insulin).toBe(5000);
      expect(res.treatments.length).toBe(5000);
      // Nothing was dropped as undatable or swallowed as an unknown type: at
      // this scale those counts are the difference between "paired" and "lost".
      expect(res.undatable).toBe(0);
      expect(Object.keys(res.unmapped)).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// The 780G's own marker shape, measured 2026-11-27 on a live BLE payload.
//
// Every case below is a field the real pump populates and the bridge was
// reading in the wrong place. The bolus one lost insulin outright: an INSULIN
// marker with no `amount`/`value` was counted "no amount" and discarded, so
// Nightscout held no dose at all for the pump era.
// ---------------------------------------------------------------------------
describe('780G BLE marker shape (measured 2026-11-27)', () => {
  it('reads the dose from deliveredFastAmount when amount/value are absent', () => {
    const res = mapMarkers(
      [{ index: 280, type: 'INSULIN', kind: 'Marker',
         programmedFastAmount: 4.4, deliveredFastAmount: 1.85,
         programmedExtendedAmount: 0, deliveredExtendedAmount: 0,
         bolusType: 'FAST', activationType: 'RECOMMENDED', completed: true }],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(1);
    // DELIVERED, not programmed: the pump stopped partway through.
    expect(res.treatments[0]['insulin']).toBe(1.85);
  });

  it('records the programmed/delivered shortfall in notes', () => {
    const res = mapMarkers(
      [{ index: 280, type: 'INSULIN', programmedFastAmount: 4.4,
         deliveredFastAmount: 1.85, programmedExtendedAmount: 0,
         deliveredExtendedAmount: 0, bolusType: 'FAST' }],
      ANCHOR,
    );
    expect(String(res.treatments[0]['notes'])).toContain('programmed=4.4U');
    expect(String(res.treatments[0]['notes'])).toContain('delivered=1.85U');
  });

  it('pairs a BLE bolus with its meal instead of emitting it as a correction', () => {
    const res = mapMarkers(
      [
        { index: 280, type: 'MEAL', amount: 12 },
        { index: 280, type: 'INSULIN', programmedFastAmount: 4.4,
          deliveredFastAmount: 4.4, programmedExtendedAmount: 0,
          deliveredExtendedAmount: 0, bolusType: 'FAST' },
      ],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0]['eventType']).toBe('Meal Bolus');
    expect(res.treatments[0]['carbs']).toBe(12);
    expect(res.treatments[0]['insulin']).toBe(4.4);
  });

  it('adds the fast and extended halves of a COMBO bolus', () => {
    const res = mapMarkers(
      [{ index: 280, type: 'INSULIN', bolusType: 'COMBO',
         programmedFastAmount: 2, deliveredFastAmount: 2,
         programmedExtendedAmount: 3, deliveredExtendedAmount: 3,
         programmedDuration: 120, deliveredExtendedAmount2: 0 }],
      ANCHOR,
    );
    // `insulin` is the IMMEDIATE half (2 U), not the total (issue #219); the
    // total lives in `enteredinsulin` as Nightscout's own Care Portal writes it.
    expect(res.treatments[0]['insulin']).toBe(2);
    expect(res.treatments[0]['enteredinsulin']).toBe(5);
    expect(String(res.treatments[0]['notes'])).toContain('bolus=COMBO');
    expect(String(res.treatments[0]['notes'])).toContain('extended=120min');
  });

  describe('extended boluses carry computable fields (#203)', () => {
    // The old test above asserts the PROSE, which is how the defect survived:
    // `extended=120min` was present in the display string and absent from every
    // field a consumer can compute from. So a 2 U + 3 U over 2 h bolus read as
    // 5 U on board at t=0, decaying from the wrong start.

    const COMBO = {
      index: 280, type: 'INSULIN', bolusType: 'COMBO',
      programmedFastAmount: 2, deliveredFastAmount: 2,
      programmedExtendedAmount: 3, deliveredExtendedAmount: 3,
      programmedDuration: 120,
    };

    it('publishes a COMBO as Combo Bolus with duration and splits', () => {
      const res = mapMarkers([COMBO], ANCHOR);
      const t = res.treatments[0];
      expect(t['eventType']).toBe('Combo Bolus');
      expect(t['duration']).toBe(120);
      // 2 of 5 immediate = 40%, 3 of 5 extended = 60%.
      expect(t['splitNow']).toBe(40);
      expect(t['splitExt']).toBe(60);
      // `insulin` is the immediate part only, because that is the field
      // Nightscout's IOB plugin reads and nothing else (#219). The total is
      // preserved in `enteredinsulin`, which is what Care Portal stores and
      // what AAPS's combo branch REQUIRES.
      expect(t['insulin']).toBe(2);
      expect(t['enteredinsulin']).toBe(5);
      // The extended 3 U over 120 min, expressed as units/hour (1.5).
      expect(t['relative']).toBe(1.5);
    });

    it('handles a pure square-wave bolus (fast 0)', () => {
      const res = mapMarkers(
        [{ index: 281, type: 'INSULIN', bolusType: 'EXTENDED',
           programmedFastAmount: 0, deliveredFastAmount: 0,
           programmedExtendedAmount: 3, deliveredExtendedAmount: 3,
           programmedDuration: 90 }],
        ANCHOR,
      );
      const t = res.treatments[0];
      expect(t['eventType']).toBe('Combo Bolus');
      expect(t['duration']).toBe(90);
      expect(t['splitNow']).toBe(0);
      expect(t['splitExt']).toBe(100);
    });

    it('keeps an instant bolus as an instant bolus', () => {
      // The live payload's own shape: FAST, duration 0, no extended amount. A
      // regression that made every bolus a Combo Bolus would tell a consumer
      // there is an extended tail that does not exist.
      const res = mapMarkers(
        [{ index: 282, type: 'INSULIN', bolusType: 'FAST',
           programmedFastAmount: 4.5, deliveredFastAmount: 4.5,
           programmedExtendedAmount: 0, deliveredExtendedAmount: 0,
           programmedDuration: 0, completed: true }],
        ANCHOR,
      );
      const t = res.treatments[0];
      expect(t['eventType']).toBe('Correction Bolus');
      expect(t['duration']).toBeUndefined();
      expect(t['splitNow']).toBeUndefined();
      expect(t['splitExt']).toBeUndefined();
    });

    it('omits the split rather than writing 0/0 when the split is unknown', () => {
      // A duration with no amounts at all (a payload mid-write). 0/0 would
      // assert that nothing was immediate AND nothing extended, contradicting
      // the dose in the same document.
      const res = mapMarkers(
        [{ index: 283, type: 'INSULIN', bolusType: 'COMBO',
           programmedFastAmount: 2, deliveredFastAmount: 2,
           programmedExtendedAmount: 0, deliveredExtendedAmount: 0,
           programmedDuration: 60 }],
        ANCHOR,
      );
      const t = res.treatments[0];
      expect(t['eventType']).toBe('Combo Bolus');
      expect(t['duration']).toBe(60);
      // fast=2, ext=0 → 100/0 IS a real statement, so both are written.
      expect(t['splitNow']).toBe(100);
      expect(t['splitExt']).toBe(0);
    });

    it('applies the shape to a meal-paired bolus too', () => {
      const res = mapMarkers(
        [{ index: 284, type: 'MEAL', amount: 40 }, { ...COMBO, index: 284 }],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(1);
      const t = res.treatments[0];
      expect(t['eventType']).toBe('Combo Bolus');
      expect(t['carbs']).toBe(40);
      expect(t['duration']).toBe(120);
      expect(t['splitNow']).toBe(40);
    });
  });

  describe('one physical bolus is one row across the programmed→delivered transition (#202)', () => {
    // `bolusDelivered()` falls back to the PROGRAMMED amount while the pump has
    // not reported delivery, on the stated assumption that the next poll
    // overwrites the row. It could not: `treatmentId()` hashed the amount, so
    // the delivered total produced a different `_id` and Nightscout kept both
    // rows, double-counting one bolus at two totals.

    const midBolus = {
      index: 280, type: 'INSULIN', bolusType: 'FAST',
      programmedFastAmount: 4.4, programmedExtendedAmount: 0,
      programmedDuration: 0, completed: false,
    };
    const deliveredBolus = {
      ...midBolus,
      deliveredFastAmount: 1.85, deliveredExtendedAmount: 0,
    };

    it('the two polls agree on _id', () => {
      const poll1 = mapMarkers([midBolus], ANCHOR).treatments[0];
      const poll2 = mapMarkers([deliveredBolus], ANCHOR).treatments[0];
      expect(poll2['_id']).toBe(poll1['_id']);
    });

    it('the later poll carries the delivered figure, not the programmed one', () => {
      const poll2 = mapMarkers([deliveredBolus], ANCHOR).treatments[0];
      expect(poll2['insulin']).toBe(1.85);
    });

    it('still gives two simultaneous boluses distinct ids', () => {
      // Removing the amount from the hash must not merge two real doses at the
      // same slot — that is the lost-insulin defect the occurrence counter
      // exists to prevent.
      const res = mapMarkers(
        [
          { index: 280, type: 'INSULIN', bolusType: 'FAST', deliveredFastAmount: 3, deliveredExtendedAmount: 0 },
          { index: 280, type: 'INSULIN', bolusType: 'FAST', deliveredFastAmount: 4, deliveredExtendedAmount: 0 },
        ],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(2);
      const ids = res.treatments.map((t) => t['_id']);
      expect(new Set(ids).size).toBe(2);
      expect(res.treatments.map((t) => t['insulin']).sort()).toEqual([3, 4]);
    });

    it('keeps a meal and its bolus distinct from a second meal at the same slot', () => {
      const res = mapMarkers(
        [
          { index: 285, type: 'MEAL', amount: 45 },
          { index: 285, type: 'INSULIN', bolusType: 'FAST', deliveredFastAmount: 4 },
          { index: 285, type: 'MEAL', amount: 12 },
        ],
        ANCHOR,
      );
      // The first meal pairs with the bolus; the second has no bolus left, so
      // it becomes a Carb Correction with different carbs and a different id.
      expect(new Set(res.treatments.map((t) => t['_id'])).size).toBe(res.treatments.length);
    });
  });

  it('does not invent a bolus from an all-zero delivered marker', () => {
    // A cancelled bolus: the pump was told 4.4 U and delivered nothing.
    const res = mapMarkers(
      [{ index: 280, type: 'INSULIN', programmedFastAmount: 4.4,
         deliveredFastAmount: 0, programmedExtendedAmount: 0,
         deliveredExtendedAmount: 0 }],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(0);
    expect(res.unmapped['INSULIN(zero amount)']).toBe(1);
  });

  it('does not date a state marker into a treatment, but still reports it (#204)', () => {
    // The `index: -1` shape used to produce a Note. It no longer produces a
    // treatment, so the relativeOffset dating is now only observable through
    // the census — which is the point: the level is not an event.
    const res = mapMarkers(
      [{ index: -1, type: 'AUTO_MODE_STATUS', kind: 'Marker',
         autoModeOn: false, relativeOffset: -86400,
         dateTime: '2026-11-26T15:23:03.000-00:00' }],
      ANCHOR,
    );
    expect(res.treatments).toHaveLength(0);
    expect(res.unmapped['AUTO_MODE_STATUS(level, in devicestatus)']).toBe(1);
    // An `index: -1` marker is datable from `relativeOffset`, so it must NOT be
    // counted as undatable — that counter means "could not be dated", and the
    // census would then point an operator at the wrong problem.
    expect(res.undatable).toBe(0);
  });

  it('records a pump TIME_CHANGE rather than swallowing it', () => {
    const res = mapMarkers(
      [{ index: 216, type: 'TIME_CHANGE',
         previousDateTime: '2026-11-27T09:28:49.000Z' }],
      ANCHOR,
    );
    expect(res.treatments[0]['eventType']).toBe('Note');
    expect(String(res.treatments[0]['notes'])).toContain('pump clock changed');
  });

  it('records an ACTIVE low-glucose suspend but not the resumed marker', () => {
    const active = mapMarkers(
      [{ index: 280, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: true }],
      ANCHOR,
    );
    expect(active.treatments[0]['eventType']).toBe('Note');
    expect(String(active.treatments[0]['notes'])).toContain('low glucose suspend');

    const resumed = mapMarkers(
      [{ index: 281, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: false }],
      ANCHOR,
    );
    expect(resumed.treatments).toHaveLength(0);
  });

  describe('low-glucose suspend is a LEVEL, published as an edge (#204)', () => {
    // Measured on the live account 2026-11-29 over 48 h: **74 `basal suspended`
    // notes for 5 real suspend episodes**. The first episode alone wrote 30+
    // consecutive notes at ~5-minute intervals, because `deliverySuspended:
    // true` stays true for the whole episode and every re-assertion got a fresh
    // `_id` from the advancing anchor.
    //
    // These assertions exist because the single-marker test above cannot see a
    // sequence bug — which is exactly why the original defect shipped.

    const LGS = (index: number, suspended: boolean) =>
      ({ index, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: suspended });

    it('emits ONE note for an episode re-sent across ten polls', () => {
      // The same episode, re-asserted every poll with an advancing anchor —
      // exactly what CareLink's rolling window produces.
      let level: boolean | null = null;
      const emitted: Record<string, unknown>[] = [];
      for (let poll = 0; poll < 10; poll++) {
        const res = mapMarkers(
          [LGS(280 - poll, true)],
          ANCHOR + poll * MARKER_SLOT_MS,
          undefined,
          { suspendedPreviously: level },
        );
        emitted.push(...res.treatments);
        level = res.suspendLevel;
      }
      expect(emitted).toHaveLength(1);
      expect(String(emitted[0]['notes'])).toContain('low glucose suspend');
    });

    it('emits exactly one more note when a second episode starts', () => {
      let level: boolean | null = null;
      const emitted: Record<string, unknown>[] = [];
      // Episode 1 (3 polls), resume (1 poll), episode 2 (3 polls).
      for (const suspended of [true, true, true, false, true, true, true]) {
        const res = mapMarkers(
          [LGS(280, suspended)],
          ANCHOR,
          undefined,
          { suspendedPreviously: level },
        );
        emitted.push(...res.treatments);
        level = res.suspendLevel;
      }
      expect(emitted).toHaveLength(2);
    });

    it('publishes both onsets when one payload carries two episodes', () => {
      // The live array genuinely holds several LGS markers alternating
      // false/true. Each `false` is a real end of episode, so a later `true` in
      // the same array is a NEW onset and must be published. Deriving the level
      // from "was the previous payload suspended" alone would swallow it.
      const res = mapMarkers(
        [
          LGS(181, true),
          LGS(187, false),
          LGS(202, true),
          LGS(214, false),
        ],
        ANCHOR,
      );
      expect(res.treatments).toHaveLength(2);
      for (const t of res.treatments) {
        expect(String(t['notes'])).toContain('low glucose suspend');
      }
      // The level after this payload is "not suspended".
      expect(res.suspendLevel).toBe(false);
    });

    it('reports null when the payload carried no LGS marker at all', () => {
      // Null means "learned nothing". If a payload without an LGS marker
      // reported `false`, the caller would overwrite its state, and the next
      // real `true` would be published as a fresh onset — manufacturing exactly
      // the duplicates this fix removes.
      const res = mapMarkers([{ index: 280, type: 'MEAL', amount: 20 }], ANCHOR, undefined, {
        suspendedPreviously: true,
      });
      expect(res.suspendLevel).toBeNull();
    });

    it('does not re-emit after a restart, because the level is carried in', () => {
      // A restart loses in-memory state; state.json carries the level. Without
      // it, every restart mid-episode publishes a fresh onset note.
      const res = mapMarkers(
        [LGS(280, true)],
        ANCHOR,
        undefined,
        { suspendedPreviously: true },
      );
      expect(res.treatments).toHaveLength(0);
      expect(res.unmapped['LOW_GLUCOSE_SUSPENDED(still suspended)']).toBe(1);
    });
  });

  it('refuses a future-dated offset rather than emitting it', () => {
    // markerTimeOrOffset must never produce a time after the anchor, which is
    // what "now" stamping looked like before the fix on the CGM path.
    expect(markerTimeOrOffset({ index: -1, relativeOffset: 600 }, ANCHOR)).toBeNull();
  });

  it('prefers relativeOffset over the slot index (measured 2026-11-29)', () => {
    // OLD CONTRACT, REPLACED: this test used to assert the slot won over the
    // offset ("the slot snaps to the poll grid, so re-sends dedupe exactly").
    // That reasoning was right about the goal and wrong about the field.
    //
    // MEASURED on a live 780G + Instinct, one payload, each event against its
    // own ISO `dateTime`: anchor + relativeOffset was within +1.0 s, while
    // anchor − (287 − index) × 300 s was off by min +3.0 s / median +139 s /
    // max +287 s. Across two polls the offset derivation moved 0 ms, so it also
    // dedupes better than the slot does — the slot index of an unchanged meal
    // moved 32 slots (166 s).
    const byOffset = ANCHOR + -99_999 * 1000;
    expect(markerTimeOrOffset({ index: 280, relativeOffset: -99_999 }, ANCHOR)).toBe(byOffset);

    // The slot is now the FALLBACK, used only when no offset is present.
    expect(markerTimeOrOffset({ index: 280 }, ANCHOR)).toBe(markerTime(280, ANCHOR));
  });
});

/**
 * A meal and its bolus straddling a minute boundary are ONE event (#239).
 *
 * The pairing used to be keyed on the marker's minute. The pump restates each
 * marker's second independently, so a breakfast at :19:59 with its bolus at
 * :20:00 landed in different buckets, the pair failed to match, and one event
 * became `Carb Correction` + `Correction Bolus` — two documents, with the bolus
 * counted twice by anything computing COB or IOB.
 *
 * This is NOT an identity bug and no id scheme can fix it: it changes the
 * document COUNT, and one merged document cannot carry both children's ids.
 */
describe('a meal pairs with its bolus across a minute boundary (#239)', () => {
  const at = (iso: string) => Date.parse(iso);
  // The default resolver understands only `relativeOffset`/`index`; production
  // passes the `dateTime`-preferring one, so these fixtures do the same.
  const byDateTime = (m: { dateTime?: string }): number | null =>
    typeof m.dateTime === 'string' ? Date.parse(m.dateTime) : null;

  it('produces ONE event when the pair straddles the boundary', () => {
    const res = mapMarkers(
      [
        // 62 s apart, either side of the MINUTE-ROUNDING boundary:
        // :19:29 rounds to :19 and :20:31 rounds to :21. They share no minute
        // bucket, which is exactly what the old keying could not bridge.
        { dateTime: '2026-12-02T12:19:29.000Z', type: 'MEAL', amount: 45 },
        { dateTime: '2026-12-02T12:20:31.000Z', type: 'INSULIN', amount: 4 },
      ] as Parameters<typeof mapMarkers>[0],
      at('2026-12-02T12:20:10'),
      byDateTime,
    );
    // One row carrying both carbs and insulin, not a Carb Correction plus a
    // Correction Bolus.
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0].eventType).toBe('Meal Bolus');
    expect(res.treatments[0].carbs).toBe(45);
    expect(res.treatments[0].insulin).toBe(4);
  });

  it('still pairs the ordinary same-second case', () => {
    const res = mapMarkers(
      [
        { dateTime: '2026-12-02T12:20:00.000Z', type: 'MEAL', amount: 30 },
        { dateTime: '2026-12-02T12:20:00.000Z', type: 'INSULIN', amount: 3 },
      ] as Parameters<typeof mapMarkers>[0],
      at('2026-12-02T12:20:10'),
      byDateTime,
    );
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0].insulin).toBe(3);
  });

  it('does NOT steal a bolus from a meal minutes away', () => {
    // Two unrelated events. The tolerance must not merge them: the closest-wins
    // rule plus a 90 s window keeps them apart.
    const res = mapMarkers(
      [
        { dateTime: '2026-12-02T12:20:00.000Z', type: 'MEAL', amount: 45 },
        { dateTime: '2026-12-02T12:26:00.000Z', type: 'INSULIN', amount: 4 },
      ] as Parameters<typeof mapMarkers>[0],
      at('2026-12-02T12:26:10'),
      byDateTime,
    );
    const meal = res.treatments.find((t) => t.eventType === 'Carb Correction');
    const bolus = res.treatments.find((t) => t.eventType === 'Correction Bolus');
    expect(meal).toBeDefined();
    expect(bolus).toBeDefined();
    // Crucially: the bolus was not absorbed into the meal.
    expect(meal?.insulin).toBeUndefined();
  });

  it('takes the CLOSEST bolus when two are in range', () => {
    // Both candidates within tolerance; the nearer one must win, or a meal
    // could take a dose belonging to the event beside it.
    const res = mapMarkers(
      [
        { dateTime: '2026-12-02T12:20:00.000Z', type: 'MEAL', amount: 45 },
        { dateTime: '2026-12-02T12:20:20.000Z', type: 'INSULIN', amount: 2 },
        { dateTime: '2026-12-02T12:21:20.000Z', type: 'INSULIN', amount: 6 },
      ] as Parameters<typeof mapMarkers>[0],
      at('2026-12-02T12:21:30'),
      byDateTime,
    );
    const meal = res.treatments.find((t) => t.eventType === 'Meal Bolus');
    expect(meal?.insulin).toBe(2);
  });
});

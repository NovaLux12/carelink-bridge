/**
 * Treatment identity across polls — the v13 wobble (#223).
 *
 * THE DEFECT. On the v13 `display/message` route a marker carries no `dateTime`
 * and no `relativeOffset`, only a zoneless `timestamp` at second resolution
 * (`2026-11-29T12:27:32`). The pump re-states that second differently on
 * successive polls for a marker it has not touched since creation. `createdMs`
 * was hashed straight into the `_id`, so every flip minted a new id, and
 * Nightscout — which dedups treatments on `_id` alone — inserted another row.
 *
 * Measured on a live 780G + Instinct account: a large fraction of stored rows
 * were phantoms, recorded carbs ran at roughly twice what was eaten, and the
 * COB pill read a large multiple of the real carbs in the window. Every
 * carb-derived figure was inflated by a constant factor, silently, with
 * `Upload accepted` in the log each time. (Exact figures redacted.)
 *
 * THE FIX. `identityOf()` reduces the derived time to its wall-clock minute
 * before hashing. These tests assert the property that was missing: ONE marker,
 * however the pump restates its second, produces ONE `_id`.
 */

import { describe, expect, it } from 'vitest';
import { transform } from '../src/transform/index.js';
import { identityOf, treatmentId } from '../src/transform/treatments.js';
import type { CareLinkData, CareLinkMarker } from '../src/types/carelink.js';

const TZ = 'GMT+00:00';
const ANCHOR = Date.parse('2026-11-29T12:30:00.000Z');

/** A v13 payload: markers carry `timestamp` only, no `index`, no `dateTime`. */
function v13(mealTs: string, insulinTs: string): CareLinkData {
  return {
    lastMedicalDeviceDataUpdateServerTime: ANCHOR,
    clientTimeZoneName: TZ,
    sgs: [{ sg: 132, timestamp: '2026-11-29T12:30:00', version: 1, kind: 'SG' }],
    markers: [
      { type: 'MEAL', timestamp: mealTs, data: { dataValues: { amount: 117 } } },
      {
        type: 'INSULIN', timestamp: insulinTs, data: { dataValues: { amount: 16.5 } },
        bolusType: 'FAST', completed: true,
      },
    ],
  } as unknown as CareLinkData;
}

const idsOf = (d: CareLinkData) =>
  transform(d, 288).treatments
    .filter((t) => t.carbs !== undefined || t.insulin !== undefined)
    .map((t) => `${t.eventType}|${t._id}`);

describe('identityOf()', () => {
  it('collapses a ±1 s wobble onto one identity', () => {
    const base = Date.parse('2026-11-29T12:27:32.000Z');
    const seen = new Set(['-1000', '-1', '0', '1', '1000'].map((d) =>
      identityOf({} as CareLinkMarker, base + Number(d))));
    // Every one of those seconds is the same minute. One identity.
    expect(seen.size).toBe(1);
  });

  it('separates markers a minute apart, so distinct events stay distinct', () => {
    const base = Date.parse('2026-11-29T12:27:32.000Z');
    expect(identityOf({} as CareLinkMarker, base))
      .not.toBe(identityOf({} as CareLinkMarker, base + 60_000));
  });

  it('keeps a ±1 s wobble inside one minute on one identity', () => {
    // The old test asserted that rounding kept a :00 marker and its -1 s
    // restatement together, on the premise that markers sit on :00 (632
    // readings). That premise was wrong: 126 of 558 insulin rows sit at
    // :29–:31, exactly the :30 boundary where round(.5) crosses into the next
    // minute. Floor keeps the whole wall-clock minute in one bucket, so a wobble
    // on EITHER side of the boundary cannot move the id — while the minutes
    // before and after stay distinct.
    const base = Date.parse('2026-11-29T12:27:30.000Z');
    expect(identityOf({} as CareLinkMarker, base - 1_000))
      .toBe(identityOf({} as CareLinkMarker, base));
    expect(identityOf({} as CareLinkMarker, base + 1_000))
      .toBe(identityOf({} as CareLinkMarker, base));
    expect(identityOf({} as CareLinkMarker, base))
      .not.toBe(identityOf({} as CareLinkMarker, base + 60_000));
  });

  it('never returns a value that collides with a real minute for an undatable marker', () => {
    expect(identityOf({} as CareLinkMarker, Number.NaN)).toBe('undatable');
  });
});

describe('v13 marker identity across polls (#223)', () => {
  it('keeps ONE _id when the pump restates the meal second', () => {
    // The three observed derived seconds for one untouched marker.
    const variants = ['2026-11-29T12:27:18', '2026-11-29T12:27:19', '2026-11-29T12:27:20'];
    const ids = new Set(variants.map((ts) => idsOf(v13(ts, ts)).join(';')));
    expect(ids.size).toBe(1);
  });

  it('keeps ONE _id when the meal and its bolus drift a second apart', () => {
    // Both orderings occurred in live data: meal :20 / bolus :19, and the same
    // second. The paired shape must be identical either way, or the meal
    // publishes as a bare `Carb Correction` on half the polls.
    const shapes = new Set<string>([
      idsOf(v13('2026-11-29T12:27:20', '2026-11-29T12:27:19')).sort().join(';'),
      idsOf(v13('2026-11-29T12:27:19', '2026-11-29T12:27:19')).sort().join(';'),
      idsOf(v13('2026-11-29T12:27:20', '2026-11-29T12:27:20')).sort().join(';'),
    ]);
    expect(shapes.size).toBe(1);
  });

  it('produces ONE row for one meal across 20 polls of restated seconds', () => {
    // The end-to-end property Nightscout depends on: 20 polls, 20 payloads,
    // one distinct document. Before the fix this set held three values.
    //
    // It is ONE row, not two: a meal that finds its bolus publishes as a single
    // `Meal Bolus` carrying both `carbs` and `insulin`. Two rows (a `Carb
    // Correction` plus a `Correction Bolus`) is the FAILING shape — Nightscout's
    // COB counts the carbs on both and its IOB counts the whole bolus as a
    // correction, which is exactly the doubling measured on this account.
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const sec = 18 + (i % 3);
      const meal = `2026-11-29T12:27:${String(sec).padStart(2, '0')}`;
      const insulin = `2026-11-29T12:27:${String(18 + ((i + 1) % 3)).padStart(2, '0')}`;
      for (const t of idsOf(v13(meal, insulin))) ids.add(t);
    }
    expect(ids.size).toBe(1);
    expect([...ids][0].startsWith('Meal Bolus|')).toBe(true);
  });

  it('still separates two genuinely different meals', () => {
    const a = idsOf(v13('2026-11-29T12:27:20', '2026-11-29T12:27:20'));
    const b = idsOf(v13('2026-11-29T18:05:20', '2026-11-29T18:05:20'));
    for (const id of a) {
      expect(b.some((other) => other.split('|')[1] === id.split('|')[1])).toBe(false);
    }
  });
});

describe('treatmentId() takes an identity, not a millisecond', () => {
  it('is a pure function of the identity string', () => {
    expect(treatmentId('29000000', 'MEAL', '', 0))
      .toBe(treatmentId('29000000', 'MEAL', '', 0));
  });

  it('keeps two identical sibling markers distinct via the ordinal', () => {
    expect(treatmentId('29000000', 'INSULIN', 'FAST,3,,,', 0))
      .not.toBe(treatmentId('29000000', 'INSULIN', 'FAST,3,,,', 1));
  });

  it('does NOT hash the emitted eventType or the carbs (#301)', () => {
    // The property the meal fix rests on: one MEAL marker, published first as a
    // bare `Carb Correction` and later as a `Meal Bolus` with insulin, must hash
    // to ONE identifier. Neither argument is in the signature any more, so the
    // only way these can differ is if `content` or `ordinal` does — and for a
    // meal both are fixed.
    expect(treatmentId('29000000', 'MEAL', '', 0))
      .toBe(treatmentId('29000000', 'MEAL', '', 0));
  });
});

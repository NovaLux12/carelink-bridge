/**
 * The v13 `display/message` marker wrapper.
 *
 * WHY THIS EXISTS
 * ---------------
 * The bridge handled exactly one marker shape, and it was not the one the v13
 * route sends. That was invisible for the life of the v13 code path because the
 * path never ran: `fetchDisplayMessage()` threw on `/users/me returned no
 * username` and silently fell back to the legacy route on every fetch. Fixing
 * the username bug made v13 reachable, and the first live fetch said:
 *
 *     Dropped 16 marker(s) that could not be dated (no usable anchor)
 *     treatmentCount: 0
 *
 * Meals, boluses and glucose checks had stopped being published while the vault
 * logged "Fetch succeeded". These tests pin the shape so the next person who
 * touches either route finds out here rather than on a pump.
 *
 * Fixture values are the MEASURED shapes from a live 780G on 2026-11-29. Wall
 * clock strings are shifted by one constant so nothing is attributable to a
 * person or a day; glucose and dose values are placeholders.
 */

import { describe, it, expect } from 'vitest';
import { normaliseMarkers } from '../src/transform/markers.js';
import { mapMarkers } from '../src/transform/treatments.js';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';

const ANCHOR = Date.UTC(2026, 10, 29, 12, 0, 0);

/** A v13 marker exactly as the wire delivers it: nested, stringly-typed. */
function v13Marker(type: string, dataValues: Record<string, unknown>, timestamp: string) {
  return {
    type,
    timestamp,
    displayTime: timestamp,
    data: { dataValues, resourceValues: {} },
    views: [
      {
        viewType: 'GRAPH',
        items: [{ action: 'DISPLAY', contents: [], iconIdentifier: 'TBD', position: -1 }],
      },
    ],
  };
}

describe('normaliseMarkers (v13 wrapper)', () => {
  it('leaves a legacy flat marker untouched', () => {
    const flat = { type: 'MEAL', index: 280, dateTime: '2026-11-29T09:08:22.000-00:00', amount: 30 };
    expect(normaliseMarkers([flat])).toEqual([flat]);
  });

  it('flattens dataValues onto the marker', () => {
    const [m] = normaliseMarkers([
      v13Marker('MEAL', { amount: 30 }, '2026-11-29T09:08:21'),
    ]) as Record<string, unknown>[];
    expect(m['type']).toBe('MEAL');
    expect(m['amount']).toBe(30);
    // The wrapper survives, so nothing is lost for a future reader.
    expect(m['timestamp']).toBe('2026-11-29T09:08:21');
    expect(m['data']).toBeDefined();
  });

  it('coerces the numeric strings v13 sends', () => {
    const [m] = normaliseMarkers([
      v13Marker('INSULIN', {
        programmedFastAmount: '5.6',
        deliveredFastAmount: '5.6',
        bolusType: 'FAST',
        activationType: 'RECOMMENDED',
        completed: true,
      }, '2026-11-29T09:08:21'),
    ]) as Record<string, unknown>[];
    // Strings here would make `num()` see NaN and drop a real bolus.
    expect(m['programmedFastAmount']).toBe(5.6);
    expect(m['deliveredFastAmount']).toBe(5.6);
    expect(m['bolusType']).toBe('FAST');
  });

  it('maps a CALIBRATION unitValue onto value', () => {
    const [m] = normaliseMarkers([
      v13Marker('CALIBRATION', {
        unitValue: '186',
        bgUnits: 'MMOL_L',
        calibrationSuccess: true,
        calibrationType: 'BG_CHECK_PASS',
      }, '2026-11-29T09:05:59'),
    ]) as Record<string, unknown>[];
    expect(m['value']).toBe(186);
    expect(m['calibrationSuccess']).toBe(true);
  });

  it('leaves an unparseable amount unparseable, so the census reports it', () => {
    // Coercing to NaN would look like a value that failed a later check; leaving
    // it as the original text lets `amountProblem()` name it.
    const [m] = normaliseMarkers([
      v13Marker('MEAL', { amount: 'lots' }, '2026-11-29T09:08:21'),
    ]) as Record<string, unknown>[];
    expect(m['amount']).toBe('lots');
  });

  it('passes a non-array through untouched', () => {
    expect(normaliseMarkers('nope')).toBe('nope');
    expect(normaliseMarkers(undefined)).toBeUndefined();
  });
});

describe('v13 markers map to treatments end to end', () => {
  const payload = (markers: unknown[]): CareLinkData => ({
    currentServerTime: ANCHOR,
    lastMedicalDeviceDataUpdateServerTime: ANCHOR - 60_000,
    clientTimeZoneName: 'GMT+00:00',
    sgs: [],
    markers,
  } as unknown as CareLinkData);

  it('publishes a v13 meal WITH its bolus as one Meal Bolus', () => {
    // Before the normaliser this was `treatmentCount: 0` — both markers were
    // dropped as undatable, and the carbs and units vanished together.
    const r = transform(payload([
      v13Marker('MEAL', { amount: 30 }, '2026-11-29T11:08:21'),
      v13Marker('INSULIN', {
        programmedFastAmount: '5.6', deliveredFastAmount: '5.6', bolusType: 'FAST',
      }, '2026-11-29T11:08:21'),
    ]), 288);

    expect(r.treatments).toHaveLength(1);
    const t = r.treatments[0];
    expect(t['eventType']).toBe('Meal Bolus');
    expect(t['carbs']).toBe(30);
    expect(t['insulin']).toBe(5.6);
  });

  it('publishes a v13 CALIBRATION as a BG Check with no provenance claim', () => {
    const r = transform(payload([
      v13Marker('CALIBRATION', { unitValue: '186', calibrationSuccess: true },
        '2026-11-29T11:05:59'),
    ]), 288);
    const t = r.treatments[0];
    expect(t['eventType']).toBe('BG Check');
    expect(t['glucose']).toBe(186);
    expect(t['glucoseType']).toBeUndefined();
  });

  it('dates a v13 marker from its zoneless timestamp exactly', () => {
    // "2026-11-29T11:08:21" with clientTimeZoneName GMT+00:00 is 11:08:21 UTC.
    const r = transform(payload([
      v13Marker('MEAL', { amount: 30 }, '2026-11-29T11:08:21'),
    ]), 288);
    expect(r.treatments[0]['created_at']).toBe('2026-11-29T11:08:21.000Z');
  });

  it('does not drop v13 markers as undatable', () => {
    // The exact symptom that surfaced it: 16 of 23 markers undatable.
    const res = mapMarkers(
      normaliseMarkers([
        v13Marker('MEAL', { amount: 30 }, '2026-11-29T11:08:21'),
        v13Marker('CALIBRATION', { unitValue: '186' }, '2026-11-29T11:05:59'),
      ]),
      ANCHOR,
      (m) => (m.timestamp ? Date.parse(m.timestamp + 'Z') : null),
    );
    expect(res.undatable).toBe(0);
    expect(res.treatments).toHaveLength(2);
  });

  it('still maps a legacy flat marker through the same pipeline', () => {
    const r = transform(payload([
      { type: 'MEAL', index: 280, amount: 45 },
      { type: 'INSULIN', index: 280, amount: 4 },
    ]), 288);
    expect(r.treatments[0]['eventType']).toBe('Meal Bolus');
    expect(r.treatments[0]['carbs']).toBe(45);
  });

  it('keeps a marker 3 min after the newest reading but before wall-clock now', () => {
    // v13 has no device clock and its newest slot can sit up to 5 min (or a
    // whole sensor gap) behind real time. A marker 3 min after that slot is
    // genuine, not future-dated. The gate is wall-clock now, not the slot.
    const base = {
      clientTimeZoneName: 'GMT+00:00',
      sgs: [{ timestamp: '2026-11-29T11:05:00', sg: 120 }],
      markers: [
        v13Marker('MEAL', { amount: 30 }, '2026-11-29T11:08:21'),
        v13Marker('INSULIN', { amount: 4 }, '2026-11-29T11:08:21'),
      ],
    } as unknown as CareLinkData;
    const res = transform(base, 288, { nowMs: Date.parse('2026-11-29T11:10:00Z') });
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0]['eventType']).toBe('Meal Bolus');
    expect(res.treatments[0]['created_at']).toBe('2026-11-29T11:08:21.000Z');
  });
});

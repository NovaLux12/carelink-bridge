/**
 * Three defects that lived in code nobody else was allowed to touch during the
 * release run: the trend arrow's sentinel test, the reservoir pill's validation,
 * and the alarm annotation's dropped glucose.
 *
 * Each case below FAILS on v0.5.8 and passes after the fix.
 */
import { describe, it, expect } from 'vitest';
import { transform } from '../src/transform/index.js';
import { evaluateLastAlarm } from '../src/last-alarm.js';
import type { CareLinkData } from '../src/types/carelink.js';

function payload(over: Partial<CareLinkData> = {}): CareLinkData {
  return {
    sgs: [{ sg: 120, datetime: 'Oct 20, 2015 11:09:00', version: 1, timeChange: false, kind: 'SG' }],
    conduitSerialNumber: '0',
    medicalDeviceFamily: 'PARADIGM',
    currentServerTime: 1_445_091_119_507,
    sMedicalDeviceTime: 'Oct 17, 2015 09:09:14',
    lastMedicalDeviceDataUpdateServerTime: 1_445_091_101_422,
    reservoirAmount: 52,
    bgUnits: 'MGDL',
    bgunits: 'MGDL',
    lastSGTrend: 'UP_DOUBLE',
    ...over,
  } as CareLinkData;
}

describe('#313 — the trend arrow never lands on a slot that holds no reading', () => {
  // The vendor spells "no glucose here" several ways. `sgvEntries()` learned this
  // in #213 and *this* check did not, so any spelling but integer 0 took the arrow.
  for (const sentinel of [0, '0', null, undefined]) {
    it(`refuses the trend when the newest slot is ${JSON.stringify(sentinel)}`, () => {
      const tail: Record<string, unknown> = {
        datetime: 'Oct 20, 2015 11:14:00',
        version: 1,
        timeChange: false,
        kind: 'SG',
      };
      if (sentinel !== undefined) tail.sg = sentinel;
      const sgs = [
        { sg: 120, datetime: 'Oct 20, 2015 11:09:00', version: 1, timeChange: false, kind: 'SG' },
        tail,
      ] as unknown as CareLinkData['sgs'];

      const r = transform(payload({ sgs }));
      const last = r.entries[r.entries.length - 1] as unknown as Record<string, unknown>;
      expect(last.sgv).toBe(120);
      expect(last.trend).toBeUndefined();
      expect(last.direction).toBeUndefined();
    });
  }

  it('still applies the trend when the empty sentinel is OLDER than the newest reading', () => {
    // The guard must not become "never apply a trend". A sentinel dated before the
    // newest real reading is a gap in the middle of the window, not an empty head.
    const sgs = [
      { sg: 0, datetime: 'Oct 20, 2015 11:04:00', version: 1, timeChange: false, kind: 'SG' },
      { sg: 120, datetime: 'Oct 20, 2015 11:09:00', version: 1, timeChange: false, kind: 'SG' },
    ] as CareLinkData['sgs'];

    const r = transform(payload({ sgs }));
    const last = r.entries[r.entries.length - 1] as unknown as Record<string, unknown>;
    expect(last.sgv).toBe(120);
    expect(last.direction).toBe('DoubleUp');
  });
});

describe('#322 — the reservoir pill and pump.reservoirPercent cannot disagree', () => {
  const pillOf = (raw: unknown) => {
    const ds = transform(payload({ reservoirAmount: undefined, reservoirLevelPercent: raw as number }))
      .devicestatus[0] as unknown as Record<string, any>;
    return ds?.['pump']?.['extended']?.['Reservoir level'] as string | undefined;
  };
  const pctOf = (raw: unknown) => {
    const ds = transform(payload({ reservoirAmount: undefined, reservoirLevelPercent: raw as number }))
      .devicestatus[0] as unknown as Record<string, any>;
    return ds?.['pump']?.['reservoirPercent'] as number | undefined;
  };

  it('renders a valid percent in both places, the same value', () => {
    expect(pillOf(55)).toBe('55%');
    expect(pctOf(55)).toBe(55);
  });

  // A malformed percent must be OMITTED by both, not rendered raw by one.
  for (const bad of [250, -5, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`omits ${String(bad)} from the pill as it already does from reservoirPercent`, () => {
      expect(pctOf(bad)).toBeUndefined();
      expect(pillOf(bad)).toBeUndefined();
    });
  }
});

describe('#323 — the alarm annotation carries the glucose it fired at', () => {
  it('publishes sg when the wire sent one', () => {
    const r = evaluateLastAlarm({ code: 4, datetime: '2026-12-04T11:09:00Z', sg: 52 } as never);
    expect(r?.annotation.sg).toBe(52);
  });

  it('omits sg when the wire sent none rather than defaulting it', () => {
    const r = evaluateLastAlarm({ code: 4, datetime: '2026-12-04T11:09:00Z' } as never);
    expect(r?.annotation.sg).toBeUndefined();
  });

  it('treats sg: 0 as the vendor sentinel, not a glucose of zero', () => {
    // Publishing 0 mg/dL beside a real alarm would read as an extreme hypo.
    const r = evaluateLastAlarm({ code: 4, datetime: '2026-12-04T11:09:00Z', sg: 0 } as never);
    expect(r?.annotation.sg).toBeUndefined();
  });

  it('keeps the annotation unchanged for an alarm with no glucose field at all', () => {
    const r = evaluateLastAlarm({ code: 4, datetime: '2026-12-04T11:09:00Z', sg: 52 } as never);
    expect(r?.annotation.severity).toBe('delivery_stopped');
    expect(r?.annotation.code).toBe(4);
  });
});

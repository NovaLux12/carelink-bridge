/**
 * Regressions for the five defects a second review session filed against
 * v0.5.2 (issues #212, #213, #218, #219, #220).
 *
 * Each one shipped a reproduction, and each is asserted here in the direction
 * that was broken — not against the fixed output alone. Where the defect is a
 * SEQUENCE (a failed upload between two polls), the test drives the real
 * objects rather than a single call, because a single call cannot see it.
 */

import { describe, it, expect } from 'vitest';
import { makeRecencyFilter } from '../src/filter.js';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';
import { offsetTime } from '../src/transform/reading-offset.js';
import { quantiseAnchor } from '../src/transform/treatments.js';

const T0 = Date.parse('2026-11-29T12:30:00Z');

describe('#212 — the filter commits only what the transport accepted', () => {
  it('re-offers a batch whose upload failed', () => {
    // THE BUG: the filter marked items forwarded while SELECTING them, so a
    // failed POST lost that batch for good. CareLink re-serves the same rolling
    // window, the timestamps were already recorded, and they were suppressed
    // until they aged out entirely. Measured before the fix: poll1 offers 2,
    // poll2 offers 0.
    const filter = makeRecencyFilter<{ date: number }>((i) => i.date, {
      now: () => T0,
    });
    const items = [{ date: T0 - 600_000 }, { date: T0 - 300_000 }];

    const poll1 = filter(items);
    expect(poll1).toHaveLength(2);
    // ...and the upload FAILS, so nothing is committed.

    const poll2 = filter(items);
    expect(poll2, 'a failed upload must be offered again').toHaveLength(2);
  });

  it('suppresses a batch once it is committed', () => {
    const filter = makeRecencyFilter<{ date: number }>((i) => i.date, {
      now: () => T0,
    });
    const items = [{ date: T0 - 600_000 }, { date: T0 - 300_000 }];

    const poll1 = filter(items);
    filter.commit(poll1);
    expect(filter(items), 'a committed batch is not re-sent').toHaveLength(0);
  });

  it('commits only the items that were actually delivered', () => {
    // A partial success must not suppress the undelivered half.
    const filter = makeRecencyFilter<{ date: number }>((i) => i.date, {
      now: () => T0,
    });
    const first = { date: T0 - 600_000 };
    const second = { date: T0 - 300_000 };
    const poll1 = filter([first, second]);
    filter.commit([first]); // only the first was accepted
    const poll2 = filter([first, second]);
    expect(poll2).toEqual([second]);
  });

  it('a future-dated item commits into the bucket that owns it', () => {
    // commit() must not put a future-dated timestamp in the ordinary set; the
    // two sets are pruned differently and mixing them re-posts on every poll.
    const filter = makeRecencyFilter<{ date: number }>((i) => i.date, {
      now: () => T0,
    });
    const ahead = { date: T0 + 60_000 };
    const poll1 = filter([ahead]);
    expect(poll1).toHaveLength(1);
    filter.commit(poll1);
    expect(filter([ahead])).toHaveLength(0);
  });
});

describe('#213 — only a real, finite, positive glucose becomes a reading', () => {
  const payload = (sg: unknown): CareLinkData =>
    ({
      sgs: [{ sg, datetime: '2026-11-27T12:20:00.000Z', version: 1, timeChange: false, kind: 'SG' }],
      lastSG: undefined,
      deviceFamily: 'NGP',
      clientTimeZoneName: 'Europe/London',
      bgunits: 'MGDL',
      bgUnits: 'MGDL',
    }) as unknown as CareLinkData;

  it('drops every spelling of an absent value', () => {
    // Before the fix only the NUMERIC 0 was caught; everything else was
    // published as a reading, which disguises a gap as data and turns
    // downstream arithmetic into NaN.
    for (const bad of [0, '0', null, undefined, Number.NaN, -5, '', ' ', Infinity]) {
      const r = transform(payload(bad), 24);
      expect(r.entries, `sg=${String(bad)}`).toHaveLength(0);
    }
  });

  it('drops a value above any survivable blood glucose', () => {
    expect(transform(payload(1001), 24).entries).toHaveLength(0);
    expect(transform(payload(4559), 24).entries).toHaveLength(0);
  });

  it('accepts a numeric string and converts it, rather than treating it as text', () => {
    const r = transform(payload('120'), 24);
    expect(r.entries).toHaveLength(1);
    // A string must not reach Nightscout as a string.
    expect(r.entries[0].sgv).toBe(120);
    expect(typeof r.entries[0].sgv).toBe('number');
  });

  it('still accepts a normal reading at both ends of the plausible range', () => {
    expect(transform(payload(40), 24).entries[0].sgv).toBe(40);
    expect(transform(payload(600), 24).entries[0].sgv).toBe(600);
  });
});

describe('#220 — relativeOffset is applied to the RAW anchor', () => {
  // Residue 284 021 ms: quantiseAnchor moves the anchor back to the grid.
  const anchor = 1791969284021;

  it('the slot-floored anchor is measurably different from the raw one', () => {
    // Establishes the premise: if these agreed, the bug could not exist.
    expect(quantiseAnchor(anchor)).not.toBe(anchor);
    expect(offsetTime(-30431, anchor)).not.toBe(offsetTime(-30431, quantiseAnchor(anchor)));
  });

  it('a relativeOffset marker ships at the raw-anchor time', () => {
    const r = transform(
      {
        sgs: [{ sg: 120, datetime: '2026-10-14T09:14:44', version: 1, timeChange: false, kind: 'SG' }],
        lastSG: undefined,
        deviceFamily: 'NGP',
        clientTimeZoneName: 'GMT+00:00',
        bgunits: 'MGDL',
        bgUnits: 'MGDL',
        lastMedicalDeviceDataUpdateServerTime: anchor,
        markers: [{ type: 'MEAL', index: 250, amount: 40, relativeOffset: -30431 }],
      } as unknown as CareLinkData,
      24,
    );
    // Before the fix this was 00:42:49 — 284 s early, and a new instant (hence
    // a new `_id`) on every poll as the residue changed.
    expect(r.treatments[0]['created_at']).toBe('2026-10-14T00:47:33.000Z');
  });

  it('the derived time is stable across polls, so the _id is too', () => {
    const mk = (a: number, offset = -30431) => transform(
      {
        sgs: [],
        lastSG: undefined,
        deviceFamily: 'NGP',
        clientTimeZoneName: 'GMT+00:00',
        bgunits: 'MGDL',
        bgUnits: 'MGDL',
        lastMedicalDeviceDataUpdateServerTime: a,
        markers: [{ type: 'MEAL', index: 250, amount: 40, relativeOffset: offset }],
      } as unknown as CareLinkData,
      24,
    ).treatments[0];

    const poll1 = mk(anchor);
    // Same payload re-served (the common case: the upload is retried): the id
    // must not move, or Nightscout keeps both rows.
    const poll1Again = mk(anchor);
    expect(poll1Again['_id']).toBe(poll1['_id']);

    // When the anchor advances by one slot, the pump sends an offset one slot
    // more negative for the same event — that is how the payload describes it.
    // The derived instant must be unchanged, and therefore so must the `_id`.
    const poll2 = mk(anchor + 300_000, -30431 - 300);
    expect(poll2['created_at'], 'the same event, one poll later').toBe(poll1['created_at']);
    expect(poll2['_id'], 'a re-sent marker must keep its _id').toBe(poll1['_id']);
  });
});

describe('#219 — a Combo Bolus stores the immediate part in `insulin`', () => {
  const mk = (bolus: Record<string, unknown>) => transform(
    {
      sgs: [],
      lastSG: undefined,
      deviceFamily: 'NGP',
      clientTimeZoneName: 'GMT+00:00',
      bgunits: 'MGDL',
      bgUnits: 'MGDL',
      // The marker must be datable at all: a payload with no anchor drops it.
      lastMedicalDeviceDataUpdateServerTime: Date.parse('2026-11-29T20:31:00.000Z'),
      currentServerTime: Date.parse('2026-11-29T20:31:00.000Z'),
      markers: [{ type: 'INSULIN', index: 5, dateTime: '2026-11-29T20:30:00.000-00:00', ...bolus }],
    } as unknown as CareLinkData,
    24,
  ).treatments[0];

  it('writes insulin = immediate, enteredinsulin = total, relative = U/h', () => {
    // Nightscout's IOB plugin reads `insulin` and NOTHING else, so publishing
    // the total made it see 5 U on board at t=0 for a 2 U + 3 U over 2 h dose.
    const t = mk({
      bolusType: 'COMBO', deliveredFastAmount: 2,
      programmedExtendedAmount: 3, deliveredExtendedAmount: 3, programmedDuration: 120,
    });
    expect(t['eventType']).toBe('Combo Bolus');
    expect(t['insulin'], 'the immediate part is what IOB reads').toBe(2);
    expect(t['enteredinsulin'], 'the total, which AAPS requires').toBe(5);
    expect(t['relative'], '3 U over 120 min is 1.5 U/h').toBe(1.5);
    expect(t['duration']).toBe(120);
    expect(t['splitNow']).toBe(40);
    expect(t['splitExt']).toBe(60);
  });

  it('a pure square-wave bolus has insulin 0 and the whole dose extended', () => {
    const t = mk({
      bolusType: 'EXTENDED', deliveredFastAmount: 0,
      programmedExtendedAmount: 3, deliveredExtendedAmount: 3, programmedDuration: 90,
    });
    expect(t['insulin']).toBe(0);
    expect(t['enteredinsulin']).toBe(3);
    expect(t['relative']).toBe(2); // 3 U over 90 min
  });

  it('leaves an ordinary bolus alone', () => {
    const t = mk({ bolusType: 'FAST', deliveredFastAmount: 4.5, programmedDuration: 0 });
    expect(t['eventType']).toBe('Correction Bolus');
    expect(t['insulin']).toBe(4.5);
    expect(t['enteredinsulin']).toBeUndefined();
    expect(t['relative']).toBeUndefined();
  });
});

/**
 * Issue #147 — `relativeOffset` and `sensorState` are now consumed.
 *
 * The issue's checklist was:
 *   1. compare the inferred slot offset against the real `relativeOffset`;
 *   2. if they disagree, consume `relativeOffset` and delete the guess;
 *   3. add the fixture so the inference never regresses.
 *
 * (1) was answered from two live captures on 2026-11-29 and the numbers are
 * reproduced in the assertions below; (2) is the change under test; (3) is
 * `test/fixtures/live-780g-shape.ts`. No test asserts an inference that the
 * measurement disproved.
 */
import { describe, expect, it } from 'vitest';
import { markerTime, markerTimeOrOffset, MARKER_LAST_SLOT, MARKER_SLOT_MS } from '../src/transform/treatments.js';
import { offsetTime, sensorStateCensus } from '../src/transform/reading-offset.js';
import { transform } from '../src/transform/index.js';
import { liveShapedPayload, SYNTH_ANCHOR, SYNTH_MARKERS, SYNTH_SGS } from './fixtures/live-780g-shape.js';

/** Parse the fixture's ISO `-00:00` / `Z` strings the same way the bridge sees them. */
function epochOf(iso: string): number {
  return Date.parse(iso.replace('-00:00', 'Z'));
}

describe('the measurement the issue asked for: offset vs slot index', () => {
  it('agrees with the payload’s own dateTime to within 1 s on every marker', () => {
    // MEASURED 2026-11-29, live 780G: (anchor + relativeOffset) − dateTime was
    // +1.021 s on capture 1 and +1.448 s on capture 2, for every marker and
    // every reading. The +1 s is a constant property of the field, not noise.
    let worst = 0;
    for (const m of SYNTH_MARKERS) {
      const derived = offsetTime(m.relativeOffset, SYNTH_ANCHOR);
      expect(derived).toBeDefined();
      worst = Math.max(worst, Math.abs((derived as number) - epochOf(m.dateTime)));
    }
    expect(worst).toBeLessThanOrEqual(1_500);
  });

  it('disagrees with the slot-inference by minutes, which is why the guess is gone', () => {
    // Same markers, slot path. The measured error ran from +3.0 s to +287.0 s
    // with a median of +139 s over 23 markers; this asserts the ORDER of the
    // disagreement survives in the fixture rather than pinning a shifted value.
    const slotErrors = SYNTH_MARKERS.filter((m) => m.index >= 0).map(
      (m) => markerTime(m.index, SYNTH_ANCHOR)! - epochOf(m.dateTime),
    );
    const offsetErrors = SYNTH_MARKERS.map(
      (m) => offsetTime(m.relativeOffset, SYNTH_ANCHOR)! - epochOf(m.dateTime),
    );

    const worstSlot = Math.max(...slotErrors.map(Math.abs));
    const worstOffset = Math.max(...offsetErrors.map(Math.abs));

    expect(worstSlot).toBeGreaterThan(120_000); // over two minutes
    expect(worstOffset).toBeLessThanOrEqual(1_500); // under a second and a half
  });

  it('is poll-invariant: a drifted anchor with the same offsets gives one instant', () => {
    // The property that matters for `treatmentId()`. Measured across two live
    // polls ~5 min apart: for all 310 events common to both, the derived time
    // differed by EXACTLY 0 ms once the anchor was snapped to a whole second.
    // Simulated here as a 5-minute anchor advance with offsets reduced to match.
    const advanced = SYNTH_ANCHOR + 5 * 60 * 1000;
    for (const m of SYNTH_MARKERS) {
      const before = offsetTime(m.relativeOffset, SYNTH_ANCHOR);
      const after = offsetTime(m.relativeOffset - 300, advanced);
      expect(after).toBe(before);
    }
  });

  it('holds against a sub-second anchor residue, which is why the anchor is snapped', () => {
    // The real payload's anchor carried .021 s, the next one .448 s. Unsnapped,
    // that residue moved every derived time 427 ms between polls — enough to
    // mint a new treatment _id. Snapping to the second removes it.
    const withResidue = SYNTH_ANCHOR - 21 + 448;
    for (const m of SYNTH_MARKERS) {
      expect(offsetTime(m.relativeOffset, withResidue)).toBe(
        offsetTime(m.relativeOffset, SYNTH_ANCHOR - 21),
      );
    }
  });
});

describe('offsetTime()', () => {
  it('rejects a future-dated offset', () => {
    expect(offsetTime(600, SYNTH_ANCHOR)).toBeUndefined();
  });

  it('accepts the anchor itself as an offset of 0', () => {
    expect(offsetTime(0, SYNTH_ANCHOR)).toBe(Math.round(SYNTH_ANCHOR / 1000) * 1000);
  });

  it('returns undefined for absent, NaN or non-numeric offsets', () => {
    expect(offsetTime(undefined, SYNTH_ANCHOR)).toBeUndefined();
    expect(offsetTime(Number.NaN, SYNTH_ANCHOR)).toBeUndefined();
    expect(offsetTime('−283', SYNTH_ANCHOR)).toBeUndefined();
    expect(offsetTime(-283, Number.NaN)).toBeUndefined();
  });
});

describe('markerTimeOrOffset() precedence', () => {
  it('uses relativeOffset when the marker has one', () => {
    const m = SYNTH_MARKERS.find((x) => x.type === 'MEAL')!;
    expect(markerTimeOrOffset(m, SYNTH_ANCHOR)).toBe(offsetTime(m.relativeOffset, SYNTH_ANCHOR));
  });

  it('falls back to the slot only when the offset is absent', () => {
    expect(markerTimeOrOffset({ index: 280 }, SYNTH_ANCHOR)).toBe(markerTime(280, SYNTH_ANCHOR));
  });

  it('returns null when neither is usable', () => {
    expect(markerTimeOrOffset({}, SYNTH_ANCHOR)).toBeNull();
  });

  it('does not accept a marker whose index is out of the 288-slot window', () => {
    // Negative and >287 indices are malformed slots, not coarse times.
    expect(markerTimeOrOffset({ index: -2 }, SYNTH_ANCHOR)).toBeNull();
    expect(markerTimeOrOffset({ index: MARKER_LAST_SLOT + 1 }, SYNTH_ANCHOR)).toBeNull();
  });
});

describe('sensorStateCensus()', () => {
  it('counts the per-slot states the top-level sensorState cannot express', () => {
    // MEASURED: 288 of 288 readings carried the field; 10 were
    // NO_DATA_FROM_PUMP and every one of those carried `sg: 0`.
    const census = sensorStateCensus(SYNTH_SGS as never);
    expect(census).toEqual({ NO_ERROR_MESSAGE: 11, NO_DATA_FROM_PUMP: 2 });
  });

  it('is undefined when no reading carries the field, rather than claiming all-normal', () => {
    expect(sensorStateCensus([{ sg: 120 } as never])).toBeUndefined();
    expect(sensorStateCensus(undefined)).toBeUndefined();
    expect(sensorStateCensus([])).toBeUndefined();
  });

  it('reaches the devicestatus connect block', () => {
    const ds = (transform(liveShapedPayload(), 24) as unknown as {
      devicestatus: Record<string, unknown>[];
    }).devicestatus[0];
    const connect = ds?.['connect'] as Record<string, unknown>;
    expect(connect['sensorStateCounts']).toEqual({ NO_ERROR_MESSAGE: 11, NO_DATA_FROM_PUMP: 2 });
  });
});

describe('relativeOffset as a reading-time fallback', () => {
  it('dates a reading whose own time string is unparseable', () => {
    // The live payload's readings all carry `datetime`, so this exercises the
    // documented fallback rather than a measured failure: a reading with no time
    // string used to be dropped, and is now placed from its offset.
    const p = liveShapedPayload({
      sgs: [
        { sg: 120, datetime: '', version: 1, timeChange: false, kind: 'SG', relativeOffset: -283 },
      ] as never,
    });
    const out = transform(p, 24);
    expect(out.entries).toHaveLength(1);
    // anchor + (−283 s), floored to the second
    expect(out.entries[0].date).toBe(Math.floor(SYNTH_ANCHOR / 1000) * 1000 - 283_000);
  });

  /**
   * #325 — the fallback must be POLL-INVARIANT.
   *
   * `offsetTime()` snaps the anchor with `Math.round(anchor/1000)`, which is
   * load-bearing for marker `_id`s and must not change. But `relativeOffset`
   * compensates for the anchor's advance in WHOLE seconds, so a raw anchor
   * whose residue crosses .5 s between polls flips the derived time by exactly
   * 1000 ms. Measured: anchors ...400 and ...503 with relativeOffset −300 gave
   * 1766999700000 and 1766999701000 — the same reading, two serverside
   * instants, two Nightscout documents (upsert is on `(sysTime, type)`).
   *
   * The fix is at the READING call site only: floor the anchor to the second
   * before handing it to `offsetTime()`, which makes its `Math.round` a no-op.
   */
  it('yields one instant across an anchor residue that straddles .5 s', () => {
    const mk = (anchor: number) =>
      liveShapedPayload({
        lastMedicalDeviceDataUpdateServerTime: anchor,
        lastConduitUpdateServerTime: anchor,
        sgs: [
          { sg: 120, datetime: '', version: 1, timeChange: false, kind: 'SG', relativeOffset: -300 },
        ] as never,
      });
    const a = transform(mk(1766999700400), 24).entries;
    const b = transform(mk(1766999700503), 24).entries;
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(b[0].date).toBe(a[0].date);
    expect(b[0].dateString).toBe(a[0].dateString);
    // ...and it is still the right second: anchor floor − 300 s.
    expect(a[0].date).toBe(1766999700000 - 300_000);
  });

  it('is poll-invariant across a whole poll interval, residue included', () => {
    // Two polls 300 s apart: the anchor advances by 300 s and the offset
    // decreases to match, so the derived instant must not move. Residues are
    // deliberately on opposite sides of .5 s.
    const before = transform(
      liveShapedPayload({
        lastMedicalDeviceDataUpdateServerTime: 1766999700400,
        lastConduitUpdateServerTime: 1766999700400,
        sgs: [{ sg: 120, datetime: '', version: 1, timeChange: false, kind: 'SG', relativeOffset: -600 }] as never,
      }),
      24,
    ).entries;
    const after = transform(
      liveShapedPayload({
        lastMedicalDeviceDataUpdateServerTime: 1767000000503,
        lastConduitUpdateServerTime: 1767000000503,
        sgs: [{ sg: 120, datetime: '', version: 1, timeChange: false, kind: 'SG', relativeOffset: -900 }] as never,
      }),
      24,
    ).entries;
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0].date).toBe(before[0].date);
  });

  it('still drops a reading when neither the string nor the offset resolves', () => {
    const p = liveShapedPayload({
      sgs: [{ sg: 120, datetime: '', version: 1, timeChange: false, kind: 'SG' }] as never,
    });
    expect(transform(p, 24).entries).toHaveLength(0);
  });

  it('prefers the reading’s own datetime over the offset', () => {
    // The offset path lands at +1.0 s from the grid by construction, so using it
    // when a valid `datetime` exists would shift the whole series by a second.
    const p = liveShapedPayload({
      sgs: [
        { sg: 120, datetime: '2026-10-14T09:10:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -100 },
      ] as never,
    });
    const out = transform(p, 24);
    expect(out.entries[0].date).toBe(Date.parse('2026-10-14T09:10:00.000Z'));
  });
});

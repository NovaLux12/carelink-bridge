/**
 * Issue #148 — the BG target schedule (`limits[]` / `bgHighLimit` / `bgLowLimit`)
 * is now emitted, on `devicestatus.carelink.bgTargets`.
 *
 * Every number asserted here is either a MEASURED value from the live capture or
 * a deliberately malformed one; the fixture documents which is which
 * (`test/fixtures/live-780g-shape.ts`).
 */
import { describe, expect, it } from 'vitest';
import { resolveBgTargets } from '../src/transform/bg-targets.js';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';
import { liveShapedPayload, SYNTH_LIMITS } from './fixtures/live-780g-shape.js';

/** The measured `limits[]` pair: low 68, high 0 ("unset"). */
const MEASURED_LIMITS = SYNTH_LIMITS;

describe('resolveBgTargets() — the measured live shape', () => {
  it('emits the configured low and OMITS the unset high', () => {
    // highLimit: 0 on both entries is the payload's "no high target
    // configured". Publishing 0 would be a target of 0 mg/dL.
    const t = resolveBgTargets(liveShapedPayload(), false);
    expect(t).toEqual({ units: 'mg/dL', source: 'limits', low: 68 });
    expect(t).not.toHaveProperty('high');
  });

  it('does NOT convert a mg/dL payload that merely DECLARES mmol/L', () => {
    // The trap this guards: the payload says MMOL_L, so a naive conversion
    // gives 68 × 18.0182 = 1225. The same payload's own readings (up to 310)
    // and its sgBelowLimit (50) prove the numbers are mg/dL — which is why the
    // caller's guarded flag (`isMmolL()`) is false for this payload and the
    // limits path must leave 68 alone.
    const t = resolveBgTargets(liveShapedPayload({ bgUnits: 'MMOL_L', bgunits: 'MMOL_L' }), false);
    expect(t?.low).toBe(68);
    expect(t?.low).not.toBe(1225);
  });

  it('converts limits[] for a GENUINE mmol/L payload (issue #254)', () => {
    // This assertion replaces one that pinned the bug as the contract. The old
    // test — `expect(t?.low).toBe(68); expect(t?.low).not.toBe(1225)` — was
    // named "does NOT convert, even though the payload declares mmol/L" and
    // called with `false` explicitly, so it never exercised the converting
    // branch at all; it encoded the belief that limits[] is NEVER converted.
    // The conversion is conditioned on the caller's GUARDED flag, not on the
    // declaration, and nothing tested the `true` branch.
    //
    // The result was a wrong number with a confident unit label attached. A
    // real 3.9–10.0 mmol/L target range published as
    // `{units: 'mg/dL', low: 3.9, high: 10}`: a low target of 3.9 mg/dL
    // (fatal if acted on, and nonsensical on its face) under a POSITIVE unit
    // claim, which is worse than an unlabelled number because a reader has no
    // reason to doubt it.
    //
    // Measured on a genuine mmol/L payload: the reading 8.1 becomes 146 mg/dL
    // through the SGV path, while the same payload's `limits[]` stayed 3.9/10.
    // The scalar siblings `bgLowLimit: 3.9` / `bgHighLimit: 10` published
    // 70/180. Two paths, same payload, same declared unit, different numbers —
    // so the array path is converted on the caller's guarded flag exactly as
    // the scalars are (3.9 × 18.0182 = 70.3 → 70; 10 × 18.0182 = 180.2 → 180).
    const t = resolveBgTargets(
      liveShapedPayload({
        bgUnits: 'MMOL_L',
        bgunits: 'MMOL_L',
        sgBelowLimit: 3.8,
        limits: [
          { index: 0, lowLimit: 3.9, highLimit: 10, kind: 'Limits', version: 1 },
        ] as unknown as CareLinkData['limits'],
      }),
      true,
    );
    expect(t).toEqual({ units: 'mg/dL', source: 'limits', low: 70, high: 180 });
  });

  it('converts every range of a multi-range mmol schedule', () => {
    // The same defect applied per entry: a whole schedule must not mix a
    // converted `low` with an unconverted `ranges[]`.
    const t = resolveBgTargets(
      liveShapedPayload({
        bgUnits: 'MMOL_L',
        bgunits: 'MMOL_L',
        sgBelowLimit: 3.8,
        limits: [
          { index: 10, lowLimit: 4.4, highLimit: 10 },
          { index: 200, lowLimit: 3.9, highLimit: 8.9 },
        ] as unknown as CareLinkData['limits'],
      }),
      true,
    );
    expect(t).toEqual({
      units: 'mg/dL',
      source: 'limits',
      low: 70,
      high: 160,
      ranges: [
        { low: 70, high: 160 },
        { low: 79, high: 180 },
      ],
    });
  });

  it('does not call one repeated range a schedule', () => {
    // Two identical entries are one target. Emitting `ranges` here would claim
    // a schedule the payload does not describe.
    const t = resolveBgTargets(liveShapedPayload(), false);
    expect(t).not.toHaveProperty('ranges');
  });

  it('canonicalises a real multi-range schedule and sorts it by low', () => {
    // No live principal has a multi-range schedule; this asserts the MAPPING is
    // right for the shape the wire documents, and is labelled as such rather
    // than passed off as an observation.
    const t = resolveBgTargets(
      liveShapedPayload({
        limits: [
          { index: 10, lowLimit: 80, highLimit: 180 },
          { index: 200, lowLimit: 70, highLimit: 160 },
          { index: 260, lowLimit: 80, highLimit: 180 },
        ] as unknown as CareLinkData['limits'],
      }),
      false,
    );
    expect(t).toEqual({
      units: 'mg/dL',
      source: 'limits',
      low: 70,
      high: 160,
      ranges: [
        { low: 70, high: 160 },
        { low: 80, high: 180 },
      ],
    });
  });

  it('ignores an entry with only unset limits', () => {
    // An all-zero entry is "nothing configured", not a range of 0–0.
    const t = resolveBgTargets(
      liveShapedPayload({
        limits: [{ index: 5, lowLimit: 0, highLimit: 0 }] as unknown as CareLinkData['limits'],
      }),
      false,
    );
    expect(t).toBeUndefined();
  });

  it('accepts a numeric string, as the wire sometimes sends', () => {
    const t = resolveBgTargets(
      liveShapedPayload({
        limits: [{ index: 0, lowLimit: '68', highLimit: '180' }] as unknown as CareLinkData['limits'],
      }),
      false,
    );
    expect(t).toEqual({ units: 'mg/dL', source: 'limits', low: 68, high: 180 });
  });

  it('rejects NaN, Infinity and negative limits rather than publishing them', () => {
    const t = resolveBgTargets(
      liveShapedPayload({
        limits: [
          { index: 0, lowLimit: Number.NaN, highLimit: Number.POSITIVE_INFINITY },
          { index: 1, lowLimit: -5, highLimit: 180 },
        ] as unknown as CareLinkData['limits'],
      }),
      false,
    );
    // Only the second entry's high survives; a negative low is not a threshold.
    expect(t).toEqual({ units: 'mg/dL', source: 'limits', high: 180 });
  });

  it('is absent when the payload carries no BG limits at all', () => {
    const p = liveShapedPayload();
    delete (p as Record<string, unknown>)['limits'];
    expect(resolveBgTargets(p, false)).toBeUndefined();
  });
});

describe('resolveBgTargets() — the scalar siblings (bgHighLimit/bgLowLimit)', () => {
  it('uses them when limits[] is absent, converting only for a genuine mmol payload', () => {
    const p = liveShapedPayload({
      bgLowLimit: 3.9,
      bgHighLimit: 10,
    } as Partial<CareLinkData>);
    delete (p as Record<string, unknown>)['limits'];

    // mg/dL payload: passed through.
    expect(resolveBgTargets(p, false)).toEqual({
      units: 'mg/dL',
      source: 'bgLimitScalars',
      low: 4,
      high: 10,
    });
    // mmol/L payload: converted. 3.9 × 18.0182 = 70.3 → 70; 10 × 18.0182 = 180.
    expect(resolveBgTargets(p, true)).toEqual({
      units: 'mg/dL',
      source: 'bgLimitScalars',
      low: 70,
      high: 180,
    });
  });

  it('prefers limits[] when both are present', () => {
    // Both live captures carry limits[] and neither carries the scalars, so the
    // relationship between the two is UNOBSERVED. limits[] is the one with
    // measured semantics, so it wins.
    const p = liveShapedPayload({ bgLowLimit: 70, bgHighLimit: 180 } as Partial<CareLinkData>);
    expect(resolveBgTargets(p, false)).toEqual({ units: 'mg/dL', source: 'limits', low: 68 });
  });

  it('treats a zero scalar as unset', () => {
    const p = liveShapedPayload({ bgLowLimit: 0, bgHighLimit: 0 } as Partial<CareLinkData>);
    delete (p as Record<string, unknown>)['limits'];
    expect(resolveBgTargets(p, false)).toBeUndefined();
  });
});

describe('bgTargets on the devicestatus row', () => {
  it('lands under carelink.bgTargets, beside the pump delivery limits', () => {
    const out = transform(liveShapedPayload(), 24) as unknown as Record<string, unknown> & {
      devicestatus: Record<string, unknown>[];
    };
    const carelink = out.devicestatus[0]['carelink'] as Record<string, unknown>;

    expect(carelink['bgTargets']).toEqual({ units: 'mg/dL', source: 'limits', low: 68 });
    // `limits` (what the pump will ACCEPT) and `bgTargets` (what it aims at)
    // are different quantities and must stay separate keys.
    expect(carelink).not.toHaveProperty('limits');
  });

  it('publishes a CONVERTED target on a genuine mmol/L payload (#254)', () => {
    // End-to-end through `transform()`, so the guard is the real `isMmolL()`
    // rather than a hand-passed boolean. Measured shape from
    // `test/transform.test.ts`: readings 8.1 mmol/L → sgv 146, low limit
    // 3.8 mmol/L. Before the fix the same row carried
    // `bgTargets: {units: 'mg/dL', low: 3.9, high: 10}` while the reading
    // beside it had been correctly converted to 146 — two units in one row.
    const p = liveShapedPayload({
      bgUnits: 'MMOL_L',
      bgunits: 'MMOL_L',
      sgBelowLimit: 3.8,
      limits: [
        { index: 0, lowLimit: 3.9, highLimit: 10, kind: 'Limits', version: 1 },
      ] as unknown as CareLinkData['limits'],
      sgs: [
        {
          sg: 8.1,
          datetime: '2026-10-14T09:10:00.000Z',
          version: 1,
          timeChange: false,
          kind: 'SG',
          relativeOffset: -283,
          sensorState: 'NO_ERROR_MESSAGE',
        },
      ] as unknown as CareLinkData['sgs'],
    });
    const out = transform(p, 24) as unknown as {
      entries: { sgv: number }[];
      devicestatus: Record<string, unknown>[];
    };
    const carelink = out.devicestatus[0]['carelink'] as Record<string, unknown>;

    expect(out.entries[0].sgv).toBe(146);
    expect(carelink['bgTargets']).toEqual({
      units: 'mg/dL',
      source: 'limits',
      low: 70,
      high: 180,
    });
  });

  it('does not invent a bgTargets block for a payload with no limits', () => {
    const p = liveShapedPayload();
    delete (p as Record<string, unknown>)['limits'];
    const out = transform(p, 24) as unknown as { devicestatus: Record<string, unknown>[] };
    expect(out.devicestatus[0]['carelink']).toBeUndefined();
  });

  it('is not written to any collection Nightscout treats as settings', () => {
    // A guard on the DECISION, not just the output: the bridge emits no profile
    // document at all, so a target range cannot clobber a user's insulin
    // settings. If a profile path is ever added, this test should be replaced
    // deliberately, not quietly deleted.
    const out = transform(liveShapedPayload(), 24);
    expect(Object.keys(out)).not.toContain('profile');
    expect(out.devicestatus).toHaveLength(1);
  });
});

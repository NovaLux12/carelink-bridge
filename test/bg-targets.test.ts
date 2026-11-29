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

  it('does NOT convert, even though the payload declares mmol/L', () => {
    // The trap this guards: the payload says MMOL_L, so a naive conversion
    // gives 68 × 18.0182 = 1225. The same payload's own readings (up to 310)
    // and its sgBelowLimit (50) prove the numbers are mg/dL.
    const t = resolveBgTargets(liveShapedPayload({ bgUnits: 'MMOL_L', bgunits: 'MMOL_L' }), false);
    expect(t?.low).toBe(68);
    expect(t?.low).not.toBe(1225);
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

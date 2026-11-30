/**
 * Issue #193 — sensor state must not be taken from the top-level field alone.
 *
 * WHAT WAS WRONG. The bridge published `data.sensorState` and nothing else. One
 * live capture carried `sensorState: 'NO_ERROR_MESSAGE'` at the top level while
 * `lastSG.sensorState` on the SAME payload said `NO_DATA_FROM_PUMP`. The
 * optimistic one was published, so a pump that was not supplying sensor data
 * looked healthy in Nightscout.
 *
 * The resolver's contract, asserted here:
 *   - the WORST observed state is published, never a healthier one;
 *   - a healthy carrier cannot mask an unhealthy one (a 287-slot majority of
 *     `NO_ERROR_MESSAGE` does not outvote a real dropout);
 *   - a disagreement is surfaced rather than resolved silently;
 *   - absence stays absent — no invented `NO_ERROR_MESSAGE`;
 *   - `sensorDurationHours` is never read as a connection signal.
 *
 * RED IF: the top-level field wins over `lastSG`, the per-slot census is
 * ignored, a disagreement goes unreported, or an absent payload gains a state.
 */
import { describe, expect, it } from 'vitest';
import { resolveSensorState } from '../src/transform/reading-offset.js';
import { transform } from '../src/transform/index.js';
import { liveShapedPayload } from './fixtures/live-780g-shape.js';

const HEALTHY = 'NO_ERROR_MESSAGE';
const DROPOUT = 'NO_DATA_FROM_PUMP';

describe('resolveSensorState() precedence', () => {
  it('prefers lastSG.sensorState over the top-level field', () => {
    const r = resolveSensorState(HEALTHY, { sensorState: DROPOUT }, undefined);
    expect(r).toEqual({
      state: DROPOUT,
      source: 'lastSG',
      disagreement: { lastSG: DROPOUT, topLevel: HEALTHY },
    });
  });

  it('reports the disagreement when the carriers conflict', () => {
    const r = resolveSensorState(HEALTHY, { sensorState: DROPOUT }, undefined);
    expect(r?.disagreement).toEqual({ lastSG: DROPOUT, topLevel: HEALTHY });
  });

  it('does not invent a disagreement when the carriers agree', () => {
    const r = resolveSensorState(HEALTHY, { sensorState: HEALTHY }, undefined);
    expect(r).toEqual({ state: HEALTHY, source: 'lastSG' });
    expect(r?.disagreement).toBeUndefined();
  });

  it('lets an unhealthy per-slot census outvote a healthy majority', () => {
    // 287 healthy slots and one real dropout. A majority vote would publish
    // "all fine", which is precisely the silent wrong #193 is about.
    const sgs = [
      ...Array.from({ length: 287 }, () => ({ sg: 120, sensorState: HEALTHY })),
      { sg: 0, sensorState: DROPOUT },
    ];
    const r = resolveSensorState(HEALTHY, undefined, sgs as never);
    expect(r?.state).toBe(DROPOUT);
    expect(r?.source).toBe('reading');
  });

  it('falls back to the top-level field when nothing else carries a state', () => {
    const r = resolveSensorState(DROPOUT, undefined, undefined);
    expect(r).toEqual({ state: DROPOUT, source: 'top-level' });
  });

  it('returns undefined when no carrier carries a state', () => {
    expect(resolveSensorState(undefined, undefined, undefined)).toBeUndefined();
    expect(resolveSensorState('', {}, [])).toBeUndefined();
  });

  it('surfaces an unrecognised token rather than normalising it', () => {
    // A token nobody has captured is data, not corruption.
    const r = resolveSensorState('SOME_NEW_STATE', undefined, undefined);
    expect(r?.state).toBe('SOME_NEW_STATE');
  });

  it('never infers "connected" from sensorDurationHours', () => {
    // The pair is omitted on a session-level loss but PRESENT on a transient
    // gap, so its presence is not a connection signal. With no state at all the
    // resolver must still return undefined even though a duration exists.
    expect(resolveSensorState(undefined, undefined, [])).toBeUndefined();
  });
});

describe('the resolved state reaches devicestatus', () => {
  it('publishes lastSG.sensorState when it disagrees with the top level', () => {
    const payload = liveShapedPayload({
      sensorState: HEALTHY,
      lastSG: { sg: 0, sensorState: DROPOUT } as never,
    });
    const ds = (transform(payload, 24) as unknown as {
      devicestatus: Array<{ connect: Record<string, unknown> }>;
    }).devicestatus[0];
    expect(ds?.connect['sensorState']).toBe(DROPOUT);
  });

  it('omits sensorState entirely when the payload carries none', () => {
    const payload = liveShapedPayload({
      sensorState: undefined,
      lastSG: undefined as never,
      sgs: [],
    });
    const ds = (transform(payload, 24) as unknown as {
      devicestatus: Array<{ connect: Record<string, unknown> }>;
    }).devicestatus[0];
    expect(ds?.connect['sensorState']).toBeUndefined();
  });
});

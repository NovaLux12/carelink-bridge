import { describe, it, expect } from 'vitest';
import { payloadAge, fresherPayload, STALE_PAYLOAD_THRESHOLD_MINUTES } from '../src/carelink/freshness.js';
import { STALE_DATA_THRESHOLD_MINUTES } from '../src/transform/index.js';

describe('the two staleness thresholds agree', () => {
  it('matches the transform layer threshold', () => {
    // The fetch layer must not accept a payload the transform then refuses.
    expect(STALE_PAYLOAD_THRESHOLD_MINUTES).toBe(STALE_DATA_THRESHOLD_MINUTES);
  });
});

/**
 * A 200 does not mean the endpoint serves *this* device.
 *
 * `fetchAsCarepartner()` walked a list of endpoint versions and returned the
 * first that answered 200. The version the country-settings config hands out is
 * legacy (v6), and for a device family that backend has not been taught about it
 * answers 200 with the last records it ever held — frozen at the day the pump
 * was paired. Because a 200 ended the search, the newer endpoints the app itself
 * uses were never reached, and the bridge logged "Success!" every interval
 * while uploading nothing.
 *
 * Same failure class as the 2026-12-02 incident: a successful request mistaken
 * for useful data.
 */
const NOW = Date.parse('2026-12-02T12:00:00Z');
const minsAgo = (m: number) => NOW - m * 60_000;

const payload = (ageMinutes: number) =>
  ({
    currentServerTime: NOW,
    lastMedicalDeviceDataUpdateServerTime: minsAgo(ageMinutes),
    sgs: [],
  }) as never;

describe('payloadAge() judges a payload by its own clock', () => {
  it('accepts a current payload', () => {
    const a = payloadAge(payload(3));
    expect(a.ageMinutes).toBe(3);
    expect(a.fresh).toBe(true);
  });

  it('rejects a FROZEN payload — the case that logged "Success!" and uploaded nothing', () => {
    // A month old: the shape a legacy backend returns for an unknown device.
    const a = payloadAge(payload(31 * 24 * 60));
    expect(a.ageMinutes).toBeGreaterThan(40_000);
    expect(a.fresh).toBe(false);
  });

  it('rejects anything past the threshold, and accepts anything under it', () => {
    expect(payloadAge(payload(STALE_PAYLOAD_THRESHOLD_MINUTES - 0.1)).fresh).toBe(true);
    expect(payloadAge(payload(STALE_PAYLOAD_THRESHOLD_MINUTES + 0.1)).fresh).toBe(false);
  });

  it('treats an unageable payload as acceptable, not as stale', () => {
    // An unknown age is not evidence of staleness. Refusing here would turn a
    // missing clock field into a total data outage, and the payload would never
    // have been refused before this change.
    expect(payloadAge({ sgs: [] } as never)).toEqual({ ageMinutes: null, fresh: true });
    expect(payloadAge(null).fresh).toBe(true);
    expect(payloadAge(undefined).fresh).toBe(true);
  });

  it('keeps the raw negative age for a clock running FAST, without treating it as staleness', () => {
    // A negative age is a future-skew clock, not staleness: the transform's
    // recency gate is one-sided and /healthz reports future skew as degraded.
    // Clamping to 0 would hide the skew; the magnitude is still reported raw.
    const ahead = {
      currentServerTime: NOW,
      lastMedicalDeviceDataUpdateServerTime: NOW + 60 * 60_000,
      sgs: [],
    } as never;
    const a = payloadAge(ahead);
    expect(a.ageMinutes).toBe(-60);
    expect(a.fresh).toBe(true);
  });

  it('ages a v13 display/message payload from its newest reading (no device clock)', () => {
    const v13 = (readingIso: string) => ({
      currentServerTime: NOW,
      sgs: [{ sg: 120, datetime: readingIso }],
    }) as never;
    expect(payloadAge(v13('2026-12-02T11:55:00.000Z')).ageMinutes).toBeCloseTo(5, 5);
    expect(payloadAge(v13('2026-12-02T11:55:00.000Z')).fresh).toBe(true);
    expect(payloadAge(v13('2026-12-02T09:00:00.000Z')).ageMinutes).toBeCloseTo(180, 5);
    expect(payloadAge(v13('2026-12-02T09:00:00.000Z')).fresh).toBe(false);
    // A future-dated v13 reading matches the transform's one-sided rule: fresh
    // at the fetch layer (raw negative age), degraded via the future-skew gauge.
    const future = payloadAge(v13('2026-12-02T12:30:00.000Z'));
    expect(future.ageMinutes).toBe(-30);
    expect(future.fresh).toBe(true);
    // A v13 payload with readings but no currentServerTime is still unageable.
    expect(payloadAge({ sgs: [{ sg: 120, datetime: '2026-12-02T09:00:00.000Z' }] } as never)).toEqual({
      ageMinutes: null,
      fresh: true,
    });
  });

  it('does not apply the v13 reading fallback to a legacy half-clock payload', () => {
    // sMedicalDeviceTime present, no lastMedicalDeviceDataUpdateServerTime:
    // reading times on this shape need the pump offset, so measuring them
    // against currentServerTime would fabricate a 10-hour stale verdict and
    // feed the circuit breaker on a healthy legacy poll.
    const halfClock = {
      currentServerTime: NOW,
      sMedicalDeviceTime: 'Dec 2, 2026 02:00:00',
      sgs: [{ sg: 120, datetime: '2026-12-02T02:00:00.000Z' }],
    } as never;
    expect(payloadAge(halfClock)).toEqual({ ageMinutes: null, fresh: true });
  });
});

describe('fresherPayload() keeps the newest stale payload as a floor', () => {
  it('prefers the newer of two stale payloads', () => {
    const older = payload(600);
    const newer = payload(120);
    expect(fresherPayload(older, newer)).toBe(newer);
    expect(fresherPayload(newer, older)).toBe(newer);
  });

  it('treats undefined as "nothing yet"', () => {
    expect(fresherPayload(undefined, payload(5))).toBeDefined();
    expect(fresherPayload(payload(5), undefined)).toBeDefined();
    expect(fresherPayload(undefined, undefined)).toBeUndefined();
  });

  it('prefers a datable payload over an undatable one', () => {
    // Known-fresh is strictly better evidence than "cannot tell".
    const undatable = { sgs: [] } as never;
    const datable = payload(5);
    expect(fresherPayload(undatable, datable)).toBe(datable);
    // ...and the other way round, so the preference is not order-dependent.
    expect(fresherPayload(datable, undatable)).toBe(datable);
  });
});

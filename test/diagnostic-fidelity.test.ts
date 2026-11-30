/**
 * The diagnostics validation day depends on must name REAL inputs.
 *
 * Three defects, all found by reading live journald output on 2026-11-30 against
 * a real 780G account rather than by running the tests (which were green):
 *
 * 1. `guessPumpOffset()` logged `data.sMedicalDeviceTime` and
 *    `data.currentServerTime` UNCONDITIONALLY, while the label next to them
 *    correctly read `conduit`. On the v13 route `sMedicalDeviceTime` is absent,
 *    so the line read "conduit pair ... pump time: undefined" — naming a field
 *    from the clock pair it did not use, and hiding the one that produced the
 *    offset.
 *
 * 2. `clientTimeZoneName` never appeared in the payload census, so the single
 *    field that decides every reading's date was invisible on the route that
 *    depends on it entirely.
 *
 * 3. That field is a CONSTANT offset (`GMT+00:00`), not an IANA zone, so it does
 *    not follow DST. Nothing said so.
 *
 * Each assertion below is written against the live shape measured 2026-11-30:
 * the account's display/message payload has `lastConduitDateTime` +
 * `lastConduitUpdateServerTime`, no `sMedicalDeviceTime`, and
 * `clientTimeZoneName: "GMT+00:00"`.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import type { CareLinkData } from '../src/types/carelink.js';
import { pumpClockReading } from '../src/transform/pump-offset.js';
import { payloadCensus, logPayloadCensus, resetPayloadCensusDedup } from '../src/payload-census.js';

/** The v13 display/message clock shape, as measured live. */
function v13ClockPayload(overrides: Partial<CareLinkData> = {}): CareLinkData {
  return {
    // Conduit pair present; device pair ABSENT — this is the defining v13 trait.
    lastConduitDateTime: '2026-11-30T21:04:41.000-00:00',
    lastConduitUpdateServerTime: 1_796_072_681_450,
    currentServerTime: undefined,
    sMedicalDeviceTime: undefined,
    clientTimeZoneName: 'GMT+00:00',
    sgs: [],
    ...overrides,
  } as unknown as CareLinkData;
}

describe('pumpClockReading() records the fields that actually produced the offset', () => {
  it('reports the conduit timestamps when the conduit pair is the one used', () => {
    const p = v13ClockPayload();
    const r = pumpClockReading(p);
    expect(r?.label).toBe('conduit');
    // The defect: these used to be read off `data.sMedicalDeviceTime` at the LOG
    // site, which is undefined here — so the line blamed the wrong pair.
    expect(r?.deviceTime).toBe(p.lastConduitDateTime);
    expect(r?.serverTime).toBe(p.lastConduitUpdateServerTime);
  });

  it('reports the device timestamps when the device pair is the one used', () => {
    const r = pumpClockReading(
      v13ClockPayload({
        lastConduitDateTime: undefined,
        lastConduitUpdateServerTime: undefined,
        lastMedicalDeviceDataUpdateServerTime: undefined,
        sMedicalDeviceTime: '2026-11-30T21:04:41.000Z',
        currentServerTime: 1_796_072_681_000,
      } as Partial<CareLinkData>),
    );
    expect(r?.label).toBe('device');
    expect(r?.deviceTime).toBe('2026-11-30T21:04:41.000Z');
    expect(r?.serverTime).toBe(1_796_072_681_000);
  });

  it('never reports a used field as undefined', () => {
    // The exact live symptom: `conduit pair; pump time: "undefined"`, because the
    // log site read `data.sMedicalDeviceTime` while the offset came from the
    // conduit pair. The reading now carries the fields it actually used, so a
    // caller cannot print a contradiction.
    const r = pumpClockReading(v13ClockPayload());
    expect(r?.label).toBe('conduit');
    expect(r?.deviceTime).toBeDefined();
    expect(r?.serverTime).toBeDefined();
    expect(String(r?.deviceTime)).not.toBe('undefined');
  });

  it('returns undefined (no offset) when the v13 payload has no clock pair at all', () => {
    // The genuine v13 shape has no device pair; if the conduit pair is also
    // missing there is no offset, and the transform must fall back to the zone.
    expect(
      pumpClockReading(
        v13ClockPayload({
          lastConduitDateTime: undefined,
          lastConduitUpdateServerTime: undefined,
        } as Partial<CareLinkData>),
      ),
    ).toBeUndefined();
  });
});

describe('payloadCensus() reports the time basis', () => {
  it('surfaces clientTimeZoneName and flags a constant offset', () => {
    const c = payloadCensus(v13ClockPayload());
    expect(c.timeBasis?.clientTimeZoneName).toBe('GMT+00:00');
    // A constant offset does NOT follow DST — that is the whole point of the flag.
    expect(c.timeBasis?.fixedOffset).toBe(true);
    expect(c.timeBasis?.hasDeviceClockPair).toBe(false);
  });

  it('does not flag an IANA zone as a fixed offset', () => {
    const c = payloadCensus(v13ClockPayload({ clientTimeZoneName: 'Europe/London' } as never));
    expect(c.timeBasis?.fixedOffset).toBe(false);
    expect(c.timeBasis?.clientTimeZoneName).toBe('Europe/London');
  });

  it('recognises the vendor spelling variants as fixed offsets', () => {
    for (const z of ['GMT+00:00', 'UTC-05:00', 'GMT+0100', '+02:00']) {
      const c = payloadCensus(v13ClockPayload({ clientTimeZoneName: z } as never));
      expect(c.timeBasis?.fixedOffset, z).toBe(true);
    }
  });

  it('reports hasDeviceClockPair true on a legacy payload', () => {
    const c = payloadCensus(
      v13ClockPayload({
        sMedicalDeviceTime: '2026-11-30T21:04:41.000Z',
        currentServerTime: 1_796_072_681_000,
      } as Partial<CareLinkData>),
    );
    expect(c.timeBasis?.hasDeviceClockPair).toBe(true);
  });

  it('is absent when neither a zone nor a device clock arrived', () => {
    const c = payloadCensus({
      sgs: [],
      lastConduitDateTime: undefined,
      lastConduitUpdateServerTime: undefined,
    } as unknown as CareLinkData);
    expect(c.timeBasis).toBeUndefined();
  });

  it('reaches the logged line', () => {
    resetPayloadCensusDedup();
    const lines: string[] = [];
    logPayloadCensus('display/message', v13ClockPayload(), (m) => lines.push(m));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('GMT+00:00');
    expect(lines[0]).toContain('"fixedOffset":true');
  });
});

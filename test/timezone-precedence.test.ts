/**
 * A constant payload offset must not beat a configured IANA zone.
 *
 * MEASURED 2026-11-30. The live v13 `display/message` payload sends
 * `clientTimeZoneName: "GMT+00:00"` — a constant, not a zone. This bridge runs
 * in Europe/London, so that constant is correct in winter and an hour wrong in
 * summer, and it parses WITHOUT error: the failure is silent.
 *
 * Two paths exist, and they behave differently:
 *
 *   WITH the conduit clock pair — `parsePumpTime()` binds the zoneless string
 *   using the HOST zone and subtracts a MEASURED offset. In BST the host is +1
 *   and the measured offset is +1, so they cancel. Verified correct under
 *   TZ=UTC, Europe/London and America/New_York. The zone name never decides.
 *
 *   WITHOUT the pair — `resolveReadingTime()` falls through to the zone, and a
 *   constant there dates a BST reading an hour late. That is the case these
 *   tests pin.
 *
 * RED IF: precedence reverts to "payload constant beats config" (the
 * `assumeTimezoneConfigured` tests go red), or the config starts overriding a
 * payload IANA ZONE (which it must never do — that is real information).
 */
import { describe, expect, it, afterEach } from 'vitest';
import { transform } from '../src/transform/index.js';

const ENV = 'CARELINK_ASSUME_TIMEZONE';

afterEach(() => {
  delete process.env[ENV];
});

/**
 * A v13-shaped payload with NO clock pair, so the zone path decides.
 * Wall-clock strings carry no zone — exactly what the wire sends.
 */
function payload(zone: string | undefined) {
  return {
    bgUnits: 'MGDL',
    medicalDeviceFamily: 'NGP',
    sensorState: 'NO_ERROR_MESSAGE',
    lastSGTrend: 'FLAT',
    ...(zone ? { clientTimeZoneName: zone } : {}),
    // 00:34:43 on 8 July 2026 is BST == 23:34:43Z on 7 July.
    sgs: [{ sg: 120, timestamp: '2026-07-08T00:34:43', version: 1, timeChange: false, kind: 'SG' }],
  } as never;
}

const dates = (p: never) => (transform(p, 24) as never as { entries: { dateString: string }[] }).entries[0].dateString;
const BST_CORRECT = '2026-07-07T23:34:43.000Z';

describe('a constant payload offset vs a configured IANA zone', () => {
  it('uses the configured zone when the payload only names a constant', () => {
    process.env[ENV] = 'Europe/London';
    expect(dates(payload('GMT+00:00'))).toBe(BST_CORRECT);
  });

  it('would be an hour out WITHOUT the configured zone — the bug being fixed', () => {
    // No config: the constant is all there is, and it cannot know about BST.
    // Asserted so the reason for the precedence is recorded, not assumed.
    expect(dates(payload('GMT+00:00'))).toBe('2026-07-08T00:34:43.000Z');
  });

  it('still prefers a payload IANA zone over the configured one', () => {
    // Real information from the payload must win. Only a CONSTANT loses.
    process.env[ENV] = 'America/New_York';
    expect(dates(payload('Europe/London'))).toBe(BST_CORRECT);
  });

  it('falls back to the payload constant when the configured zone is unusable', () => {
    process.env[ENV] = 'Not/AZone';
    // Must not drop the reading; the constant is the best remaining input.
    expect(dates(payload('GMT+00:00'))).toBe('2026-07-08T00:34:43.000Z');
  });

  it('is unaffected in winter, where the constant is right anyway', () => {
    process.env[ENV] = 'Europe/London';
    const winter = {
      bgUnits: 'MGDL',
      medicalDeviceFamily: 'NGP',
      sensorState: 'NO_ERROR_MESSAGE',
      lastSGTrend: 'FLAT',
      clientTimeZoneName: 'GMT+00:00',
      // 00:34:43 on 8 January 2026 is GMT == 00:34:43Z the same day.
      sgs: [{ sg: 120, timestamp: '2026-01-08T00:34:43', version: 1, timeChange: false, kind: 'SG' }],
    } as never;
    expect(dates(winter)).toBe('2026-01-08T00:34:43.000Z');
  });
});

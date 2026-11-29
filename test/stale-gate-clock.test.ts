/**
 * The staleness gate: is this payload's DATA older than the refusal threshold?
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The gate compares `currentServerTime` (the server's real clock) against
 * `lastMedicalDeviceDataUpdateServerTime` (when the conduit last uploaded). It
 * used to prefer `lastConduitUpdateServerTime` instead of `currentServerTime`,
 * and that made the whole check a no-op: on an offline pump those two conduit
 * fields carry the SAME instant, so the difference is ~0 and a payload two hours
 * old passed a 20-minute refusal.
 *
 * That is precisely the failure the watchdog exists to catch — CareLink
 * answering 200 with data that stopped updating — so getting it wrong in the
 * permissive direction means a dead pump looks healthy indefinitely.
 *
 * MEASURED 2026-11-29 (live 780G, three fetches seconds apart):
 *
 *   currentServerTime − request end   −96 ms, −82 ms, −92 ms
 *   (earlier capture)                 −81 ms
 *
 * It sits INSIDE the request window, which a CDN-cached value could not do
 * across consecutive requests. The older measurement that made it untrustworthy
 * (28–205 s of lead) no longer reproduces.
 *
 * No assertion here may depend on `Date.now()`: a test that passes only while
 * the wall clock is near the fixture date is not a test.
 */

import { describe, it, expect } from 'vitest';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';

const NOW = Date.UTC(2026, 10, 29, 20, 0, 0);

function payload(opts: {
  dataAgeMinutes: number;
  /** What the server clock says. `null` means the field is absent. */
  serverNow?: number | null;
}): CareLinkData {
  const dataAt = NOW - opts.dataAgeMinutes * 60_000;
  const iso = new Date(dataAt).toISOString();
  return {
    // Both conduit fields carry the DATA instant — that is what they are, and
    // it is why neither can stand in for "now".
    lastConduitUpdateServerTime: dataAt,
    lastMedicalDeviceDataUpdateServerTime: dataAt,
    ...(opts.serverNow === null ? {} : { currentServerTime: opts.serverNow ?? NOW }),
    sMedicalDeviceTime: iso,
    clientTimeZoneName: 'Europe/London',
    sgs: [{ sg: 120, datetime: iso, kind: 'SG', version: 1, timeChange: false }],
    markers: [],
  } as unknown as CareLinkData;
}

describe('staleness gate', () => {
  it('refuses a payload two hours old, even though the conduit fields agree with each other', () => {
    // The regression. With `lastConduitUpdateServerTime` as "now", this payload
    // measured 0 minutes old and was accepted.
    const r = transform(payload({ dataAgeMinutes: 120 }), 24);
    expect(r.stale).toBe(true);
    expect(r.staleMinutes).toBeCloseTo(120, 0);
    // A refused payload publishes nothing, rather than publishing stale data and
    // calling it a healthy fetch.
    expect(r.entries).toEqual([]);
    expect(r.treatments).toEqual([]);
  });

  it('accepts a payload that is genuinely fresh', () => {
    const r = transform(payload({ dataAgeMinutes: 3 }), 24);
    expect(r.stale).toBeUndefined();
    expect(r.entries).toHaveLength(1);
  });

  it('refuses just past the threshold and accepts just inside it', () => {
    // 20-minute threshold. Asserting the boundary rather than a single point, so
    // a change to the comparison direction cannot pass unnoticed.
    expect(transform(payload({ dataAgeMinutes: 19 }), 24).stale).toBeUndefined();
    expect(transform(payload({ dataAgeMinutes: 21 }), 24).stale).toBe(true);
  });

  it('skips the check when the server clock is absent, rather than guessing "now"', () => {
    // Two wrong answers are available and both are worse than "not measurable":
    // comparing the payload to itself (the original defect, which never fires)
    // and using the local clock (which calls every replayed capture decades
    // stale). The verdict is therefore absent, not false.
    const r = transform(payload({ dataAgeMinutes: 120, serverNow: null }), 24);
    expect(r.stale).toBeUndefined();
    expect(r.entries).toHaveLength(1);
  });

  it('does not use lastConduitUpdateServerTime as the clock', () => {
    // Stated as its own assertion because it is the specific field choice that
    // broke: a payload whose conduit clock is ancient but whose server clock is
    // current and whose data is current must be accepted.
    const fresh = NOW - 60_000;
    const p = payload({ dataAgeMinutes: 1 });
    (p as unknown as Record<string, unknown>)['lastConduitUpdateServerTime'] = NOW - 6 * 3_600_000;
    (p as unknown as Record<string, unknown>)['lastMedicalDeviceDataUpdateServerTime'] = fresh;
    expect(transform(p, 24).stale).toBeUndefined();
  });

  it('parses a timestamp that carries its own offset when no clock pair exists', () => {
    // Regression for a CRASH, not a wrong number.
    //
    // `resolveReadingTime()` appends " UTC" to everything it is given, so
    // `2026-11-29T20:32:01.418-00:00` — the exact form a live 780G sends for
    // `sMedicalDeviceTime` — parsed to NaN once no device offset could be
    // derived. The NaN then reached `timestampAsString()`, which throws by
    // design ("never return 'now' for an unparseable value"), and the whole
    // transform threw.
    //
    // No `currentServerTime`, no `lastMedicalDeviceDataUpdateServerTime`: that
    // is the v13 display/message shape, and it must still produce entries.
    const p = {
      sMedicalDeviceTime: '2026-11-29T20:32:01.418-00:00',
      sgs: [{
        sg: 120,
        datetime: '2026-11-29T20:30:00.000-00:00',
        kind: 'SG', version: 1, timeChange: false,
      }],
      markers: [],
    } as unknown as CareLinkData;

    const r = transform(p, 24);
    expect(r.entries).toHaveLength(1);
    // -00:00 is UTC (RFC 3339), so the instant is exact and no zone is guessed.
    expect(r.entries[0].date).toBe(Date.UTC(2026, 10, 29, 20, 30, 0));
    expect(r.devicestatus[0].created_at).toBe('2026-11-29T20:30:00.000Z');
  });

  it('still interprets a zoneless reading via clientTimeZoneName', () => {
    // The offset-detection above must not swallow the zoneless form, which is
    // the common one and needs the zone to be resolved at all.
    const r = transform(payload({ dataAgeMinutes: 5 }), 24);
    expect(r.entries).toHaveLength(1);
    expect(Number.isFinite(r.entries[0].date)).toBe(true);
  });
});

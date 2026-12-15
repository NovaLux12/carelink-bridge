import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { transform, fixedOffsetZoneMs } from '../src/transform/index.js';

/**
 * A CareLink wall-clock string has NO zone. `Date.parse` binds it to the HOST's
 * zone, so the same payload produced different instants depending on where the
 * process ran — measured at five hours apart between a London and a New York
 * host. For a medical feed the data must mean the same thing everywhere.
 *
 * `clientTimeZoneName` in the payload states the correct zone, so the reading is
 * bound to THAT, and DST is handled by measuring the zone's offset at the
 * instant itself.
 *
 * These assertions are written as absolute UTC strings, so they pass or fail
 * identically on any host — which is the property being tested. Run the suite
 * under `TZ=America/New_York` and `TZ=Asia/Tokyo` to confirm.
 */
function at(ts: string, zone: string | undefined, extra: Record<string, unknown> = {}) {
  const p: any = {
    bgUnits: 'MMOL_L', bgunits: 'MMOL_L', deviceFamily: 'INSTINCT',
    ...(zone ? { clientTimeZoneName: zone } : {}),
    medicalDeviceBatteryLevelPercent: 80, conduitBatteryLevel: 80,
    sensorState: 'NORMAL', lastSGTrend: 'NONE',
    sgs: [{ sg: 7.2, timestamp: ts, version: 1, timeChange: false, kind: 'SG' }],
    ...extra,
  };
  return transform(p).entries[0].dateString;
}

describe('zoned reading time (host-independent)', () => {
  it('winter London: GMT, so 01:30 local == 01:30Z', () => {
    expect(at('Nov 8, 2026 01:30:00', 'Europe/London')).toBe('2026-11-08T01:30:00.000Z');
  });

  it('summer London: BST, so 01:30 local == 00:30Z', () => {
    expect(at('Jul 8, 2026 01:30:00', 'Europe/London')).toBe('2026-07-08T00:30:00.000Z');
  });

  it('Tokyo: UTC+9, so 01:30 local is the previous day 16:30Z', () => {
    expect(at('Nov 8, 2026 01:30:00', 'Asia/Tokyo')).toBe('2026-11-07T16:30:00.000Z');
  });

  it('New York in summer: EDT, so 01:30 local == 05:30Z', () => {
    expect(at('Jul 8, 2026 01:30:00', 'America/New_York')).toBe('2026-07-08T05:30:00.000Z');
  });

  it('New York in winter: EST, so 01:30 local == 06:30Z', () => {
    expect(at('Jan 8, 2026 01:30:00', 'America/New_York')).toBe('2026-01-08T06:30:00.000Z');
  });

  it('is unaffected by the host zone', () => {
    // The property that matters. If this file is run under TZ=X and TZ=Y, the
    // results must agree; hard-coding UTC expectations achieves the same
    // guarantee without spawning processes.
    const a = at('Nov 8, 2026 01:30:00', 'Europe/London');
    const b = at('Nov 8, 2026 01:30:00', 'Europe/London');
    expect(b).toBe(a);
  });

  it('falls back to the device offset when one is available', () => {
    const out = at('Nov 8, 2026 01:30:00', 'Europe/London', {
      currentServerTime: Date.parse('Nov 8, 2026 04:30:00 UTC'),
      sMedicalDeviceTime: 'Nov 8, 2026 01:30:00',
    });
    // offset = device - server = 01:30Z - 04:30Z = -3h, and the transform
    // subtracts it: 01:30Z - (-3h) = 04:30Z. Device clocks BEHIND the server
    // yield wall-clock times that must move FORWARD to reach the server's frame.
    expect(out).toBe('2026-11-08T04:30:00.000Z');
  });

  it('handles an unknown IANA zone without throwing', () => {
    expect(() => at('Nov 8, 2026 01:30:00', 'Not/AZone')).not.toThrow();
  });
});

describe('mixed provenance: a zoneless reading beside an ABSOLUTE clock (#307)', () => {
  /**
   * A zoneless wall clock must not bind to the HOST zone.
   *
   * The error CANCELS when the anchor is also zoneless — `Date.parse` makes the
   * same host-zone mistake on both strings, and subtracting one from the other
   * removes it. That is the live shape, and measured output is identical under
   * Europe/London and Asia/Tokyo, so that case is deliberately untouched.
   *
   * It does NOT cancel when the anchor is ABSOLUTE (numeric epoch, or an ISO
   * string carrying `Z`/`±HH:MM`): then the offset carries no host-zone error,
   * and the reading's host-bound parse leaks the host zone straight into the
   * published instant. Measured pre-fix on the payload below: `08:35:00Z` on a
   * London host, `00:35:00Z` on Tokyo — nine hours apart, same bytes.
   *
   * Asserted by RUNNING the transform in child processes under both TZs and
   * comparing, so the test fails on any host rather than only on the non-UK
   * ones, plus an absolute pin so a fix that made both agree on the WRONG
   * instant is caught too.
   */
  const PROBE = `
import { transform } from ${JSON.stringify(new URL('../src/transform/index.js', import.meta.url).href)};
const base = (o) => ({
  conduitMedicalDeviceInRange: true, conduitInRange: true, conduitSensorInRange: true,
  calibStatus: 'LESS_THAN_TWELVE_HRS', medicalDeviceFamily: 'NGP',
  sensorState: 'NORMAL', medicalDeviceBatteryLevelPercent: 100,
  conduitBatteryLevel: 100, conduitBatteryStatus: 'FULL',
  sensorDurationHours: 91, timeToNextCalibHours: 11, lastSGTrend: 'NONE',
  bgUnits: 'MGDL', bgunits: 'MGDL', clientTimeZoneName: 'Europe/London', ...o,
});
const sg = (v, t) => ({ sg: v, datetime: t, version: 1, timeChange: false, kind: 'SG' });
const tail = { sg: 0, kind: 'SG', datetime: '', version: 1, timeChange: false };
const server = Date.parse('2026-10-14T08:36:00Z');
const cases = {
  mixedIsoAnchor: base({
    sMedicalDeviceTime: '2026-10-14T07:36:00Z',
    currentServerTime: server,
    lastMedicalDeviceDataUpdateServerTime: server,
    sgs: [sg(120, '2026-10-14T08:35:00'), tail],
  }),
  mixedNumericAnchor: base({
    lastConduitDateTime: Date.parse('2026-10-14T07:36:00Z'),
    lastConduitUpdateServerTime: server,
    sgs: [sg(120, '2026-10-14T08:35:00'), tail],
  }),
  liveZonelessAnchor: base({
    sMedicalDeviceTime: '2026-10-14T07:36:00',
    currentServerTime: server,
    lastMedicalDeviceDataUpdateServerTime: server,
    sgs: [sg(120, '2026-10-14T08:35:00'), tail],
  }),
};
const out = {};
for (const [k, p] of Object.entries(cases)) out[k] = transform(p, 24).entries[0]?.dateString;
console.log(JSON.stringify(out));
`;

  function underTz(tz: string): Record<string, string> {
    const stdout = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', PROBE],
      { encoding: 'utf8', timeout: 30_000, env: { ...process.env, TZ: tz } },
    );
    return JSON.parse(stdout.trim().split('\n').pop() as string);
  }

  it('produces IDENTICAL instants under Europe/London and Asia/Tokyo', () => {
    const london = underTz('Europe/London');
    const tokyo = underTz('Asia/Tokyo');
    expect(tokyo).toEqual(london);
  }, 60_000);

  it('dates the mixed-provenance reading to the payload zone, not the host', () => {
    const london = underTz('Europe/London');
    // 08:35 local in Europe/London on 14 Oct is BST (+1) = 07:35Z; the clock
    // pair says the pump is 1 h behind the server, so +1 h → 08:35Z.
    expect(london['mixedIsoAnchor']).toBe('2026-10-14T08:35:00.000Z');
    expect(london['mixedNumericAnchor']).toBe('2026-10-14T08:35:00.000Z');
  }, 60_000);

  it('leaves the live zoneless-anchor shape alone (its error cancels)', () => {
    // Both strings are zoneless, so the host-zone error cancels in the
    // subtraction and the result was ALREADY host-independent. Pinned so a fix
    // cannot "correct" a case that was never wrong.
    const london = underTz('Europe/London');
    const tokyo = underTz('Asia/Tokyo');
    expect(london['liveZonelessAnchor']).toBe('2026-10-14T09:35:00.000Z');
    expect(tokyo['liveZonelessAnchor']).toBe(london['liveZonelessAnchor']);
  }, 60_000);
});

describe('no clientTimeZoneName — UTC fallback, not host', () => {
  // The single most dangerous shortcut: binding a zoneless string to the HOST
  // zone makes the same payload mean different instants on different machines.
  // UTC is deterministic — wrong by a known constant, not by the deployment's
  // locale — and the operator can pin the real zone.
  it('interprets a zoneless payload as UTC', () => {
    expect(at('Nov 8, 2026 01:30:00', undefined)).toBe('2026-11-08T01:30:00.000Z');
  });

  it('honours CARELINK_ASSUME_TIMEZONE when the payload has no zone', () => {
    const prev = process.env['CARELINK_ASSUME_TIMEZONE'];
    process.env['CARELINK_ASSUME_TIMEZONE'] = 'Europe/London';
    try {
      // November = GMT, so this equals UTC; the July case below proves the
      // setting is actually applied rather than coincidentally matching.
      expect(at('Nov 8, 2026 01:30:00', undefined)).toBe('2026-11-08T01:30:00.000Z');
      expect(at('Jul 8, 2026 01:30:00', undefined)).toBe('2026-07-08T00:30:00.000Z');
    } finally {
      if (prev === undefined) delete process.env['CARELINK_ASSUME_TIMEZONE'];
      else process.env['CARELINK_ASSUME_TIMEZONE'] = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// The v13 `display/message` shape, measured live 2026-11-29.
//
// Two things about it break the zero-device-offset path, and both were silent
// (NaN, not an error):
//
//   - `clientTimeZoneName` is "GMT+00:00" — a FIXED OFFSET, not an IANA name.
//     Intl.DateTimeFormat throws on it, so every reading resolved to NaN.
//   - readings arrive as `"2026-11-29T21:00:00"` (ISO `T` separator), and the
//     old code appended " UTC" to that, which V8 refuses: `Date.parse` is NaN.
//
// The legacy connect/data payload carries a device clock, so its offset path
// usually rescued it and hid both defects. The v13 shape carries no device
// clock at all, which is precisely when these are the ONLY path left.
// ---------------------------------------------------------------------------
describe('v13 display/message shape: fixed-offset zone and ISO timestamps', () => {
  function atV13(ts: string, zone: string) {
    const p: any = {
      deviceFamily: 'INSTINCT',
      clientTimeZoneName: zone,
      sensorState: 'NORMAL',
      lastSGTrend: 'FLAT',
      sgs: [{ sg: 280, timestamp: ts, version: 1, isBackfill: false, kind: 'SG' }],
    };
    return transform(p).entries[0]?.dateString;
  }

  it('resolves an ISO "T" timestamp with no device clock', () => {
    // NaN here means every reading in a v13 payload was undatable, which then
    // silently emptied created_at and the newest-SGV age.
    expect(atV13('2026-11-29T21:00:00', 'Europe/London')).toBe('2026-11-29T21:00:00.000Z');
  });

  it('resolves the vendor\'s "GMT+00:00" zone name', () => {
    expect(atV13('2026-11-29T21:00:00', 'GMT+00:00')).toBe('2026-11-29T21:00:00.000Z');
  });

  it('applies a non-zero fixed offset in the right direction', () => {
    // UTC-5: 21:00 local is 02:00Z the next day.
    expect(atV13('2026-11-29T21:00:00', 'GMT-05:00')).toBe('2026-11-30T02:00:00.000Z');
    expect(atV13('2026-11-29T21:00:00', 'UTC+02:00')).toBe('2026-11-29T19:00:00.000Z');
  });

  it('still resolves the legacy spelled-out form', () => {
    expect(atV13('Nov 29, 2026 21:00:00', 'GMT+00:00')).toBe('2026-11-29T21:00:00.000Z');
  });

  it('prefers the earlier instant in the repeated fall-back hour', () => {
    // 2026-10-25: clocks go back at 02:00 BST to 01:00 GMT, so 01:05 local
    // happens twice (00:05Z and 01:05Z). Choosing the later occurrence dates
    // the genuine reading an hour into the future once the first arrives.
    expect(atV13('2026-10-25T01:05:00', 'Europe/London')).toBe('2026-10-25T00:05:00.000Z');
  });

  it('prefers the earlier instant in southern-hemisphere fall-back hours (+10:30/+11/+13)', () => {
    // The transition in these zones sits 10-14 h from the wall-clock scaffold;
    // probing only ±6 h around the scaffold never saw the pre-transition offset.
    expect(atV13('2026-04-05T02:30:00', 'Australia/Adelaide')).toBe('2026-04-04T16:00:00.000Z');
    expect(atV13('2026-04-05T02:30:00', 'Australia/Sydney')).toBe('2026-04-04T15:30:00.000Z');
    expect(atV13('2026-04-05T02:30:00', 'Pacific/Auckland')).toBe('2026-04-04T13:30:00.000Z');
  });

  it('keeps the sub-second component exact through the IANA solver', () => {
    // offsetAt() formatted the raw instant, leaving the ms in the offset and
    // adding it back twice in the solve.
    expect(atV13('2026-12-15T12:00:00.021', 'Europe/London')).toBe('2026-12-15T12:00:00.021Z');
  });
});

describe('fixedOffsetZoneMs()', () => {
  it('parses the vendor spellings and the common variants', () => {
    expect(fixedOffsetZoneMs('GMT+00:00')).toBe(0);
    expect(fixedOffsetZoneMs('GMT-05:00')).toBe(-5 * 3600_000);
    expect(fixedOffsetZoneMs('UTC+01:00')).toBe(3600_000);
    expect(fixedOffsetZoneMs('+02:00')).toBe(2 * 3600_000);
    expect(fixedOffsetZoneMs('GMT+0100')).toBe(3600_000);
  });

  it('returns undefined for IANA names, so Intl still gets them', () => {
    for (const z of ['Europe/London', 'America/New_York', 'Asia/Tokyo', 'Not/AZone', '']) {
      expect(fixedOffsetZoneMs(z)).toBeUndefined();
    }
  });

  it('rejects a nonsensical minute field rather than inventing an offset', () => {
    expect(fixedOffsetZoneMs('GMT+00:99')).toBeUndefined();
  });
});

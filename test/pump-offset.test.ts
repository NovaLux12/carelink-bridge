import { describe, it, expect } from 'vitest';
import {
  guessPumpOffset,
  guessPumpOffsetMilliseconds,
  pumpClockDriftMinutes,
  pumpClockReading,
} from '../src/transform/pump-offset.js';
import type { CareLinkData } from '../src/types/carelink.js';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/**
 * Builds the minimal CareLinkData the offset guesser reads. The pump time
 * string is parsed in the test runner's local timezone, so instead of
 * hardcoding expected epoch values we derive currentServerTime from the
 * parsed pump time — that makes the expected offset independent of the
 * machine/CI timezone.
 */
function dataWithOffset(offsetMs: number, driftMs = 0): CareLinkData {
  const pumpTimeString = 'Oct 19, 2015 08:20:00';
  return {
    sMedicalDeviceTime: pumpTimeString,
    currentServerTime: Date.parse(pumpTimeString) - offsetMs - driftMs,
  } as CareLinkData;
}

/** Conduit-pair payload: exact numeric delta, no host-zone parsing anywhere. */
function conduitData(deltaMs: number): CareLinkData {
  const server = 1_760_000_000_000;
  return {
    lastConduitUpdateServerTime: server,
    lastConduitDateTime: server + deltaMs,
  } as CareLinkData;
}

describe('guessPumpOffsetMilliseconds()', () => {
  it('should handle whole-hour offsets', () => {
    expect(guessPumpOffsetMilliseconds(dataWithOffset(2 * HOUR))).toBe(2 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(-7 * HOUR))).toBe(-7 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(0))).toBe(0);
  });

  // Regression tests for #15: whole-hour rounding skewed these by 30/15 min.
  it('should handle half-hour offsets (India +05:30, Newfoundland -03:30)', () => {
    expect(guessPumpOffsetMilliseconds(dataWithOffset(5.5 * HOUR))).toBe(5.5 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(9.5 * HOUR))).toBe(9.5 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(-3.5 * HOUR))).toBe(-3.5 * HOUR);
  });

  it('should handle quarter-hour offsets (Nepal +05:45)', () => {
    expect(guessPumpOffsetMilliseconds(dataWithOffset(5.75 * HOUR))).toBe(5.75 * HOUR);
  });

  it('should absorb pump clock drift of under 7.5 minutes', () => {
    expect(guessPumpOffsetMilliseconds(dataWithOffset(5.5 * HOUR, 4 * MINUTE))).toBe(5.5 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(5.5 * HOUR, -4 * MINUTE))).toBe(5.5 * HOUR);
    expect(guessPumpOffsetMilliseconds(dataWithOffset(-7 * HOUR, 7 * MINUTE))).toBe(-7 * HOUR);
  });
});

describe('guessPumpOffset()', () => {
  it('should format whole-hour offsets as before', () => {
    expect(guessPumpOffset(dataWithOffset(2 * HOUR))).toBe('+0200');
    expect(guessPumpOffset(dataWithOffset(-7 * HOUR))).toBe('-0700');
    expect(guessPumpOffset(dataWithOffset(0))).toBe('+0000');
    expect(guessPumpOffset(dataWithOffset(11 * HOUR))).toBe('+1100');
  });

  it('should format sub-hour offsets with minutes', () => {
    expect(guessPumpOffset(dataWithOffset(5.5 * HOUR))).toBe('+0530');
    expect(guessPumpOffset(dataWithOffset(5.75 * HOUR))).toBe('+0545');
    expect(guessPumpOffset(dataWithOffset(9.5 * HOUR))).toBe('+0930');
    expect(guessPumpOffset(dataWithOffset(-3.5 * HOUR))).toBe('-0330');
  });

  it('returns "" — not "+0000" — when there is no device clock at all', () => {
    // A v13 display/message payload. "" tells the caller to fall back to
    // clientTimeZoneName; "+0000" would be a fabricated claim of UTC.
    expect(guessPumpOffset({} as CareLinkData)).toBe('');
  });
});

describe('pumpClockReading(): the single source of offset + drift', () => {
  it('reports the raw delta, the rounded offset and the residual as drift', () => {
    const r = pumpClockReading(conduitData(5.5 * HOUR + 4 * MINUTE));
    expect(r).toBeDefined();
    expect(r!.rawMs).toBe(5.5 * HOUR + 4 * MINUTE);
    expect(r!.offsetMs).toBe(5.5 * HOUR);
    // drift = raw − rounded offset, so a device clock AHEAD of the grid is
    // positive. Here the pump's clock runs 4 min ahead of +05:30.
    expect(r!.driftMinutes).toBe(4);
    expect(r!.label).toBe('conduit');
  });

  it('rounds drift to one decimal so sub-minute noise does not look alarming', () => {
    const r = pumpClockReading(conduitData(3 * HOUR + 6.4 * MINUTE));
    expect(r!.driftMinutes).toBe(6.4);
  });

  it('drift is signed: a fast pump is positive, a slow pump negative', () => {
    // device clock AHEAD of the server by 5 min beyond a whole hour.
    expect(pumpClockDriftMinutes(conduitData(HOUR + 5 * MINUTE))).toBe(5);
    expect(pumpClockDriftMinutes(conduitData(HOUR - 5 * MINUTE))).toBe(-5);
    expect(pumpClockDriftMinutes(conduitData(HOUR))).toBe(0);
  });

  it('is undefined — never 0 — when there is no device clock', () => {
    expect(pumpClockReading({} as CareLinkData)).toBeUndefined();
    expect(pumpClockDriftMinutes({} as CareLinkData)).toBeUndefined();
  });

  it('is undefined when the delta is beyond the clock-fault ceiling', () => {
    // 30 h: a fault, not a zone. Drift must not be reported for it either —
    // measuring the residual of a garbage delta would be a meaningless number
    // presented as an operator signal.
    expect(pumpClockReading(conduitData(-30 * HOUR))).toBeUndefined();
    expect(pumpClockDriftMinutes(conduitData(-30 * HOUR))).toBeUndefined();
  });

  it('reports a non-zero offset with zero drift for every real quarter-hour zone', () => {
    for (const hours of [0, 1, 5.5, 5.75, 9.5, -3.5, 12, -14]) {
      const r = pumpClockReading(conduitData(hours * HOUR));
      expect(r!.offsetMs).toBe(hours * HOUR);
      expect(r!.driftMinutes).toBe(0);
    }
  });
});

/**
 * `lastGuess` — the module-level mutable that used to sit at the top of
 * pump-offset.ts — is GONE, and these tests are what stops it coming back.
 *
 * The hazard it carried, stated precisely because the bug was never visible as
 * a wrong offset:
 *
 *   - `lastGuess` only gated a LOG LINE. The returned offset was always
 *     computed fresh, so no reading was ever misdated by it directly. That is
 *     why it survived review.
 *   - It was shared across every account, pump and test in the process
 *     (ES module singleton). A second account whose offset matched the first's
 *     produced NO log line at all — so the operator's only record that the
 *     bridge had switched accounts was silence. Same for a pump swap between
 *     two devices in the same zone.
 *   - It made log output a function of call order, so a test asserting "this
 *     payload logs a guess" passed or failed depending on what ran first in the
 *     file. Order-dependent assertions are worse than no assertions.
 *   - `dataWithOffset(2*HOUR)` then `dataWithOffset(-7*HOUR)` then back again
 *     would log twice, but two DIFFERENT accounts both at +0200 would log once.
 *     The dedupe key was the offset, which is not account identity.
 *
 * The tests below assert observable behaviour, not the absence of a variable:
 * the same payload must produce the same log decision on the first and the
 * second call, and two distinct payloads at the SAME offset must both log.
 */
describe('no cross-call state: logging is a pure function of the payload', () => {
  function capture(fn: () => void): string[] {
    const lines: string[] = [];
    const orig = console.log;
    (console as unknown as { log: (...a: unknown[]) => void }).log =
      (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      fn();
    } finally {
      (console as unknown as { log: typeof console.log }).log = orig;
    }
    return lines.filter((l) => l.includes('Guessed pump timezone'));
  }

  it('logs the same guess twice for the same payload (no dedupe state)', async () => {
    const logger = await import('../src/logger.js');
    logger.setVerbose(true);
    try {
      const p = dataWithOffset(2 * HOUR);
      const lines = capture(() => { guessPumpOffset(p); guessPumpOffset(p); });
      // Two calls, two lines. With the old `lastGuess` this was one.
      expect(lines).toHaveLength(2);
    } finally {
      logger.setVerbose(false);
    }
  });

  it('logs both accounts when two DIFFERENT payloads share an offset', async () => {
    const logger = await import('../src/logger.js');
    logger.setVerbose(true);
    try {
      // The bug: identical offsets, so the second account's guess was swallowed
      // and the operator saw no evidence the bridge had switched accounts.
      const accountA = conduitData(2 * HOUR);
      const accountB = conduitData(2 * HOUR);
      const lines = capture(() => { guessPumpOffset(accountA); guessPumpOffset(accountB); });
      expect(lines).toHaveLength(2);
    } finally {
      logger.setVerbose(false);
    }
  });

  it('interleaved offsets never suppress a later log (no order dependence)', async () => {
    const logger = await import('../src/logger.js');
    logger.setVerbose(true);
    try {
      const a = conduitData(2 * HOUR);
      const b = conduitData(-7 * HOUR);
      const lines = capture(() => {
        guessPumpOffset(a); guessPumpOffset(b); guessPumpOffset(a); guessPumpOffset(b);
      });
      expect(lines).toHaveLength(4);
    } finally {
      logger.setVerbose(false);
    }
  });

  it('never logs for a payload with no device clock', async () => {
    const logger = await import('../src/logger.js');
    logger.setVerbose(true);
    try {
      const lines = capture(() => { guessPumpOffset({} as CareLinkData); });
      expect(lines).toHaveLength(0);
    } finally {
      logger.setVerbose(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #147: `relativeOffset` must not become an offset input without
// evidence. The field is a MARKER field in the only source that describes it,
// it occurs nowhere in the vendor's patient bundles, and the offset is applied
// once per payload from the clock pair — not per reading.
//
// These tests pin that boundary. If someone later wires a per-reading
// `relativeOffset` into the offset path, the first test fails and they have to
// justify it against a real captured payload, which is what #147 asks for.
// ---------------------------------------------------------------------------
describe('relativeOffset is not an offset input (issue #147)', () => {
  it('ignores a relativeOffset planted on each reading', () => {
    const server = 1_760_000_000_000;
    const base = {
      lastConduitUpdateServerTime: server,
      lastConduitDateTime: server + 2 * HOUR,
    };

    const withoutReadings = guessPumpOffsetMilliseconds(base as CareLinkData);
    const withReadings = guessPumpOffsetMilliseconds({
      ...base,
      // A value that would produce a wildly different offset if consumed.
      sgs: [
        { sg: 120, version: 1, timeChange: false, kind: 'SG', relativeOffset: 7 * HOUR },
        { sg: 118, version: 1, timeChange: false, kind: 'SG', relativeOffset: -3 * HOUR },
      ],
    } as unknown as CareLinkData);

    expect(withReadings).toBe(withoutReadings);
    expect(withReadings).toBe(2 * HOUR);
  });

  it('still derives the offset from the clock pair when readings are present', () => {
    const server = 1_760_000_000_000;
    const reading = pumpClockReading({
      lastConduitUpdateServerTime: server,
      lastConduitDateTime: server + 90 * MINUTE,
      sgs: [{ sg: 120, version: 1, timeChange: false, kind: 'SG', relativeOffset: 0 }],
    } as unknown as CareLinkData);
    expect(reading?.offsetMs).toBe(90 * MINUTE);
    expect(reading?.label).toBe('conduit');
  });
});

/**
 * Regression for the clock-drift defect found on a live 780G, 2026-11-28.
 *
 * TWO faults compounded, and neither was visible as an error:
 *
 * 1. `lastConduitUpdateServerDateTime` — the field the preferred conduit pair
 *    reads — is a name from xDrip's Java model and is NOT SENT by this pump
 *    (absent from 8 of 8 live payloads). The pair therefore always fell through.
 *
 * 2. The fallback pair's server half, `currentServerTime`, is CDN-CACHED. It led
 *    the request instant by 28–205 s across five captures, while device→server
 *    transit is 1.3–1.6 s. So the "drift" reaching Nightscout was mostly upload
 *    latency wearing a clock-error label — measured 0.1–4.7 min on 226 of 227
 *    live devicestatus rows, on a pump whose clock was clean.
 *
 * The values below are the real per-capture deltas, not invented ones.
 */
describe('clock drift: the conduit pair must be used, and it must be the real field', () => {
  const QH = 15 * 60 * 1000;

  /** A payload shaped like the live one: conduit server field ABSENT, epoch-ms sibling present. */
  function liveShaped(opts: {
    conduitDeltaMs: number;
    cacheAgeMs: number;
    dropAlias?: boolean;
  }): any {
    const deviceNow = 1_795_880_000_000;
    const p: any = {
      bgUnits: 'MGDL', deviceFamily: 'BLE_X',
      medicalDeviceBatteryLevelPercent: 100, conduitBatteryLevel: 64,
      sensorState: 'NO_ERROR_MESSAGE', lastSGTrend: 'FLAT',
      conduitInRange: true, conduitMedicalDeviceInRange: true, conduitSensorInRange: true,
      sgs: [{ sg: 108, datetime: '2026-11-28T15:32:01.000Z', version: 1,
              timeChange: false, kind: 'SG', sensorState: 'NO_ERROR_MESSAGE' }],
      // The device pair. `currentServerTime` is stale by cacheAgeMs.
      sMedicalDeviceTime: new Date(deviceNow).toISOString(),
      currentServerTime: deviceNow - opts.cacheAgeMs,
      // The conduit pair, as the wire actually delivers it.
      lastConduitDateTime: new Date(deviceNow + opts.conduitDeltaMs).toISOString(),
      lastConduitUpdateServerTime: deviceNow,
    };
    if (!opts.dropAlias) p.lastMedicalDeviceDataUpdateServerTime = deviceNow;
    return p;
  }

  it('reads the field the pump actually sends, not the one xDrip names', () => {
    const reading = pumpClockReading(liveShaped({ conduitDeltaMs: -502, cacheAgeMs: 141_992 }));
    expect(reading).toBeDefined();
    // 'conduit', not 'device' — the device pair must not be the one measured.
    expect(reading!.label).toBe('conduit');
  });

  it('reports the conduit residual (~1.2 s), not the CDN cache age (~142 s)', () => {
    const reading = pumpClockReading(liveShaped({ conduitDeltaMs: -1_220, cacheAgeMs: 141_992 }));
    // Real observation: conduit residual -1220 ms on the 15:32 capture.
    expect(reading!.rawMs).toBe(-1_220);
    // Sub-second-scale residual rounds to zero drift. Before the fix this same
    // payload produced -2.4 min, which is the cache age divided down.
    expect(reading!.driftMinutes).toBe(0);
  });

  it('would have published the cache age if it had used the device pair', () => {
    // Guards the fix itself: assert the OLD behaviour was wrong on this payload,
    // so the test fails if anyone reverts to preferring the device pair.
    //
    // Note the sign. The live captures measured drift NEGATIVE (-3.4, -2.4, ...)
    // because there `currentServerTime` was AHEAD — a cached response served
    // late carries an older server stamp than the device clock implies... the
    // observable is simply that the two disagree by the cache age, and which
    // side it lands on depends on which stale value the CDN returned. Both signs
    // occur; what must not occur is the magnitude.
    const p = liveShaped({ conduitDeltaMs: -1_220, cacheAgeMs: 141_992 });
    const deviceDelta = Date.parse(p.sMedicalDeviceTime) - p.currentServerTime;
    expect(deviceDelta).toBe(141_992);
    const deviceDrift = Math.round(((deviceDelta - Math.round(deviceDelta / QH) * QH) / 60_000) * 10) / 10;
    // 2.4 min of pure cache artefact on a clock that is clean to 1.2 s.
    expect(Math.abs(deviceDrift)).toBe(2.4);
    // The published value, now that the conduit pair is used: zero.
    expect(pumpClockReading(p)!.driftMinutes).toBe(0);
  });

  it('accepts lastMedicalDeviceDataUpdateServerTime as an alias', () => {
    // Identical to lastConduitUpdateServerTime on every live capture, so a
    // payload carrying only this name must still resolve the conduit pair.
    const p = liveShaped({ conduitDeltaMs: -1_100, cacheAgeMs: 90_000 });
    delete p.lastConduitUpdateServerTime;
    expect(p.lastMedicalDeviceDataUpdateServerTime).toBeTypeOf('number'); // alias present
    const reading = pumpClockReading(p);
    expect(reading).toBeDefined();
    expect(reading!.label).toBe('conduit');
  });

  it('falls through to the device pair only when the conduit pair is unusable', () => {
    const p = liveShaped({ conduitDeltaMs: -1_100, cacheAgeMs: 60_000 });
    delete p.lastConduitUpdateServerTime;
    delete p.lastMedicalDeviceDataUpdateServerTime;
    const reading = pumpClockReading(p);
    // Nothing else can serve it, so the stale pair is better than no reading —
    // but it must be labelled so an operator can see what was measured.
    expect(reading).toBeDefined();
    expect(reading!.label).toBe('device');
  });
});

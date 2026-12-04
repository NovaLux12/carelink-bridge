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

import { describe, it, expect, vi, afterEach } from 'vitest';
import { transform } from '../src/transform/index.js';
import { advanceDataAge, futureSkewMs } from '../src/data-age.js';
import { decideStale } from '../src/stale-watchdog.js';
import {
  setNewestReading,
  setReadingFutureSkewUntil,
  renderPrometheus,
  reset as resetMetrics,
} from '../src/metrics.js';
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

/**
 * #308, end to end: transform → advanceDataAge → decideStale.
 *
 * The unit tests pin the clamp inside `advanceDataAge()`. What the issue
 * describes is the WIRING: the data-age clock is advanced with whatever the
 * transform produced, and both the gauge and the watchdog clamp the age at 0.
 * So the assertion here is on the whole chain, with a payload whose newest
 * reading is 2 h in the future beside a real reading 30 min old.
 *
 * Pre-fix: `newestAcceptedReadingMs` = T+2h, `decideStale` → `{stale:false,
 * readingAgeMs:0}`. Post-fix: the clock is clamped to the observation instant,
 * the age is honest (30 min at T0, 50 min twenty minutes later) and the skew is
 * carried separately, so "fresh" is never reported without the fault beside it.
 */
describe('a future-dated reading cannot pin the clock (#308)', () => {
  function payloadWithFutureReading(): CareLinkData {
    return {
      lastConduitUpdateServerTime: NOW - 60_000,
      lastMedicalDeviceDataUpdateServerTime: NOW - 60_000,
      currentServerTime: NOW,
      sMedicalTime: new Date(NOW - 60_000).toISOString(),
      sMedicalDeviceTime: new Date(NOW - 60_000).toISOString(),
      clientTimeZoneName: 'Europe/London',
      sgs: [
        {
          sg: 120,
          datetime: new Date(NOW - 30 * 60_000).toISOString(),
          kind: 'SG',
          version: 1,
          timeChange: false,
        },
        {
          sg: 140,
          datetime: new Date(NOW + 2 * 3_600_000).toISOString(),
          kind: 'SG',
          version: 1,
          timeChange: false,
        },
      ],
      markers: [],
    } as unknown as CareLinkData;
  }

  it('the clock, the gauge and the watchdog all report an honest age', () => {
    const THRESH = 15 * 60_000;
    const r = transform(payloadWithFutureReading(), 288);
    expect(r.stale).toBeUndefined();
    // The transform passes the future reading through by design — a pump clock
    // hours fast is real data, and dropping it would lose readings.
    expect(r.entries).toHaveLength(2);
    expect(r.entries[1]!.date).toBe(NOW + 2 * 3_600_000);

    const clock = advanceDataAge({ newestAcceptedReadingMs: null }, r.entries, true, NOW);
    // Clamped to the instant the bridge saw it, NOT the future timestamp.
    expect(clock.newestAcceptedReadingMs).toBe(NOW);
    expect(futureSkewMs(clock, NOW)).toBe(2 * 3_600_000);

    // Right now: age 0 (truthful — it was just accepted) but flagged future.
    const atT0 = decideStale(NOW, NOW, THRESH, clock.newestAcceptedReadingMs, futureSkewMs(clock, NOW));
    expect(atT0.readingAgeMs).toBe(0);
    expect(atT0.futureDated).toBe(true);

    // The gauge must agree with the decision, and must NOT read as a perfect
    // feed just because the age clamps at 0.
    // The gauge renders against the real clock; pin it to the test's NOW.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    setNewestReading(clock.newestAcceptedReadingMs!);
    setReadingFutureSkewUntil(clock.futureSkewUntilMs ?? null);
    const exposition = renderPrometheus();
    const line = (p: string) => exposition.split('\n').find((l) => l.startsWith(p));
    expect(Number(line('carelink_data_age_seconds ')!.split(' ')[1])).toBe(0);
    expect(Number(line('carelink_reading_future_skew_seconds ')!.split(' ')[1])).toBe(7200);
    vi.useRealTimers();
    resetMetrics();

    // Twenty minutes later with nothing accepted (Nightscout rejecting every
    // write): pre-fix the clock was still at T+2h and this read 0 / not stale.
    const later = NOW + 20 * 60_000;
    const clockLater = advanceDataAge(clock, [], true, later);
    const d = decideStale(later, later, THRESH, clockLater.newestAcceptedReadingMs, futureSkewMs(clockLater, later));
    expect(d.readingAgeMs).toBe(20 * 60_000);
    expect(d.stale).toBe(true);
  });
});

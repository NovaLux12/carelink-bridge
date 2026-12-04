import { describe, it, expect } from 'vitest';
import { advanceDataAge, futureSkewMs } from '../src/data-age.js';

/**
 * `carelink_data_age_seconds` used to be advanced straight after `transform()`,
 * ~23 lines before the uploads. That made "this process has a recent reading"
 * stand in for "Nightscout has a recent reading" (#244).
 *
 * The consequence, measured on the shape it matters for: a Nightscout rejecting
 * every write for an hour left the gauge near zero, `carelink_stale` 0 and
 * `/healthz` reporting `ok` — while the graph was flat. The gauge existed to
 * catch exactly that and reported health instead.
 */
const T = (iso: string): number => Date.parse(iso);

describe('the data-age clock advances only on accepted uploads (#244)', () => {
  it('does not advance when the transport rejected the batch', () => {
    const before = { newestAcceptedReadingMs: T('2026-12-02T10:00:00Z') };
    const after = advanceDataAge(
      before,
      [{ date: T('2026-12-02T11:55:00Z') }],
      false,
    );
    // A rejected batch must leave the clock alone, so the age keeps climbing
    // and the watchdog reports a stale feed — which is what a flat graph IS.
    expect(after.newestAcceptedReadingMs).toBe(before.newestAcceptedReadingMs);
  });

  it('advances when the transport accepted the batch', () => {
    const before = { newestAcceptedReadingMs: T('2026-12-02T10:00:00Z') };
    const after = advanceDataAge(
      before,
      [{ date: T('2026-12-02T11:50:00Z') }, { date: T('2026-12-02T11:55:00Z') }],
      true,
    );
    expect(after.newestAcceptedReadingMs).toBe(T('2026-12-02T11:55:00Z'));
  });

  it('seeds the clock on the first accepted batch', () => {
    const after = advanceDataAge(
      { newestAcceptedReadingMs: null },
      [{ date: T('2026-12-02T11:55:00Z') }],
      true,
    );
    expect(after.newestAcceptedReadingMs).toBe(T('2026-12-02T11:55:00Z'));
  });

  it('never moves the clock backwards from an out-of-order batch', () => {
    // Understating the age would hide a stall, so the maximum wins over the
    // position in the array.
    const before = { newestAcceptedReadingMs: T('2026-12-02T11:55:00Z') };
    const after = advanceDataAge(
      before,
      [{ date: T('2026-12-02T11:55:00Z') }, { date: T('2026-12-02T11:00:00Z') }],
      true,
    );
    expect(after.newestAcceptedReadingMs).toBe(T('2026-12-02T11:55:00Z'));
  });

  it('ignores non-finite dates rather than poisoning the clock with NaN', () => {
    const before = { newestAcceptedReadingMs: T('2026-12-02T11:55:00Z') };
    const after = advanceDataAge(before, [{ date: NaN }], true);
    expect(after.newestAcceptedReadingMs).toBe(T('2026-12-02T11:55:00Z'));
  });
});

/**
 * #308: a future-dated accepted reading pinned the clock at age 0 for up to
 * 26 h.
 *
 * Pre-fix, `advanceDataAge` took an uncapped `max` over the readings' own
 * timestamps, and both `decideStale()` and the gauge clamp the age with
 * `Math.max(0, …)`. One reading 2 h ahead therefore reported
 * `carelink_data_age_seconds 0`, `carelink_stale 0` and no webhook for as long
 * as `forwardedFuture` suppressed its re-send — on a feed that had actually
 * stopped.
 *
 * THE CONTRACT CHOICE. Two candidates:
 *
 *   (a) clamp the accepted instant to `min(date, now)` — age 0 at acceptance,
 *       growing afterwards, plus a separate `futureSkewMs` signal;
 *   (b) report the raw future age so it exceeds the threshold and fires STALE.
 *
 * (b) fires STALE on every live feed behind a pump clock that is hours fast,
 * which is the false-positive class the filter's 26 h bound exists to avoid.
 * (a) is the honest one: the only instant the bridge can prove the reading
 * exists is when it SAW it. So (a), and the skew is surfaced rather than
 * discarded — the gauge and the watchdog decision both carry it.
 */
describe('the clock never advances past now (#308)', () => {
  const NOW = T('2026-12-04T12:00:00Z');
  const HOUR = 3_600_000;

  it('stores the observation instant, not the future timestamp', () => {
    const after = advanceDataAge(
      { newestAcceptedReadingMs: null },
      [{ date: NOW - 30 * 60_000 }, { date: NOW + 2 * HOUR }],
      true,
      NOW,
    );
    expect(after.newestAcceptedReadingMs).toBe(NOW);
    // ...and the skew is reported rather than hidden.
    expect(futureSkewMs(after, NOW)).toBe(2 * HOUR);
  });

  it('a future-dated reading alone does not reset a clock that is already older', () => {
    // The pin: the clock was at T-1h and the batch's only new reading is T+2h.
    const before = { newestAcceptedReadingMs: NOW - HOUR };
    const after = advanceDataAge(before, [{ date: NOW + 2 * HOUR }], true, NOW);
    expect(after.newestAcceptedReadingMs).toBe(NOW);
    expect(futureSkewMs(after, NOW)).toBe(2 * HOUR);
  });

  it('the age grows on the next poll instead of being re-pinned', () => {
    // The measured defect: the same reading is suppressed by `forwardedFuture`
    // on later polls, so nothing re-advances the clock — which pre-fix meant it
    // stayed at the future instant and reported 0 age for 26 h.
    const clock = advanceDataAge({ newestAcceptedReadingMs: null }, [{ date: NOW + 2 * HOUR }], true, NOW);
    // Twenty minutes later, no accepted readings at all (Nightscout rejecting
    // every write): the age must be 20 minutes, not 0.
    const later = advanceDataAge(clock, [], true, NOW + 20 * 60_000);
    expect(later.newestAcceptedReadingMs).toBe(NOW);
  });

  it('a past-dated batch is unaffected and reports no skew', () => {
    const after = advanceDataAge(
      { newestAcceptedReadingMs: null },
      [{ date: NOW - 5 * 60_000 }],
      true,
      NOW,
    );
    expect(after.newestAcceptedReadingMs).toBe(NOW - 5 * 60_000);
    expect(futureSkewMs(after, NOW)).toBe(0);
  });

  it('does not lower a future skew already on the clock just because a past batch arrives', () => {
    // The skew is a property of the SOURCE, not of this poll: a poll that
    // happens to carry only past readings must not hide a pump clock that is
    // still fast, or the gauge would flicker between fault and healthy.
    const skewed = advanceDataAge({ newestAcceptedReadingMs: null }, [{ date: NOW + 2 * HOUR }], true, NOW);
    const next = advanceDataAge(skewed, [{ date: NOW + 5 * 60_000 }], true, NOW + 10 * 60_000);
    expect(futureSkewMs(next, NOW + 10 * 60_000)).toBe(2 * HOUR - 10 * 60_000);
  });

  it('the skew EXPIRES once wall time passes the future timestamp', () => {
    // A duration computed at acceptance would report a clock fault for ever;
    // storing the instant makes the gauge decay on its own.
    const clock = advanceDataAge({ newestAcceptedReadingMs: null }, [{ date: NOW + 2 * HOUR }], true, NOW);
    expect(futureSkewMs(clock, NOW + 2 * HOUR)).toBe(0);
    expect(futureSkewMs(clock, NOW + 3 * HOUR)).toBe(0);
  });
});

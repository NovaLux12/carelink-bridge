import { describe, it, expect } from 'vitest';
import { advanceDataAge } from '../src/data-age.js';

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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  makeRecencyFilter,
  MAX_FUTURE_SKEW_MS,
  DEFAULT_STALL_RESET_MS,
  DEFAULT_FORWARD_WINDOW_MS,
  BACKFILL_WINDOW_MS,
} from '../src/filter.js';
import * as logger from '../src/logger.js';

const H = 3_600_000;
const MIN = 60_000;

/**
 * Select AND commit — what a successful upload does.
 *
 * Before issue #212 the filter committed inside the selection call, so every
 * test below simply called it twice. That implicit contract is gone: a batch is
 * recorded only once the transport accepts it, which is what stops a failed
 * POST losing the batch permanently. These tests are about dedup, not about the
 * commit point, so they commit immediately and keep asserting the same thing.
 */
function send<T>(
  f: { (items: T[]): T[]; commit(delivered: T[]): void },
  items: T[],
): T[] {
  const out = f(items);
  f.commit(out);
  return out;
}

interface FakeEntry {
  type: string;
  someDateKey: number;
}

function sgv(date: number): FakeEntry {
  return { type: 'sgv', someDateKey: date };
}

/** Capture console.log lines so the warning contract can be asserted. */
function capture(fn: () => void): string[] {
  const captured: string[] = [];
  const orig = console.log;
  (console as unknown as { log: (...a: unknown[]) => void }).log = (...a: unknown[]) => {
    captured.push(a.map((x) => String(x)).join(' '));
  };
  try {
    fn();
  } finally {
    (console as unknown as { log: typeof console.log }).log = orig;
  }
  return captured;
}

beforeEach(() => {
  logger.setLogFormat('json');
  logger.setVerbose(false); // warns must be visible WITHOUT verbose
});
afterEach(() => {
  logger.setLogFormat('pretty');
});

describe('makeRecencyFilter() — duplicate suppression (the original contract)', () => {
  it('should return a stateful filter which discards items older than the most recent one seen', () => {
    // Timestamps are real time in the past so the plausibility bound is not the
    // thing doing the work here. They must also sit inside the forward window:
    // an item older than that is treated as debris, not as a late arrival.
    const base = Date.now() - 2 * H;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey);

    expect(send(filter, [2, 3, 4].map(n => sgv(base + n)))).toHaveLength(3);

    expect(send(filter, [2, 3, 4].map(n => sgv(base + n)))).toHaveLength(0);

    const filtered = send(filter, [2, 3, 4, 8, 6, 7, 5].map(n => sgv(base + n)));
    expect(filtered).toHaveLength(4);
    const dates = filtered.map((f) => f.someDateKey - base);
    for (const val of [5, 6, 7, 8]) {
      expect(dates).toContain(val);
    }
  });

  it('suppresses an exact duplicate still present on the next poll', () => {
    const base = Date.now() - 2 * H;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey);

    expect(send(filter, [sgv(base), sgv(base + 300_000)])).toHaveLength(2);
    expect(send(filter, [sgv(base), sgv(base + 300_000)])).toHaveLength(0);
    expect(send(filter, [sgv(base), sgv(base + 300_000), sgv(base + 600_000)])).toHaveLength(1);
  });
});

describe('makeRecencyFilter() — a late arrival is recovered, not discarded', () => {
  // The regression this file exists for, reproduced from a live 780G.
  //
  // CareLink returns a fixed 288-slot (~24 h) ring buffer and fills empty slots
  // RETROSPECTIVELY — measured 2026-11-28: a slot absent from the 10:25 poll was
  // present at 10:36. The filter used to forward only `t > mark`, so a reading
  // published behind a newer one could never be sent: 8 of 235 readings in 24 h
  // never reached Nightscout, two of them below the low target.
  it('forwards a reading the source publishes after a newer one has already gone', () => {
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t0 = now - 30 * MIN;

    // Two consecutive polls, 5 min apart, one reading each.
    expect(send(filter, [sgv(t0)])).toHaveLength(1);
    now += 5 * MIN;
    expect(send(filter, [sgv(t0 + 5 * MIN)])).toHaveLength(1);

    // 02:20-shaped: t0+5min was sent, then CareLink backfills a slot BETWEEN
    // the two — the exact case the old high-water mark swallowed.
    now += 5 * MIN;
    const late = send(filter, [sgv(t0 + 2 * MIN)]);
    expect(late).toHaveLength(1);
    expect(late[0].someDateKey).toBe(t0 + 2 * MIN);

    // ...and it is not sent again on the following poll.
    now += 5 * MIN;
    expect(send(filter, [sgv(t0 + 2 * MIN)])).toHaveLength(0);
  });

  it('recovers a late arrival even after several newer readings have gone', () => {
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t0 = now - 2 * H;

    // Ten polls forward, so the late reading is far behind the frontier.
    for (let i = 0; i < 10; i++) {
      now += 5 * MIN;
      expect(send(filter, [sgv(t0 + i * 5 * MIN)])).toHaveLength(1);
    }

    now += 5 * MIN;
    expect(send(filter, [sgv(t0 + 3 * MIN)])).toHaveLength(1);
  });

  it('does not re-post a whole window when nothing new arrived', () => {
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const base = now - H;
    const window = [0, 1, 2, 3, 4, 5].map(i => sgv(base + i * 5 * MIN));

    expect(send(filter, window)).toHaveLength(6);
    // The same window again — every item is already-forwarded, so nothing goes,
    // even though every item is comfortably inside the forward window.
    expect(send(filter, window)).toHaveLength(0);
    expect(send(filter, [...window, sgv(base + 6 * 5 * MIN)])).toHaveLength(1);
  });

  it('treats a timestamp older than the window as debris, not as a late arrival', () => {
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      forwardWindowMs: 6 * H,
    });

    expect(send(filter, [sgv(now - 7 * H)])).toHaveLength(0);
    // Just inside the bound still passes.
    expect(send(filter, [sgv(now - 5 * H)])).toHaveLength(1);
  });

  it('evicts and re-forwards consistently — eviction never re-posts the window', () => {
    // The two halves of the window bound must agree. If eviction were tighter
    // than the forwardable test, the first poll after eviction would re-post a
    // window, on every poll, for ever.
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      forwardWindowMs: 1 * H,
    });
    const t = now - 50 * MIN;

    expect(send(filter, [sgv(t)])).toHaveLength(1);
    // Age it past the window on both sides, then bring the timestamp back into
    // range by doing nothing but letting the clock advance past it.
    now += 90 * MIN;
    expect(send(filter, [sgv(t)])).toHaveLength(0); // outside the window: debris
    expect(send(filter, [sgv(t + 90 * MIN)])).toHaveLength(1);
  });
});

describe('makeRecencyFilter() — future-dated reading must not poison the horizon', () => {
  it('does not drop every subsequent genuine reading after one future-dated item', () => {
    const base = Date.now() - 2 * H;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey);

    expect(send(filter, [sgv(base + 1000), sgv(base + 2000)])).toHaveLength(2);

    // The poison: one reading a year in the future. Inside no plausible bound.
    const poison = Date.now() + 365 * 24 * H;
    expect(send(filter, [sgv(poison)])).toHaveLength(0);

    // The old filter emitted this AND set the mark beyond now, so everything
    // below returned []. That is the regression under test.
    expect(send(filter, [sgv(base + 3000), sgv(base + 4000)])).toHaveLength(2);
    expect(send(filter, [sgv(base + 3000), sgv(base + 4000)])).toHaveLength(0);
    expect(send(filter, [sgv(base + 5000)])).toHaveLength(1);
  });

  it('logs the rejection with the value and the bound — never silent', () => {
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { label: 'sgv' });
    const poison = Date.now() + 365 * 24 * H;

    const lines = capture(() => {
      expect(send(filter, [sgv(poison)])).toHaveLength(0);
    });

    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]);
    expect(rec.level).toBe('warn');
    expect(rec.msg).toMatch(/future bound/);
    expect(rec.label).toBe('sgv');
    expect(rec.discarded).toBe(1);
    expect(rec.boundHours).toBe(26);
    expect(new Date(rec.newestDiscarded).getTime()).toBe(poison);
  });

  it('accepts a reading skewed forward by a mis-set pump clock, but caps the mark at now', () => {
    // A pump set 3 h fast is a real scenario, not a theoretical one: pump
    // clocks do not auto-DST-adjust. Inside 26 h, so it is data, not a fault.
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
    });

    const skewed = now + 3 * H;
    expect(send(filter, [sgv(skewed)])).toHaveLength(1);
    // ...but only once — the mark is capped at now, so the set is what stops it
    // being re-posted on every following poll.
    expect(send(filter, [sgv(skewed)])).toHaveLength(0);

    // A genuine, past-dated reading still flows. Under the OLD behaviour this
    // returned [] because lastTime was now + 3 h.
    expect(send(filter, [sgv(now - MIN)])).toHaveLength(1);
  });

  it('accepts exactly the 26 h bound and rejects one millisecond beyond it', () => {
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });

    expect(send(filter, [sgv(now + MAX_FUTURE_SKEW_MS)])).toHaveLength(1);

    const beyond = now + MAX_FUTURE_SKEW_MS + 1;
    const lines = capture(() => {
      expect(send(filter, [sgv(beyond)])).toHaveLength(0);
    });
    expect(lines).toHaveLength(1);
  });

  it('bounds the mark so a poisoned filter cannot outlive the skew', () => {
    // Two future items inside the bound, one beyond it, then real data.
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });

    expect(send(filter, [sgv(now + 20 * H), sgv(now + 40 * H)])).toHaveLength(1);
    expect(send(filter, [sgv(now - 5 * MIN)])).toHaveLength(1);
  });
});

describe('makeRecencyFilter() — backwards clock jump', () => {
  it('recovers when the pump clock is corrected backwards past the window', () => {
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      stallResetMs: 30 * MIN,
    });
    const base = now - 2 * H;

    expect(send(filter, [sgv(base + 10 * MIN)])).toHaveLength(1);

    // A pump clock corrected backwards by EIGHT hours — not DST, which the
    // interval forward window now absorbs on its own (see the test below), but
    // the operator-corrected-a-mis-set-clock case the reset still exists for.
    // Everything the source now publishes is behind the window.
    const rewound = now - 9 * H;
    for (let i = 0; i < 3; i++) {
      now += 5 * MIN;
      expect(send(filter, [sgv(rewound), sgv(rewound + 5 * MIN)])).toHaveLength(0);
    }

    // Past the stall window the filter resynchronises and data flows again.
    now += 30 * MIN;
    const lines = capture(() => {
      expect(send(filter, [sgv(rewound + 10 * MIN)])).toHaveLength(1);
    });
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]);
    expect(rec.level).toBe('warn');
    expect(rec.msg).toMatch(/resynchronising/);
    expect(rec.stalledForSeconds).toBeGreaterThanOrEqual(1800);

    // ...and suppression resumes against the re-anchored floor, rather than
    // re-posting the same reading every poll.
    expect(send(filter, [sgv(rewound + 10 * MIN)])).toHaveLength(0);
    expect(send(filter, [sgv(rewound + 15 * MIN)])).toHaveLength(1);
  });

  it('does not record a resumed batch until the caller commits it (#257)', () => {
    // The recovery path used to add the resumed timestamps to `forwarded` while
    // SELECTING them, which is the exact defect #212 removed from the normal
    // path. The failure mode is worse here: `resyncedFloor` has just been moved
    // up to the source's newest timestamp, so a failed POST leaves those
    // readings both suppressed AND behind `< floor` — dropped as tooOld until
    // the floor decays, up to a full forward window. Permanent loss on the path
    // that only exists to stop losing data.
    //
    // This test therefore must NOT use send(): it commits immediately, which is
    // precisely what hides the difference. The caller here models a FAILED
    // upload — select, never commit — and the batch must come back.
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      stallResetMs: 30 * MIN,
    });
    const base = now - 2 * H;

    expect(send(filter, [sgv(base + 10 * MIN)])).toHaveLength(1);

    // Operator corrects a pump clock backwards by eight hours: every timestamp
    // the source now publishes is behind the window.
    const rewound = now - 9 * H;
    for (let i = 0; i < 3; i++) {
      now += 5 * MIN;
      expect(send(filter, [sgv(rewound), sgv(rewound + 5 * MIN)])).toHaveLength(0);
    }

    // Past the stall window the filter resynchronises and resumes the window.
    now += 30 * MIN;
    const resumed = filter([sgv(rewound + 10 * MIN)]);
    expect(resumed).toHaveLength(1);

    // The POST failed, so commit() is never called. The next poll must offer
    // the same reading again — under the old behaviour it returned [] and the
    // reading was never uploadable again.
    now += 5 * MIN;
    const retried = filter([sgv(rewound + 10 * MIN)]);
    expect(retried).toHaveLength(1);
    expect(retried[0].someDateKey).toBe(rewound + 10 * MIN);

    // Once the transport accepts it, commit() suppresses it as usual — the
    // record has to live somewhere, and the caller is the only party that knows
    // the upload worked.
    filter.commit(retried);
    now += 5 * MIN;
    expect(filter([sgv(rewound + 10 * MIN)])).toHaveLength(0);
  });

  it('absorbs a one-hour DST fall-back without needing the reset at all', () => {
    // A consequence worth pinning: the forward window removes the DST case from
    // protection 3's job. Readings an hour behind are inside the window, so they
    // are forwarded as ordinary late arrivals and no resync is required.
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      stallResetMs: 30 * MIN,
    });

    expect(send(filter, [sgv(now - 10 * MIN)])).toHaveLength(1);

    now += 5 * MIN;
    const earlier = now - H - 10 * MIN; // one hour, plus the 5 min just elapsed
    const lines = capture(() => {
      expect(send(filter, [sgv(earlier)])).toHaveLength(1);
    });
    expect(lines).toHaveLength(0); // no warning: this is not a stall
  });

  it('does not resynchronise on duplicate-only or empty polls', () => {
    let now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, {
      now: () => now,
      stallResetMs: 30 * MIN,
    });
    const base = now - 2 * H;

    expect(send(filter, [sgv(base)])).toHaveLength(1);

    // Four polls over four hours: repeats, then an empty one, then a repeat.
    // None of them is evidence that the window is wrong, so none may warn.
    const lines = capture(() => {
      now += 60 * MIN;
      expect(send(filter, [sgv(base)])).toHaveLength(0);
      now += 60 * MIN;
      expect(send(filter, [sgv(base)])).toHaveLength(0);
      now += 60 * MIN;
      expect(send(filter, [])).toHaveLength(0);
      now += 60 * MIN;
      expect(send(filter, [sgv(base)])).toHaveLength(0);
    });
    expect(lines).toHaveLength(0);
  });

  it('does not forward from the window a rejected future item would have set', () => {
    const now = Date.now();
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const base = now - 2 * H;

    expect(send(filter, [sgv(base)])).toHaveLength(1);
    expect(send(filter, [sgv(now + 100 * H)])).toHaveLength(0);
    // The genuine next reading still flows.
    expect(send(filter, [sgv(base + 5 * MIN)])).toHaveLength(1);
  });
});

describe('makeRecencyFilter() — unusable timestamps are reported, not swallowed', () => {
  it('warns and drops items whose time is NaN (e.g. an unparseable created_at)', () => {
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey);
    const lines = capture(() => {
      expect(send(filter, [{ type: 'sgv', someDateKey: Number.NaN }])).toHaveLength(0);
    });
    expect(lines).toHaveLength(1);
    const rec = JSON.parse(lines[0]);
    expect(rec.msg).toMatch(/unusable timestamp/);
    expect(rec.discarded).toBe(1);
  });
});

describe('makeRecencyFilter() — constants', () => {
  it('uses xDrip’s 26 h ceiling, not an invented number', () => {
    expect(MAX_FUTURE_SKEW_MS).toBe(26 * H);
  });

  it('uses a stall window that is several missed readings, not one poll', () => {
    expect(DEFAULT_STALL_RESET_MS).toBe(30 * MIN);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it('uses a forward window that covers the observed lateness with headroom', () => {
    // 6 h = 72 consecutive 5-minute slots. The observed lateness that motivated
    // this was ~11 min; the window is not a tuning knob for that, it is the
    // boundary between "late arrival" and "debris". Anything wider than the
    // payload's own extent (SGV_LIMIT after the filter) buys nothing.
    expect(DEFAULT_FORWARD_WINDOW_MS).toBe(6 * H);
    expect(BACKFILL_WINDOW_MS).toBe(DEFAULT_FORWARD_WINDOW_MS);
  });
});

/**
 * #328: the future set is pruned into the ordinary set, not merely deleted.
 *
 * The pruning loop deleted an entry from `forwardedFuture` once wall time
 * passed it, and its comment claimed "the ordinary set covers them from here
 * on". It did not — `forwarded.add(t)` happens only in `commit()`, so an item
 * committed while still in the future was recorded ONLY in `forwardedFuture`.
 * The moment the clock crossed its timestamp, the sole record of it vanished
 * and the already-uploaded reading was offered — and uploaded — a second time.
 *
 * The reproducer from the issue, on the real filter with an injected clock:
 *
 *   poll1  now=T0          offered=1   (first offer)
 *   poll1b now=T0          offered=0   (forwardedFuture suppresses)
 *   poll2  now=T0+3h==T    offered=0   (pre-fix: 1 — the defect)
 *   poll3  now=T0+3h       offered=0
 *
 * The contract that must NOT be broken: an item is recorded only after the
 * transport accepts it (#212/#257), and a future-dated item is not suppressed
 * before its first successful upload.
 */
describe('makeRecencyFilter() — a future item that stops being future (#328)', () => {
  const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  const THREE_H = 3 * H;

  it('offers a future-dated reading exactly once across the moment its time arrives', () => {
    let now = T0;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t = T0 + THREE_H;

    expect(send(filter, [sgv(t)])).toHaveLength(1);

    // Same poll clock, second poll: `forwardedFuture` suppresses it.
    expect(send(filter, [sgv(t)])).toHaveLength(0);

    // Wall time reaches the timestamp: pre-fix the prune deleted the only
    // record and this re-offered the reading.
    now = t;
    expect(send(filter, [sgv(t)])).toHaveLength(0);

    now = t + 5 * MIN;
    expect(send(filter, [sgv(t)])).toHaveLength(0);
  });

  it('does not suppress a future-dated item before its first successful upload', () => {
    // The #212/#257 contract, on this path: select twice without committing
    // (a failed POST) and the item must come back both times.
    let now = T0;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t = T0 + THREE_H;

    expect(filter([sgv(t)])).toHaveLength(1);
    expect(filter([sgv(t)])).toHaveLength(1);
    // ...and after a successful commit it is suppressed.
    filter.commit([sgv(t)]);
    expect(filter([sgv(t)])).toHaveLength(0);
  });

  it('still offers a genuinely new reading once the migrated item is in the ordinary set', () => {
    // The migration must not make the filter blind to progress.
    let now = T0;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t = T0 + THREE_H;
    expect(send(filter, [sgv(t)])).toHaveLength(1);

    now = t;
    expect(send(filter, [sgv(t)])).toHaveLength(0);
    now = t + 5 * MIN;
    expect(send(filter, [sgv(t + 5 * MIN)])).toHaveLength(1);
  });

  it('the migrated entry ages out on the ordinary window, so the set stays bounded', () => {
    // Migrating rather than deleting must not extend an item's suppression past
    // `now + forwardWindow`. Once it is older than the window it is debris and
    // is not offered again — the ordinary pruning owns it from then on.
    let now = T0;
    const filter = makeRecencyFilter<FakeEntry>(item => item.someDateKey, { now: () => now });
    const t = T0 + THREE_H;
    expect(send(filter, [sgv(t)])).toHaveLength(1);

    now = t;
    expect(send(filter, [sgv(t)])).toHaveLength(0);

    now = t + DEFAULT_FORWARD_WINDOW_MS + MIN;
    expect(send(filter, [sgv(t)])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// #320 — a content component in the identity
// ---------------------------------------------------------------------------
describe('contentKey: identity can include content, not only the instant', () => {
  const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
  interface Row {
    at: number;
    alarm?: number;
  }
  const row = (at: number, alarm?: number): Row => ({ at, alarm });
  const send = (f: ReturnType<typeof makeRecencyFilter<Row>>, items: Row[]) => {
    const out = f(items);
    f.commit(out);
    return out;
  };

  it('without a contentKey, a changed row at a frozen clock is SUPPRESSED (the old behaviour)', () => {
    // The defect: created_at derives only from the device clock, so a new alarm
    // at an unchanged clock produced an identical key and the row was dropped.
    const filter = makeRecencyFilter<Row>(r => r.at, { now: () => T0 });
    expect(send(filter, [row(T0, 1)])).toHaveLength(1);
    expect(send(filter, [row(T0, 24)])).toHaveLength(0);
  });

  it('with a contentKey, the same instant with different content is offered', () => {
    const filter = makeRecencyFilter<Row>(r => r.at, {
      now: () => T0,
      contentKey: r => String(r.alarm ?? 'none'),
    });
    expect(send(filter, [row(T0, 1)])).toHaveLength(1);
    // The alarm changed at a clock that did not move — this must reach Nightscout.
    expect(send(filter, [row(T0, 24)])).toHaveLength(1);
  });

  it('with a contentKey, an UNCHANGED row at the same instant is still suppressed', () => {
    // The other half: a content key must not turn the filter into a pass-through,
    // or every poll re-posts the row for ever.
    const filter = makeRecencyFilter<Row>(r => r.at, {
      now: () => T0,
      contentKey: r => String(r.alarm ?? 'none'),
    });
    expect(send(filter, [row(T0, 24)])).toHaveLength(1);
    expect(send(filter, [row(T0, 24)])).toHaveLength(0);
    expect(send(filter, [row(T0, 24)])).toHaveLength(0);
  });

  it('a contentKey does not resurrect a row outside the window', () => {
    const filter = makeRecencyFilter<Row>(r => r.at, {
      now: () => T0,
      contentKey: r => String(r.alarm ?? 'none'),
    });
    const old = T0 - DEFAULT_FORWARD_WINDOW_MS - 10 * MIN;
    expect(send(filter, [row(old, 1)])).toHaveLength(0);
    // Different content, but the same stale instant: still too old.
    expect(send(filter, [row(old, 24)])).toHaveLength(0);
  });
});

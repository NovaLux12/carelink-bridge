/**
 * The poll-cycle runtime cluster: #310, #313, #316, #320, #321.
 *
 * Everything asserted here is a defect that lived in `src/main.ts`, which starts
 * the poll loop on import and therefore cannot be imported by a test. The
 * decisions moved to `src/poll-cycle.ts`; the wiring that calls them stayed
 * behind and is covered by source assertions where it cannot be reached any
 * other way.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { transform } from '../src/transform/index.js';
import { data as fixture } from './fixtures.js';
import type { CareLinkData, CareLinkSG } from '../src/types/carelink.js';
import type { NightscoutDeviceStatus } from '../src/types/nightscout.js';
import {
  alarmOnRefusedPayload,
  alarmSignature,
  alarmOnlyDeviceStatus,
  makeRefusedAlarmPublisher,
  suspendLevelAfterDelivery,
  selectAccepted,
  sgvSignature,
  deviceStatusSignature,
  deviceStatusContentSignature,
  includeOnContentChange,
  isSentinelSg,
  newestSlotIsEmpty,
  stripTrendOnEmptyNewestSlot,
} from '../src/poll-cycle.js';
import { makeRecencyFilter } from '../src/filter.js';
import { mapMarkers } from '../src/transform/treatments.js';

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

function sg(sgValue: unknown, datetime: string): CareLinkSG {
  return { sg: sgValue as number, datetime, kind: 'SG', version: 1, timeChange: false };
}

/** A fresh-clock payload with the given readings. */
function payload(sgs: CareLinkSG[], overrides: Partial<CareLinkData> = {}): CareLinkData {
  return fixture({
    sgs,
    lastSG: sgs[sgs.length - 1],
    lastSGTrend: 'UP_DOUBLE',
    currentServerTime: NOW,
    lastMedicalDeviceDataUpdateServerTime: NOW - 60_000,
    ...overrides,
  });
}

/* ══════════════════════════════  #321  ══════════════════════════════════ */

describe('#321: a critical alarm is logged and annotated even when the payload is refused as stale', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // ⚠ The logger does NOT use console.warn. `logger.warn()` routes through
    // `emitPretty()`, which calls `console.log` (src/logger.ts:218) so journald
    // keeps one uniform line shape. Spying only on console.warn therefore
    // captured nothing and the assertions read `false` regardless of behaviour —
    // a test that could not fail for the reason it claimed. Both channels are
    // captured here so the assertion is about what was LOGGED, not which stream
    // the logger happens to use today.
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });

  /** Every line the logger emitted, whichever stream it used. */
  const loggedLines = () =>
    [...warnSpy.mock.calls, ...logSpy.mock.calls].map((c: unknown[]) => String(c[c.length - 1]));

  /** 30-minute-old device clock, alarm cleared 10 s ago — the measured repro. */
  function staleAlarmPayload(): CareLinkData {
    return payload([sg(121, '2026-12-04T09:00:00.000Z'), sg(120, '2026-12-04T09:05:00.000Z')], {
      lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000,
      lastAlarm: {
        type: 'ALARM',
        version: 1,
        flash: false,
        datetime: new Date(NOW - 10_000).toISOString(),
        kind: 'Alarm',
        code: 24,
      },
    });
  }

  it('BEFORE: transform() refuses the payload and emits no [LastAlarm] line', () => {
    // This is the defect, pinned so the fix cannot quietly regress into it.
    const out = transform(staleAlarmPayload(), undefined);
    expect(out.stale).toBe(true);
    expect(out.entries).toHaveLength(0);
    // The generic stale warning appears — the pump-specific one does not. Both
    // halves matter: "total silence" would be the wrong description.
    const lines = loggedLines();
    expect(lines.some((l: string) => /Stale CareLink data/.test(l))).toBe(true);
    expect(lines.some((l: string) => /\[LastAlarm\]/.test(l))).toBe(false);
  });

  it('AFTER: the alarm is evaluated independently of the stale verdict', () => {
    const evaluation = alarmOnRefusedPayload(staleAlarmPayload());
    expect(evaluation).not.toBeNull();
    expect(evaluation!.severity).toBe('stop_using_pump');
  });

  it('AFTER: the [LastAlarm] STOP USING PUMP line is emitted, and the payload is STILL stale', async () => {
    const input = staleAlarmPayload();
    // The verdict is still computed and still refuses the readings.
    const out = transform(input, undefined);
    expect(out.stale).toBe(true);

    // ...and the SAME payload now also goes through the alarm path.
    const publish = makeRefusedAlarmPublisher({ upload: async () => true });
    const result = await publish(input);

    const lines = loggedLines();
    expect(lines.some((l: string) => /\[LastAlarm\] STOP USING PUMP/.test(l))).toBe(true);
    // Not silenced: the stale verdict still reported.
    expect(lines.some((l: string) => /Stale CareLink data/.test(l))).toBe(true);
    expect(result.severity).toBe('stop_using_pump');
    expect(out.stale).toBe(true);
  });

  it('AFTER: the annotation is POSTed, and only ONCE per alarm occurrence', async () => {
    const upload = vi.fn(async () => true);
    const publish = makeRefusedAlarmPublisher({ upload });

    // Poll 1 and poll 2 carry the SAME alarm on the same frozen clock.
    const first = await publish(staleAlarmPayload());
    const second = await publish(staleAlarmPayload());
    expect(first.published).toBe(true);
    expect(second.published).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    // One journal line, not one a minute.
    expect(loggedLines().filter((l: string) => /\[LastAlarm\]/.test(l))).toHaveLength(1);
  });

  it('AFTER: a FAILED annotation POST is retried on the next poll', async () => {
    const upload = vi
      .fn<(row: unknown) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const publish = makeRefusedAlarmPublisher({ upload });

    expect((await publish(staleAlarmPayload())).published).toBe(false);
    expect((await publish(staleAlarmPayload())).published).toBe(true);
    expect(upload).toHaveBeenCalledTimes(2);
    // Same deterministic _id, so the second attempt UPDATES rather than appends.
    const [a, b] = upload.mock.calls.map((c) => c[0] as { _id: string });
    expect(a._id).toBe(b._id);
  });

  it('AFTER: a benign code is logged but not annotated', async () => {
    const upload = vi.fn(async () => true);
    const publish = makeRefusedAlarmPublisher({ upload });
    const benign = payload([sg(120, '2026-12-04T09:05:00.000Z')], {
      lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000,
      lastAlarm: {
        type: 'ALARM',
        version: 1,
        flash: false,
        datetime: new Date(NOW - 10_000).toISOString(),
        kind: 'Alarm',
        code: 62, // "New notification received from CareLink"
      },
    });
    const result = await publish(benign);
    expect(result.logged).toBe(true);
    expect(result.published).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  });

  it('AFTER: the alarm is annotated on a devicestatus row that dates from the ALARM', () => {
    const input = staleAlarmPayload();
    const row = alarmOnlyDeviceStatus(input)!;
    expect(row).not.toBeNull();
    expect(row.last_alarm.code).toBe(24);
    expect(row.last_alarm.severity).toBe('stop_using_pump');
    // Dated from the alarm, not the frozen device clock: the row is about when
    // the pump stopped.
    expect(row.created_at).toBe(new Date(NOW - 10_000).toISOString());
    // Deterministic 24-hex id so the same alarm UPDATES rather than appending.
    expect(row._id).toMatch(/^[0-9a-f]{24}$/);
    // No fabricated device snapshot — a made-up battery would fire upbat.
    expect(row).not.toHaveProperty('uploader');
    expect(row).not.toHaveProperty('pump');
  });

  it('AFTER: the same alarm re-served on the next poll has the same signature', () => {
    // main.ts logs once per occurrence, not once per poll.
    const a = alarmSignature(alarmOnRefusedPayload(staleAlarmPayload())!);
    const b = alarmSignature(alarmOnRefusedPayload(staleAlarmPayload())!);
    expect(a).toBe(b);
  });

  it('a NEW alarm at the same frozen clock is a new signature', () => {
    const first = alarmSignature(alarmOnRefusedPayload(staleAlarmPayload())!);
    const second = alarmSignature(
      alarmOnRefusedPayload(
        payload([sg(120, '2026-12-04T09:05:00.000Z')], {
          lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000,
          lastAlarm: {
            type: 'ALARM',
            version: 1,
            flash: false,
            datetime: new Date(NOW - 5_000).toISOString(),
            kind: 'Alarm',
            code: 24,
          },
        }),
      )!,
    );
    expect(second).not.toBe(first);
  });

  it('a stale payload with NO alarm publishes nothing extra', () => {
    const plain = payload([sg(120, '2026-12-04T09:05:00.000Z')], {
      lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000,
    });
    expect(alarmOnRefusedPayload(plain)).toBeNull();
    expect(alarmOnlyDeviceStatus(plain)).toBeNull();
  });

  it('normalises last_alarm.sg on BOTH the fresh and refused paths for a mmol payload', () => {
    const mmolSgs = [sg(6.5, '2026-12-04T09:00:00.000Z'), sg(7.2, '2026-12-04T09:05:00.000Z')];
    const alarm = {
      type: 'ALARM', version: 1, flash: false,
      datetime: new Date(NOW - 10_000).toISOString(),
      kind: 'Alarm', code: 4, sg: 3.4,
    } as never;
    const base = {
      bgunits: 'MMOL_L', bgUnits: 'MMOL_L', sgBelowLimit: 3.8, aboveHyperLimit: 10,
      sgs: mmolSgs, lastAlarm: alarm,
    };
    const fresh = transform(payload(mmolSgs, base));
    expect(fresh.devicestatus[0].last_alarm!.sg).toBe(61);
    const refused = payload(mmolSgs, { ...base, lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000 });
    expect(transform(refused).stale).toBe(true);
    expect(alarmOnRefusedPayload(refused)!.annotation.sg).toBe(61);
    expect(alarmOnlyDeviceStatus(refused)!.last_alarm.sg).toBe(61);
  });

  it('a stale payload with no alarm still has no annotation', () => {
    const plain = payload([sg(120, '2026-12-04T09:05:00.000Z')], {
      lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 60_000,
    });
    expect(alarmOnRefusedPayload(plain)).toBeNull();
  });

  it('main.ts calls the alarm path inside the stale branch, before checkStale', () => {
    // Wiring: the helper existing is not the fix — the loop must call it while
    // it still refuses the payload.
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const staleAt = main.indexOf('if (transformed.stale) {');
    const alarmAt = main.indexOf('await publishRefusedAlarm(data)');
    const checkAt = main.indexOf('checkStale();', staleAt);
    expect(staleAt).toBeGreaterThan(-1);
    expect(alarmAt).toBeGreaterThan(staleAt);
    expect(checkAt).toBeGreaterThan(alarmAt);
  });
});

/* ══════════════════════════════  #313  ══════════════════════════════════ */

describe('#313: the trend arrow never attaches to a reading that is not the newest slot', () => {
  const SENTINELS: [string, unknown][] = [
    ['0', 0],
    ["'0'", '0'],
    ['null', null],
    ['undefined', undefined],
  ];

  it('BEFORE: the raw `sg === 0` gate only caught the integer spelling', () => {
    // The exact predicate the transform gate used. It is the reason a string or
    // null sentinel took the arrow.
    const oldGate = (v: unknown): boolean => v === 0;
    expect(oldGate(0)).toBe(true);
    for (const [label, value] of SENTINELS.slice(1)) {
      expect(oldGate(value), `${label} produced an arrow under the old gate`).toBe(false);
    }
  });

  it('AFTER: every sentinel spelling is recognised', () => {
    for (const [label, value] of SENTINELS) {
      expect(isSentinelSg(value), label).toBe(true);
    }
    // ...and a real reading is not, including the stringified form #213 accepts.
    expect(isSentinelSg(120)).toBe(false);
    expect(isSentinelSg('120')).toBe(false);
  });

  it('AFTER: a real newest reading still takes the arrow', () => {
    // The guard must not remove a genuine arrow.
    const dated = payload([
      sg(121, '2026-12-04T08:55:00.000Z'),
      sg(120, '2026-12-04T09:00:00.000Z'),
      sg(119, '2026-12-04T09:05:00.000Z'),
    ]);
    expect(newestSlotIsEmpty(dated)).toBe(false);

    const out = transform(dated, undefined);
    const guarded = stripTrendOnEmptyNewestSlot(out.entries, dated);
    expect(guarded[guarded.length - 1].trend).toBe(1);
    expect(guarded[guarded.length - 1].direction).toBe('DoubleUp');
  });

  it('AFTER: an EMPTY newest slot in every spelling publishes no arrow', () => {
    for (const [label, value] of SENTINELS) {
      // Dated sentinel at the newest slot, older real readings present.
      const dated = payload([
        sg(121, '2026-12-04T08:55:00.000Z'),
        sg(120, '2026-12-04T09:00:00.000Z'),
        sg(value, '2026-12-04T09:05:00.000Z'),
      ]);
      expect(newestSlotIsEmpty(dated), label).toBe(true);

      const out = transform(dated, undefined);
      const guarded = stripTrendOnEmptyNewestSlot(out.entries, dated);
      const last = guarded[guarded.length - 1];
      expect(last.sgv, label).toBe(120);
      expect(last.trend, `${label} left an arrow on the last good reading`).toBeUndefined();
      expect(last.direction).toBeUndefined();
    }
  });

  it('AFTER: an UNDATED sentinel at the array tail is recognised positionally', () => {
    for (const [label, value] of SENTINELS) {
      const undated = payload([sg(121, '2026-12-04T08:55:00.000Z'), sg(value, '')]);
      expect(newestSlotIsEmpty(undated), label).toBe(true);
      const out = transform(undated, undefined);
      const guarded = stripTrendOnEmptyNewestSlot(out.entries, undated);
      expect(guarded[guarded.length - 1].trend, label).toBeUndefined();
    }
  });

  it('AFTER: a mid-array undated sentinel does not strip a genuine arrow', () => {
    // The undated form is positional only at the TAIL. A middle sentinel says
    // nothing about the newest slot, and stripping there would remove an arrow
    // that belongs to a real reading — a false negative in the other direction.
    const mixed = payload([
      sg(121, '2026-12-04T08:50:00.000Z'),
      sg(undefined, ''),
      sg(120, '2026-12-04T08:55:00.000Z'),
      sg(119, '2026-12-04T09:05:00.000Z'),
    ]);
    expect(newestSlotIsEmpty(mixed)).toBe(false);
    const out = transform(mixed, undefined);
    expect(stripTrendOnEmptyNewestSlot(out.entries, mixed)).toEqual(out.entries);
  });

  it('AFTER: the guard removes an arrow from the exact SHAPE the pre-fix gate produced', () => {
    // Built by hand, not from `transform()`, so this pins the guard itself: the
    // pre-fix transform returned the last good reading with the arrow merged in
    // (`{sgv:120, trend:1, direction:'DoubleUp'}`) for '0'/null/undefined.
    const preFixShaped = [
      { type: 'sgv' as const, sgv: 121, date: Date.parse('2026-12-04T08:55:00.000Z'), dateString: '', device: 'x' },
      {
        type: 'sgv' as const,
        sgv: 120,
        date: Date.parse('2026-12-04T09:00:00.000Z'),
        dateString: '',
        device: 'x',
        trend: 1,
        direction: 'DoubleUp',
      },
    ];
    for (const [label, value] of SENTINELS) {
      const input = payload([
        sg(121, '2026-12-04T08:55:00.000Z'),
        sg(120, '2026-12-04T09:00:00.000Z'),
        sg(value, '2026-12-04T09:05:00.000Z'),
      ]);
      const guarded = stripTrendOnEmptyNewestSlot(preFixShaped, input);
      expect(guarded[guarded.length - 1].trend, label).toBeUndefined();
      expect(guarded[guarded.length - 1].direction, label).toBeUndefined();
      // The reading itself and its arrow-bearing sibling survive untouched.
      expect(guarded[guarded.length - 1].sgv).toBe(120);
      expect(guarded).toHaveLength(2);
    }
  });

  it('AFTER: the guard is idempotent and does not mutate its input', () => {
    const dated = payload([
      sg(121, '2026-12-04T08:55:00.000Z'),
      sg('0', '2026-12-04T09:05:00.000Z'),
    ]);
    const out = transform(dated, undefined);
    const frozen = JSON.parse(JSON.stringify(out.entries));
    const once = stripTrendOnEmptyNewestSlot(out.entries, dated);
    const twice = stripTrendOnEmptyNewestSlot(once, dated);
    expect(twice).toEqual(once);
    expect(out.entries).toEqual(frozen);
  });

  it('main.ts applies the guard to the transform output before the recency filter', () => {
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const stripAt = main.indexOf('stripTrendOnEmptyNewestSlot(transformed.entries, data)');
    const filterAt = main.indexOf('const newSgvs = filterSgvs(');
    expect(stripAt).toBeGreaterThan(-1);
    expect(filterAt).toBeGreaterThan(-1);
    expect(stripAt).toBeGreaterThan(filterAt);
  });

  it('the transform gate itself now uses ONE sentinel predicate for both branches', () => {
    // THE ROOT FIX lives in src/transform/index.ts, which is out of this task's
    // writing scope — but it is already applied on this tree. Assert it so a
    // future edit cannot reintroduce the raw `=== 0` comparison the issue
    // measured, and so this guard can be deleted once the transform owns it.
    const source = readFileSync(path.resolve(__dirname, '..', 'src', 'transform', 'index.ts'), 'utf8');
    expect(source).toMatch(/slotHoldsNoReading/);
    expect(source).not.toMatch(/rawTail\.sg === 0/);
    expect(source).not.toMatch(/if \(s\.sg !== 0\) return false/);
  });
});

/* ══════════════════════════════  #310  ══════════════════════════════════ */

describe('#310: the LGS onset note survives a failed treatment POST', () => {
  it('BEFORE: persisting the level on a failed POST loses the onset', () => {
    // The old rule: `suspended = transformed.suspendLevel` regardless of
    // delivery. Emulate the next poll with `suspendedPreviously: true` and show
    // that the mapper emits nothing.
    const LGS = [{ index: 280, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: true }];
    const res = mapMarkers(LGS as never, NOW, undefined, { suspendedPreviously: true });
    expect(res.treatments).toHaveLength(0);
  });

  it('AFTER: a failed treatment POST keeps the level so the onset re-emits', () => {
    const level = suspendLevelAfterDelivery(null, true, false);
    // Held back, so the next poll still sees "not announced".
    expect(level).not.toBe(true);

    const LGS = [{ index: 280, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: true }];
    const res = mapMarkers(LGS as never, NOW, undefined, { suspendedPreviously: level });
    expect(res.treatments).toHaveLength(1);
    expect(String(res.treatments[0]['notes'])).toContain('low glucose suspend');
    // The same deterministic _id, so Nightscout upserts rather than duplicating.
    const again = mapMarkers(LGS as never, NOW, undefined, { suspendedPreviously: level });
    expect(again.treatments[0]['_id']).toBe(res.treatments[0]['_id']);
  });

  it('AFTER: a SUCCESSFUL treatment POST advances the level (no duplicate next poll)', () => {
    expect(suspendLevelAfterDelivery(null, true, true)).toBe(true);
    const res = mapMarkers(
      [{ index: 280, type: 'LOW_GLUCOSE_SUSPENDED', deliverySuspended: true }] as never,
      NOW,
      undefined,
      { suspendedPreviously: true },
    );
    expect(res.treatments).toHaveLength(0);
  });

  it('AFTER: a resume is still taken even when the POST failed', () => {
    // Holding a `false` back would lose the resume itself — the opposite error.
    expect(suspendLevelAfterDelivery(true, false, false)).toBe(false);
  });

  it('AFTER: a payload with no LGS marker leaves the level untouched', () => {
    expect(suspendLevelAfterDelivery(true, null, true)).toBe(true);
    expect(suspendLevelAfterDelivery(false, undefined, true)).toBe(false);
  });

  it('AFTER: main.ts persists the level only after the treatment POST, and via the rule', () => {
    // The helper existing is not the fix: the ORDERING was the defect. `main.ts`
    // must not assign `suspended` from the payload before the upload, and the
    // assignment must go through `suspendLevelAfterDelivery`.
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).not.toMatch(/suspended = transformed\.suspendLevel/);
    const uploadAt = main.indexOf('const treatmentsResult = await uploadIfNew(');
    const assignAt = main.indexOf('suspended = suspendLevelAfterDelivery(');
    expect(uploadAt).toBeGreaterThan(-1);
    expect(assignAt).toBeGreaterThan(uploadAt);
  });
});

/* ══════════════════════════════  #316  ══════════════════════════════════ */

describe('#316: only the rows Nightscout ECHOED are committed', () => {
  const rows = [
    { type: 'sgv' as const, sgv: 120, date: NOW - 600_000, dateString: '', device: 'x' },
    { type: 'sgv' as const, sgv: 121, date: NOW - 300_000, dateString: '', device: 'x' },
    { type: 'sgv' as const, sgv: 122, date: NOW - 60_000, dateString: '', device: 'x' },
  ];

  it('BEFORE: committing the whole batch loses the row the server dropped', () => {
    // The old behaviour: on any 200 the caller committed every row it sent.
    const filter = makeRecencyFilter<{ date: number }>((r) => r.date, { now: () => NOW });
    expect(filter(rows)).toHaveLength(3);
    filter.commit(rows); // whole batch, despite a 2-of-3 echo
    expect(filter(rows)).toHaveLength(0); // the dropped row is now unsendable
  });

  it('AFTER: a 2-of-3 echo commits exactly the 2 and re-offers the third', () => {
    const echoed = [rows[0], rows[1]];
    const accepted = selectAccepted(rows, echoed, sgvSignature);
    expect(accepted.map((r) => r.date)).toEqual([NOW - 600_000, NOW - 300_000]);

    const filter = makeRecencyFilter<{ date: number }>((r) => r.date, { now: () => NOW });
    expect(filter(rows)).toHaveLength(3);
    filter.commit(accepted);
    const offered = filter(rows);
    expect(offered.map((r) => r.date)).toEqual([NOW - 60_000]);
  });

  it('AFTER: a full echo commits everything', () => {
    expect(selectAccepted(rows, rows, sgvSignature)).toHaveLength(3);
  });

  it('AFTER: an empty echo commits nothing', () => {
    expect(selectAccepted(rows, [], sgvSignature)).toHaveLength(0);
  });

  it('AFTER: an extra document in the echo cannot invent an acceptance', () => {
    // The server echoing something we did not send (an upserted twin) must not
    // be matched to a row we never got back.
    const echoed = [...rows, { date: NOW + 999_999 }];
    expect(selectAccepted(rows, echoed, sgvSignature)).toHaveLength(3);
    expect(selectAccepted(rows, [{ date: NOW + 999_999 }], sgvSignature)).toHaveLength(0);
  });

  it('AFTER: two identical rows cannot both claim one echo', () => {
    const twins = [
      { type: 'sgv' as const, sgv: 120, date: NOW - 600_000, dateString: '', device: 'x' },
      { type: 'sgv' as const, sgv: 120, date: NOW - 600_000, dateString: '', device: 'x' },
    ];
    expect(selectAccepted(twins, [twins[0]], sgvSignature)).toHaveLength(1);
  });

  it('AFTER: a full-length echo this side cannot read commits the batch rather than re-posting for ever', () => {
    // Safety valve: if the server echoes as many documents as we sent but none
    // match (an unreadable/new echo shape), refusing everything would re-post
    // the whole batch every poll indefinitely. The count is then the only
    // evidence and it says nothing was dropped.
    const unreadable = [{ unknown: 1 }, { unknown: 2 }, { unknown: 3 }];
    expect(selectAccepted(rows, unreadable, sgvSignature)).toHaveLength(3);
    // ...but a SHORTER unreadable echo is still treated as a gap.
    expect(selectAccepted(rows, [{ unknown: 1 }], sgvSignature)).toHaveLength(0);
  });

  it('AFTER: devicestatus matches on the deterministic _id', () => {
    const statuses: NightscoutDeviceStatus[] = [
      {
        _id: 'a'.repeat(24),
        created_at: '2026-12-04T09:00:00.000Z',
        device: 'd',
        uploader: { battery: 90 },
        connect: {
          calibStatus: 'LESS_THAN_TWELVE_HRS',
          conduitInRange: true,
          conduitMedicalDeviceInRange: true,
          conduitSensorInRange: true,
        },
      },
      {
        _id: 'b'.repeat(24),
        created_at: '2026-12-04T09:05:00.000Z',
        device: 'd',
        uploader: { battery: 90 },
        connect: {
          calibStatus: 'LESS_THAN_TWELVE_HRS',
          conduitInRange: true,
          conduitMedicalDeviceInRange: true,
          conduitSensorInRange: true,
        },
      },
    ];
    expect(
      selectAccepted(statuses, [statuses[1]], deviceStatusSignature).map((s) => s._id),
    ).toEqual(['b'.repeat(24)]);
  });

  it('upload() returns the echoed DOCUMENTS, not just a count', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'src', 'nightscout', 'upload.ts'), 'utf8');
    expect(source).toMatch(/export async function uploadWithEcho/);
    expect(source).toMatch(/return \{ stored: stored\.length, echoed: stored \};/);
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    // The commit must use what came back, not the batch that was sent.
    expect(main).toMatch(/filterSgvs\.commit\(acceptedSgvs\)/);
    expect(main).toMatch(/filterDeviceStatus\.commit\(deviceStatusResult\.accepted/);
  });
});

/* ══════════════════════════════  #320  ══════════════════════════════════ */

describe('#320: a CHANGED devicestatus payload is not suppressed by a frozen device clock', () => {
  /** Poll 1: no alarm. Poll 2: code 24. Identical device clock (60 s old). */
  function statusWith(alarm: NightscoutDeviceStatus['last_alarm']): NightscoutDeviceStatus {
    return {
      _id: 'c'.repeat(24),
      created_at: '2026-12-04T11:59:00.000Z',
      mills: NOW - 60_000,
      device: 'connect-780g',
      uploader: { battery: 80 },
      ...(alarm ? { last_alarm: alarm } : {}),
      pump: {},
    } as NightscoutDeviceStatus;
  }

  const alarm = {
    code: 24,
    datetime: '2026-12-04T11:59:50.000Z',
    text: 'Critical Pump Error. Stop Pump Use. Use Other Treatment',
    severity: 'stop_using_pump' as const,
  };

  it('BEFORE: the created_at filter suppresses the changed row', () => {
    // The measured repro: filter(poll1) = 1, filter(poll2) = 0 — with a CHANGED
    // alarm. `created_at`, `mills` and `_id` all derive from the device clock.
    const filter = makeRecencyFilter<NightscoutDeviceStatus>(
      (item) => new Date(item.created_at).getTime(),
      { now: () => NOW },
    );
    const poll1 = [statusWith(undefined)];
    const poll2 = [statusWith(alarm)];

    expect(filter(poll1)).toHaveLength(1);
    filter.commit(poll1);
    expect(filter(poll2)).toHaveLength(0);
    // ...and the two rows really are the same key, which is why.
    expect(poll1[0].created_at).toBe(poll2[0].created_at);
    expect(poll1[0]._id).toBe(poll2[0]._id);
  });

  it('AFTER: the content signature differs when only the alarm changed', () => {
    expect(deviceStatusContentSignature(statusWith(alarm))).not.toBe(
      deviceStatusContentSignature(statusWith(undefined)),
    );
  });

  it('AFTER: the changed row is offered again despite the filter refusing it', () => {
    const filter = makeRecencyFilter<NightscoutDeviceStatus>(
      (item) => new Date(item.created_at).getTime(),
      { now: () => NOW },
    );
    let lastContent: string | null = null;

    const poll1 = [statusWith(undefined)];
    const d1 = includeOnContentChange(filter(poll1), poll1, deviceStatusContentSignature, lastContent);
    expect(d1.rows).toHaveLength(1);
    filter.commit(d1.rows);
    lastContent = d1.signature;

    const poll2 = [statusWith(alarm)];
    const d2 = includeOnContentChange(filter(poll2), poll2, deviceStatusContentSignature, lastContent);
    // The filter said "already sent"; the content says otherwise.
    expect(filter(poll2)).toHaveLength(0);
    expect(d2.rows).toHaveLength(1);
    expect(d2.rows[0].last_alarm?.code).toBe(24);
  });

  it('AFTER: a content override never resurrects a row outside the filter window', () => {
    // A changed alarm must not turn into a permanent re-post of a row the filter
    // rejected as unplottable (too old, or beyond the future-skew bound).
    const filter = makeRecencyFilter<NightscoutDeviceStatus>(
      (item) => new Date(item.created_at).getTime(),
      { now: () => NOW },
    );
    const ancient = { ...statusWith(alarm), _id: 'd'.repeat(24), created_at: '2026-12-01T00:00:00.000Z' };
    const d = includeOnContentChange(
      filter([ancient]),
      [ancient],
      deviceStatusContentSignature,
      null,
      (row) => {
        const t = new Date(row.created_at).getTime();
        return t >= NOW - 6 * 3_600_000 && t <= NOW + 26 * 3_600_000;
      },
    );
    expect(d.rows).toHaveLength(0);
  });

  it('AFTER: an unchanged payload is NOT re-sent on every poll', () => {
    const filter = makeRecencyFilter<NightscoutDeviceStatus>(
      (item) => new Date(item.created_at).getTime(),
      { now: () => NOW },
    );
    const poll = [statusWith(alarm)];
    const d1 = includeOnContentChange(filter(poll), poll, deviceStatusContentSignature, null);
    filter.commit(d1.rows);
    const d2 = includeOnContentChange(filter(poll), poll, deviceStatusContentSignature, d1.signature);
    expect(d2.rows).toHaveLength(0);
  });

  it('main.ts remembers content only after a successful upload', () => {
    const main = readFileSync(path.resolve(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const okAt = main.indexOf('if (deviceStatusResult.ok) {');
    const assignAt = main.indexOf('lastDeviceStatusContent = nextDeviceStatusContent');
    expect(okAt).toBeGreaterThan(-1);
    expect(assignAt).toBeGreaterThan(okAt);
  });
});

/* ══════════════════════════  filter.ts handoff  ════════════════════════ */

describe('#320 handoff: filter.ts is owned by another change — the main.ts side is enough', () => {
  it('records what the structural fix in filter.ts would key on', () => {
    // The structural fix is a content component on the devicestatus dedupe key
    // inside src/filter.ts (see the report). This side already stops the
    // annotation being lost, so the filter stays untouched by this change.
    expect(deviceStatusContentSignature).toBeTypeOf('function');
  });
});

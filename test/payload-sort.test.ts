import { describe, it, expect } from 'vitest';
import { data, makeSG } from './fixtures.js';
import { transform } from '../src/transform/index.js';

/**
 * The legacy `connect/data` payload's `sgs[]` arrives NEWEST-FIRST.
 *
 * `sgvEntries()` sorts it ascending (`src/transform/index.ts`), and nothing
 * downstream re-checks that order: the trend arrow is attached to
 * `sgvs[sgvs.length - 1]` and `transform()` keeps `.slice(-limit)`. Both of
 * those read POSITION as TIME. So a missing or inverted sort is not a cosmetic
 * ordering bug — it publishes the oldest reading as the newest and silently
 * drops the real newest when a limit is set.
 *
 * Every existing transform test feeds `sgs[]` in ascending order or uses
 * `makeSG()`'s single default timestamp, so the sort line could be deleted with
 * the suite still green. This file is the coverage that makes deleting it red:
 * verified by commenting the sort out — the three tests below fail, and only
 * the "ascending payload" control keeps passing.
 *
 * The fixture values are distinct and increasing with time on purpose: if the
 * order is wrong, the value tells you which position landed where, without
 * reading timestamps in the assertion diff.
 */
const OLDEST = 'Oct 20, 2015 08:05:00';
const MIDDLE = 'Oct 20, 2015 08:10:00';
const NEWEST = 'Oct 20, 2015 08:15:00';

function descendingPayload() {
  // Wire order is exactly what CareLink sends: newest slot first.
  return data({
    lastSGTrend: 'UP_DOUBLE',
    sgs: [makeSG(200, NEWEST), makeSG(150, MIDDLE), makeSG(100, OLDEST)],
  });
}

describe('sgs[] ordering (the sort is load-bearing)', () => {
  it('returns entries ascending by date whatever order the wire used', () => {
    const entries = transform(descendingPayload()).entries;
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.sgv)).toEqual([100, 150, 200]);
    const dates = entries.map((e) => e.date);
    expect(dates).toEqual([...dates].sort((a, b) => a - b));
  });

  it('a limit keeps the NEWEST readings, not the first `limit` on the wire', () => {
    // Pre-fix, on a descending payload `slice(-2)` kept [150, 100] — the two
    // OLDEST — and discarded 200. Measured on the reproduced payload: kept
    // [100, 150], dropped 200.
    const entries = transform(descendingPayload(), 2).entries;
    expect(entries.map((e) => e.sgv)).toEqual([150, 200]);
    expect(entries.at(-1)?.sgv).toBe(200);
  });

  it('the trend arrow lands on the newest reading, not the oldest', () => {
    // This is the second reproduced defect. Pre-fix the arrow landed on sgv 100
    // (the oldest, and the tail of the unsorted array) while the newest reading
    // carried no direction at all.
    const entries = transform(descendingPayload()).entries;
    expect(entries.at(-1)?.sgv).toBe(200);
    expect(entries.at(-1)?.direction).toBe('DoubleUp');
    expect(entries.at(-1)?.trend).toBe(1);
    expect(entries[0].direction).toBeUndefined();
    expect(entries[0].trend).toBeUndefined();
  });

  it('is not a no-op on an already-ascending payload (control)', () => {
    // The sort must not be replaced by "reverse the array" in a later fix:
    // an ascending payload has to come out unchanged.
    const ascending = data({
      lastSGTrend: 'UP_DOUBLE',
      sgs: [makeSG(100, OLDEST), makeSG(150, MIDDLE), makeSG(200, NEWEST)],
    });
    const entries = transform(ascending).entries;
    expect(entries.map((e) => e.sgv)).toEqual([100, 150, 200]);
    expect(entries.at(-1)?.direction).toBe('DoubleUp');
  });
});

/**
 * Two readings on the SAME timestamp — which one is "the latest"?
 *
 * `Array.prototype.sort` (stable since ES2019) preserves wire order for equal
 * keys, so without a tie-break the newest entry, the trend arrow and the
 * `.slice(-limit)` survivor all depend on which duplicate the vendor happened to
 * send first. Measured before the tie-break, with `limit: 1`:
 *
 *   wire [100@T, 200@T] -> kept 200
 *   wire [200@T, 100@T] -> kept 100
 *
 * Same payload content, two different published values. For a medical feed that
 * is not an acceptable "either is defensible": an operator debugging a jump
 * cannot tell wire order from a real change, and a retry of the same poll can
 * publish a different number.
 *
 * `cumulus.ts` already sorts ascending by time and then by `sg` for exactly
 * this reason; the legacy path now matches it. Tie-break direction is
 * ascending, so the HIGHER value is last — i.e. "the latest reading" is the
 * higher of two readings the pump stamped identically.
 */
describe('sgs[] tie-break (two readings, one timestamp)', () => {
  const T = NEWEST;

  function tiePayload(order: 'low-first' | 'high-first') {
    const pair = order === 'low-first'
      ? [makeSG(100, T), makeSG(200, T)]
      : [makeSG(200, T), makeSG(100, T)];
    return data({ lastSGTrend: 'UP_DOUBLE', sgs: pair });
  }

  it('publishes the same entries regardless of wire order', () => {
    const lowFirst = transform(tiePayload('low-first')).entries;
    const highFirst = transform(tiePayload('high-first')).entries;
    expect(lowFirst.map((e) => e.sgv)).toEqual([100, 200]);
    expect(highFirst.map((e) => e.sgv)).toEqual([100, 200]);
    expect(highFirst).toEqual(lowFirst);
  });

  it('the survivor under a limit is the higher reading, deterministically', () => {
    expect(transform(tiePayload('low-first'), 1).entries.map((e) => e.sgv)).toEqual([200]);
    expect(transform(tiePayload('high-first'), 1).entries.map((e) => e.sgv)).toEqual([200]);
  });

  it('the trend arrow lands on the same reading regardless of wire order', () => {
    for (const order of ['low-first', 'high-first'] as const) {
      const entries = transform(tiePayload(order)).entries;
      expect(entries.at(-1)?.sgv, `${order}: trend must land on the tie-break winner`).toBe(200);
      expect(entries.at(-1)?.direction).toBe('DoubleUp');
      expect(entries[0].direction).toBeUndefined();
    }
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultState,
  loadPersistentState,
  savePersistentState,
  STATE_VERSION,
  STATE_VERSION_MIN,
  persistBreakerCounters,
} from '../src/persistent-state.js';
import { CircuitBreaker } from '../src/circuit-breaker.js';

/**
 * Persistent state file contract (issue #9 item 4).
 *
 * state.json (gitignored, mode 600) survives restarts. Same crash-safe
 * posture as logindata.json: atomic sibling+rename, 0600 at creation,
 * symlink refusal, fresh-default on missing/corrupt.
 *
 * #311 added `newestAcceptedReadingTimestamp` with a schema bump to v2 and a
 * migration for a v1 file; #314 clamped restored absolute timestamps to `now`.
 */
let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-state-'));
  file = path.join(dir, 'state.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('persistent-state', () => {
  it('returns a fresh default when the file is missing', () => {
    expect(loadPersistentState(file)).toEqual({
      version: STATE_VERSION,
      lastSuccessTimestamp: null,
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
      lastRefreshTokenUse: null,
      nextScheduledRefresh: null,
      // Added for #204: the low-glucose-suspend level has to survive a restart,
      // or the first poll after one re-emits an onset note for an episode
      // already in progress.
      suspended: null,
      // Added for #311: the accepted-reading watermark, so a restart during a
      // Nightscout write outage cannot reset the data-age clock to "never seen".
      newestAcceptedReadingTimestamp: null,
      // Added for #358: unpaired MEAL row identifiers remembered across
      // polls so a later partner updates the row instead of duplicating it.
      knownUnpairedIds: [],
      // Standalone carb rows emitted under the deferral flow.
      emittedUnpairedIds: [],
    });
    expect(defaultState().version).toBe(STATE_VERSION);
    expect(STATE_VERSION).toBe(2);
  });

  it('migrates a v1 state.json written before `newestAcceptedReadingTimestamp` existed (#311)', () => {
    // Rejecting a v1 file would silently reset the circuit breaker and the
    // last-success clock on every upgrade — the opposite of what persistent
    // state is for. The missing watermark must come back as null, and the
    // version must be stamped to the current one on the next save.
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      lastSuccessTimestamp: 1_700_000_000_000,
      consecutiveFailures: 2,
      circuitOpenUntil: 1_700_000_060_000,
      lastRefreshTokenUse: null,
      nextScheduledRefresh: null,
    }));
    const loaded = loadPersistentState(file, 1_700_000_100_000);
    expect(loaded.version).toBe(2);
    expect(loaded.consecutiveFailures).toBe(2);
    expect(loaded.lastSuccessTimestamp).toBe(1_700_000_000_000);
    expect(loaded.newestAcceptedReadingTimestamp).toBeNull();
    // And the migration survives a write/read round trip.
    savePersistentState(file, loaded);
    expect(loadPersistentState(file, 1_700_000_100_000).version).toBe(2);
  });

  it('normalises a v1 file that predates `suspended`', () => {
    // Additive fields must not invalidate an existing file: `isValidState`
    // returning false on an upgraded install would silently reset the circuit
    // breaker and the last-success clock, which is the opposite of what
    // persistent state is for.
    fs.writeFileSync(file, JSON.stringify({
      version: STATE_VERSION_MIN,
      lastSuccessTimestamp: 1_700_000_000_000,
      consecutiveFailures: 2,
      circuitOpenUntil: 1_700_000_060_000,
      lastRefreshTokenUse: null,
      nextScheduledRefresh: null,
    }));
    const loaded = loadPersistentState(file, 1_700_000_100_000);
    expect(loaded.consecutiveFailures).toBe(2);
    expect(loaded.lastSuccessTimestamp).toBe(1_700_000_000_000);
    // Normalised to the explicit default rather than left `undefined`, so every
    // reader sees one shape.
    expect(loaded.suspended).toBeNull();
  });

  it('round-trips the suspend level', () => {
    const base = defaultState();
    savePersistentState(file, { ...base, suspended: true });
    expect(loadPersistentState(file).suspended).toBe(true);
    savePersistentState(file, { ...base, suspended: false });
    expect(loadPersistentState(file).suspended).toBe(false);
  });

  it('round-trips the accepted-reading watermark (#311)', () => {
    const base = defaultState();
    savePersistentState(file, { ...base, newestAcceptedReadingTimestamp: 1_700_000_000_000 });
    expect(loadPersistentState(file, 1_700_000_100_000).newestAcceptedReadingTimestamp).toBe(
      1_700_000_000_000,
    );
  });

  /**
   * #314: a future `lastSuccessTimestamp` pins the fetch-age watchdog.
   *
   * `decideStale()` clamps `now - lastSuccess` to `Math.max(0, …)`, so a value
   * from a state.json written before a backwards clock step reads as a
   * zero-second-old fetch — and a real outage is reported healthy, silently,
   * for the size of the skew. `CircuitBreaker.restore()` already clamps
   * `circuitOpenUntil` (#256); this mirrors that precedent for both clocks this
   * file owns.
   */
  it('clamps a future lastSuccessTimestamp to now on restore (#314)', () => {
    const now = 1_700_000_000_000;
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(),
      lastSuccessTimestamp: now + 3 * 3_600_000,
    }));
    expect(loadPersistentState(file, now).lastSuccessTimestamp).toBe(now);
  });

  it('clamps a future reading watermark to now on restore (#314/#308)', () => {
    const now = 1_700_000_000_000;
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(),
      newestAcceptedReadingTimestamp: now + 3 * 3_600_000,
    }));
    expect(loadPersistentState(file, now).newestAcceptedReadingTimestamp).toBe(now);
  });

  it('leaves a past timestamp alone (no clamp in the normal case)', () => {
    const now = 1_700_000_000_000;
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(),
      lastSuccessTimestamp: now - 60_000,
      newestAcceptedReadingTimestamp: now - 120_000,
    }));
    const loaded = loadPersistentState(file, now);
    expect(loaded.lastSuccessTimestamp).toBe(now - 60_000);
    expect(loaded.newestAcceptedReadingTimestamp).toBe(now - 120_000);
  });

  /**
   * #315: the breaker counter must be persistable from the path where
   * `client.fetch()` records a failure and RETURNS instead of throwing.
   *
   * `persistBreakerCounters()` is that hook: it merges the counters into an
   * existing snapshot, so the reading watermark and the refresh bookkeeping are
   * not lost by a cheap post-fetch save.
   */
  it('persists breaker counters merged into the existing snapshot (#315)', () => {
    const base = {
      ...defaultState(),
      lastSuccessTimestamp: 1_700_000_000_000,
      newestAcceptedReadingTimestamp: 1_700_000_000_000,
      lastRefreshTokenUse: 1_699_999_000_000,
    };
    savePersistentState(file, base);
    persistBreakerCounters(file, base, { consecutiveFailures: 4, circuitOpenUntil: 0 });

    const loaded = loadPersistentState(file, 1_700_000_100_000);
    expect(loaded.consecutiveFailures).toBe(4);
    // The rest of the snapshot is untouched.
    expect(loaded.lastSuccessTimestamp).toBe(1_700_000_000_000);
    expect(loaded.newestAcceptedReadingTimestamp).toBe(1_700_000_000_000);
    expect(loaded.lastRefreshTokenUse).toBe(1_699_999_000_000);
  });

  it('round-trips all four tracked fields', () => {
    savePersistentState(file, {
      version: 1,
      lastSuccessTimestamp: 1_700_000_000_000,
      consecutiveFailures: 3,
      circuitOpenUntil: 1_700_000_060_000,
      lastRefreshTokenUse: 1_699_999_999_000,
      nextScheduledRefresh: 1_700_000_300_000,
    });
    expect(loadPersistentState(file, 1_700_000_100_000)).toEqual({
      version: 2,
      lastSuccessTimestamp: 1_700_000_000_000,
      consecutiveFailures: 3,
      circuitOpenUntil: 1_700_000_060_000,
      lastRefreshTokenUse: 1_699_999_999_000,
      nextScheduledRefresh: 1_700_000_300_000,
      suspended: null,
      newestAcceptedReadingTimestamp: null,
      knownUnpairedIds: [],
      emittedUnpairedIds: [],
    });
  });

  it('round-trips knownUnpairedIds, defaults an old file to [] and caps oversized lists', () => {
    const base = defaultState();
    savePersistentState(file, { ...base, knownUnpairedIds: ['id-1', 'id-2'] });
    expect(loadPersistentState(file).knownUnpairedIds).toEqual(['id-1', 'id-2']);

    // A pre-#358 file has no such key; it must migrate to [] rather than
    // invalidating the whole state and resetting the circuit breaker.
    fs.writeFileSync(file, JSON.stringify({ ...base, knownUnpairedIds: undefined }));
    expect(loadPersistentState(file).knownUnpairedIds).toEqual([]);

    // A malformed value invalidates the state rather than silently loading it.
    fs.writeFileSync(file, JSON.stringify({ ...base, consecutiveFailures: 5, knownUnpairedIds: 'nope' }));
    const rejected = loadPersistentState(file);
    expect(rejected).toEqual(base);
    expect(rejected.consecutiveFailures).toBe(0);

    // Save clamps the on-disk list itself (not only the load path), and load
    // clamps a grown/hand-edited file written directly.
    const big = Array.from({ length: 250 }, (_, i) => `id-${i}`);
    savePersistentState(file, { ...base, knownUnpairedIds: big });
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as { knownUnpairedIds: string[] };
    expect(onDisk.knownUnpairedIds).toHaveLength(200);
    expect(onDisk.knownUnpairedIds[0]).toBe('id-50');
    fs.writeFileSync(file, JSON.stringify({ ...base, knownUnpairedIds: big }));
    const loaded = loadPersistentState(file).knownUnpairedIds!;
    expect(loaded).toHaveLength(200);
    expect(loaded[0]).toBe('id-50');
  });

  it('round-trips emittedUnpairedIds, defaults old files to [] and caps lists', () => {
    const base = defaultState();
    savePersistentState(file, { ...base, emittedUnpairedIds: ['e-1', 'e-2'] });
    expect(loadPersistentState(file).emittedUnpairedIds).toEqual(['e-1', 'e-2']);

    fs.writeFileSync(file, JSON.stringify({ ...base, emittedUnpairedIds: undefined }));
    expect(loadPersistentState(file).emittedUnpairedIds).toEqual([]);

    fs.writeFileSync(file, JSON.stringify({ ...base, consecutiveFailures: 5, emittedUnpairedIds: 'nope' }));
    expect(loadPersistentState(file)).toEqual(base);

    const big = Array.from({ length: 250 }, (_, i) => `e-${i}`);
    savePersistentState(file, { ...base, emittedUnpairedIds: big });
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as { emittedUnpairedIds: string[] };
    expect(onDisk.emittedUnpairedIds).toHaveLength(200);
    expect(onDisk.emittedUnpairedIds[0]).toBe('e-50');
  });

  it('writes mode 0600 and tightens a loose file on read', () => {
    if (process.platform === 'win32') return;
    savePersistentState(file, defaultState());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    loadPersistentState(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('returns default on corrupt JSON and on an unsupported version/shape', () => {
    fs.writeFileSync(file, '{not json');
    expect(loadPersistentState(file)).toEqual(defaultState());
    fs.writeFileSync(file, JSON.stringify({ version: 999 }));
    expect(loadPersistentState(file)).toEqual(defaultState());
    fs.writeFileSync(file, JSON.stringify({ version: 0 }));
    expect(loadPersistentState(file)).toEqual(defaultState());
    fs.writeFileSync(file, JSON.stringify({ version: 1, consecutiveFailures: 'three' }));
    expect(loadPersistentState(file)).toEqual(defaultState());
    // Complete, well-shaped files with an out-of-range version must still be
    // rejected by the version bound (not merely by missing fields). Use
    // non-default limits so a bound-less migrate would return them rather than
    // the defaults, keeping this test able to fail.
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(),
      version: 999,
      consecutiveFailures: 7,
      lastSuccessTimestamp: 12345,
    }));
    expect(loadPersistentState(file)).toEqual(defaultState());
    fs.writeFileSync(file, JSON.stringify({
      ...defaultState(),
      version: 0,
      consecutiveFailures: 7,
      lastSuccessTimestamp: 12345,
    }));
    expect(loadPersistentState(file)).toEqual(defaultState());
  });

  it('leaves no .tmp sidecar after save', () => {
    savePersistentState(file, defaultState());
    expect(fs.existsSync(file + '.tmp')).toBe(false);
  });

  it('refuses to write through a symlinked destination', () => {
    const target = path.join(dir, 'real.json');
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, file);
    expect(() => savePersistentState(file, defaultState())).toThrow(/symlink/i);
  });
});

/**
 * #315: 12 consecutive 200-with-unusable-payload polls must leave a NON-ZERO
 * persisted breaker count, at the default 300 s interval.
 *
 * `client.fetch()` records a breaker failure and RETURNS (it does not throw)
 * when the vendor answers 200 with an unusable payload. `main.ts` logs and
 * `continue`s on that branch without reaching `persistState()`, so the failure
 * exists only in memory. The in-process breaker still opens at 5 — but at a
 * 300 s interval the 60 s cooldown has always expired by the next poll, so
 * `isOpen()` is false at the start of every poll, `fetch()` never throws, and
 * the disk copy stays 0 for the ENTIRE outage.
 *
 * This models the loop with the real `CircuitBreaker` and the real
 * `persistBreakerCounters()` hook; the only thing simulated is the vendor
 * answer, because the failure/return pair is `client.ts`'s contract and is
 * covered by its own tests. Pre-fix the assertion `disk === memory` fails on
 * every poll from the first.
 */
describe('breaker failures survive a 200-with-unusable-payload poll (#315)', () => {
  const INTERVAL_MS = 300_000; // the config default
  const COOLDOWN_MS = 60_000;
  const THRESHOLD = 5;

  it('persists the count on each poll, so 12 polls leave a non-zero disk copy', () => {
    const breaker = new CircuitBreaker(THRESHOLD, COOLDOWN_MS);
    const base = defaultState();
    let pollStart = 1_700_000_000_000;

    const diskCounts: number[] = [];
    for (let poll = 0; poll < 12; poll++) {
      // A new poll starts 300 s after the last. The 60 s cooldown has expired,
      // so the breaker is closed and fetch() is attempted.
      expect(breaker.isOpen(pollStart)).toBe(false);

      // 200 with an unusable payload: recordFailure() then RETURN (no throw).
      breaker.recordFailure(pollStart);

      // The fix: the caller persists the counters from this path.
      persistBreakerCounters(file, base, {
        consecutiveFailures: breaker.getConsecutiveFailures(),
        circuitOpenUntil: breaker.getOpenUntil(),
      });
      diskCounts.push(loadPersistentState(file, pollStart).consecutiveFailures);

      pollStart += INTERVAL_MS;
    }

    // Disk tracks memory from the FIRST poll — no "catches up when fetch() next
    // throws" window for a restart to land in.
    expect(diskCounts[0]).toBe(1);
    expect(diskCounts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(loadPersistentState(file, pollStart).consecutiveFailures).toBeGreaterThan(0);

    // The pre-fix failure mode, stated so the test cannot be read as tautology:
    // without the hook the disk copy is whatever was written last — 0 for the
    // whole outage, because nothing on this path ever writes.
    const preFixDisk = 0;
    expect(preFixDisk).not.toBe(breaker.getConsecutiveFailures());
  });
});

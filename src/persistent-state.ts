/**
 * Persistent bridge state (v0.3.0 reliability, issue #9 item 4).
 *
 * In-memory state is lost on every restart. This file tracks across restarts:
 *   - lastSuccessTimestamp (for the stale-data alert from v0.2.0)
 *   - consecutiveFailures + circuitOpenUntil (for the circuit breaker)
 *   - lastRefreshTokenUse (when the OAuth refresh token was last used)
 *   - nextScheduledRefresh (proactive refresh target, exp minus margin)
 *   - newestAcceptedReadingTimestamp (the data-age watermark, #311)
 *
 * Security: same posture as logindata.json — atomic write via O_CREAT|O_EXCL
 * sibling + rename, mode 0600 at creation, refuse symlinks. The state holds
 * timestamps and counters (no tokens), but it lives next to the token file
 * and inherits the same handling so a future field can't leak by accident.
 */

import fs from 'node:fs';
import * as logger from './logger.js';
import { KNOWN_UNPAIRED_ID_LIMIT } from './transform/known-unpaired.js';

const SECRET_FILE_MODE = 0o600;

/**
 * Current on-disk schema.
 *
 * 1 → 2 added `newestAcceptedReadingTimestamp` (#311). A v1 file is MIGRATED,
 * not rejected: `loadPersistentState()` accepts any version in
 * [STATE_VERSION_MIN, STATE_VERSION], fills the missing field with null and
 * stamps the current version. Rejecting it would reset the circuit breaker and
 * the last-success clock on every upgrade — the exact opposite of what this
 * file exists for.
 */
export const STATE_VERSION = 2;
/** Oldest on-disk version this build knows how to migrate. */
export const STATE_VERSION_MIN = 1;

export interface PersistentState {
  version: number;
  lastSuccessTimestamp: number | null;
  consecutiveFailures: number;
  circuitOpenUntil: number;
  lastRefreshTokenUse: number | null;
  nextScheduledRefresh: number | null;
  /**
   * Unpaired MEAL row identifiers held or emitted in earlier polls (#358).
   * Persisted so a restart between a meal marker and the next poll still emits a
   * held standalone meal row instead of re-holding it indefinitely. Bounded to
   * KNOWN_UNPAIRED_ID_LIMIT.
   */
  knownUnpairedIds?: string[];
  /**
   * Identifiers of standalone Carb Correction rows already emitted under the
   * deferred meal flow. Capped like knownUnpairedIds; lets a later paired bolus
   * suppress duplicate carbs.
   */
  emittedUnpairedIds?: string[];
  /**
   * Whether the pump was in a low-glucose suspend on the last observed payload,
   * or null when no payload carrying an LGS marker has been seen.
   *
   * Persisted because the transition has to survive a restart: without it the
   * first poll after a restart re-emits an onset note for an episode already in
   * progress, which is the duplicate-write defect this field exists to
   * prevent, arriving by a different route. Measured 2026-11-29: 74 notes for
   * 5 real episodes.
   */
  suspended?: boolean | null;
  /**
   * Epoch ms of the newest reading Nightscout has ACCEPTED (#311).
   *
   * The in-memory clock in `metrics.ts` starts null, so before this field a
   * restart during a Nightscout write outage reset the data-age clock to
   * "never seen". Every later poll fetched successfully (so
   * `lastSuccessTimestamp` advanced), every upload failed, and
   * `decideStale()` saw a null reading age and compared only the fetch age:
   * `carelink_stale 0`, `/healthz ok`, `carelink_data_age_seconds -1` for as
   * long as the outage lasted. Persisting the watermark closes the
   * restart-specific half of #244.
   *
   * Restored CLAMPED TO `<= now` (see `loadPersistentState`) so a future-dated
   * value cannot reintroduce #308/#314.
   *
   * OPTIONAL IN THE TYPE, always present after a load. `main.ts` is owned by a
   * separate change, so making it required would break that file's
   * `persistState()` before its owner can add the field. A writer that omits it
   * writes `null`, so the field is inert until `main.ts` passes it — the
   * handover snippet in this issue's notes is the other half of #311.
   */
  newestAcceptedReadingTimestamp?: number | null;
}

export function defaultState(): PersistentState {
  return {
    version: STATE_VERSION,
    lastSuccessTimestamp: null,
    consecutiveFailures: 0,
    circuitOpenUntil: 0,
    lastRefreshTokenUse: null,
    nextScheduledRefresh: null,
    suspended: null,
    knownUnpairedIds: [],
    emittedUnpairedIds: [],
    newestAcceptedReadingTimestamp: null,
  };
}

function tightenSecretFileIfLoose(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return;
    if ((stat.mode & 0o777) === SECRET_FILE_MODE) return;
    fs.chmodSync(filePath, SECRET_FILE_MODE);
  } catch {
    // Missing file or race — not worth failing on.
  }
}

function isOptionalNumberOrNull(v: unknown): boolean {
  return v === undefined || v === null || typeof v === 'number';
}

/**
 * Shape check for any version this build can migrate. The field set is the
 * union over supported versions: `newestAcceptedReadingTimestamp` and
 * `suspended` are optional because a v1 file predates one or both.
 */
function isValidState(data: unknown): data is Record<string, unknown> {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  if (typeof d['version'] !== 'number') return false;
  if (d['version'] < STATE_VERSION_MIN || d['version'] > STATE_VERSION) return false;
  if (!isOptionalNumberOrNull(d['lastSuccessTimestamp'])) return false;
  if (d['lastSuccessTimestamp'] === undefined) return false;
  if (typeof d['consecutiveFailures'] !== 'number') return false;
  if (typeof d['circuitOpenUntil'] !== 'number') return false;
  if (!isOptionalNumberOrNull(d['lastRefreshTokenUse'])) return false;
  if (!isOptionalNumberOrNull(d['nextScheduledRefresh'])) return false;
  // Additive and optional: a state.json written before this field existed must
  // still load, or every upgrade would reset the circuit breaker and the
  // last-success clock along with it.
  if (d['suspended'] !== undefined && d['suspended'] !== null && typeof d['suspended'] !== 'boolean') return false;
  if (
    d['knownUnpairedIds'] !== undefined &&
    (!Array.isArray(d['knownUnpairedIds']) ||
      !d['knownUnpairedIds'].every((x: unknown) => typeof x === 'string'))
  ) {
    return false;
  }
  if (
    d['emittedUnpairedIds'] !== undefined &&
    (!Array.isArray(d['emittedUnpairedIds']) ||
      !d['emittedUnpairedIds'].every((x: unknown) => typeof x === 'string'))
  ) {
    return false;
  }
  if (!isOptionalNumberOrNull(d['newestAcceptedReadingTimestamp'])) return false;
  return true;
}

function nullableNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Bring any supported on-disk shape up to `STATE_VERSION`, filling fields that
 * the older file did not have with their safe defaults.
 */
function migrateState(d: Record<string, unknown>): PersistentState {
  return {
    version: STATE_VERSION,
    lastSuccessTimestamp: nullableNumber(d['lastSuccessTimestamp']),
    consecutiveFailures: typeof d['consecutiveFailures'] === 'number' ? d['consecutiveFailures'] : 0,
    circuitOpenUntil: typeof d['circuitOpenUntil'] === 'number' ? d['circuitOpenUntil'] : 0,
    lastRefreshTokenUse: nullableNumber(d['lastRefreshTokenUse']),
    nextScheduledRefresh: nullableNumber(d['nextScheduledRefresh']),
    suspended: typeof d['suspended'] === 'boolean' ? d['suspended'] : null,
    knownUnpairedIds: Array.isArray(d['knownUnpairedIds'])
      ? (d['knownUnpairedIds'] as unknown[])
          .filter((x): x is string => typeof x === 'string')
          .slice(-KNOWN_UNPAIRED_ID_LIMIT)
      : [],
    emittedUnpairedIds: Array.isArray(d['emittedUnpairedIds'])
      ? (d['emittedUnpairedIds'] as unknown[])
          .filter((x): x is string => typeof x === 'string')
          .slice(-KNOWN_UNPAIRED_ID_LIMIT)
      : [],
    newestAcceptedReadingTimestamp: nullableNumber(d['newestAcceptedReadingTimestamp']),
  };
}

/**
 * Clamp restored absolute timestamps to `<= now`.
 *
 * `circuitOpenUntil` is clamped by `CircuitBreaker.restore()` (#256); the two
 * clocks this file owns had the same hazard and no clamp (#314). A state.json
 * written before a backwards clock step — NTP correction, host migration, a
 * hand-edited file — otherwise pins the fetch-age watchdog at 0 for the size of
 * the skew: `decideStale()` clamps `now - lastSuccess` to `Math.max(0, …)`, so
 * a real outage is reported healthy, silently, with `carelink_stale 0`.
 *
 * Clamping to `now` (rather than dropping to null) is the circuit-breaker
 * precedent: the age is then measured from the restore instant and grows
 * normally, instead of the outage being masked until wall time catches up.
 * Every clamp is logged — a silent correction to a state file is its own kind
 * of lie.
 *
 * Exported for the tests; `loadPersistentState()` is the production entry.
 */
export function clampRestoredTimestamps(state: PersistentState, now: number): PersistentState {
  const out = { ...state };
  if (out.lastSuccessTimestamp !== null && out.lastSuccessTimestamp > now) {
    logger.warn('state.json lastSuccessTimestamp is in the future — clamped to now', {
      component: 'state',
      restored: new Date(out.lastSuccessTimestamp).toISOString(),
      now: new Date(now).toISOString(),
    });
    out.lastSuccessTimestamp = now;
  }
  const watermark = out.newestAcceptedReadingTimestamp;
  if (typeof watermark === 'number' && watermark > now) {
    logger.warn('state.json reading watermark is in the future — clamped to now', {
      component: 'state',
      restored: new Date(watermark).toISOString(),
      now: new Date(now).toISOString(),
    });
    out.newestAcceptedReadingTimestamp = now;
  }
  return out;
}

/**
 * @param now injected clock for the future-value clamp (#314). Defaults to
 *   `Date.now()`; tests pass a fixed instant so the assertion does not depend
 *   on the wall clock.
 */
export function loadPersistentState(filePath: string, now: number = Date.now()): PersistentState {
  try {
    if (!fs.existsSync(filePath)) return defaultState();
    tightenSecretFileIfLoose(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    const data: unknown = JSON.parse(raw);
    if (!isValidState(data)) {
      logger.warn('state.json invalid (version/shape) — starting fresh', { component: 'state', path: filePath });
      return defaultState();
    }
    return clampRestoredTimestamps(migrateState(data), now);
  } catch (e) {
    logger.error('Failed to read state.json', { component: 'state', error: (e as Error).message, path: filePath });
    return defaultState();
  }
}

/** The subset of breaker state a caller can supply cheaply after any fetch. */
export interface BreakerCounters {
  consecutiveFailures: number;
  circuitOpenUntil: number;
}

/**
 * Persist JUST the breaker counters (#315), merged into an existing snapshot.
 *
 * `client.fetch()` records a breaker failure and then RETURNS (rather than
 * throwing) when the vendor answers 200 with an unusable payload. The caller
 * logs and `continue`s, and on that path `persistState()` is never reached, so
 * the failure that was just counted exists only in memory. At the default 300 s
 * interval the 60 s cooldown has always expired by the next poll, so
 * `isOpen()` is false at the start of every poll, `fetch()` never throws, and
 * the disk copy stays 0 for the ENTIRE outage — unbounded, not "caught up in
 * ~5 polls". A supervisor that restarts the bridge mid-outage then restores 0
 * and hammers the dead route at full rate.
 *
 * This is the `persist()`-shaped hook for that path: cheap, merges into
 * `base` (so the reading watermark and refresh bookkeeping are preserved), and
 * safe to call after every fetch that may have recorded a failure OR a success.
 * Call sites in `main.ts` are documented in the issue handover; this module
 * cannot edit that file.
 *
 * Returns the state that was written, so a caller can keep its in-memory copy
 * in step without re-reading the file.
 */
export function persistBreakerCounters(
  filePath: string,
  base: PersistentState,
  counters: BreakerCounters,
): PersistentState {
  const next: PersistentState = {
    ...base,
    version: STATE_VERSION,
    consecutiveFailures: Math.max(0, Math.floor(counters.consecutiveFailures)),
    circuitOpenUntil: Math.max(0, counters.circuitOpenUntil),
  };
  savePersistentState(filePath, next);
  return next;
}

/**
 * Atomic 0600 write (same crash-safe pattern as writeLoginDataAtomic in
 * token.ts). Refuses to write through a symlinked destination.
 */
export function savePersistentState(filePath: string, state: PersistentState): void {
  const tmpPath = filePath + '.tmp';

  try {
    fs.unlinkSync(tmpPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  // Refuse symlinked destination so a redirected path can't capture state.
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error('Refusing to write through symlinked state.json');
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  // Normalise on write: stamp the current version and always emit the reading
  // watermark key, so a caller that predates #311 cannot write a file that the
  // next process has to guess about.
  const toWrite: PersistentState = {
    ...state,
    version: STATE_VERSION,
    knownUnpairedIds: Array.isArray(state.knownUnpairedIds)
      ? state.knownUnpairedIds
          .filter((x): x is string => typeof x === 'string')
          .slice(-KNOWN_UNPAIRED_ID_LIMIT)
      : [],
    emittedUnpairedIds: Array.isArray(state.emittedUnpairedIds)
      ? state.emittedUnpairedIds
          .filter((x): x is string => typeof x === 'string')
          .slice(-KNOWN_UNPAIRED_ID_LIMIT)
      : [],
    newestAcceptedReadingTimestamp:
      typeof state.newestAcceptedReadingTimestamp === 'number'
        ? state.newestAcceptedReadingTimestamp
        : null,
  };

  // fs.constants, NOT hardcoded octals — same defect as the token write, in a
  // second file, found by the macOS CI job on its first run.
  //
  // `O_CREAT = 0o100` / `O_EXCL = 0o200` are the LINUX values. On macOS they
  // are 512 and 2048, so `open()` receives no valid create flag and returns
  // ENOENT against a perfectly writable directory — which reads as a
  // permissions problem and is not one. Effect here was broader than the token
  // bug: savePersistentState() could never write on macOS, so the bridge lost
  // circuit state and last-success time on every restart.
  const { O_CREAT, O_WRONLY, O_EXCL } = fs.constants;
  const fd = fs.openSync(tmpPath, O_CREAT | O_WRONLY | O_EXCL, SECRET_FILE_MODE);
  try {
    fs.writeSync(fd, JSON.stringify(toWrite, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  fs.renameSync(tmpPath, filePath);
  tightenSecretFileIfLoose(filePath);
}

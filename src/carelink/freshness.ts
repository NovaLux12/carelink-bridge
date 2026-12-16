/**
 * Is a CareLink payload CURRENT, or frozen? (issue: stale 200 in the carepartner fallback)
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────
 *
 * `fetchAsCarepartner()` walked a list of endpoint versions and returned the
 * first one that answered HTTP 200:
 *
 *   if (resp.status === 200) { return resp.data; }
 *
 * A 200 does not mean the endpoint serves *this* device. The version the
 * country-settings config hands out is legacy (v6), and for a device family
 * that backend has not been taught about it answers 200 with the last records
 * it ever held — frozen at the day the pump was paired. Because the 200 ends
 * the search immediately, the newer endpoints the app itself uses are never
 * reached. The bridge logs "Success!" every interval and uploads nothing.
 *
 * This is the same failure class as the 2026-12-02 incident and #244: a
 * successful request mistaken for useful data.
 *
 * ── WHY THE JUDGEMENT IS FREE ────────────────────────────────────────────
 *
 * Every payload carries its own clock (`currentServerTime` and
 * `lastMedicalDeviceDataUpdateServerTime`), so freshness is measured entirely
 * within the payload. No clock sync, no local time, no assumption about the
 * host. That matters because this runs inside the fetch loop, where a wrong
 * answer is expensive.
 *
 * ── WHAT THIS DOES NOT DO ────────────────────────────────────────────────
 *
 * It does not reject payloads that cannot be aged — a payload with no clock
 * pair is treated as acceptable, exactly as before. Tightening that would turn
 * an unknown into a refusal, and an unknown is not evidence of staleness. The
 * caller keeps the newest stale payload as a floor, so this can only ever
 * improve on first-200-wins, never regress it.
 */

import type { CareLinkData } from '../types/carelink.js';
import { newestReadingTimeMs } from '../transform/index.js';

/**
 * Age beyond which a payload is treated as frozen rather than current.
 *
 * 20 minutes, matching `STALE_DATA_THRESHOLD_MINUTES` in the transform layer —
 * the two must agree or the fetch layer would accept a payload the transform
 * then refuses, which reads as "fetch succeeded, nothing uploaded".
 *
 * Four missed 5-minute slots, plus slack. Comfortably under the hour a frozen
 * payload would show, and far under the days/months a stale-backend payload
 * shows in practice.
 */
export const STALE_PAYLOAD_THRESHOLD_MINUTES = 20;

export interface PayloadAge {
  /** Age in minutes, or null when the payload carries no usable clock pair. */
  ageMinutes: number | null;
  /** Below the threshold. `true` when the age is UNKNOWN — see the note above. */
  fresh: boolean;
}

/**
 * Measure a payload's age from its own clocks.
 *
 * Legacy payloads carry `currentServerTime` and
 * `lastMedicalDeviceDataUpdateServerTime`. The v13 `display/message` route
 * omits the device-update field, so when only `currentServerTime` is present
 * the newest reading's own timestamp is the data clock. That fallback closes
 * the default-route blind spot (#338): a sgs-only payload used to score
 * `fresh: true` forever even when every reading was hours old.
 *
 * A payload with no usable clock (`currentServerTime` absent, or no readings
 * to age) is still treated as acceptable — unknown is not evidence of
 * staleness.
 *
 * @param data a payload, possibly one with no clock fields at all
 */
export function payloadAge(data: CareLinkData | undefined | null): PayloadAge {
  if (!data || typeof data !== 'object') return { ageMinutes: null, fresh: true };

  const now = data.currentServerTime;
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    return { ageMinutes: null, fresh: true };
  }

  const updated = data.lastMedicalDeviceDataUpdateServerTime;
  if (typeof updated === 'number' && Number.isFinite(updated)) {
    // A negative age means the device clock is ahead of the server. That is a
    // future-skew clock problem, not staleness; the transform's own recency gate
    // is one-sided (refuse only data OLDER than the threshold), so do not count
    // the fetch as failed here. /healthz surfaces reading-timestamp skew, not
    // this legacy clock-pair field.
    const ageMinutes = (now - updated) / 60_000;
    return { ageMinutes, fresh: ageMinutes <= STALE_PAYLOAD_THRESHOLD_MINUTES };
  }

  // v13 display/message: no device clock pair, but readings carry their own
  // time. Use the newest one relative to the payload's server clock. A payload
  // that carries `sMedicalDeviceTime` is the legacy clock shape whose reading
  // time needs the pump offset; do not mis-age it here.
  if (!data.sMedicalDeviceTime) {
    const newestReading = newestReadingTimeMs(data);
    if (Number.isFinite(newestReading)) {
      const ageMinutes = (now - newestReading) / 60_000;
      return { ageMinutes, fresh: ageMinutes <= STALE_PAYLOAD_THRESHOLD_MINUTES };
    }
  }

  return { ageMinutes: null, fresh: true };
}

/**
 * Pick the better of two accepted payloads.
 *
 * Used to keep a stale payload as a floor: if no endpoint has current data,
 * returning the NEWEST stale one is what the old first-200-wins code did, so
 * the change can only improve. An unageable payload loses to an ageable one,
 * because a known-fresh payload is strictly better evidence than one we cannot
 * date.
 */
export function fresherPayload<T extends CareLinkData>(a: T | undefined, b: T | undefined): T | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const ageA = payloadAge(a).ageMinutes;
  const ageB = payloadAge(b).ageMinutes;
  if (ageA === null) return b;
  if (ageB === null) return a;
  return ageA <= ageB ? a : b;
}

/**
 * The data-age clock's advance rule, extracted so it can be tested.
 *
 * ⚠ "FRESH IN THE BRIDGE" IS NOT "FRESH IN NIGHTSCOUT" (#244).
 *
 * `carelink_data_age_seconds` was advanced straight after `transform()`, before
 * the uploads — roughly 23 lines before them. That conflates two different
 * claims:
 *
 *   - this process has a recent reading it intends to send  (a fetch fact)
 *   - Nightscout has a recent reading it has actually stored  (a delivery fact)
 *
 * Only the second one is worth alerting on, and the first one is a lie in the
 * exact situation the gauge exists for. A Nightscout answering 500 — or
 * answering 200 with an empty body, which `upload()` throws on specifically
 * because it happens — left:
 *
 *   carelink_data_age_seconds ~0
 *   carelink_stale            0
 *   /healthz                  {"status":"ok"}
 *
 * with the graph flat and `carelink_upload_failures_total` climbing unwatched.
 * That is the same class of lie as the 2026-12-02 incident, moved one hop
 * downstream: #236 fixed the decision, not where the clock came from.
 *
 * So the clock advances only for readings the transport accepted. This module
 * exists because `main.ts` starts the loop on import and cannot be tested, and
 * the ordering *is* the fix — a test of `metrics.setNewestReading` in isolation
 * would not see it.
 */

export interface DataAgeClock {
  /** Epoch ms of the newest reading Nightscout has accepted, or null if none. */
  readonly newestAcceptedReadingMs: number | null;
}

/**
 * Apply a batch's upload result to the clock.
 *
 * @param clock        the current clock
 * @param readings     the readings offered in this poll (oldest → newest)
 * @param accepted     whether the transport accepted the batch
 * @returns the next clock state
 *
 * A rejected batch must not move the clock. That is the whole point: the age
 * then keeps climbing while Nightscout is refusing writes, so the watchdog and
 * `/healthz` report a stale feed — which is what a flat graph IS.
 */
export function advanceDataAge(
  clock: DataAgeClock,
  readings: ReadonlyArray<{ date: number }>,
  accepted: boolean,
): DataAgeClock {
  if (!accepted || readings.length === 0) return clock;

  // The batch is ascending by time (`transform()` sorts it), but rely on the
  // maximum rather than the position: a caller that hands over an unsorted
  // batch must not silently move the clock BACKWARDS, which would understate
  // the age and hide a stall.
  let newest = clock.newestAcceptedReadingMs;
  for (const r of readings) {
    if (!Number.isFinite(r.date)) continue;
    if (newest === null || r.date > newest) newest = r.date;
  }
  return { newestAcceptedReadingMs: newest };
}

/**
 * The data-age clock's advance rule, extracted so it can be tested.
 *
 * ⚠ "FRESH IN THE BRIDGE" IS NOT "FRESH IN NIGHTSCOUT" (#244).
 *
 * `carelink_data_age_seconds` was advanced straight after `transform()`, before
 * the uploads — roughly 23 lines before them. That conflated two different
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
 *
 * ── AND: THE CLOCK MAY NOT ADVANCE PAST NOW (#308) ─────────────────────────
 *
 * The recency filter deliberately forwards a reading dated up to
 * `MAX_FUTURE_SKEW_MS` (26 h) ahead of wall time — a pump with a mis-set clock
 * is real data. The clock used to be advanced with that raw timestamp, and
 * `decideStale()` / the gauge clamp the resulting age with `Math.max(0, …)`.
 * So ONE future-dated reading — 2 h ahead — pinned `carelink_data_age_seconds`
 * at 0 and the watchdog at `stale: false` for the whole 26 h the filter would
 * suppress its re-send: a frozen feed with one skewed reading reported healthy
 * indefinitely. Reproduced by calling this function and `decideStale()`
 * directly (issue #308).
 *
 * THE CONTRACT CHOSEN, and why:
 *
 *   The accepted instant is `min(reading.date, now)` — the moment the bridge
 *   actually SAW the reading. A reading stamped in the future proves the
 *   reading exists now, not that it is new at that future instant, so the only
 *   defensible age is the one measured from observation. That makes the age
 *   honest and keeps it GROWING: on the next poll the clock is still the
 *   observation instant, so the age climbs and a frozen feed trips the
 *   watchdog normally.
 *
 *   Clamping silently would still hide a clock fault, so the skew is carried
 *   out as `futureSkewMs` (`futureDated`) and both the gauge
 *   (`carelink_reading_future_skew_seconds`) and the watchdog decision
 *   (`StaleDecision.futureDated`) report it. Age 0 at the instant of
 *   acceptance is truthful; the flag is what stops it reading as "fresh".
 *
 *   The alternative — reporting the raw future age and letting it exceed the
 *   threshold — would fire STALE on a perfectly live feed whenever the pump's
 *   clock is fast, which is the false positive the filter's 26 h bound exists
 *   to avoid. Clamping plus a separate imbalance signal is the honest pair.
 */

export interface DataAgeClock {
  /** Epoch ms of the newest reading Nightscout has accepted, or null if none. */
  readonly newestAcceptedReadingMs: number | null;
  /**
   * Absolute instant the stored reading stops being future-dated, in epoch ms
   * (absent = it never was). Optional so an older caller's clock object still
   * satisfies the interface.
   *
   * Stored as an INSTANT rather than a duration on purpose: a duration computed
   * once at acceptance would stay non-zero for ever, so
   * `carelink_reading_future_skew_seconds` would report a pump clock fault
   * permanently after a single skewed reading. The instant decays on its own —
   * `futureSkewMs(clock, now)` is 0 once wall time passes it, with no second
   * decision to make.
   */
  readonly futureSkewUntilMs?: number;
}

/**
 * The skew the clock is carrying RIGHT NOW, in ms; 0 once wall time has caught
 * up with the newest future-dated reading it accepted.
 *
 * This is what the gauge and the watchdog decision report, so both age out
 * together and neither can claim a fault that has ended.
 */
export function futureSkewMs(clock: DataAgeClock, nowMs: number): number {
  const until = clock.futureSkewUntilMs;
  if (typeof until !== 'number' || !Number.isFinite(until)) return 0;
  return Math.max(0, until - nowMs);
}

/**
 * Apply a batch's upload result to the clock.
 *
 * @param clock        the current clock
 * @param readings     the readings offered in this poll (oldest → newest)
 * @param accepted     whether the transport accepted the batch
 * @param nowMs        wall clock at acceptance; injected for tests. Defaults to
 *                     `Date.now()`. Required for the future-date clamp (#308).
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
  nowMs: number = Date.now(),
): DataAgeClock {
  if (!accepted || readings.length === 0) return clock;

  // The batch is ascending by time (`transform()` sorts it), but rely on the
  // maximum rather than the position: a caller that hands over an unsorted
  // batch must not silently move the clock BACKWARDS, which would understate
  // the age and hide a stall.
  let newest = clock.newestAcceptedReadingMs;
  // The instant the newest future-dated timestamp in this batch stops being in
  // the future. Kept as an instant (see `futureSkewUntilMs`) so it expires on
  // its own. Never lowered by a batch that happens to carry only past readings:
  // the skew is a property of the SOURCE, and the gauge must not flicker.
  let skewUntil = clock.futureSkewUntilMs ?? 0;
  for (const r of readings) {
    if (!Number.isFinite(r.date)) continue;
    if (r.date > nowMs && r.date > skewUntil) skewUntil = r.date;
    // #308: never advance past the instant we observed it. See the module note.
    const acceptedAt = Math.min(r.date, nowMs);
    if (newest === null || acceptedAt > newest) newest = acceptedAt;
  }
  return { newestAcceptedReadingMs: newest, futureSkewUntilMs: skewUntil };
}

/**
 * The stale-watchdog decision, extracted so it can be tested.
 *
 * It lived inline in `src/main.ts`, which is a top-level script that starts a
 * fetch loop on import and therefore cannot be unit-tested. That is the same
 * shape as the v0.4.0 gate defect: the file that decides whether things are
 * healthy was the one file with no coverage, so a wrong decision in it survived
 * a green suite.
 *
 * There are THREE different conditions in play, and conflating them is what let
 * `carelink_stale` read 0 while the CGM feed was actually dead:
 *
 *   1. The payload CareLink served is itself old  → `transform()` refuses it and
 *      returns `stale: true`. Handled in the loop.
 *   2. Every fetch is failing, so no payload arrives at all.
 *   3. Every fetch SUCCEEDS, and the payload it serves is still old — CareLink's
 *      display/message route is rolling and upstream can simply stop publishing
 *      new slots while continuing to answer 200 with the previous ones.
 *
 * **Condition 3 is the one that was missed, and it is not hypothetical.** Measured
 * on a live account 2026-12-02: CareLink answered every one of ~1700 polls with a
 * 200 and a complete 288-slot payload, `conduit/display/message` never errored,
 * the pump was in range, and the sensor state was healthy — but the newest slot
 * stayed at 09:15:01 for over 30 minutes. The bridge logged `newSgvCount: 0` on
 * every poll, which is truthful and looks exactly like "nothing new to do".
 * `lastSuccessTimestamp` advanced on every one of those polls, so the watchdog
 * saw a 20-second-old success and reported health while the graph went flat.
 *
 * This module therefore owns conditions 2 AND 3: the decision is stale when
 * EITHER the last successful fetch is too old OR the newest reading we hold is
 * too old. `transform()`'s own stale gate covers condition 1 and is separate.
 */

export interface StaleDecision {
  /**
   * Whether the data is stale. `null` means "no opinion": the bridge has never
   * had a successful fetch, so it has no age to compare against. Callers must
   * not treat null as false — `/healthz` reports that case as `degraded`, which
   * is the honest signal.
   */
  stale: boolean | null;
  /**
   * The age the decision was actually made on: the OLDER of the fetch and the
   * data, in ms. Null when there has never been a successful fetch.
   *
   * Reporting the fetch age alone is what made a feed with no new readings for
   * 30 minutes report `staleForSeconds: null`.
   */
  elapsedMs: number | null;
  /** Age of the last successful fetch in ms, or null when there has never been one. */
  fetchAgeMs: number | null;
  /** Age of the newest reading in ms, or null when none has been seen yet. */
  readingAgeMs: number | null;
}

/**
 * @param lastSuccessTimestamp epoch ms of the last successful fetch, or null
 * @param nowMs                current time, injected so tests are deterministic
 * @param staleThresholdMs     age past which the data counts as stale
 * @param newestReadingTimestamp epoch ms of the newest SGV the bridge holds.
 *   Optional so existing callers keep compiling, but omitting it restores the
 *   defect this parameter was added to fix: a bridge that is fetching happily
 *   and receiving nothing reads healthy. Pass it.
 */
export function decideStale(
  lastSuccessTimestamp: number | null,
  nowMs: number,
  staleThresholdMs: number,
  newestReadingTimestamp: number | null = null,
): StaleDecision {
  if (lastSuccessTimestamp === null) {
    return { stale: null, elapsedMs: null, fetchAgeMs: null, readingAgeMs: null };
  }
  const fetchAgeMs = Math.max(0, nowMs - lastSuccessTimestamp);
  const readingAgeMs =
    newestReadingTimestamp === null ? null : Math.max(0, nowMs - newestReadingTimestamp);
  // The data is only as fresh as its OLDEST binding constraint. A fresh fetch
  // of a stale reading is a stale feed, and a fresh reading proves the fetch
  // path works, so neither half alone is sufficient.
  const elapsedMs =
    readingAgeMs === null ? fetchAgeMs : Math.max(fetchAgeMs, readingAgeMs);
  // Strictly greater, matching the pre-existing watchdog: exactly at the
  // threshold is not yet stale.
  return { stale: elapsedMs > staleThresholdMs, elapsedMs, fetchAgeMs, readingAgeMs };
}

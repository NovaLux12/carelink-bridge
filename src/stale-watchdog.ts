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
 *
 * It also owns the ALERT FLAG (#309). `staleNotified` used to be cleared on
 * every successful fetch, before the uploads, so a reading-age stall re-fired
 * the warning and the webhook on every poll (~180/hour at a 300 s interval).
 * Clearing is legitimate only when the FEED recovered — a reading exists and
 * is current — not when a fetch merely succeeded, which on condition 3 is true
 * by definition. `feedRecovered()` and `createStaleAlerter()` make that
 * distinguishable and the one-shot behaviour testable without importing
 * `main.ts`.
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
  /**
   * How far AHEAD of `nowMs` the newest reading is, in ms; 0 when it is not in
   * the future (#308).
   *
   * The age above is clamped at 0, which is the truthful answer at the moment
   * of acceptance but says nothing about a skewed source clock. This is the
   * separate signal: "fresh-looking, and the reading is dated in the future".
   * A future-dated reading no longer pins the clock in the first place
   * (`advanceDataAge()` stores `min(date, now)`), so this is the defence for a
   * caller that bypasses that clock — and it is what keeps "age 0" from being
   * the only thing reported.
   */
  futureSkewMs: number;
  /** True when `futureSkewMs > 0`. Convenience over the numeric field. */
  futureDated: boolean;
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
  /**
   * The source-clock skew the accepted-reading clock is carrying, in ms (#308).
   * `advanceDataAge()` reports this separately from the clamped watermark, and
   * passing it here is what makes the watchdog's `futureDated` agree with
   * `carelink_reading_future_skew_seconds`. Omitted, it falls back to
   * measuring the raw timestamp, which is right for callers that keep the
   * unclamped value.
   */
  futureSkewMsOverride?: number,
): StaleDecision {
  if (lastSuccessTimestamp === null) {
    return {
      stale: null,
      elapsedMs: null,
      fetchAgeMs: null,
      readingAgeMs: null,
      futureSkewMs: 0,
      futureDated: false,
    };
  }
  const fetchAgeMs = Math.max(0, nowMs - lastSuccessTimestamp);
  const readingAgeMs =
    newestReadingTimestamp === null ? null : Math.max(0, nowMs - newestReadingTimestamp);
  // Defensive: a caller that hands over a raw future timestamp (bypassing
  // `advanceDataAge()`) still gets the fault surfaced rather than a bare 0.
  // It does NOT by itself set `stale`: a pump clock hours fast is a real, live
  // feed, and firing STALE on it would be the false positive the filter's 26 h
  // bound exists to avoid. The clock is clamped at its source instead.
  const futureSkewMs =
    typeof futureSkewMsOverride === 'number' && Number.isFinite(futureSkewMsOverride)
      ? Math.max(0, futureSkewMsOverride)
      : newestReadingTimestamp !== null && newestReadingTimestamp > nowMs
        ? newestReadingTimestamp - nowMs
        : 0;
  // The data is only as fresh as its OLDEST binding constraint. A fresh fetch
  // of a stale reading is a stale feed, and a fresh reading proves the fetch
  // path works, so neither half alone is sufficient.
  const elapsedMs =
    readingAgeMs === null ? fetchAgeMs : Math.max(fetchAgeMs, readingAgeMs);
  // Strictly greater, matching the pre-existing watchdog: exactly at the
  // threshold is not yet stale.
  return {
    stale: elapsedMs > staleThresholdMs,
    elapsedMs,
    fetchAgeMs,
    readingAgeMs,
    futureSkewMs,
    futureDated: futureSkewMs > 0,
  };
}

/**
 * Has the FEED recovered, as opposed to merely a fetch succeeding? (#309)
 *
 * A successful fetch is not a recovery on a reading-age stall — condition 3 is
 * "fetches succeed, readings do not arrive" — so clearing the notified flag on
 * one re-arms the alert for the very next poll. A recovery needs BOTH:
 *
 *   - nothing is stale any more (`stale === false`, not `null`: "never
 *     fetched successfully" is not an all-clear), AND
 *   - a reading has actually been seen (`readingAgeMs !== null`).
 *
 * The second clause matters: with no reading ever accepted, a fresh fetch makes
 * `decideStale` return `stale: false` (fetch age 0, reading unknown). That is
 * exactly the total-Nightscout-outage-after-restart shape — the flag must not
 * clear on it, or the one warning that describes the outage is lost while the
 * outage continues.
 */
export function feedRecovered(decision: StaleDecision): boolean {
  return decision.stale === false && decision.readingAgeMs !== null;
}

export type StaleAlertAction = 'none' | 'warn' | 'recover';

export interface StaleAlerter {
  /**
   * Feed one poll's decision through the one-shot flag.
   *
   * `warn` is returned at most once per stale period and `recover` once when
   * the feed genuinely recovers; the caller logs/post the webhook on `warn` and
   * logs (only) on `recover`.
   */
  poll(decision: StaleDecision): StaleAlertAction;
  /** Whether the flag is currently raised. */
  isNotified(): boolean;
  /** Reset for a fresh process (used by tests and by startup). */
  reset(): void;
}

/**
 * The `staleNotified` state machine, extracted from `main.ts` so the five-poll
 * reproducer is a test and not a code-reading exercise (#309).
 *
 * Pre-#309 the caller cleared the flag whenever the FETCH succeeded, i.e.
 * before the uploads and before the watchdog ran. Five polls of a frozen
 * reading with a fresh fetch therefore produced five warnings and five webhook
 * POSTs. With this, the first poll warns and the next four return `'none'`.
 */
export function createStaleAlerter(): StaleAlerter {
  let notified = false;
  return {
    poll(decision: StaleDecision): StaleAlertAction {
      if (decision.stale === null) return 'none';
      if (decision.stale) {
        if (notified) return 'none';
        notified = true;
        return 'warn';
      }
      // Not stale. Clear only on a genuine feed recovery, never on the mere
      // fact that this poll's fetch returned 200.
      if (notified && feedRecovered(decision)) {
        notified = false;
        return 'recover';
      }
      return 'none';
    },
    isNotified(): boolean {
      return notified;
    },
    reset(): void {
      notified = false;
    },
  };
}

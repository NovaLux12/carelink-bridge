import type { StaleDecision } from './stale-watchdog.js';

/**
 * What the watchdog SAYS, and when it re-arms.
 *
 * Both live here because both were wrong in the same way: they described the
 * pre-#236 world. `main.ts` cannot be imported by a test, so neither defect was
 * visible to the suite.
 *
 * ── DEFECT 1: the flag re-armed on every accepted fetch (#243) ──────────────
 *
 * `staleNotified` was reset inside the "fetch accepted" branch, on every poll.
 * That was harmless while staleness meant "the last fetch is old", because a
 * fresh fetch genuinely ended a stale period. Once #236 made staleness ALSO
 * mean "the newest reading is old", the two stopped agreeing: on the incident
 * shape — every fetch 200, readings 30 min old — each poll reset the flag and
 * `checkStale()` immediately re-fired it. "Once per stale period" became once
 * per poll: a warn line and a webhook POST every interval, ~180/hour.
 *
 * So the flag is cleared only when the reading age recovers. A fetch that
 * succeeds while the reading stays old has not ended anything.
 *
 * ── DEFECT 2: the message named the wrong cause (#243) ─────────────────────
 *
 * `elapsedMs` is now the OLDER of the fetch age and the reading age, so it is
 * usually the reading age — while the sentence asserted "no successful fetch".
 * An operator reading "no successful fetch for 30 min" during the 2 Dec
 * incident would have gone looking at connectivity, which had never been broken.
 * The webhook was worse: `since` was the last successful FETCH (20 s ago), so a
 * consumer was told the outage began twenty seconds earlier.
 *
 * The message therefore branches on which bound is actually binding.
 */

export interface StaleMessage {
  /** The human sentence for the warn line. */
  text: string;
  /** Whether this is a fetch-age stall or a reading-age stall. */
  cause: 'fetch' | 'reading';
  /** Epoch ms the outage should be dated from, for the webhook. */
  sinceMs: number | null;
}

function minutes(ms: number | null): number {
  return ms === null ? 0 : Math.round(ms / 60_000);
}

/**
 * Describe a stale decision.
 *
 * @param decision          from `decideStale()`
 * @param thresholdMs       the configured threshold, for the message
 * @param lastFetchMs       epoch ms of the last successful fetch
 * @param newestReadingMs   epoch ms of the newest reading the bridge holds
 */
export function describeStale(
  decision: StaleDecision,
  thresholdMs: number,
  lastFetchMs: number | null,
  newestReadingMs: number | null,
): StaleMessage {
  const fetchAge = decision.fetchAgeMs;
  const readingAge = decision.readingAgeMs;

  // The READING is the binding constraint when either there is no fetch to
  // blame, or the reading is the older of the two. Strictly greater, so a tie
  // reports the fetch — that is the cause an operator can act on first.
  const readingIsBinding =
    fetchAge === null || (readingAge !== null && readingAge > fetchAge);

  const thresholdMin = Math.round(thresholdMs / 60_000);

  if (readingIsBinding) {
    const age = minutes(readingAge);
    return {
      text:
        `STALE — newest reading is ${age} min old (threshold ${thresholdMin} min). ` +
        `Fetches are succeeding; CareLink has stopped publishing new data.`,
      cause: 'reading',
      // Date the outage from the reading, not the fetch: the fetch is recent by
      // definition on this branch, and sending it would tell a consumer the
      // outage began seconds ago.
      sinceMs: newestReadingMs,
    };
  }

  const age = minutes(fetchAge);
  return {
    text: `STALE — no successful fetch for ${age} min (threshold ${thresholdMin} min)`,
    cause: 'fetch',
    sinceMs: lastFetchMs,
  };
}

/**
 * Should the "stale" flag be cleared on this poll?
 *
 * Only when there is nothing stale left to report — never merely because a
 * fetch succeeded. See DEFECT 1 above.
 */
export function shouldClearStaleFlag(decision: StaleDecision): boolean {
  // `null` is "no opinion" (never fetched successfully), which is not a
  // recovery. `false` is a genuine all-clear.
  return decision.stale === false;
}

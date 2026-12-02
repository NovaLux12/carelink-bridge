/**
 * The stale webhook — extracted from `src/main.ts` so that what it SENDS can be
 * tested (#249).
 *
 * `main.ts` starts the poll loop on import, so no test can import it; the
 * consequence was that the only assertions about this webhook lived in
 * `test/stale-data.test.ts`, which called a `fetch` mock itself and asserted
 * that the mock it had just called had been called. The real payload —
 * `{ bridge: 'stale', since, threshold_ms }` — was asserted nowhere. That is
 * the same shape as `sleep()` and `decideStale()` before it: the code with an
 * external effect was the code nothing exercised.
 *
 * Two properties of this function are load-bearing and neither was visible:
 *
 * 1. THE PAYLOAD IS A CONTRACT. A consumer alerts on `bridge === 'stale'` and
 *    dates the outage from `since`. `since` must be an ISO-8601 string of the
 *    BINDING instant (see `describeStale` — the reading, not the fetch, on a
 *    reading-age stall, #243) and `threshold_ms` a number of milliseconds, not
 *    minutes. A silent change to any of those three keys breaks alerting with
 *    no failing test.
 *
 * 2. IT MUST NEVER REJECT. `checkStale()` calls it as `void fireStaleWebhook(...)`,
 *    deliberately — a dead webhook host must not stop the poll loop. Under
 *    Node 22 an unhandled rejection is fatal, so a throw escaping here would
 *    take down the bridge at exactly the moment it was already unhealthy.
 *    The `try`/`catch` is the guarantee, and it is now asserted rather than
 *    assumed.
 *
 * Extracted with parameters rather than reading `config` directly, so the
 * module stays unit-testable and the call site keeps the single config lookup.
 */

import * as logger from './logger.js';

export interface StaleWebhookPayload {
  /** Fixed discriminator a consumer routes on. */
  bridge: 'stale';
  /** ISO-8601 instant the outage is dated from (the binding constraint). */
  since: string;
  /** Threshold in MILLISECONDS — not minutes, which is how it is configured. */
  threshold_ms: number;
}

/**
 * Build the body the webhook posts.
 *
 * Split out from the request so the shape can be asserted without a network
 * stub, and so the `new Date(...).toISOString()` conversion — which can throw
 * `RangeError` on a non-finite input — is testable in isolation.
 */
export function buildStaleWebhookPayload(sinceMs: number, thresholdMs: number): StaleWebhookPayload {
  return {
    bridge: 'stale',
    since: new Date(sinceMs).toISOString(),
    threshold_ms: thresholdMs,
  };
}

/**
 * POST the stale notification.
 *
 * @param url         `STALE_WEBHOOK_URL`; unset means the feature is off and
 *                    this is a no-op, not an error.
 * @param sinceMs     epoch ms of the binding instant, from `describeStale()`.
 * @param thresholdMs the configured threshold, so the consumer can render the
 *                    same sentence the log line did.
 */
export async function fireStaleWebhook(
  url: string | undefined,
  sinceMs: number,
  thresholdMs: number,
): Promise<void> {
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildStaleWebhookPayload(sinceMs, thresholdMs)),
    });
    if (!res.ok) {
      logger.error(`Stale webhook returned ${res.status}`, { component: 'bridge', status: res.status });
    }
  } catch (err) {
    // Swallowed on purpose (see WHY THIS MUST NEVER REJECT above). A webhook
    // that is down is worth one error line, not a dead bridge.
    logger.error('Stale webhook failed', { component: 'bridge', error: (err as Error).message });
  }
}

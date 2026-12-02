/**
 * The stale webhook's PAYLOAD, tested against the real module (#249).
 *
 * ── WHAT THIS FILE USED TO BE ───────────────────────────────────────────────
 *
 * `test/stale-data.test.ts` imported nothing from `src/`. It recomputed
 * `elapsed = now - (now - 16min)` and asserted it was greater than the
 * threshold; it called a `fetch` mock itself and then asserted the mock had
 * been called; it re-implemented `staleNotified` as a local `let` and tested its
 * own copy. Seven green ticks, no import from the code under test, and
 * `fireStaleWebhook` — the function those tests claimed to cover — was
 * referenced by none of them. A rewrite of `checkStale()` could have stopped
 * firing the webhook entirely and the suite would have stayed green.
 *
 * ── WHAT WAS GENUINELY UNCOVERED ───────────────────────────────────────────
 *
 * The predicate (`decideStale`) and the sentence (`describeStale`,
 * `shouldClearStaleFlag`) are covered well by `stale-message.test.ts` and
 * `stale-gauge-tracks-watchdog.test.ts`; this file does not repeat them. The
 * hole was the layer between the message and the network:
 *
 *   POST https://…/webhook
 *   { "bridge": "stale", "since": "2026-12-02T09:15:01.123Z", "threshold_ms": 900000 }
 *
 * That body is a CONTRACT — a consumer routes on `bridge` and dates the outage
 * from `since` — and nothing asserted a single key of it. `since` must be the
 * BINDING instant (#243: the reading, not the fetch, on a reading-age stall),
 * serialised as ISO-8601 with milliseconds, and `threshold_ms` must be
 * milliseconds rather than the minutes the config is expressed in.
 *
 * `fireStaleWebhook` was also unreachable from a test: it lived inside
 * `src/main.ts`, which starts the poll loop on import. It now lives in
 * `src/stale-webhook.ts` — the same extraction as `sleep()`, `decideStale()`
 * and `retry-policy.ts` — so this file can exercise it with a stubbed `fetch`.
 *
 * ── NOT COVERED HERE ───────────────────────────────────────────────────────
 *
 * The graceful-shutdown tests that used to sit at the bottom of this file were
 * the same trick: a local `shuttingDown` flag, a local `handler`, and an
 * assertion that the local flag changed. `handleShutdown()` in `main.ts` is
 * still trapped there — importing `main.ts` runs the loop — so it remains
 * untested. Deleting the two fake tests loses no coverage (there was none); it
 * stops the suite from reporting coverage that does not exist. Extracting it is
 * a separate change, because it owns `process.exit`, the 10 s force timer and
 * the observe-server handle.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildStaleWebhookPayload, fireStaleWebhook } from '../src/stale-webhook.js';

const WEBHOOK = 'https://example.com/webhook';
const THRESH_MS = 15 * 60_000;

/** The incident instant, with milliseconds that a format change would drop. */
const SINCE_MS = Date.parse('2026-12-02T09:15:01.123Z');

function stubFetch(response: { ok: boolean; status: number } = { ok: true, status: 200 }) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the stale webhook payload is a fixed contract (#249)', () => {
  it('carries exactly bridge, since and threshold_ms', () => {
    // Exact shape, not `objectContaining`: adding a field silently is a
    // contract change, and a consumer that switches on the body should see it.
    expect(Object.keys(buildStaleWebhookPayload(SINCE_MS, THRESH_MS)).sort()).toEqual([
      'bridge',
      'since',
      'threshold_ms',
    ]);
  });

  it('dates the outage from the binding instant, ISO-8601, milliseconds intact', () => {
    const body = buildStaleWebhookPayload(SINCE_MS, THRESH_MS);
    expect(body.since).toBe('2026-12-02T09:15:01.123Z');
    // The round trip is the assertion that matters: a consumer that parses
    // `since` must land on the same millisecond the watchdog measured.
    expect(Date.parse(body.since)).toBe(SINCE_MS);
  });

  it('sends the threshold in MILLISECONDS, matching the config it comes from', () => {
    // `STALE_THRESHOLD_MINUTES=15` becomes 900000 ms in config. Sending 15 here
    // would make every consumer render the outage as seconds old.
    expect(buildStaleWebhookPayload(SINCE_MS, THRESH_MS).threshold_ms).toBe(900_000);
    expect(typeof buildStaleWebhookPayload(SINCE_MS, THRESH_MS).threshold_ms).toBe('number');
  });

  it('honours a caller-supplied threshold rather than a baked-in default', () => {
    const custom = 2 * 60_000;
    expect(buildStaleWebhookPayload(SINCE_MS, custom).threshold_ms).toBe(custom);
  });
});

describe('fireStaleWebhook posts that payload (#249)', () => {
  it('POSTs JSON to the configured URL', async () => {
    const fetchMock = stubFetch();

    await fireStaleWebhook(WEBHOOK, SINCE_MS, THRESH_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(WEBHOOK);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    // A string, because a raw object as `body` is serialised as
    // "[object Object]" by fetch — the webhook would receive noise.
    expect(typeof init.body).toBe('string');
  });

  it('sends the built payload as the request body', async () => {
    const fetchMock = stubFetch();

    await fireStaleWebhook(WEBHOOK, SINCE_MS, THRESH_MS);

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      bridge: 'stale',
      since: '2026-12-02T09:15:01.123Z',
      threshold_ms: THRESH_MS,
    });
  });

  it('does nothing at all when no webhook is configured', async () => {
    // `STALE_WEBHOOK_URL` is optional. An unconfigured bridge must not attempt
    // — or log — a request to `undefined`.
    const fetchMock = stubFetch();

    await fireStaleWebhook(undefined, SINCE_MS, THRESH_MS);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves when the webhook answers non-2xx', async () => {
    const fetchMock = stubFetch({ ok: false, status: 503 });

    // The error is logged, not thrown: `checkStale()` calls this with `void`.
    await expect(fireStaleWebhook(WEBHOOK, SINCE_MS, THRESH_MS)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves when the network itself fails', async () => {
    // THE ONE THAT COULD KILL THE BRIDGE. `checkStale()` calls
    // `void fireStaleWebhook(...)`, and Node 22 treats an unhandled rejection
    // as fatal — so a DNS failure or reset here would terminate the poll loop
    // at exactly the moment it was already unhealthy (#249).
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fireStaleWebhook(WEBHOOK, SINCE_MS, THRESH_MS)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

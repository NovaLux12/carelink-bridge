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

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStaleWebhookPayload, fireStaleWebhook } from '../src/stale-webhook.js';
import { createStaleAlerter, decideStale, feedRecovered } from '../src/stale-watchdog.js';
import { describeStale } from '../src/stale-message.js';
import { advanceDataAge, type DataAgeClock } from '../src/data-age.js';
import {
  defaultState,
  loadPersistentState,
  savePersistentState,
} from '../src/persistent-state.js';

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

/**
 * #311: the accepted-reading watermark must survive a restart.
 *
 * The in-memory clock (`metrics.newestReadingTimestampMs`) starts at null. A
 * restart during a Nightscout write outage therefore reset the data-age clock
 * to "never seen": every later poll fetched successfully (so
 * `lastSuccessTimestamp` advanced), every upload failed, and `decideStale()`
 * saw a null reading age and compared only the fetch age — `carelink_stale 0`,
 * `/healthz ok`, `carelink_data_age_seconds -1` for as long as the outage
 * lasted.
 *
 * This is a genuine two-run test: run 1 writes one state.json, run 2 loads that
 * same file — the only channel between them, exactly as across a process
 * restart.
 */
describe('the reading watermark survives a restart (#311)', () => {
  const START_OF_RESTART = Date.parse('2026-12-02T12:00:00Z');
  let dir: string;
  let stateFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-watermark-'));
    stateFile = path.join(dir, 'state.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('run 2 reports STALE after a restart with every Nightscout write failing', () => {
    const THRESH = 15 * 60_000;
    const START = Date.parse('2026-12-02T10:00:00Z');
    const LAST_ACCEPTED = START - 60 * 60_000; // the graph went flat an hour ago

    // ── RUN 1: last successful upload, then the process dies ──────────────
    const run1Clock = advanceDataAge(
      { newestAcceptedReadingMs: null },
      [{ date: LAST_ACCEPTED }],
      true,
      LAST_ACCEPTED,
    );
    savePersistentState(stateFile, {
      ...defaultState(),
      lastSuccessTimestamp: START,
      newestAcceptedReadingTimestamp: run1Clock.newestAcceptedReadingMs,
    });

    // ── RUN 2: restart. Writes all fail; only a fetch succeeds. ────────────
    const restored = loadPersistentState(stateFile, START + 60_000);
    expect(restored.newestAcceptedReadingTimestamp).toBe(LAST_ACCEPTED);

    // What the restarted process seeds its data-age clock with.
    const run2Clock: DataAgeClock = {
      newestAcceptedReadingMs: restored.newestAcceptedReadingTimestamp ?? null,
    };
    // Ten minutes of polls: each fetch succeeds, no batch is ever accepted.
    let clock = run2Clock;
    for (let poll = 0; poll < 3; poll++) {
      const now = START + 60_000 + poll * 300_000;
      clock = advanceDataAge(clock, [], true, now);
      const d = decideStale(now, now, THRESH, clock.newestAcceptedReadingMs);
      expect(d.stale, `poll ${poll + 1} must be stale`).toBe(true);
      expect(d.elapsedMs).toBeGreaterThan(THRESH);
    }

    // And the state a later save writes keeps the watermark, so a second
    // restart does not reset it again.
    savePersistentState(stateFile, { ...restored, lastSuccessTimestamp: START + 60_000 });
    expect(loadPersistentState(stateFile, START + 120_000).newestAcceptedReadingTimestamp).toBe(
      LAST_ACCEPTED,
    );
  });

  it('pre-#311 shape: with no persisted watermark, run 2 sees a null reading age', () => {
    // Pins WHY the field is needed, not just that it round-trips: a state.json
    // without it restores null, and a null reading age means the watchdog
    // compares only the fetch age — healthy, forever, while uploads fail.
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      lastSuccessTimestamp: START_OF_RESTART,
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
      lastRefreshTokenUse: null,
      nextScheduledRefresh: null,
    }));
    const restored = loadPersistentState(stateFile, START_OF_RESTART + 60_000);
    expect(restored.newestAcceptedReadingTimestamp).toBeNull();
    const d = decideStale(START_OF_RESTART, START_OF_RESTART + 60_000, 15 * 60_000, restored.newestAcceptedReadingTimestamp);
    expect(d.stale).toBe(false);
    expect(d.readingAgeMs).toBeNull();
  });
});

/**
 * #309: five polls of a fresh fetch with a frozen reading must produce ONE
 * warning and ONE webhook — not five.
 *
 * The defect was in `main.ts`: `staleNotified = false` ran on every successful
 * fetch, BEFORE the uploads, so a reading-age stall (fetch 200, readings 30 min
 * old) re-armed the alert on every poll and `checkStale()` immediately re-fired
 * it. `shouldClearStaleFlag()` — the #243 fix — only governed the recovery
 * branch inside `checkStale()`, which the unconditional reset had already made
 * unreachable on this path.
 *
 * The state machine now lives in `createStaleAlerter()` (src/stale-watchdog.ts),
 * so this is a test of the real logic rather than a re-implementation of it.
 * `main.ts` still owns the loop and cannot be imported; the exact call sites
 * the `main.ts` owner must add are in the issue handover.
 */
describe('a reading-age stall alerts once, not once per poll (#309)', () => {
  const POLL_MS = 300_000;
  const FROZEN_READING_AGE_MS = 30 * 60_000;
  const START = Date.parse('2026-12-02T09:15:01.123Z');

  it('produce one warn and one webhook across five polls of a frozen feed', async () => {
    const fetchMock = stubFetch();
    const alerter = createStaleAlerter();
    const actions: string[] = [];

    for (let poll = 0; poll < 5; poll++) {
      const now = START + poll * POLL_MS;
      // Every fetch succeeded 20 s ago; the newest reading never moves. This is
      // condition 3 from stale-watchdog.ts — the measured 2 Dec shape.
      const decision = decideStale(now - 20_000, now, THRESH_MS, now - FROZEN_READING_AGE_MS);
      const action = alerter.poll(decision);
      actions.push(action);
      if (action === 'warn') {
        const msg = describeStale(decision, THRESH_MS, now - 20_000, now - FROZEN_READING_AGE_MS);
        if (msg.sinceMs !== null) {
          await fireStaleWebhook(WEBHOOK, msg.sinceMs, THRESH_MS);
        }
      }
    }

    // Exactly one warning in five polls. Pre-fix the flag was cleared by each
    // successful fetch and this was ['warn','warn','warn','warn','warn'].
    expect(actions).toEqual(['warn', 'none', 'none', 'none', 'none']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    // The webhook dates the outage from the READING, and it is the first poll's
    // reading instant — not the most recent poll's fetch.
    expect(body.since).toBe(new Date(START - FROZEN_READING_AGE_MS).toISOString());
  });

  it('re-arms exactly once when the feed actually recovers, and stays quiet after', () => {
    const alerter = createStaleAlerter();
    const stale = decideStale(START - 20_000, START, THRESH_MS, START - FROZEN_READING_AGE_MS);
    expect(alerter.poll(stale)).toBe('warn');
    expect(alerter.poll(stale)).toBe('none');

    // A new reading arrives: this is a recovery.
    const recovered = decideStale(START, START + POLL_MS, THRESH_MS, START + POLL_MS - 60_000);
    expect(alerter.poll(recovered)).toBe('recover');
    expect(alerter.isNotified()).toBe(false);

    // And a later stall warns again — the flag is not stuck.
    const later = START + 2 * POLL_MS;
    const staleAgain = decideStale(later - 10_000, later, THRESH_MS, later - FROZEN_READING_AGE_MS);
    expect(alerter.poll(staleAgain)).toBe('warn');
  });

  it('does not clear the flag on a fresh fetch with no reading at all (#311 shape)', () => {
    // Fetch age 0, reading unknown => decideStale says stale:false. Reading that
    // as a recovery is what silences the one alert that describes a total
    // Nightscout outage after a restart.
    const alerter = createStaleAlerter();
    const stale = decideStale(START - 20_000, START, THRESH_MS, START - FROZEN_READING_AGE_MS);
    expect(alerter.poll(stale)).toBe('warn');

    const fetchOnly = decideStale(START + POLL_MS, START + POLL_MS, THRESH_MS, null);
    expect(fetchOnly.stale).toBe(false);
    expect(feedRecovered(fetchOnly)).toBe(false);
    expect(alerter.poll(fetchOnly)).toBe('none');
    expect(alerter.isNotified()).toBe(true);
  });
});

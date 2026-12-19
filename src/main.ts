import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load environment variables
dotenv.config();
import { loadConfig } from './config.js';
import { CareLinkClient } from './carelink/client.js';
import { transform } from './transform/index.js';
import { makeRecencyFilter, MAX_FUTURE_SKEW_MS, DEFAULT_FORWARD_WINDOW_MS } from './filter.js';
import { uploadWithEcho } from './nightscout/upload.js';
import {
  makeRefusedAlarmPublisher,
  suspendLevelAfterDelivery,
  selectAccepted,
  sgvSignature,
  deviceStatusSignature,
  deviceStatusContentSignature,
  includeOnContentChange,
  stripTrendOnEmptyNewestSlot,
} from './poll-cycle.js';
import { classifyPayloadShape } from './payload-shape.js';
import { decideStale, createStaleAlerter } from './stale-watchdog.js';
import { sleep } from './sleep.js';
import { describeStale } from './stale-message.js';
import { fireStaleWebhook } from './stale-webhook.js';
import { advanceDataAge } from './data-age.js';
import { createShutdown, DEFAULT_BACKSTOP_MS } from './shutdown.js';
import * as logger from './logger.js';
import * as metrics from './metrics.js';
import type { UploadEndpoint } from './metrics.js';
import type { Server } from 'node:http';
import { startObserveServer } from './observe-server.js';
import { login, loginDataFile, LoginRequiresHumanError } from './login.js';
import { loadPersistentState, savePersistentState, type PersistentState } from './persistent-state.js';
import { mergeKnownUnpairedIds } from './transform/treatments.js';
import type { NightscoutSGVEntry, NightscoutDeviceStatus } from './types/nightscout.js';

const config = loadConfig();
logger.setVerbose(config.verbose);
logger.setLogFormat(config.logFormat);

// Persistent state (issue #9 item 4): survives restarts, mode 0600.
// Default sits next to logindata.json; override with CARELINK_STATE_FILE.
// `loginDataFile()` is called here, after `dotenv.config()` above, so a
// CARELINK_LOGINDATA_FILE set in .env moves BOTH files to the same directory
// (e.g. a container volume) rather than sending state.json somewhere else.
const STATE_FILE = config.stateFile || path.join(path.dirname(loginDataFile()), 'state.json');
const persisted: PersistentState = loadPersistentState(STATE_FILE);
if (persisted.lastSuccessTimestamp !== null) {
  logger.info(`Restored last success: ${new Date(persisted.lastSuccessTimestamp).toISOString()}`, { component: 'state' });
}
if (persisted.consecutiveFailures > 0) {
  logger.info(`Restored circuit state: ${persisted.consecutiveFailures} consecutive failures`, { component: 'state' });
}

const client = new CareLinkClient({
  username: config.username,
  password: config.password,
  patientId: config.patientId,
  countryCode: config.countryCode,
  lang: config.language,
  circuitThreshold: config.circuitThreshold,
  circuitCooldownMs: config.circuitCooldownMs,
});
client.restoreCircuitState(persisted);
client.setRefreshTracking(persisted.lastRefreshTokenUse, persisted.nextScheduledRefresh);

// Restore the accepted-reading watermark (#311). Without this a restart during
// a Nightscout write outage puts the data-age clock back to "never seen" and
// /healthz reports ok while no glucose has reached Nightscout for hours.
const restoredWatermark = persisted.newestAcceptedReadingTimestamp;
if (typeof restoredWatermark === 'number' && Number.isFinite(restoredWatermark)) {
  metrics.setNewestReading(restoredWatermark);
  logger.info(`Restored data-age watermark: ${new Date(restoredWatermark).toISOString()}`, { component: 'state' });
}

const baseUrl = config.nsBaseUrl || ('https://' + config.nsHost);
const entriesUrl = baseUrl + '/api/v1/entries.json';
const devicestatusUrl = baseUrl + '/api/v1/devicestatus.json';
const treatmentsUrl = baseUrl + '/api/v1/treatments.json';

const filterSgvs = makeRecencyFilter<NightscoutSGVEntry>(item => item.date, {
  label: 'sgv',
});
const filterDeviceStatus = makeRecencyFilter<NightscoutDeviceStatus>(
  item => new Date(item.created_at).getTime(),
  {
    label: 'devicestatus',
    // #320, the structural half. `created_at` derives only from the device
    // clock, so a CHANGED alarm at an unchanged clock used to compare equal to
    // the row already sent and be suppressed. Giving the filter a content
    // component makes "same instant, different row" a first-class case rather
    // than something bolted on outside it.
    //
    // The key is the row's own deterministic _id plus the alarm, both of which
    // are stable for a given row and change when the alarm does. It must NOT
    // include anything computed per poll (a fetch time, a request id) or the
    // filter becomes a pass-through.
    contentKey: item => `${item._id ?? ''}|${deviceStatusContentSignature(item)}`,
  },
);

// --- Stale-data tracking (seeded from persistent state) ---
let lastSuccessTimestamp: number | null = persisted.lastSuccessTimestamp;
// The one-shot stale flag lives in the extracted state machine (#309), so the
// alert fires once per outage instead of once per successful fetch.
const staleAlerter = createStaleAlerter();

// Low-glucose-suspend level across polls. `LOW_GLUCOSE_SUSPENDED` markers
// re-assert the pump's state on every fetch, so publishing the level as if it
// were an edge wrote 74 notes for 5 real episodes (measured 2026-11-29). The
// level is carried here — and in state.json, so a restart cannot manufacture an
// onset for an episode already in progress.
let suspended: boolean | null = persisted.suspended ?? null;

// #358: unpaired MEAL treatment identifiers remembered across polls/restarts,
// so a standalone meal row is not re-held indefinitely after a restart. Seeded
// from state.json; bounded by mergeKnownUnpairedIds().
let knownUnpairedIds: string[] = Array.isArray(persisted.knownUnpairedIds)
  ? persisted.knownUnpairedIds
  : [];
let knownEmittedUnpairedIds: string[] = Array.isArray(persisted.emittedUnpairedIds)
  ? persisted.emittedUnpairedIds
  : [];

// #320: the last devicestatus CONTENT signature actually delivered. The recency
// filter keys on `created_at` alone, so a changed alarm at a frozen device clock
// looks identical to the row already sent; this notices the difference.
// In-memory only, deliberately: a restart re-offers everything, which Nightscout
// upserts on `_id`.
let lastDeviceStatusContent: string | null = null;

function persistState(): void {
  try {
    savePersistentState(STATE_FILE, {
      version: persisted.version,
      lastSuccessTimestamp,
      consecutiveFailures: client.getConsecutiveFailures(),
      circuitOpenUntil: client.getCircuitOpenUntil(),
      lastRefreshTokenUse: client.getLastRefreshAt(),
      nextScheduledRefresh: client.getNextScheduledRefresh(),
      // The LGS level as last observed, so a restart mid-episode does not
      // re-emit an onset note (#204).
      suspended,
      // Identifiers of unpaired meal rows seen so far (#358).
      knownUnpairedIds,
      // Standalone carb rows already emitted under the deferral flow.
      emittedUnpairedIds: knownEmittedUnpairedIds,
      // The watermark Nightscout last accepted (#311), so a restart during a
      // write outage keeps the data-age clock instead of reporting healthy.
      newestAcceptedReadingTimestamp: metrics.getSnapshot().newestReadingTimestampMs,
    });
  } catch (err) {
    // State is best-effort — a disk failure here must never break the loop.
    logger.error('Failed to persist state.json', { component: 'state', error: (err as Error).message });
  }
}

// The stale webhook lives in ./stale-webhook.ts so its PAYLOAD — the contract a
// consumer alerts on — is exercised by a test instead of being asserted nowhere
// (#249). `main.ts` is unimportable, so it cannot test it here.

function checkStale(): void {
  // Pass the newest reading as well as the last fetch. Without it the watchdog
  // measured only whether polling worked, and a bridge fetching happily while
  // CareLink published nothing read healthy — measured 2026-12-02, ~1700
  // successful polls, no new SGV for 30 min, `carelink_stale` 0 throughout.
  const decision = decideStale(
    lastSuccessTimestamp,
    Date.now(),
    config.staleThresholdMs,
    metrics.getSnapshot().newestReadingTimestampMs,
    metrics.readingFutureSkewMs(),
  );
  if (decision.stale === null) return;

  // Track the gauge off the same decision the watchdog uses, not just off the
  // stale-payload branch. Without this, a bridge whose every fetch is failing
  // (circuit open, network dead, auth broken) fires the STALE warning while
  // carelink_stale still reads 0 — the gauge would report "fine" in exactly the
  // situation it exists to flag.
  metrics.setStale(decision.stale);

  const action = staleAlerter.poll(decision);
  if (action === 'warn') {
    // The message branches on which age is actually binding (#243). Before,
    // it always said "no successful fetch" — which on a reading-age stall is
    // both false and misleading, because the fetches are succeeding.
    const msg = describeStale(
      decision,
      config.staleThresholdMs,
      lastSuccessTimestamp,
      metrics.getSnapshot().newestReadingTimestampMs,
    );
    logger.warn(msg.text, { component: 'bridge', cause: msg.cause });
    // `since` is dated from the binding constraint, not always from the last
    // successful fetch. Sending the fetch time on a reading-age stall told a
    // webhook consumer the outage began seconds ago.
    if (msg.sinceMs !== null) {
      // #317: the promise must be HELD, not just started. `void` here meant an
      // in-flight STALE POST at stop time was dropped by `exit(0)` — the one
      // alert that matters most, lost at the one moment it is most likely.
      // `track` registers it with the shutdown controller's drain.
      shutdown.track(fireStaleWebhook(config.staleWebhookUrl, msg.sinceMs, config.staleThresholdMs));
    }
  } else if (action === 'recover') {
    // Recovered — the FEED recovered, which on a reading-age stall means a new
    // reading arrived, not that a fetch succeeded.
    logger.info('Recovered — the feed is current again', { component: 'bridge' });
  }
}

// --- Opt-in observability server (issue #10 item 2): loopback-only /healthz + /metrics.
// Disabled by default (CARELINK_METRICS_PORT unset/0) so the bridge still opens
// no inbound port unless the operator asks for it.
let observeServer: Server | null = null;
if (config.metricsPort > 0) {
  observeServer = startObserveServer({
    port: config.metricsPort,
    getStatus: () => {
      const circuitOpen = client.isCircuitOpen();
      metrics.setCircuitOpen(circuitOpen);
      // #370: a frozen-but-reachable upstream is its own verdict, not
      // `degraded`. Passing the tracker's state here is what makes
      // /healthz distinguish "CareLink stopped publishing" (upstream-stale,
      // breaker closed, polling at full rate) from "the bridge cannot reach
      // CareLink" (degraded, breaker open). Omitting it restores the
      // conflation this field exists to end.
      const freeze = client.getFreezeState();
      metrics.setFreezeState(freeze);
      return {
        lastSuccessTimestamp,
        consecutiveFailures: client.getConsecutiveFailures(),
        circuitOpen,
        upstreamStale: client.isUpstreamStale(),
        freezeConsecutiveStale: freeze.consecutiveStale,
        freezeEpisodes: freeze.episodes,
        freezeMaxAgeMinutes: freeze.maxAgeMinutes,
        // The caller's real threshold, so a CARELINK_STALE_THRESHOLD_MINUTES
        // override is honoured here too. Omitting it would silently restore the
        // pre-#134 behaviour where stale data read as healthy.
        staleThresholdMs: config.staleThresholdMs,
        // The guard that was missing. Without this, `carelink_stale` and
        // `/healthz` both measured "did polling succeed", so on 2026-12-02 the
        // bridge reported healthy for 30 min while no new reading arrived.
        newestReadingTimestamp: metrics.getSnapshot().newestReadingTimestampMs,
        // #308: a reading dated in the FUTURE yields a negative age that clamps
        // to zero, so `/healthz` used to report a perfectly fresh feed for one
        // the gauge and watchdog both knew was unmeasurable. Reporting the skew
        // lets the verdict go `degraded` instead of a false `ok`.
        futureSkewMs: metrics.readingFutureSkewMs(),
      };
    },
  });
}

// --- Graceful termination ---
//
// The controller lives in ./shutdown.ts so its state machine can be tested;
// `main.ts` starts the loop on import and cannot be. The division of labour is
// the fix (#279): a SIGNAL only requests the stop, and the LOOP finishing is
// what exits. The old code exited on the signal and truncated whatever was in
// flight — a Nightscout POST can take 30 s, systemd allows 15.
const shutdown = createShutdown(
  {
    onSignal: (signal) => {
      logger.info(`Received ${signal} — finishing the current poll (max ${DEFAULT_BACKSTOP_MS / 1000}s)`, {
        component: 'bridge',
        signal,
      });
      // Wake `sleep()` so an idle loop notices immediately. Without this the
      // stop waits up to the full poll interval (300 s) — see the note on
      // `abortSignal`. systemd's TimeoutStopSec is now 90 s: the backstop is
      // 60 s, which must exceed a 30 s Nightscout POST plus a 15 s fetch (#317).
      abortSignal.aborted = true;
    },
    onForced: (reason) =>
      logger.error(
        reason === 'second-signal'
          ? 'Received a second signal — forcing exit'
          : 'Graceful stop timed out — forcing exit',
        { component: 'bridge', reason },
      ),
    onStopAccepting: () => {
      if (observeServer) {
        observeServer.close();
        observeServer = null;
      }
    },
  },
  { exit: (code) => process.exit(code) },
);

/** The loop's own condition. */
function isShuttingDown(): boolean {
  return shutdown.isShuttingDown();
}

/**
 * Wakes `sleep()` early when a stop is requested (#279).
 *
 * Read-only for the loop; written only by `onSignal` below.
 */
let abortSignal: { aborted: boolean } = { aborted: false };

process.on('SIGTERM', () => shutdown.signal('SIGTERM'));
process.on('SIGINT', () => shutdown.signal('SIGINT'));

// --- Core loop ---
// `sleep()` lives in ./sleep.ts so it can be tested; importing this file starts
// the loop, which is why nothing here is unit-testable directly.

async function uploadIfNew<T>(
  items: T[],
  endpoint: string,
  keyOf: (row: T) => string,
): Promise<{ ok: boolean; accepted: T[] }> {
  if (items.length === 0) {
    logger.log('No new items for', endpoint);
    // Nothing to send is not a failure: there is nothing to retry.
    return { ok: true, accepted: [] };
  }
  try {
    const { stored, echoed } = await uploadWithEcho(items, endpoint, config.nsSecret);
    // Derive the metric label from the endpoint we actually posted to. The
    // previous shape was a two-way `entries` / not-`entries` test, so treatments
    // were counted as devicestatus the moment they became a third target.
    const kind: UploadEndpoint = endpoint.includes('entries')
      ? 'entries'
      : endpoint.includes('treatments')
        ? 'treatments'
        : 'devicestatus';
    metrics.incUpload(kind, stored);
    // What the count means, precisely.
    //
    // CORRECTED 2026-11-13: this used to say "Report what was STORED, not what
    // was sent" and treat a gap as evidence of dedup. That was wrong.
    // Nightscout's POST response is the request ECHOED back, not the stored set
    // — `lib/server/treatments.js:163` returns `objOrArray`,
    // `devicestatus.js:159,170` returns `statuses` including the re-sent copies
    // it did not insert, and `entries` returns `docs`. So `stored` equals
    // `items.length` in the normal case.
    //
    // CORRECTED AGAIN (#316): the gap branch is not merely accounting. A short
    // echo is a shorter, non-empty array, which `upload()` returns normally by
    // design — so the caller must commit exactly the rows the server echoed,
    // and re-offer the rest. `selectAccepted` does that by identity, because a
    // count cannot say WHICH rows came back.
    const accepted = selectAccepted(items, echoed, keyOf as (row: unknown) => string);
    if (stored !== items.length) {
      logger.info(
        'Nightscout accepted ' + stored + ' of ' + items.length + ' item(s) in the ' +
          'response — the remainder were dropped server-side and will be re-offered',
        { endpoint, sent: items.length, accepted: stored, reoffer: items.length - stored },
      );
    } else {
      logger.info('Upload accepted', { endpoint, count: stored });
    }
    return { ok: true, accepted };
  } catch (err) {
    // Continue even if Nightscout can't be reached, but COUNT it. Before this
    // the failure existed only as a log line, so a Nightscout that had started
    // rejecting every write was invisible on any dashboard — the upload counter
    // only ever incremented on success.
    const reason = metrics.classifyUploadFailure(err);
    metrics.incUploadFailure(
      endpoint.includes('entries')
        ? 'entries'
        : endpoint.includes('treatments')
          ? 'treatments'
          : 'devicestatus',
      reason,
    );
    logger.error('Upload failed', { endpoint, reason, error: (err as Error).message });
    // The caller must NOT commit these to the recency filter: a failed POST
    // used to lose the batch permanently (issue #212).
    return { ok: false, accepted: [] };
  }
}

/**
 * Publish the alarm carried by a payload the staleness gate REFUSED (#321).
 *
 * The gate exists to stop publishing READINGS whose clock is frozen; it is not a
 * statement that the pump is fine. `transform()` returns before
 * `deviceStatusEntry()` — the only caller of `evaluateLastAlarm()` — so a code-24
 * "STOP USING PUMP" on a 30-minute-old data clock produced no `[LastAlarm]` line
 * and no annotation at all. Measured: the generic `Stale CareLink data … payload
 * refused` WARN appeared, the pump-specific line did not.
 *
 * The state machine (log once per alarm occurrence, annotate, retry on a failed
 * POST) lives in `poll-cycle.ts` so it can be tested; this only supplies the
 * transport. The stale verdict is untouched — both are reported.
 */
const publishRefusedAlarm = makeRefusedAlarmPublisher({
  upload: async (row) => (await uploadIfNew([row], devicestatusUrl, (r) => r._id)).ok,
});

async function requestLoop(): Promise<void> {
  // ⚠ THIS FLAG MUST BE SET ON A STOP REQUEST (#279).
  //
  // It was created here and read by `sleep()`, but nothing ever set it — so a
  // signal arriving during the inter-poll delay left the loop sleeping for the
  // full interval (300 s by default) before it noticed the stop. At the time
  // TimeoutStopSec was 15 s, so the process was SIGKILLed long before then and
  // the "graceful" path never ran at all. (It is 90 s now, against a 60 s
  // backstop — see src/shutdown.ts — but a 300 s sleep would still outlast it.)
  //
  // Hoisted to module scope so the signal handler can reach it; the loop is the
  // only reader, and it only ever reads.
  abortSignal = { aborted: false };

  while (!isShuttingDown()) {
    const t0 = Date.now();
    try {
      const data = await client.fetch();

      // Name the failure. A wrapped v12/v13 `{metadata, patientData}` envelope
      // has content and passes `hasPayload()` in client.ts, so calling it
      // "empty or invalid" sent the reader looking for a dead vendor endpoint
      // when the real condition was an unwrap missing on this route (#260).
      const shape = classifyPayloadShape(data);
      if (shape !== 'ok') {
        metrics.incFetch('failure');
        metrics.observeFetchDuration(Date.now() - t0);
        // #370: the client ended any freeze episode on this path; sync the
        // counters now so /metrics does not lag until the next poll/scrape.
        metrics.setFreezeState(client.getFreezeState());
        if (shape === 'wrapped-envelope') {
          logger.warn(
            'Unrecognised payload envelope from CareLink — top-level {metadata, patientData} was not unwrapped on this route',
            { component: 'bridge', shape, keys: Object.keys(data || {}).length },
          );
        } else {
          logger.warn('Empty or invalid data from CareLink', { component: 'bridge', keys: Object.keys(data || {}).length });
        }
        // client.fetch() recorded a breaker failure and returned rather than
        // throwing (#315). Persist it now: the open-circuit catch on a later
        // poll is not guaranteed if the supervisor restarts first.
        persistState();
      } else {
        const transformed = transform(data, config.sgvLimit, {
          suspendedPreviously: suspended,
          // Passing the array (even empty) enables #358 one-poll deferral of
          // standalone MEAL rows; bolus rows still emit immediately;
          // emittedUnpairedIds lets a later paired bolus avoid republishing
          // carbs already written under the meal id.
          knownUnpairedIds,
          emittedUnpairedIds: knownEmittedUnpairedIds,
        });

        if (transformed.stale) {
          // CareLink answered 200 with data that is older than the threshold.
          // Count it honestly and do NOT advance the success clock: resetting
          // lastSuccessTimestamp / the stale flag here is what made the stale
          // watchdog unable to fire for the case it was built for.
          //
          // #370: this is the frozen-but-reachable condition, counted as
          // `stale`, not `failure`. The client no longer feeds it to the
          // breaker (see client.ts), so consecutiveFailures stays 0 through a
          // freeze and /healthz can say upstream-stale instead of degraded.
          // The refusal and the alarm publication below are unchanged.
          metrics.incFetch('stale');
          metrics.observeFetchDuration(Date.now() - t0);
          metrics.setCircuitOpen(client.isCircuitOpen());
          metrics.setFreezeState(client.getFreezeState());
          metrics.setStale(true);
          // Keep state.json in step with the breaker (which a freeze no
          // longer moves, but an unusable-body poll still does).
          persistState();
          // #321: the stale verdict is about the READINGS, not the pump.
          // `transform()` returns before `deviceStatusEntry()`, which is the
          // only caller of `evaluateLastAlarm()`, so a fresh critical alarm on a
          // frozen data clock used to be neither logged nor annotated. Do both
          // here, ALONGSIDE the stale verdict — never instead of it.
          await publishRefusedAlarm(data);
          checkStale();
          if (isShuttingDown()) break;
          await sleep(config.interval, abortSignal);
          continue;
        }

        metrics.incFetch('success');
        metrics.setLastSuccess(Date.now());
        metrics.observeFetchDuration(Date.now() - t0);
        // #370: sync freeze counters so a completed episode is reflected in
        // /metrics immediately, not only on the next /healthz scrape.
        metrics.setFreezeState(client.getFreezeState());

        // Advance the suspend level only AFTER delivery (#310) — see the note
        // at the assignment below. A payload with no LGS marker reports `null`
        // ("learned nothing"), and writing that through would look like a
        // resume and manufacture an onset on the next poll.

        // #313: apply the guard to the TRANSFORM's entries, before the recency
        // filter — the arrow is on `transform()`'s last entry, and the filter
        // drops already-forwarded readings, so filtering first could hand this
        // a different array than the one the arrow was merged into.
        const newSgvs = filterSgvs(
          stripTrendOnEmptyNewestSlot(transformed.entries, data),
        );
        // #320: the devicestatus filter keys on `created_at`, which derives only
        // from the device clock — so a CHANGED alarm at a frozen clock compares
        // equal to the row already sent and is suppressed. Offer the payload's
        // rows whenever their CONTENT (clock + alarm) differs from last time.
        const contentDecision = includeOnContentChange(
          filterDeviceStatus(transformed.devicestatus),
          transformed.devicestatus,
          deviceStatusContentSignature,
          lastDeviceStatusContent,
          // Same window the filter applies. A content override must never
          // resurrect a row the filter rejected as unplottable (too old, or a
          // clock fault beyond the future bound).
          (row) => {
            const t = new Date(row.created_at).getTime();
            const now = Date.now();
            return (
              Number.isFinite(t) && t >= now - DEFAULT_FORWARD_WINDOW_MS && t <= now + MAX_FUTURE_SKEW_MS
            );
          },
        );
        const newDeviceStatuses = contentDecision.rows;
        const nextDeviceStatusContent = contentDecision.signature;
        // Treatments carry a deterministic _id (see transform/treatments.ts), so
        // Nightscout's own _id dedup makes a re-post an UPDATE rather than a
        // duplicate. No local filter is applied: a marker we already sent must
        // still be sent while it is in CareLink's rolling 24 h window, or a
        // restart would never re-assert a meal it had not yet seen.
        const newTreatments = transformed.treatments;
        if (transformed.unpairedIds !== undefined) {
          knownUnpairedIds = mergeKnownUnpairedIds(knownUnpairedIds, transformed.unpairedIds);
        }
        lastSuccessTimestamp = Date.now();
        // Do NOT clear the stale flag or gauge here: a successful FETCH is not
        // a recovered FEED. checkStale() owns both and clears only when a new
        // reading actually arrives (#309).
        persistState();

        logger.info('Fetch succeeded', {
          sgvCount: transformed.entries.length,
          newSgvCount: newSgvs.length,
          newDeviceStatusCount: newDeviceStatuses.length,
          treatmentCount: newTreatments.length,
        });

        logger.log(
          `Next check in ${Math.round(config.interval / 1000)}s` +
          ` (at ${new Date(Date.now() + config.interval)})`,
        );

        // Commit to the recency filter only what the transport accepted.
        //
        // Before this, the filter marked items as forwarded while SELECTING
        // them, so a failed POST lost that batch for good: CareLink re-serves
        // the same rolling window, the timestamps were already recorded, and
        // they were suppressed until they aged out of the window entirely.
        // Nightscout upserts, so a re-send is an update, not a duplicate — the
        // early commit bought nothing and cost the data.
        //
        // #316: and only the rows the server ECHOED, not the whole batch. A
        // short echo is a normal return from `upload()`; committing the whole
        // batch anyway marked the dropped rows forwarded, so they were never
        // re-offered and aged out of CareLink's window un-sent.
        const entriesResult = await uploadIfNew(newSgvs, entriesUrl, sgvSignature);
        if (entriesResult.ok) {
          const acceptedSgvs = entriesResult.accepted as typeof newSgvs;
          filterSgvs.commit(acceptedSgvs);
          // ⚠ Advance the data-age clock ONLY for readings the transport
          // ACCEPTED (#244), and only the ones it echoed (#316). See
          // src/data-age.ts for why: setting it before the upload made a
          // Nightscout rejecting every write read as a perfectly fresh feed.
          const nextAge = advanceDataAge(
            {
              newestAcceptedReadingMs: metrics.getSnapshot().newestReadingTimestampMs,
              futureSkewUntilMs: metrics.getSnapshot().readingFutureSkewUntilMs ?? undefined,
            },
            acceptedSgvs,
            true,
          );
          // #308: the extracted clock reports future skew separately; without
          // this wiring the gauge stayed 0, /healthz stayed ok and the watchdog
          // never saw futureDated even though advanceDataAge computed it.
          metrics.setReadingFutureSkewUntil(nextAge.futureSkewUntilMs ?? null);
          if (nextAge.newestAcceptedReadingMs !== null) {
            metrics.setNewestReading(nextAge.newestAcceptedReadingMs);
            // Persist the watermark now that an upload actually advanced it,
            // not only on the next poll (#311).
            persistState();
          }
        }
        const deviceStatusResult = await uploadIfNew(
          newDeviceStatuses,
          devicestatusUrl,
          deviceStatusSignature,
        );
        if (deviceStatusResult.ok) {
          filterDeviceStatus.commit(deviceStatusResult.accepted as typeof newDeviceStatuses);
          // Remember content only once it got through; otherwise a failed POST
          // would look "already sent" on the next identical poll.
          if (nextDeviceStatusContent !== null) {
            lastDeviceStatusContent = nextDeviceStatusContent;
          }
        }
        // Treatments carry a deterministic `_id` and are re-sent every poll on
        // purpose, so they are not filtered and have nothing to commit. The LGS
        // level now follows DELIVERY, not the fetch (#310).
        const treatmentsResult = await uploadIfNew(
          newTreatments,
          treatmentsUrl,
          (row: unknown) => String((row as { _id?: string })._id ?? ''),
        );
        if (treatmentsResult.ok) {
          // Only remember standalone carb rows the server actually echoed;
          // committing before the POST loses the carbs forever when the write
          // fails, because the next poll's paired row then sees the id as
          // already published and emits insulin-only.
          const acceptedTreatmentIds = new Set(
            treatmentsResult.accepted.map((row: unknown) =>
              String((row as { _id?: string })._id ?? ''),
            ),
          );
          const acceptedEmittedIds = (transformed.emittedUnpairedIds ?? []).filter((id) =>
            acceptedTreatmentIds.has(id),
          );
          if (acceptedEmittedIds.length > 0) {
            knownEmittedUnpairedIds = mergeKnownUnpairedIds(
              knownEmittedUnpairedIds,
              acceptedEmittedIds,
            );
            persistState();
          }
        }
        if (transformed.suspendLevel !== null && transformed.suspendLevel !== undefined) {
          suspended = suspendLevelAfterDelivery(
            suspended,
            transformed.suspendLevel,
            treatmentsResult.ok,
          );
          // Re-persist, so a restart cannot re-emit an onset that was accepted
          // nor forget one that was not.
          persistState();
        }
      }
    } catch (error) {
      metrics.incFetch('failure');
      metrics.observeFetchDuration(Date.now() - t0);
      logger.error('Fetch failed', { error: (error as Error).message });
      persistState();
    }
    metrics.setCircuitOpen(client.isCircuitOpen());
    // #370: a thrown failure ends any freeze episode in the client; sync the
    // counters here so every poll outcome leaves /metrics current.
    metrics.setFreezeState(client.getFreezeState());

    checkStale();

    if (isShuttingDown()) break;
    await sleep(config.interval, abortSignal);
  }

  // The loop has finished. If a stop was requested, THIS is what exits cleanly.
  //
  // #317: drain first. A stale-webhook POST started by `checkStale()` is not
  // part of the poll, so `exit(0)` here would truncate it. The drain is bounded
  // by the shutdown backstop, which is why the backstop had to grow too.
  await shutdown.drain();
  shutdown.markLoopExited();
}

/**
 * Exit code for "this configuration cannot authenticate without a human".
 *
 * 78 is sysexits' `EX_CONFIG`, and it is load-bearing: the systemd unit sets
 * `RestartPreventExitStatus=78`, so a missing login stops the unit instead of
 * relaunching it. `Restart=on-failure` + `StartLimitBurst=5` would otherwise
 * retry five times in five minutes, and every retry POSTs the username and
 * password to Auth0 — turning a data outage into a possible account lockout
 * (`findings-log/2026-12-04-recovery-path-is-interactive` §5).
 */
const EXIT_CONFIG_ERROR = 78;

/**
 * Make sure a CareLink token exists before the loop starts.
 *
 * ⚠ NO CREDENTIAL + NO HUMAN MUST BE A LOUD, FINITE FAILURE (#341).
 *
 * The old code entered the login flow and left it to strategy 3 to block on a
 * `readline` prompt. Under systemd stdin is `/dev/null`, so the unit sat
 * `active (running)` at that prompt forever: no credential, no requests, no
 * retry, and nothing in the journal naming the cause. Node's eventual
 * `Detected unsettled top-level await` → exit 13 at least stopped it, but the
 * message pointed at the runtime rather than the login.
 *
 * Now the login fails fast (see `resolveTerminalAuthCode`) and this reports it
 * with the remedies, then exits 78 so the unit stops rather than loops.
 */
async function ensureLogin(): Promise<void> {
  const tokenPath = loginDataFile();
  if (!fs.existsSync(tokenPath)) {
    logger.info('No logindata.json found — starting login flow...', {
      component: 'bridge',
      path: tokenPath,
    });
    const isUS = (process.env['MMCONNECT_SERVER'] || 'EU').toUpperCase() !== 'EU';
    try {
      await login(isUS, config.username, config.password);
    } catch (err) {
      // Only a "needs a human / wrong configuration" failure stops the unit.
      // A discovery/DNS/Auth0-5xx blip is transient: rethrow it so the outer
      // handler exits 1 and `Restart=on-failure` retries normally.
      if (!(err instanceof LoginRequiresHumanError)) throw err;
      logger.error(
        'Cannot start: no CareLink login at ' + tokenPath + ', and one could not be ' +
          'obtained without a human. Run `npm run login` on a machine with a browser ' +
          '(it writes logindata.json; copy it here or point CARELINK_LOGINDATA_FILE at ' +
          'it), or set CARELINK_LOGIN_CALLBACK_URL. Exiting 78 so the service does not ' +
          'restart-loop and re-post credentials to Auth0.',
        {
          component: 'bridge',
          path: tokenPath,
          error: (err as Error).message,
          exitCode: EXIT_CONFIG_ERROR,
        },
      );
      process.exit(EXIT_CONFIG_ERROR);
    }
    console.log('');
  }
}

// Start
try {
  await ensureLogin();
  logger.info(`Starting — interval set to ${config.interval / 1000}s`, { component: 'bridge', intervalMs: config.interval });
  logger.info(`Stale threshold: ${config.staleThresholdMs / 60000} min${config.staleWebhookUrl ? ' (webhook enabled)' : ''}`, { component: 'bridge', staleThresholdMs: config.staleThresholdMs });
  logger.info('Fetching data now...', { component: 'bridge' });

  const loopPromise = requestLoop();

  // Wait for the loop to finish. It stops on its own once `isShuttingDown()` is
  // true — which is set by a SIGNAL, not by this await. That ordering is the fix
  // (#279): the old code resolved this promise directly from the signal handler,
  // so the exit raced the in-flight poll instead of following it.
  //
  // `markLoopExited()` inside `requestLoop()` performs the actual exit, so this
  // await only has to keep the process alive until then.
  await loopPromise;

  // Reached only if the loop returned WITHOUT the controller exiting (a normal
  // end, not a signal). Keep the explicit log so the operator can tell the two
  // apart in the journal.
  logger.info('Loop finished without a stop request — exiting', { component: 'bridge' });
  process.exit(0);
} catch (err) {
  logger.error('Fatal', { component: 'bridge', error: (err as Error).message });
  process.exit(1);
}

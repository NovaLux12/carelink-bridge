/**
 * Opt-in loopback observability server — /healthz + /metrics.
 *
 * v0.4.0 observability slice (issue #10, item 2 remainder). Zero
 * dependencies (node:http stdlib only). Binds 127.0.0.1 by default so
 * enabling it does not widen the bridge's network posture: no inbound
 * Internet surface, and the systemd unit's RestrictAddressFamilies
 * (AF_INET/AF_INET6) already permits loopback.
 *
 * Disabled unless CARELINK_METRICS_PORT is set (> 0). A listen failure
 * (e.g. port taken) is logged, never fatal — the fetch loop continues
 * headless.
 *
 * /healthz  → 200 when healthy, 503 otherwise. JSON body:
 *             { status: 'ok'|'stale'|'degraded'|'upstream-stale', liveness: 'up',
 *               lastSuccessTimestamp, consecutiveFailures, circuitOpen,
 *               upstreamStale, freezeConsecutiveStale, freezeEpisodes,
 *               freezeMaxAgeMinutes,
 *               lastSuccessAgeSeconds, staleForSeconds, staleThresholdSeconds }
 * /metrics  → 200 text/plain Prometheus exposition via metrics.renderPrometheus()
 * anything else → 404
 *
 * The verdict has to be able to go red. Before issue #134 this handler
 * returned 200 {"status":"ok"} unconditionally, so the Docker HEALTHCHECK and
 * any uptime monitor could only ever detect a dead *process*, never a bridge
 * that had silently stopped receiving data. Health is now computed from the
 * injected `getStatus()`: this module keeps no state and does not import
 * main.ts, so bridge state stays owned by the caller.
 *
 * All labels are low-cardinality; nothing user-identifying is served.
 */

import http from 'node:http';
import * as logger from './logger.js';
import { renderPrometheus } from './metrics.js';

/** Caller-supplied view of bridge state. Owned by main.ts, not by this module. */
export interface HealthStatus {
  lastSuccessTimestamp: number | null;
  consecutiveFailures: number;
  circuitOpen: boolean;
  /**
   * True while CareLink is answering 200 with a frozen payload (#370).
   * Required in effect: omitting it restores the pre-#370 verdict where a
   * freeze read as `degraded` + circuit open — indistinguishable from a
   * network/token outage. main.ts passes it unconditionally.
   */
  upstreamStale?: boolean;
  /**
   * Freeze accounting for the report body (#370): consecutive stale polls,
   * completed episodes, worst age. Optional so existing callers keep
   * compiling; main.ts passes all three.
   */
  freezeConsecutiveStale?: number;
  freezeEpisodes?: number;
  freezeMaxAgeMinutes?: number;
  /**
   * Age past which the data counts as stale. Optional so existing callers keep
   * compiling; when omitted, DEFAULT_STALE_THRESHOLD_MS applies. Callers should
   * pass their real configured threshold (config.staleThresholdMs) so a
   * CARELINK_STALE_THRESHOLD_MINUTES override is respected here too.
   */
  staleThresholdMs?: number;
  /**
   * How far ahead of us the newest reading is dated, in ms (#308). Non-zero means
   * the pump's clock is running fast, so the age of the data **cannot be
   * measured** — the verdict becomes `degraded` rather than a clamped-to-zero
   * `ok`. Optional so existing callers keep compiling; omitting it restores the
   * defect where `/healthz` reported a fresh feed for a reading dated in the
   * future while the data-age gauge and the watchdog both knew better.
   */
  futureSkewMs?: number;
  /**
   * Epoch ms of the newest reading the bridge holds. Optional so existing
   * callers keep compiling, but omitting it restores the defect this field was
   * added to fix: `/healthz` reported `ok` on a bridge that was fetching
   * successfully and had received no new reading for 30 minutes (measured
   * 2026-12-02). Pass it.
   */
  newestReadingTimestamp?: number | null;
}

/**
 * Fallback threshold when the caller supplies none — matches the
 * CARELINK_STALE_THRESHOLD_MINUTES default in src/config.ts (15 min) and sits
 * well above the 300s default fetch interval. The default exists so omitting
 * the field cannot silently restore the pre-#134 "stale data reads healthy"
 * behaviour.
 */
export const DEFAULT_STALE_THRESHOLD_MS = 15 * 60 * 1000;

/**
 * Verdict vocabulary:
 *  - `ok`       data is flowing, circuit closed
 *  - `stale`    a fetch succeeded once, but not within staleThresholdMs
 *  - `degraded` the bridge is not delivering data at all: circuit open, or no
 *               successful fetch since the process started
 *  - `upstream-stale` (#370) CareLink answers 200 but its payload is frozen:
 *               the host is reachable (breaker closed, polling at full rate)
 *               and the data stopped publishing. Distinct from `degraded`,
 *               which names a reachability/auth fault.
 */
export type HealthVerdict = 'ok' | 'stale' | 'degraded' | 'upstream-stale';

/**
 * `liveness` is deliberately separate from `status`: it only says the HTTP
 * process answered, so a supervisor can tell "container up, data dead"
 * (liveness up, status stale) from "container down" (no answer at all).
 */
export type Liveness = 'up';

export interface HealthReport {
  status: HealthVerdict;
  liveness: Liveness;
  lastSuccessTimestamp: number | null;
  consecutiveFailures: number;
  circuitOpen: boolean;
  /** Seconds since the last successful fetch, or null if none ever succeeded. */
  lastSuccessAgeSeconds: number | null;
  /**
   * Seconds since the newest reading the bridge holds, or null if none seen.
   * Separate from `lastSuccessAgeSeconds` because the two routinely disagree:
   * a bridge can be polling successfully and receiving nothing new, which is a
   * stale feed with a healthy fetch clock.
   */
  dataAgeSeconds: number | null;
  /**
   * How far ahead of us the newest reading is dated, in seconds; `0` when the
   * clock is sane (#308). A non-zero value forces `status: "degraded"` because
   * the age of the data cannot be measured — `dataAgeSeconds` would otherwise be
   * a clamped `0` that reads as perfectly fresh. Non-zero here with
   * `dataAgeSeconds: 0` is the signature of a pump whose clock is running fast.
   */
  futureSkewSeconds: number;
  /**
   * Age in seconds when the verdict is `stale`; null otherwise. This is the
   * OLDER of the fetch age and the data age — the figure the verdict was
   * actually made on.
   */
  staleForSeconds: number | null;
  /**
   * Freeze accounting (#370): true while a stale-200 episode is open, plus
   * the counters behind it. `upstreamStale` mirrors the verdict's condition;
   * `freezeEpisodes` counts COMPLETED episodes, so an open episode reads
   * `upstreamStale: true` with the count still at the previous total.
   */
  upstreamStale?: boolean;
  freezeConsecutiveStale?: number;
  freezeEpisodes?: number;
  freezeMaxAgeMinutes?: number;
  /** Threshold actually applied, in seconds (the caller's value or the default). */
  staleThresholdSeconds: number;
}

export interface ObserveServerOptions {
  /** TCP port to bind. Use 0 in tests for an ephemeral port. */
  port: number;
  /** Bind host. Defaults to loopback — never expose to LAN/Internet. */
  host?: string;
  getStatus: () => HealthStatus;
  /** Clock injection for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

export const LOOPBACK_HOST = '127.0.0.1';

/** HTTP status for a verdict. Only `ok` is 200 — a monitor keyed on `res.ok` must go red. */
export function httpStatusForVerdict(verdict: HealthVerdict): number {
  return verdict === 'ok' ? 200 : 503;
}

/**
 * Pure verdict computation, exported so it is testable without a socket.
 * Precedence: degraded > upstream-stale > stale > ok — "not delivering at
 * all" outranks "delivering old data", and a reachable host serving a frozen
 * payload (#370) outranks plain staleness because it names the cause.
 */
export function evaluateHealth(status: HealthStatus, nowMs: number): HealthReport {
  const thresholdMs = status.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  const fetchAgeMs =
    status.lastSuccessTimestamp === null ? null : Math.max(0, nowMs - status.lastSuccessTimestamp);
  // Distinguish an old caller that omits `newestReadingTimestamp` altogether
  // (pre-#236 fallback: judge the fetch clock alone) from main.ts explicitly
  // passing null ("the bridge holds no accepted reading"). The latter must not
  // report ok with a fresh fetch clock: on a cold start where every Nightscout
  // write is rejected, polling succeeds forever while no glucose is stored.
  const readingExplicitlyMissing = status.newestReadingTimestamp === null;
  const readingAgeMs =
    status.newestReadingTimestamp === null || status.newestReadingTimestamp === undefined
      ? null
      : Math.max(0, nowMs - status.newestReadingTimestamp);
  // The OLDER of the two. A fresh fetch of a stale reading is a stale feed:
  // CareLink can answer 200 with a payload that has gained no new slot, and
  // polling success must not be mistaken for data arriving.
  const ageMs =
    fetchAgeMs === null || readingExplicitlyMissing
      ? null
      : readingAgeMs === null
        ? fetchAgeMs
        : Math.max(fetchAgeMs, readingAgeMs);

  /**
   * ⚠ A future-dated reading must not read as `ok` (#308, second half).
   *
   * `newestReadingTimestamp` in the future yields a NEGATIVE age, which
   * `Math.max(0, …)` clamps to zero — so a pump whose clock runs ahead made
   * `/healthz` report a perfectly fresh feed while the data-age gauge climbed
   * and the stale watchdog was gated on its own skew path. Two consumers of one
   * fact disagreed.
   *
   * The honest report is not "stale": a feed 2 h ahead of us has not stopped
   * publishing, and calling it stale would fire on every live feed behind a fast
   * pump clock — the exact false positive the filter's 26 h bound exists to
   * avoid. It is `degraded`, because the bridge genuinely cannot measure the age
   * of a reading dated in the future, and `degraded` is the documented "I have
   * no opinion" state. The skew is surfaced numerically so the operator can see
   * WHY the opinion is missing.
   */
  const futureSkewMs =
    typeof status.futureSkewMs === 'number' && Number.isFinite(status.futureSkewMs)
      ? Math.max(0, status.futureSkewMs)
      : 0;

  let verdict: HealthVerdict;
  if (status.circuitOpen || ageMs === null) verdict = 'degraded';
  else if (futureSkewMs > 0) verdict = 'degraded';
  // #370: a reachable host serving a frozen payload is its own verdict. It
  // must outrank `stale` (the data-age figure would also qualify) because
  // `stale` alone cannot tell "pump stopped publishing" from "bridge cannot
  // reach CareLink" — and it must never outrank `degraded`: an open breaker
  // means requests are not being made at all, which is the worse fault.
  else if (status.upstreamStale === true) verdict = 'upstream-stale';
  else if (ageMs > thresholdMs) verdict = 'stale';
  else verdict = 'ok';

  const ageSec = ageMs === null ? null : Math.floor(ageMs / 1000);

  return {
    status: verdict,
    liveness: 'up',
    lastSuccessTimestamp: status.lastSuccessTimestamp,
    consecutiveFailures: status.consecutiveFailures,
    circuitOpen: status.circuitOpen,
    upstreamStale: status.upstreamStale === true,
    freezeConsecutiveStale: status.freezeConsecutiveStale ?? 0,
    freezeEpisodes: status.freezeEpisodes ?? 0,
    freezeMaxAgeMinutes: status.freezeMaxAgeMinutes ?? 0,
    lastSuccessAgeSeconds: fetchAgeMs === null ? null : Math.floor(fetchAgeMs / 1000),
    dataAgeSeconds: readingAgeMs === null ? null : Math.floor(readingAgeMs / 1000),
    // Surfaced so a `degraded` verdict caused by a fast pump clock is
    // distinguishable from one caused by having no data at all.
    futureSkewSeconds: Math.floor(futureSkewMs / 1000),
    staleForSeconds: verdict === 'stale' ? ageSec : null,
    staleThresholdSeconds: Math.floor(thresholdMs / 1000),
  };
}

export function startObserveServer(opts: ObserveServerOptions): http.Server {
  const host = opts.host ?? LOOPBACK_HOST;
  const now = opts.now ?? (() => Date.now());
  const server = http.createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('bad request\n');
      return;
    }
    if (req.method === 'GET' && pathname === '/healthz') {
      let report: HealthReport;
      try {
        report = evaluateHealth(opts.getStatus(), now());
      } catch (err) {
        // A throwing probe is itself a fault. Report a verdict rather than a
        // bare 500 so a monitor still gets a body it can log.
        logger.error('healthz status probe failed', { error: (err as Error).message });
        report = {
          status: 'degraded',
          liveness: 'up',
          lastSuccessTimestamp: null,
          consecutiveFailures: 0,
          circuitOpen: false,
          lastSuccessAgeSeconds: null,
          dataAgeSeconds: null,
          futureSkewSeconds: 0,
          staleForSeconds: null,
          staleThresholdSeconds: DEFAULT_STALE_THRESHOLD_MS / 1000,
        };
      }
      res.writeHead(httpStatusForVerdict(report.status), {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(report));
      return;
    }
    if (req.method === 'GET' && pathname === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(renderPrometheus());
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found\n');
  });
  server.on('error', (err) => {
    logger.error('Observability server error', { error: (err as Error).message, port: opts.port });
  });
  server.listen(opts.port, host, () => {
    logger.info('Observability server listening', { component: 'bridge', host, port: opts.port });
  });
  return server;
}

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * #370: a frozen-but-reachable CareLink upstream must not trip the breaker.
 *
 * Measured 2026-12-19 (research #400): CareLink answered 200 with a complete
 * 288-slot payload frozen for up to 181 min, 14 episodes in ~32 h. The old
 * accounting recorded each refusal as a fetch failure, so `consecutiveFailures`
 * climbed past 130, the breaker throttled real polls to ~1/min, and /healthz
 * reported `degraded` — indistinguishable from a network/token outage.
 *
 * The refusal itself is correct and unchanged (transform still refuses the
 * payload). What changes is the accounting: stale polls feed
 * UpstreamStaleTracker, never the breaker; health reports `upstream-stale`.
 */
const NOW = Date.parse('2026-12-19T12:00:00Z');

const axiosInstance = {
  defaults: { headers: { common: {} as Record<string, string> } },
  interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  get: vi.fn(),
  post: vi.fn(),
  request: vi.fn(),
};

vi.mock('axios', () => ({
  default: { create: vi.fn(() => axiosInstance), post: vi.fn() },
}));

vi.mock('../src/carelink/token.js', () => ({
  loadLoginData: vi.fn(() => ({
    access_token: 'token',
    refresh_token: 'refresh',
    client_id: 'client',
    token_url: 'https://example.invalid/oauth/token',
  })),
  writeLoginDataAtomic: vi.fn(),
  reconcilePendingRefresh: vi.fn((_path: string, onDisk: unknown) => ({ kind: 'ok', loginData: onDisk, adopted: false })),
  writePendingRefresh: vi.fn(),
  clearPendingRefresh: vi.fn(),
  isTokenExpired: vi.fn(() => false),
  refreshToken: vi.fn(async (d: unknown) => d),
  decodeTokenPayload: vi.fn(() => ({ exp: Math.floor(Date.now() / 1000) + 3600 })),
}));

import { CareLinkClient } from '../src/carelink/client.js';
import { UpstreamStaleTracker } from '../src/upstream-stale.js';
import { evaluateHealth } from '../src/observe-server.js';
import * as metrics from '../src/metrics.js';

const frozen = {
  medicalDeviceFamily: 'MiniMed 780G',
  currentServerTime: NOW,
  lastMedicalDeviceDataUpdateServerTime: NOW - 95 * 60_000,
  sgs: [{ sg: 120, datetime: 'Dec 19, 2026 10:25:00' }],
};
const fresh = {
  medicalDeviceFamily: 'MiniMed 780G',
  currentServerTime: NOW,
  lastMedicalDeviceDataUpdateServerTime: NOW - 3 * 60_000,
  sgs: [{ sg: 150, datetime: 'Dec 19, 2026 11:57:00' }],
};

function carepartnerClient() {
  return new CareLinkClient({
    username: 'u', password: 'p', patientId: '1',
    countryCode: 'gb', lang: 'en', dataPath: 'legacy',
  } as never);
}

describe('UpstreamStaleTracker (#370)', () => {
  it('counts consecutive stale polls and ends the episode on a fresh poll', () => {
    const t = new UpstreamStaleTracker();
    expect(t.recordStale(95, 1000)).toBe(true); // episode starts
    expect(t.recordStale(96, 2000)).toBe(false); // continues
    expect(t.recordStale(181, 3000)).toBe(false);
    expect(t.getState()).toMatchObject({ consecutiveStale: 3, episodes: 0, maxAgeMinutes: 181 });
    expect(t.isFrozen()).toBe(true);
    expect(t.episodeDurationMs(3000)).toBe(2000);

    expect(t.recordFreshOrFailed()).toBe(true);
    expect(t.getState()).toMatchObject({ consecutiveStale: 0, episodes: 1, maxAgeMinutes: 181 });
    expect(t.isFrozen()).toBe(false);
    // A second fresh poll is not another episode.
    expect(t.recordFreshOrFailed()).toBe(false);
    expect(t.getState().episodes).toBe(1);
  });

  it('a thrown failure also ends the episode (it is not this condition)', () => {
    const t = new UpstreamStaleTracker();
    t.recordStale(50, 1000);
    expect(t.recordFreshOrFailed()).toBe(true);
    expect(t.getState().episodes).toBe(1);
  });
});

describe('#370 frozen payloads do not feed the breaker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    axiosInstance.post.mockReset();
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (String(url).includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_OUS' } };
      if (String(url).includes('monitor')) return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      if (String(url).includes('settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v6/data' } };
      }
      return { status: 200, data: {} };
    });
  });

  it('three consecutive stale-200 fetches leave consecutiveFailures at 0 and the breaker closed', async () => {
    axiosInstance.post.mockResolvedValue({ status: 200, data: frozen });
    const client = carepartnerClient();
    for (let i = 0; i < 3; i++) await client.fetch();
    expect(client.getConsecutiveFailures()).toBe(0);
    expect(client.isCircuitOpen()).toBe(false);
    expect(client.isUpstreamStale()).toBe(true);
    expect(client.getFreezeState()).toMatchObject({ consecutiveStale: 3, episodes: 0 });
    // A 4th poll still reaches the network — no short-circuit.
    await client.fetch();
    expect(client.getFreezeState().consecutiveStale).toBe(4);
  });

  it('a fresh payload ends the episode and records no failure', async () => {
    // The carepartner walk consumes more than one POST per fetch (frozen
    // candidates, then the freshest stale floor). Mock per-URL so the
    // all-frozen fetch returns the stale floor and the mixed fetch returns
    // the fresh candidate.
    const client = carepartnerClient();
    axiosInstance.post.mockResolvedValue({ status: 200, data: frozen });
    await client.fetch();
    expect(client.isUpstreamStale()).toBe(true);
    expect(client.getFreezeState().consecutiveStale).toBeGreaterThan(0);

    axiosInstance.post.mockImplementation(async (url: string) => {
      if (String(url).includes('/v13/')) return { status: 200, data: fresh };
      return { status: 200, data: frozen };
    });
    await client.fetch();
    expect(client.isUpstreamStale()).toBe(false);
    expect(client.getConsecutiveFailures()).toBe(0);
    expect(client.getFreezeState().episodes).toBe(1);
  });

  it('/healthz verdict is upstream-stale during a freeze, degraded only when unreachable', () => {
    const base = {
      lastSuccessTimestamp: NOW - 10 * 60_000,
      consecutiveFailures: 0,
      circuitOpen: false,
      staleThresholdMs: 15 * 60_000,
      newestReadingTimestamp: NOW - 95 * 60_000,
    };
    const frozenReport = evaluateHealth({ ...base, upstreamStale: true, freezeConsecutiveStale: 3, freezeEpisodes: 0, freezeMaxAgeMinutes: 95 }, NOW);
    expect(frozenReport.status).toBe('upstream-stale');
    expect(frozenReport.upstreamStale).toBe(true);
    expect(frozenReport.freezeConsecutiveStale).toBe(3);
    expect(frozenReport.freezeMaxAgeMinutes).toBe(95);

    // The worse fault still outranks: breaker open means no requests at all.
    const downReport = evaluateHealth({ ...base, circuitOpen: true, upstreamStale: true }, NOW);
    expect(downReport.status).toBe('degraded');

    // Without the freeze flag the same ages read `stale` (pre-#370 shape).
    const staleReport = evaluateHealth({ ...base }, NOW);
    expect(staleReport.status).toBe('stale');
    expect(staleReport.upstreamStale).toBe(false);
  });

  it('metrics count stale separately and expose freeze episodes', () => {
    metrics.reset();
    metrics.incFetch('stale');
    metrics.incFetch('stale');
    metrics.incFetch('failure');
    metrics.setFreezeState({ episodes: 2, maxAgeMinutes: 181 });
    const snap = metrics.getSnapshot();
    expect(snap.fetchesStale).toBe(2);
    expect(snap.fetchesFailure).toBe(1);
    expect(snap.freezeEpisodes).toBe(2);
    expect(snap.freezeMaxAgeMinutes).toBe(181);
    const exposition = metrics.renderPrometheus();
    expect(exposition).toContain('carelink_fetches_total{result="stale"} 2');
    expect(exposition).toContain('carelink_upstream_freeze_episodes_total 2');
    expect(exposition).toContain('carelink_upstream_freeze_max_age_minutes 181');
  });
});

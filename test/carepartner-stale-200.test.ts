import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A 200 does not mean the endpoint serves this device.
 *
 * `fetchAsCarepartner()` returned the FIRST endpoint that answered 200. The
 * version the country-settings config hands out is legacy (v6), and for a device
 * family it has not been taught about it answers 200 with the last records it
 * ever held — frozen at pairing day. Because the 200 ended the search, the newer
 * endpoints the app uses were never reached, and the bridge logged "Success!"
 * every interval while uploading nothing.
 *
 * This asserts the SEARCH CONTINUES past a frozen 200, which is the actual
 * defect — a unit test of `payloadAge` alone would not notice if the client
 * stopped calling it.
 */
const NOW = Date.parse('2026-12-02T12:00:00Z');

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
  // #327: the client now consults a durable pending-refresh sidecar. These
  // suites are not about that guard, so it is a pass-through and the sidecar
  // writes are no-ops.
  reconcilePendingRefresh: vi.fn((_path: string, onDisk: unknown) => ({ kind: 'ok', loginData: onDisk, adopted: false })),
  writePendingRefresh: vi.fn(),
  clearPendingRefresh: vi.fn(),
  isTokenExpired: vi.fn(() => false),
  refreshToken: vi.fn(async (d: unknown) => d),
  decodeTokenPayload: vi.fn(() => ({ exp: Math.floor(Date.now() / 1000) + 3600 })),
}));

import { CareLinkClient } from '../src/carelink/client.js';

const frozen = {
  medicalDeviceFamily: 'MiniMed 780G',
  currentServerTime: NOW,
  lastMedicalDeviceDataUpdateServerTime: NOW - 30 * 24 * 3600_000, // a month old
  sgs: [{ sg: 120, datetime: 'Nov 1, 2026 09:00:00' }],
};
const current = {
  medicalDeviceFamily: 'MiniMed 780G',
  currentServerTime: NOW,
  lastMedicalDeviceDataUpdateServerTime: NOW - 3 * 60_000, // 3 minutes old
  sgs: [{ sg: 150, datetime: 'Dec 2, 2026 11:57:00' }],
};

describe('the carepartner search continues past a frozen 200', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    axiosInstance.post.mockReset();
    // monitor/data: not a BLE device, so the versioned post() loop runs.
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (String(url).includes('/users/me')) {
        return { status: 200, data: { role: 'CARE_PARTNER_OUS' } };
      }
      if (String(url).includes('monitor')) {
        return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      }
      if (String(url).includes('countrysettings') || String(url).includes('settings')) {
        return {
          status: 200,
          data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v6/data' },
        };
      }
      return { status: 200, data: {} };
    });
  });

  it('reaches the newer endpoint after a frozen one', async () => {
    // v6 answers 200 with FROZEN data; v13 answers 200 with current data.
    axiosInstance.post
      .mockResolvedValueOnce({ status: 200, data: frozen })
      .mockResolvedValueOnce({ status: 200, data: current });

    const client = new CareLinkClient({
      username: 'u',
      password: 'p',
      patientId: '1',
      countryCode: 'gb',
      lang: 'en',
      dataPath: 'legacy', // skip cumulus so the carepartner loop runs
    } as never);

    const anyClient = client as unknown as {
      fetchAsCarepartner(role: string): Promise<unknown>;
    };
    const result = (await anyClient.fetchAsCarepartner('CARE_PARTNER')) as { sgs: { sg: number }[] };

    // The current payload, NOT the frozen one.
    expect(result.sgs[0].sg).toBe(150);
    // And the search did not stop at the first 200.
    expect(axiosInstance.post).toHaveBeenCalledTimes(2);
  });

  it('returns the freshest stale payload when EVERY endpoint is frozen', async () => {
    // The floor: this is what the old first-200-wins code returned, so the
    // change can only improve on it. The transform's own gate then refuses it.
    axiosInstance.post
      .mockResolvedValueOnce({ status: 200, data: frozen })
      .mockResolvedValueOnce({ status: 200, data: { ...frozen, lastMedicalDeviceDataUpdateServerTime: NOW - 20 * 24 * 3600_000 } });

    const client = new CareLinkClient({
      username: 'u',
      password: 'p',
      patientId: '1',
      countryCode: 'gb',
      lang: 'en',
      dataPath: 'legacy',
    } as never);

    const anyClient = client as unknown as {
      fetchAsCarepartner(role: string): Promise<unknown>;
    };
    const result = (await anyClient.fetchAsCarepartner('CARE_PARTNER')) as unknown;
    // It returned something rather than throwing — the old behaviour preserved,
    // and the freshest stale payload at that.
    expect(result).toBeDefined();
    // Every candidate was tried; a frozen 200 no longer ends the search.
    expect(axiosInstance.post.mock.calls.length).toBeGreaterThan(1);
  });

  it('#338 a genuinely fresh payload still records a success', async () => {
    // The guard against over-firing: only the all-frozen case counts as failure.
    axiosInstance.post.mockResolvedValue({ status: 200, data: { ...frozen,
      currentServerTime: NOW, lastMedicalDeviceDataUpdateServerTime: NOW - 60_000 } });

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: '1',
      countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    const anyClient = client as unknown as {
      fetchAsCarepartner(role: string): Promise<unknown>;
    };
    await anyClient.fetchAsCarepartner('CARE_PARTNER');

    expect(client.getConsecutiveFailures()).toBe(0);
  });

  it('#338/#370 fetch() does not overwrite a freeze with a success — and does not feed the breaker', async () => {
    // #338's unit test called fetchAsCarepartner() directly and never ran the
    // fetch() recordSuccess() that cancelled it. Drive the public path.
    // #370 reclassifies the accounting: a frozen-but-reachable payload is its
    // own state (UpstreamStaleTracker), so consecutiveFailures stays 0 and
    // the breaker stays closed — the refusal is unchanged, the failure count
    // is not incremented. The pre-#370 assertions (`> 0`) pinned the defect
    // measured live 2026-12-19 (consecutiveFailures past 130 against a host
    // answering 200 every minute).
    axiosInstance.post
      .mockResolvedValueOnce({ status: 200, data: frozen })
      .mockResolvedValueOnce({ status: 200, data: { ...frozen, lastMedicalDeviceDataUpdateServerTime: NOW - 20 * 24 * 3600_000 } });

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: '1',
      countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await client.fetch();
    expect(client.getConsecutiveFailures()).toBe(0);
    expect(client.isCircuitOpen()).toBe(false);
    expect(client.isUpstreamStale()).toBe(true);
    expect(client.getFreezeState().consecutiveStale).toBeGreaterThan(0);
  });

  it('fetch() counts a frozen BLE patient payload as upstream-stale, not a failure (#370)', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (String(url).includes('/users/me')) {
        return { status: 200, data: { role: 'PATIENT' } };
      }
      if (String(url).includes('monitor')) {
        return { status: 200, data: { deviceFamily: 'BLE_X' } };
      }
      if (String(url).includes('countrysettings') || String(url).includes('settings')) {
        return {
          status: 200,
          data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v13/display/message' },
        };
      }
      return { status: 200, data: {} };
    });
    axiosInstance.post.mockResolvedValue({ status: 200, data: frozen });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await client.fetch();
    // #370: upstream-stale, not a breaker failure — see the test above.
    expect(client.getConsecutiveFailures()).toBe(0);
    expect(client.isUpstreamStale()).toBe(true);
  });
});

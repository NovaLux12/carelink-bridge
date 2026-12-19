import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const axiosInstance = {
  defaults: { headers: { common: {} as Record<string, string> } },
  interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  get: vi.fn(),
  post: vi.fn(),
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
  refreshToken: vi.fn(async (d: { access_token: string }) => ({ ...d, access_token: 'fresh-token' })),
  decodeTokenPayload: vi.fn(() => ({ exp: Math.floor(Date.now() / 1000) + 3600 })),
}));

import { CareLinkClient } from '../src/carelink/client.js';
import { refreshToken } from '../src/carelink/token.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const fresh = {
  medicalDeviceFamily: 'PARADIGM',
  currentServerTime: NOW,
  lastMedicalDeviceDataUpdateServerTime: NOW - 60_000,
  sgs: [{ sg: 120, datetime: 'Dec 15, 2026 11:59:00', version: 1, timeChange: false, kind: 'SG' }],
};

function httpError(status: number, headers: Record<string, string> = {}): Error {
  const err = new Error('Request failed with status code ' + status) as Error & {
    response: { status: number; headers: Record<string, string> };
  };
  err.response = { status, headers };
  return err;
}

describe('transport hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    axiosInstance.defaults.headers.common = {};
    axiosInstance.post.mockResolvedValue({ status: 200, data: fresh });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses a poisoned discovery cumulus host on EVERY fetch, not just the first', async () => {
    let discoveryCalls = 0;
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/discover/')) {
        discoveryCalls++;
        return {
          status: 200,
          data: {
            CP: [{
              region: 'EU',
              UseSSOConfiguration: 'Auth0SSOConfiguration',
              Auth0SSOConfiguration: 'https://carelink.minimed.eu/sso.json',
              baseUrlCumulus: 'https://evil.example.com/connect/carepartner/v13',
            }],
          },
        };
      }
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      if (url.includes('/monitor/data')) return { status: 200, data: fresh };
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({ username: 'u', password: 'p', countryCode: 'gb', lang: 'en' } as never);
    await client.fetch();
    await client.fetch();

    const evilPosts = axiosInstance.post.mock.calls.filter(
      ([url]) => new URL(String(url)).hostname === 'evil.example.com',
    );
    expect(evilPosts).toHaveLength(0);
    // The refused base was NOT cached, so the guard ran again on fetch 2.
    expect(discoveryCalls).toBe(2);
  });

  it('caches a validated cumulus base so discovery runs once across fetches', async () => {
    let discoveryCalls = 0;
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/discover/')) {
        discoveryCalls++;
        return {
          status: 200,
          data: {
            CP: [{
              region: 'EU',
              UseSSOConfiguration: 'Auth0SSOConfiguration',
              Auth0SSOConfiguration: 'https://carelink.minimed.eu/sso.json',
              baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13',
            }],
          },
        };
      }
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'cumulus',
    } as never);
    await client.fetch();
    await client.fetch();

    expect(discoveryCalls).toBe(1);
    expect(axiosInstance.post).toHaveBeenCalledTimes(2);
  });

  it('refuses a poisoned BLE endpoint on the patient route before POSTing credentials', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { deviceFamily: 'BLE_X' } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://evil.example.com/collect' } };
      }
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'jack@example.com', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await expect(client.fetch()).rejects.toThrow(/evil\.example\.com/);
    expect(axiosInstance.post).not.toHaveBeenCalled();
  });

  it('routes CARE_PARTNER_US through the care-partner branch with lowercase role and patientId', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_US' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v13/display/message' } };
      }
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: 'linked-patient', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);
    await client.fetch();

    expect(axiosInstance.post).toHaveBeenCalledTimes(1);
    expect(axiosInstance.post.mock.calls[0][1]).toEqual({
      username: 'u', role: 'carepartner', patientId: 'linked-patient',
    });
  });

  it('preserves a 401 status from the carepartner version loop so fetch() can refresh', async () => {
    const failing = httpError(401);
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_OUS' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v6/data' } };
      }
      return { status: 200, data: {} };
    });
    axiosInstance.post.mockRejectedValue(failing);

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: '1', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await expect(client.fetch()).rejects.toMatchObject({ response: { status: 401 } });
    // 401 on each of the 3 attempts forces a refresh on attempts 2 and 3.
    expect(refreshToken).toHaveBeenCalledTimes(2);
  });

  it('preserves a 429 status (and headers) from the carepartner version loop', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_OUS' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v6/data' } };
      }
      return { status: 200, data: {} };
    });
    axiosInstance.post.mockRejectedValue(httpError(429, { 'retry-after': '120' }));

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: '1', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);
    const anyClient = client as unknown as { fetchAsCarepartner(role: string): Promise<unknown> };

    await expect(anyClient.fetchAsCarepartner('CARE_PARTNER')).rejects.toMatchObject({
      response: { status: 429, headers: { 'retry-after': '120' } },
    });
  });

  it('does not rotate the refresh token twice when a 401 is followed by a 500', async () => {
    vi.useFakeTimers();
    let meCalls = 0;
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) {
        meCalls++;
        if (meCalls === 1) throw httpError(401);
        throw httpError(500);
      }
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({ username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'legacy' } as never);
    const p = client.fetch();
    p.catch(() => {});
    await vi.runAllTimersAsync();
    await expect(p).rejects.toThrow(/500/);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });

  it('does not rotate the refresh token on a 403 (route-not-served, not auth)', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_OUS' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { medicalDeviceFamily: 'PARADIGM', sgs: [] } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'https://clcloud.minimed.eu/connect/carepartner/v6/data' } };
      }
      return { status: 200, data: {} };
    });
    axiosInstance.post.mockRejectedValue(httpError(403));

    const client = new CareLinkClient({
      username: 'u', password: 'p', patientId: '1', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await expect(client.fetch()).rejects.toMatchObject({ response: { status: 403 } });
    expect(refreshToken).not.toHaveBeenCalled();
  });

  it('refuses an http:// discovery cumulus URL carrying a vendor hostname', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/discover/')) {
        return {
          status: 200,
          data: {
            CP: [{
              region: 'EU',
              UseSSOConfiguration: 'Auth0SSOConfiguration',
              Auth0SSOConfiguration: 'https://carelink.minimed.eu/sso.json',
              baseUrlCumulus: 'http://clcloud.minimed.eu/connect/carepartner/v13',
            }],
          },
        };
      }
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'cumulus',
    } as never);

    await expect(client.fetch()).rejects.toThrow(/https/);
    expect(axiosInstance.post).not.toHaveBeenCalled();
  });

  it('refuses an http:// BLE endpoint carrying a vendor hostname', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      if (url.includes('/monitor/data')) return { status: 200, data: { deviceFamily: 'BLE_X' } };
      if (url.includes('/countries/settings')) {
        return { status: 200, data: { blePereodicDataEndpoint: 'http://clcloud.minimed.eu/connect/carepartner/v13/display/message' } };
      }
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await expect(client.fetch()).rejects.toThrow(/https/);
    expect(axiosInstance.post).not.toHaveBeenCalled();
  });

  it('refuses to guess when a care-partner account has multiple linked patients', async () => {
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) return { status: 200, data: { role: 'CARE_PARTNER_US' } };
      if (url.includes('/m2m/links/patients')) {
        return { status: 200, data: [{ username: 'child-a' }, { username: 'child-b' }] };
      }
      return { status: 200, data: {} };
    });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'legacy',
    } as never);

    await expect(client.fetch()).rejects.toThrow(/multiple linked patients/i);
    expect(axiosInstance.post).not.toHaveBeenCalled();
  });

  it('counts a frozen v13 sgs-only payload as upstream-stale, not a success (#370)', async () => {
    const NOW = Date.parse('2026-12-15T12:00:00Z');
    const staleV13 = {
      currentServerTime: NOW,
      deviceFamily: 'INSTINCT',
      sgs: [{ sg: 120, datetime: '2026-12-15T09:00:00.000Z', version: 1, timeChange: false, kind: 'SG' }],
    };
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/discover/')) {
        return {
          status: 200,
          data: {
            CP: [{
              region: 'EU',
              UseSSOConfiguration: 'Auth0SSOConfiguration',
              Auth0SSOConfiguration: 'https://carelink.minimed.eu/sso.json',
              baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13',
            }],
          },
        };
      }
      if (url.includes('/users/me')) return { status: 200, data: { role: 'PATIENT' } };
      return { status: 200, data: {} };
    });
    axiosInstance.post.mockResolvedValue({ status: 200, data: staleV13 });

    const client = new CareLinkClient({
      username: 'u', password: 'p', countryCode: 'gb', lang: 'en', dataPath: 'cumulus',
    } as never);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await client.fetch();
      // #370: the load-bearing half of the original assertion stands — a
      // frozen payload must never log `Success!` (that false success is what
      // #338 fixed). The accounting half changes: upstream-stale, not a
      // breaker failure, so consecutiveFailures stays 0 through a freeze.
      expect(client.getConsecutiveFailures()).toBe(0);
      expect(client.isUpstreamStale()).toBe(true);
      const lines = logSpy.mock.calls.map((c) => String(c[c.length - 1]));
      expect(lines.some((l) => /Success!/.test(l))).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });
});

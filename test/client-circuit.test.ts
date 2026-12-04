import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Client circuit-breaker integration (issue #9 item 3).
 *
 * Uses permanent-404 failures (fail-fast, no sleeps) so the test runs
 * without fake timers. Verifies: consecutive fetch() failures trip the
 * breaker, the next fetch() short-circuits without touching the network,
 * and a success resets the counter.
 */

const axiosInstance = {
  defaults: { headers: { common: {} as Record<string, string> } },
  interceptors: {
    request: { use: vi.fn() },
    response: { use: vi.fn() },
  },
  get: vi.fn(),
  post: vi.fn(),
};

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => axiosInstance),
    post: vi.fn(),
  },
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
  refreshToken: vi.fn(async (loginData: unknown) => loginData),
  decodeTokenPayload: vi.fn(() => ({ exp: Math.floor(Date.now() / 1000) + 3600 })),
}));

import { CareLinkClient } from '../src/carelink/client.js';
import * as tokenModule from '../src/carelink/token.js';
import * as metrics from '../src/metrics.js';

function http404(): unknown {
  return {
    code: 'ERR_BAD_REQUEST',
    message: 'Request failed with status code 404',
    response: { status: 404, headers: {} },
  };
}

const monitorData = {
  deviceFamily: 'PARADIGM',
  lastMedicalDeviceDataUpdateServerTime: 1,
  sgs: [],
};

describe('CareLinkClient circuit breaker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens after 5 consecutive failures and short-circuits the 6th', async () => {
    let meCalls = 0;
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) {
        meCalls++;
        throw http404();
      }
      throw new Error('unexpected url: ' + url);
    });

    const client = new CareLinkClient({
      username: 'u',
      password: 'p',
      circuitThreshold: 5,
      circuitCooldownMs: 60_000,
    });

    for (let i = 0; i < 5; i++) {
      await expect(client.fetch()).rejects.toMatchObject({ response: { status: 404 } });
      expect(client.getConsecutiveFailures()).toBe(i + 1);
    }

    expect(client.isCircuitOpen()).toBe(true);

    // 6th fetch short-circuits: no new network call, circuit-open error.
    const callsBefore = meCalls;
    await expect(client.fetch()).rejects.toThrow(/Circuit breaker open/);
    expect(meCalls).toBe(callsBefore);
  });

  it('success resets the consecutive-failure counter', async () => {
    let shouldFail = true;
    axiosInstance.get.mockImplementation(async (url: string) => {
      if (url.includes('/users/me')) {
        if (shouldFail) throw http404();
        return { status: 200, data: { role: 'PATIENT' } };
      }
      if (url.includes('/monitor/data')) {
        return { status: 200, data: monitorData };
      }
      throw new Error('unexpected url: ' + url);
    });

    const client = new CareLinkClient({ username: 'u', password: 'p' });

    await expect(client.fetch()).rejects.toMatchObject({ response: { status: 404 } });
    await expect(client.fetch()).rejects.toMatchObject({ response: { status: 404 } });
    expect(client.getConsecutiveFailures()).toBe(2);

    shouldFail = false;
    await expect(client.fetch()).resolves.toEqual(monitorData);
    expect(client.getConsecutiveFailures()).toBe(0);
    expect(client.isCircuitOpen()).toBe(false);
  });

  it('restores circuit state from persistent storage', async () => {
    axiosInstance.get.mockRejectedValue(http404());
    const client = new CareLinkClient({ username: 'u', password: 'p' });
    client.restoreCircuitState({ consecutiveFailures: 4, circuitOpenUntil: 0 });
    expect(client.getConsecutiveFailures()).toBe(4);
    await expect(client.fetch()).rejects.toMatchObject({ response: { status: 404 } });
    // 4 restored + 1 fresh failure = 5 → open.
    expect(client.isCircuitOpen()).toBe(true);
  });
});

/**
 * #319 at the client level, not just the predicate.
 *
 * The unit truth table says 429-without-Retry-After is transient. What matters
 * operationally is the consequence in `authenticate()`: the credential file must
 * survive, and the refresh-failure counter must move. The counter assertion is
 * the second half of #319 — `incTokenRefresh('failure')` used to sit only after
 * the permanent branch, so the one path that DELETES the credential and stops
 * the feed incremented nothing at all.
 */
describe('CareLinkClient refresh failures (#319)', () => {
  const OLD = {
    access_token: 'old-access',
    refresh_token: 'old-refresh',
    client_id: 'client',
    token_url: 'https://example.invalid/oauth/token',
  };

  function httpError(status: number, body: unknown = null): unknown {
    return {
      code: 'ERR_BAD_REQUEST',
      message: `Request failed with status code ${status}`,
      response: { status, data: body, headers: {} },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    metrics.reset();
    vi.mocked(tokenModule.loadLoginData).mockImplementation(() => ({ ...OLD }));
    vi.mocked(tokenModule.isTokenExpired).mockImplementation(() => true);
  });

  it('does NOT delete logindata.json on 429 without Retry-After', async () => {
    const fs = await import('node:fs');
    const unlink = vi.spyOn(fs.default, 'unlinkSync').mockImplementation(() => undefined);
    vi.mocked(tokenModule.refreshToken).mockRejectedValue(httpError(429, { error: 'rate_limited' }));

    const client = new CareLinkClient({ username: 'u', password: 'p' });
    const anyClient = client as unknown as { authenticate(force?: boolean): Promise<boolean> };

    await expect(anyClient.authenticate(true)).rejects.toMatchObject({ response: { status: 429 } });
    expect(unlink, 'a 429 is not evidence that the refresh token is dead').not.toHaveBeenCalled();
    expect(metrics.getSnapshot().tokenRefreshFailure).toBe(1);
    unlink.mockRestore();
  });

  it('does NOT delete logindata.json on 408 or 425', async () => {
    const fs = await import('node:fs');
    const unlink = vi.spyOn(fs.default, 'unlinkSync').mockImplementation(() => undefined);

    for (const status of [408, 425]) {
      vi.mocked(tokenModule.refreshToken).mockRejectedValue(httpError(status));
      const client = new CareLinkClient({ username: 'u', password: 'p' });
      const anyClient = client as unknown as { authenticate(force?: boolean): Promise<boolean> };
      await expect(anyClient.authenticate(true)).rejects.toMatchObject({ response: { status } });
    }

    expect(unlink).not.toHaveBeenCalled();
    unlink.mockRestore();
  });

  it('DOES delete logindata.json on a 401 revocation, and still counts the failure', async () => {
    const fs = await import('node:fs');
    const unlink = vi.spyOn(fs.default, 'unlinkSync').mockImplementation(() => undefined);
    vi.mocked(tokenModule.refreshToken).mockRejectedValue(httpError(401, null));

    const client = new CareLinkClient({ username: 'u', password: 'p' });
    const anyClient = client as unknown as { authenticate(force?: boolean): Promise<boolean> };

    await expect(anyClient.authenticate(true)).rejects.toThrow(/Refresh token rejected/);
    expect(unlink).toHaveBeenCalledTimes(1);
    // The counter the deletion path used to skip entirely.
    expect(metrics.getSnapshot().tokenRefreshFailure).toBe(1);
    unlink.mockRestore();
  });

  it('DOES delete logindata.json on 400 + invalid_grant', async () => {
    const fs = await import('node:fs');
    const unlink = vi.spyOn(fs.default, 'unlinkSync').mockImplementation(() => undefined);
    vi.mocked(tokenModule.refreshToken).mockRejectedValue(httpError(400, { error: 'invalid_grant' }));

    const client = new CareLinkClient({ username: 'u', password: 'p' });
    const anyClient = client as unknown as { authenticate(force?: boolean): Promise<boolean> };

    await expect(anyClient.authenticate(true)).rejects.toThrow(/Refresh token rejected/);
    expect(unlink).toHaveBeenCalledTimes(1);
    unlink.mockRestore();
  });
});

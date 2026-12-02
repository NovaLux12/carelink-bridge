import { describe, it, expect, afterEach, vi } from 'vitest';
import { refreshToken } from '../src/carelink/token.js';

/**
 * `refreshToken()` called the GLOBAL `axios.post`, whose `timeout` defaults to 0
 * (no limit). The client instance's 15 s and the upload's 30 s do not apply to
 * it. This call runs inside authenticate() -> fetch() -> the poll loop, so a
 * token endpoint that accepts the connection and never answers blocked the whole
 * loop indefinitely — no polls, no watchdog, no circuit trip, with
 * `systemctl is-active` green throughout (#241).
 *
 * The assertion is on the OPTIONS PASSED, because a real hung socket test would
 * take 15 s and would not prove the configuration — it would only prove axios'
 * own behaviour. What can regress here is somebody dropping the option.
 */
const loginData = () =>
  ({
    access_token: 'old',
    refresh_token: 'refresh',
    token_url: 'https://carelink-login.minimed.eu/oauth/token',
    client_id: 'client-id',
  }) as never;

describe('the refresh-token POST carries a timeout (#241)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('passes a finite timeout to axios.post', async () => {
    const axios = (await import('axios')).default;
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { access_token: 'new', refresh_token: 'next', token_type: 'Bearer' },
    });

    await refreshToken(loginData()).catch(() => undefined);

    expect(post).toHaveBeenCalled();
    const options = post.mock.calls[0]?.[2] as { timeout?: unknown } | undefined;
    expect(options, 'axios.post was called with no options object at all').toBeDefined();
    // Finite and non-zero: 0 is axios' "wait forever" and is the defect.
    expect(typeof options?.timeout).toBe('number');
    expect(options?.timeout as number).toBeGreaterThan(0);
    expect(options?.timeout as number).toBeLessThanOrEqual(60_000);
  });
});

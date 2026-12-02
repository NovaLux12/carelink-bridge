import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { refreshToken } from '../src/carelink/token.js';
import * as logger from '../src/logger.js';

/**
 * A refresh-token POST sends `refresh_token=<secret>` in its form body.
 *
 * Redaction in `logger.ts` matches on KEY NAMES and returns strings unchanged,
 * so `{ response_body: <string> }` was written to journald verbatim while
 * `{ response_body: <object> }` was redacted correctly. Any non-JSON 4xx body
 * that echoes the request would have published a live refresh token at error
 * level — and Auth0 revokes the whole token family on reuse, so the leak is also
 * a lockout (#242).
 *
 * These tests assert on what the logger is actually handed, which is the only
 * place the leak can be caught: once it is a log line, key-name redaction cannot
 * help.
 */
const SECRET = 'v1.SECRETREFRESHTOKEN-do-not-log';

const loginData = () =>
  ({
    access_token: 'old-access',
    refresh_token: SECRET,
    token_url: 'https://carelink-login.minimed.eu/oauth/token',
    client_id: 'client-id',
    expires_in: 1200,
    token_type: 'Bearer',
  }) as never;

describe('refreshToken failure logging never carries the token (#242)', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not log a STRING body verbatim', async () => {
    const axios = (await import('axios')).default;
    const err = Object.assign(new Error('Request failed with status code 400'), {
      response: {
        status: 400,
        // The shape a proxy/WAF returns: the request echoed back as form data.
        data: `grant_type=refresh_token&refresh_token=${SECRET}&client_id=client-id`,
      },
    });
    vi.spyOn(axios, 'post').mockRejectedValue(err);

    await expect(refreshToken(loginData())).rejects.toThrow();

    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(SECRET);
  });

  it('does not log an OBJECT body verbatim either', async () => {
    const axios = (await import('axios')).default;
    const err = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { error: 'invalid_grant', refresh_token: SECRET } },
    });
    vi.spyOn(axios, 'post').mockRejectedValue(err);

    await expect(refreshToken(loginData())).rejects.toThrow();

    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(SECRET);
  });

  it('still reports enough to tell a revoked token from a transport failure', async () => {
    const axios = (await import('axios')).default;
    const err = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { error: 'invalid_grant' } },
    });
    vi.spyOn(axios, 'post').mockRejectedValue(err);

    await expect(refreshToken(loginData())).rejects.toThrow();

    const fields = errorSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(fields['status']).toBe(403);
    expect(fields['response_body_kind']).toBe('object');
    expect(fields['response_body_error']).toBe('invalid_grant');
  });
});

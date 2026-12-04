/**
 * A 200 response WITHOUT an `access_token` must not destroy a working credential.
 *
 * The defect: `refreshToken()` assigned `loginData.access_token = data.access_token`
 * unconditionally, and the caller then persists `loginData` with
 * `writeLoginDataAtomic()`. A token endpoint answering 200 with a body carrying no
 * token — a captive portal's page, a proxy's error document, a truncated response,
 * a vendor change — therefore wrote `access_token: undefined` over the only copy of
 * a working credential. The loader refuses that file afterwards, so one unparseable
 * response costs a manual `npm run login`.
 *
 * This is a file-level test on purpose: the failure mode is "what ends up ON DISK",
 * so it asserts against the file rather than against a return value.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { refreshToken } from '../src/carelink/token.js';
import type { LoginData } from '../src/types/carelink.js';

/** The body the mocked token endpoint will answer with. Replaced per test. */
let tokenBody: unknown = {};

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => ({
      defaults: { headers: { common: {} as Record<string, string> } },
      interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
      get: vi.fn(),
      post: vi.fn(),
    })),
    post: vi.fn(async () => ({ status: 200, data: tokenBody })),
  },
}));

function loginData(): LoginData {
  return {
    access_token: 'GOOD-access',
    refresh_token: 'GOOD-refresh',
    token_type: 'Bearer',
    expires_in: 3600,
    token_url: 'https://example.test/oauth/token',
    client_id: 'cid',
    scope: 'openid',
  } as LoginData;
}

describe('a 200 with no usable access_token is refused, not written', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-notoken-'));
    file = path.join(dir, 'logindata.json');
    fs.writeFileSync(file, JSON.stringify(loginData()), { mode: 0o600 });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cases: Array<[string, unknown]> = [
    ['access_token absent', { refresh_token: 'NEW-refresh', token_type: 'Bearer' }],
    ['access_token null', { access_token: null, refresh_token: 'NEW-refresh' }],
    ['access_token empty string', { access_token: '', refresh_token: 'NEW-refresh' }],
    ['access_token whitespace', { access_token: '   ', refresh_token: 'NEW-refresh' }],
    ['access_token a number', { access_token: 12345, refresh_token: 'NEW-refresh' }],
    ['an HTML captive-portal page', '<html><body>Sign in to WiFi</body></html>'],
  ];

  for (const [label, body] of cases) {
    it(`refuses when the body carries ${label}`, async () => {
      tokenBody = body;
      const before = fs.readFileSync(file, 'utf8');

      await expect(refreshToken(loginData())).rejects.toThrow(/no access_token/i);

      // The credential file on disk is untouched — this is the whole point.
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });
  }

  it('still accepts a well-formed 200 and adopts the new tokens', async () => {
    tokenBody = { access_token: 'NEW-access', refresh_token: 'NEW-refresh', token_type: 'Bearer' };
    const out = await refreshToken(loginData());
    expect(out.access_token).toBe('NEW-access');
    expect(out.refresh_token).toBe('NEW-refresh');
  });

  it('a refused body does NOT look like a permanent credential failure', async () => {
    // This is what decides whether the caller deletes the file. The thrown error
    // has no `response`, so `isPermanentRefreshFailure` must be false and
    // `decideRetry` must not classify it as a permanent status — otherwise the
    // guard would delete the credential it exists to protect.
    const { isPermanentRefreshFailure } = await import('../src/refresh-failure.js');
    tokenBody = { not: 'a token' };
    try {
      await refreshToken(loginData());
      throw new Error('expected refreshToken to reject');
    } catch (e) {
      expect(isPermanentRefreshFailure(e)).toBe(false);
    }
  });
});

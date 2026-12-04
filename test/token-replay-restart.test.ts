import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * #327 REGRESSION — a consumed refresh token must not be replayed across a
 * restart.
 *
 * Deliberately imports ONLY API that existed before the fix
 * (`CareLinkClient`, `loadLoginData`, `writeLoginDataAtomic`), so this file
 * compiles against the pre-fix tree and fails on the BEHAVIOUR rather than on a
 * missing export. Verified: on the pre-fix client, run 2 sends `OLD-RT` again.
 *
 * The scenario, exactly as the issue describes it:
 *
 *   run 1: refresh succeeds — Auth0 rotates the token and consumes the old one —
 *          and the write of the new tokens fails (EACCES / ENOSPC). The process
 *          keeps serving from memory.
 *   run 2: the process restarts and reads logindata.json, which still holds the
 *          ALREADY-CONSUMED refresh token.
 *
 * Pre-fix, run 2 sends it, Auth0's reuse detection revokes the whole family, the
 * bridge deletes its token file, and the feed stays down until a human runs
 * `npm run login`.
 *
 * The failure is a GENUINE EACCES (a 0o500 directory), not an injected fault,
 * and the token endpoint is a captured mock, so no network is used.
 */

/** A syntactically valid JWT with a future `exp`, so isTokenExpired() says no. */
function jwt(): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url');
  return `header.${payload}.signature`;
}

const posts: Array<{ url: string; body: string }> = [];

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
    post: vi.fn(async (url: string, body: string) => {
      posts.push({ url, body });
      return {
        status: 200,
        data: { access_token: jwt(), refresh_token: 'NEW-RT', token_type: 'Bearer' },
      };
    }),
  },
}));

import { CareLinkClient } from '../src/carelink/client.js';
import { loadLoginData, writeLoginDataAtomic } from '../src/carelink/token.js';
import type { LoginData } from '../src/types/carelink.js';

const OLD: LoginData = {
  access_token: jwt(),
  refresh_token: 'OLD-RT',
  client_id: 'client',
  token_url: 'https://example.invalid/oauth/token',
};

function clientFor(tokenPath: string): { authenticate(force?: boolean): Promise<boolean> } {
  const client = new CareLinkClient({ username: 'u', password: 'p' });
  (client as unknown as { loginDataPath: string }).loginDataPath = tokenPath;
  return client as unknown as { authenticate(force?: boolean): Promise<boolean> };
}

/** Refresh tokens the client actually SENT, read from the form bodies. */
function sentRefreshTokens(): string[] {
  return posts.map(p => {
    const m = /refresh_token=([^&]*)/.exec(p.body);
    return m ? decodeURIComponent(m[1]!.replace(/\+/g, ' ')) : '';
  });
}

describe('#327 — a consumed refresh token is not replayed after a restart', () => {
  let dir: string;
  let tokenPath: string;
  let recordPath: string;

  beforeEach(() => {
    posts.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-replay-'));
    tokenPath = path.join(dir, 'logindata.json');
    fs.writeFileSync(tokenPath, JSON.stringify(OLD, null, 4), { mode: 0o600 });
    // Pin the durable record to a SEPARATE writable directory, so the test can
    // make the token directory unwritable (a real EACCES for the primary write)
    // while the record still lands somewhere durable — which is exactly the
    // path-specific storage failure the issue describes.
    recordPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-record-')), 'record.json');
    process.env['CARELINK_PENDING_REFRESH_FILE'] = recordPath;
  });

  afterEach(() => {
    delete process.env['CARELINK_PENDING_REFRESH_FILE'];
    try { fs.chmodSync(dir, 0o700); } catch { /* already writable */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.dirname(recordPath), { recursive: true, force: true });
  });

  it('run 1 loses the new token; run 2 must NOT send the old one again', async () => {
    // ── run 1 ────────────────────────────────────────────────────────────────
    const run1 = clientFor(tokenPath);
    fs.chmodSync(dir, 0o500); // r-x: creating logindata.json.tmp is EACCES
    await expect(run1.authenticate(true)).resolves.toBe(true);

    // The premise of the bug: the file still holds the consumed token.
    expect(loadLoginData(tokenPath)?.refresh_token).toBe('OLD-RT');
    expect(sentRefreshTokens()).toEqual(['OLD-RT']);
    expect(fs.existsSync(path.join(dir, 'logindata.json.tmp'))).toBe(false);

    // ── run 2: a fresh process ───────────────────────────────────────────────
    fs.chmodSync(dir, 0o700); // the operator fixed the disk between restarts
    posts.length = 0;
    const run2 = clientFor(tokenPath);
    await run2.authenticate(true).catch(() => undefined);

    const sent = sentRefreshTokens();
    // THE ASSERTION THIS FILE EXISTS FOR. Pre-fix this is ['OLD-RT']; the
    // family is revoked and the feed is down.
    expect(sent, 'run 2 replayed the refresh token run 1 already consumed').not.toContain('OLD-RT');
  });

  it('run 2 refuses with an actionable message instead of revoking the family', async () => {
    // Worst case: the process died between the POST and recording the result, so
    // the on-disk token MAY be consumed. Sending it risks the whole family.
    const run1 = clientFor(tokenPath);
    fs.chmodSync(dir, 0o500);
    await expect(run1.authenticate(true)).resolves.toBe(true);

    // Replace the durable record with the INTENT one only: this is the "the
    // result never reached disk" state.
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(
      recordPath,
      JSON.stringify({
        version: 1,
        phase: 'intent',
        sentRefreshTokenSha256: (await import('node:crypto'))
          .createHash('sha256').update('OLD-RT').digest('hex'),
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    );

    posts.length = 0;
    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(true)).rejects.toThrow(/npm run login/);
    expect(sentRefreshTokens(), 'a possibly-consumed token was sent anyway').toEqual([]);
    // Refusing must not destroy the credential: the operator's re-login
    // overwrites it, and nothing here is unrecoverable.
    expect(fs.existsSync(tokenPath)).toBe(true);
  });

  it('a healthy refresh clears the guard, so a restart is unaffected', async () => {
    // The fix must not degrade into "always refuse once a refresh has happened".
    fs.chmodSync(dir, 0o700);
    const run1 = clientFor(tokenPath);
    await expect(run1.authenticate(true)).resolves.toBe(true);
    expect(loadLoginData(tokenPath)?.refresh_token).toBe('NEW-RT');
    expect(fs.existsSync(recordPath)).toBe(false);

    posts.length = 0;
    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(false)).resolves.toBe(false);
    expect(sentRefreshTokens(), 'a fresh access token must not trigger a refresh').toEqual([]);
  });

  it('`npm run login` (a fresh token write) leaves no record to trip over', () => {
    writeLoginDataAtomic(tokenPath, OLD);
    expect(fs.existsSync(recordPath)).toBe(false);
    expect(fs.existsSync(tokenPath + '.pending')).toBe(false);
  });
});

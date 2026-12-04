import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * #327 — module-level behaviour of the pending-refresh guard.
 *
 * The end-to-end "run 1 / run 2" regression lives in
 * `token-replay-restart.test.ts` (import-clean so it fails on the BEHAVIOUR
 * pre-fix). This file covers the guard's own edges with the REAL `token.ts` on a
 * REAL filesystem: refusal on an intent-only record, refusal on a corrupt
 * record, the stale-record discard, the in-process retry exemption, and the
 * ADR 0003 properties of the record itself.
 */

const posts: Array<{ url: string; body: string }> = [];
/** Set by a test to make the next token POST fail instead of returning tokens. */
let postFailure: unknown = null;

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
      if (postFailure) {
        const failure = postFailure;
        postFailure = null;
        throw failure;
      }
      return {
        status: 200,
        data: {
          access_token: 'NEW2-access',
          refresh_token: 'NEW2-refresh',
          token_type: 'Bearer',
        },
      };
    }),
  },
}));

import { CareLinkClient } from '../src/carelink/client.js';
import {
  writeLoginDataAtomic,
  writePendingRefresh,
  clearPendingRefresh,
  pendingRefreshPath,
} from '../src/carelink/token.js';
import type { LoginData } from '../src/types/carelink.js';

/** A syntactically valid JWT with a future `exp`, so isTokenExpired() says no. */
function jwtWithFutureExp(): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url');
  return `header.${payload}.signature`;
}

const OLD: LoginData = {
  access_token: jwtWithFutureExp(),
  refresh_token: 'OLD-RT',
  client_id: 'client',
  token_url: 'https://example.invalid/oauth/token',
};
const NEW: LoginData = {
  access_token: 'NEW-access',
  refresh_token: 'NEW-RT',
  client_id: 'client',
  token_url: 'https://example.invalid/oauth/token',
};

/** Point a client at a throwaway token file without touching the repo root. */
function clientFor(tokenPath: string): {
  authenticate(force?: boolean): Promise<boolean>;
} {
  const client = new CareLinkClient({ username: 'u', password: 'p' });
  (client as unknown as { loginDataPath: string }).loginDataPath = tokenPath;
  return client as unknown as { authenticate(force?: boolean): Promise<boolean> };
}

/** Refresh tokens that run 1 actually sent, decoded from the form bodies. */
function sentRefreshTokens(): string[] {
  return posts.map(p => {
    const m = /refresh_token=([^&]*)/.exec(p.body);
    return m ? decodeURIComponent(m[1]!.replace(/\+/g, ' ')) : '';
  });
}

describe('#327 — a consumed refresh token is not replayed after a restart', () => {
  let dir: string;
  let tokenPath: string;

  beforeEach(() => {
    posts.length = 0;
    postFailure = null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-replay-'));
    tokenPath = path.join(dir, 'logindata.json');
    fs.writeFileSync(tokenPath, JSON.stringify(OLD, null, 4), { mode: 0o600 });
  });

  afterEach(() => {
    try { fs.chmodSync(dir, 0o700); } catch { /* already writable */ }
    fs.rmSync(dir, { recursive: true, force: true });
    try { clearPendingRefresh(tokenPath); } catch { /* gone */ }
  });

  it('run 2 REFUSES and names the fix when only the intent record survived', async () => {
    // Worst case: the process died between the POST and recording the
    // replacement. It is unknown whether Auth0 consumed the token, so sending it
    // risks revoking the family. Refuse, and say what to do.
    writePendingRefresh(tokenPath, 'intent', OLD.refresh_token);

    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(true)).rejects.toThrow(/npm run login/);

    expect(sentRefreshTokens(), 'a possibly-consumed token was sent anyway').toEqual([]);
    // Refusing must not destroy the credential: re-login overwrites it.
    expect(fs.existsSync(tokenPath)).toBe(true);
  });

  it('a transient failure INSIDE one process retries instead of refusing', async () => {
    // The record is a restart guard, not a per-call one. A 503 left an `intent`
    // record behind; this process still holds the in-memory truth and its retry
    // loop must be allowed to re-attempt, or one network blip becomes a
    // permanent refusal in a process that is perfectly healthy.
    postFailure = {
      code: 'ERR_BAD_RESPONSE',
      message: 'Request failed with status code 503',
      response: { status: 503, data: null, headers: {} },
    };
    const run1 = clientFor(tokenPath);
    await expect(run1.authenticate(true)).rejects.toMatchObject({ response: { status: 503 } });

    // The endpoint answered with 5xx, so it did not rotate the token: the
    // record must be gone, or a later restart would refuse a perfectly good
    // token over one server error.
    expect(fs.existsSync(pendingRefreshPath(tokenPath))).toBe(false);

    posts.length = 0;
    await expect(run1.authenticate(true)).resolves.toBe(true);
    expect(sentRefreshTokens()).toEqual(['OLD-RT']);
  });

  it('run 2 refuses on a corrupt record rather than assuming the token is safe', async () => {
    fs.writeFileSync(pendingRefreshPath(tokenPath), '{truncated', { mode: 0o600 });

    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(true)).rejects.toThrow(/npm run login/);
    expect(sentRefreshTokens()).toEqual([]);
  });

  it('a successful primary write clears the record, so run 2 is unaffected', async () => {
    // The healthy path must not regress into "always refuse once a refresh has
    // ever happened".
    // OLD carries a valid, unexpired access token: this test is about the
    // healthy no-refresh path, not about rotation.
    writeLoginDataAtomic(tokenPath, OLD);
    expect(fs.existsSync(pendingRefreshPath(tokenPath))).toBe(false);

    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(false)).resolves.toBe(false);
    expect(sentRefreshTokens(), 'a fresh access token must not trigger a refresh').toEqual([]);
  });

  it('discards a stale record whose digest no longer matches the token file', async () => {
    // e.g. `npm run login` replaced the tokens but the record survived (the
    // clear failed). The record refers to a token that is no longer on disk.
    writePendingRefresh(tokenPath, 'intent', 'SOMETHING-ELSE');
    writeLoginDataAtomic(tokenPath, OLD); // login's own write; also clears…
    // …so re-create the record to model a clear that failed after the write.
    writePendingRefresh(tokenPath, 'intent', 'SOMETHING-ELSE');

    const run2 = clientFor(tokenPath);
    await expect(run2.authenticate(true)).resolves.toBe(true);
    // Not a refusal, and the token it sends is the one actually on disk.
    expect(sentRefreshTokens()).toEqual(['OLD-RT']);
  });
});

/**
 * The run-1 half, driven by the token module directly: this is what makes the
 * primary write fail while still leaving a durable record behind, and it is the
 * order ADR 0003 requires (temp + fsync + rename, never a partial file).
 */
describe('#327 — the write-ahead record is atomic and 0600 (ADR 0003)', () => {
  it('records at mode 0600 and never leaves a partial file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carelink-record-'));
    const tokenPath = path.join(dir, 'logindata.json');
    try {
      writePendingRefresh(tokenPath, 'replacement', 'OLD-RT', NEW);
      const recordPath = pendingRefreshPath(tokenPath);
      const stat = fs.statSync(recordPath);
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o600);
      }
      // No sidecar secrets in the temp directory, and the temp file is consumed
      // by the rename rather than left behind.
      expect(fs.existsSync(recordPath + '.tmp')).toBe(false);
      // Only a digest of the sent token is stored — never the token itself.
      const raw = fs.readFileSync(recordPath, 'utf8');
      expect(raw).not.toContain('OLD-RT');
      expect(JSON.parse(raw).phase).toBe('replacement');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

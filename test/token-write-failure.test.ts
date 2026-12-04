import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A refresh that SUCCEEDS but cannot be written to disk must not be retried with
 * the old token (#243).
 *
 * The old code rethrew the raw write error. Its `EACCES`/`ENOSPC`/`ENOENT` code
 * is classified by `decideRetry` as "transport", i.e. retryable, so the retry
 * loop ran again — and `authenticate()` re-read `logindata.json` from disk,
 * getting the OLD refresh token. That token had ALREADY been consumed by the
 * successful refresh. Auth0 rotates refresh tokens and revokes the whole family
 * on reuse, so the second attempt is answered `invalid_grant`, the bridge treats
 * it as permanent, and DELETES logindata.json.
 *
 * Net effect: a transient full disk turned into a revoked credential and a
 * manual re-login.
 */
const OLD = {
  access_token: 'old-access',
  refresh_token: 'old-refresh',
  client_id: 'client',
  token_url: 'https://example.invalid/oauth/token',
};
const NEW = {
  access_token: 'new-access',
  refresh_token: 'new-refresh',
  client_id: 'client',
  token_url: 'https://example.invalid/oauth/token',
};

// `vi.mock` is hoisted above every top-level binding, so the factory cannot
// close over anything declared below it — `vi.hoisted` is how vitest exposes
// mocks to a hoisted factory.
const tokenModule = vi.hoisted(() => ({
  loadLoginData: vi.fn(),
  writeLoginDataAtomic: vi.fn(),
  isTokenExpired: vi.fn(() => true),
  refreshToken: vi.fn(),
  decodeTokenPayload: vi.fn(() => ({ exp: Math.floor(Date.now() / 1000) + 3600 })),
  // #327's durable sidecar. Pass-through here: this suite is about the
  // in-process #243 guard, and a mock keeps the real filesystem out of it.
  reconcilePendingRefresh: vi.fn((_path: string, onDisk: unknown) => ({
    kind: 'ok',
    loginData: onDisk,
    adopted: false,
  })),
  writePendingRefresh: vi.fn(),
  clearPendingRefresh: vi.fn(),
}));

vi.mock('../src/carelink/token.js', () => tokenModule);

import { CareLinkClient } from '../src/carelink/client.js';

describe('a refresh that cannot be persisted is not retried with the stale token (#243)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokenModule.loadLoginData.mockImplementation(() => ({ ...OLD }));
    tokenModule.isTokenExpired.mockImplementation(() => true);
    tokenModule.refreshToken.mockImplementation(async () => ({ ...NEW }));
  });

  it('leaves logindata.json on disk after a failed write', async () => {
    const fs = await import('node:fs');
    const unlink = vi.spyOn(fs.default, 'unlinkSync').mockImplementation(() => undefined);
    const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    tokenModule.writeLoginDataAtomic.mockImplementation(() => {
      throw enospc;
    });

    const client = new CareLinkClient({
      username: 'u',
      password: 'p',
      patientId: '1',
      countryCode: 'gb',
      lang: 'en',
    });
    const anyClient = client as unknown as { authenticate(force?: boolean): Promise<boolean> };
    // TWO passes, because that is what the retry loop does: the first refresh
    // succeeds but cannot be saved, the second must NOT re-read the file and
    // replay the refresh token Auth0 already consumed.
    await anyClient.authenticate(true).catch(() => undefined);
    await anyClient.authenticate(true).catch(() => undefined);

    const sent = tokenModule.refreshToken.mock.calls.map(
      (c: unknown[]) => (c[0] as { refresh_token: string }).refresh_token,
    );
    // On the pre-fix code the second call carries OLD.refresh_token again,
    // because authenticate() re-read the stale file.
    expect(sent.filter((t) => t === OLD.refresh_token)).toHaveLength(1);
    expect(sent.filter((t) => t === NEW.refresh_token)).toHaveLength(1);

    // The file must survive: it is the only copy of a refresh token this
    // refresh already replaced, and deleting it forces a manual re-login.
    expect(unlink).not.toHaveBeenCalled();
    unlink.mockRestore();
  });

  it('keeps using the refreshed access token in memory', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    tokenModule.writeLoginDataAtomic.mockImplementation(() => {
      throw eacces;
    });

    const client = new CareLinkClient({
      username: 'u',
      password: 'p',
      patientId: '1',
      countryCode: 'gb',
      lang: 'en',
    });
    const anyClient = client as unknown as {
      authenticate(force?: boolean): Promise<boolean>;
      axiosInstance: { defaults: { headers: { common: Record<string, string> } } };
    };
    // Should resolve, NOT throw: a disk problem must not stop data delivery.
    await expect(anyClient.authenticate(true)).resolves.toBe(true);
    expect(anyClient.axiosInstance.defaults.headers.common['Authorization']).toBe(
      'Bearer ' + NEW.access_token,
    );
  });
});

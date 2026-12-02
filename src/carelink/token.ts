import fs from 'node:fs';
import * as logger from '../logger.js';
import axios from 'axios';
import qs from 'qs';
import type { LoginData } from '../types/carelink.js';

const SECRET_FILE_MODE = 0o600;

/**
 * Tightens an existing logindata.json to mode 0600 in-place. Safe to call on
 * a fresh 0600 file (no-op). Idempotent. Intended to be called on read so an
 * upgrade from an older bridge that wrote the file loose (umask 022 → 0644)
 * gets closed without a one-shot migration step. Refuses to follow symlinks.
 */
export function tightenLoginDataIfLoose(filePath: string): void {
  if (process.platform === 'win32') return; // Windows default ACL is user-only
  try {
    const stat = fs.lstatSync(filePath); // lstat — do not follow symlinks
    if (stat.isSymbolicLink()) {
      logger.warn('Refusing to tighten symlinked logindata.json', { component: 'token', path: filePath });
      return;
    }
    const current = (stat.mode & 0o777);
    if (current === SECRET_FILE_MODE) return;
    fs.chmodSync(filePath, SECRET_FILE_MODE);
  } catch {
    // Missing file or race with another process — not worth failing on.
  }
}

export function loadLoginData(filePath: string): LoginData | null {
  try {
    if (!fs.existsSync(filePath)) return null;

    // Upgrade-path tightening: a file written by an older bridge under umask
    // 022 was 0644. Close that window in-place on first read; idempotent.
    tightenLoginDataIfLoose(filePath);

    const data: LoginData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const required: (keyof LoginData)[] = ['access_token', 'refresh_token', 'client_id', 'token_url'];

    for (const field of required) {
      if (!data[field]) {
        logger.warn('logindata.json missing field: ' + field, { component: 'token', field: String(field), path: filePath });
        return null;
      }
    }
    return data;
  } catch (e) {
    logger.error('Failed to read logindata.json', { component: 'token', error: (e as Error).message, path: filePath });
    return null;
  }
}


/**
 * Atomically writes LoginData (which contains the CareLink OAuth tokens — full
 * account access per SECURITY.md) with mode 0600, surviving a crash between
 * the temp-file create and the rename. Replaces the prior `saveLoginData`
 * `fs.writeFileSync` path that left a brief world-readable window on a
 * typical umask-022 box and that clobbered the destination non-atomically.
 *
 * Threat model: any local OS user can read the file between `open` and
 * `rename`. We close that window by `openSync(O_CREAT|O_EXCL, 0o600)` so the
 * mode is set at creation (no chmod-after-create window) and by using a fresh
 * sibling path (`logindata.json.tmp`) so the destination either still holds
 * the previous tokens or holds the new ones — never partial.
 *
 * Refuses to write through a symlink so an attacker who controls the file
 * path cannot redirect the token write to a location they can read.
 */
export function writeLoginDataAtomic(filePath: string, data: LoginData): void {
  const tmpPath = filePath + '.tmp';

  // 1. Pre-clear any stale sidecar from a previous crash (between temp write
  //    and rename). Without this, O_EXCL below would error on a leftover
  //    sidecar and turn a one-off crash into a permanent save failure.
  try {
    fs.unlinkSync(tmpPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw e;
    }
  }

  // 2. Open the temp file with O_CREAT|O_EXCL|O_WRONLY so we never truncate an
  //    existing destination and the mode is set atomically at file creation.
  //    POSIX applies `mode` at open time — no chmod-after-create gap. O_EXCL
  //    also defends against a symlinked tmpPath (in the unlikely event a
  //    pre-existing logindata.json.tmp is itself a symlink, the open fails
  //    rather than silently writing through it).
  //
  //    These come from fs.constants, NOT hardcoded octals.
  //
  //    CORRECTED 2026-11-14: this used to declare `const O_CREAT = 0o100` and
  //    friends, with a comment asserting Node "does not expose a numeric
  //    constants export for these flags". That was false — `fs.constants`
  //    exists — and the hardcoded values were the Linux numbers, so they
  //    happened to work only there. On macOS O_CREAT is 512, not 64, and
  //    O_EXCL is 2048, not 128; passing the Linux bitmask meant `open` got no
  //    valid create flag and returned ENOENT against a perfectly writable
  //    directory. Found by running `npm run login` on a Mac: the whole OAuth
  //    flow succeeded, real tokens came back, and the token could not be saved
  //    — an ENOENT that looks like a permissions problem and is not.
  const { O_CREAT, O_WRONLY, O_EXCL } = fs.constants;
  const fd = fs.openSync(tmpPath, O_CREAT | O_WRONLY | O_EXCL, SECRET_FILE_MODE);

  try {
    const payload = JSON.stringify(data, null, 4);
    fs.writeSync(fd, payload);
    // Force the bytes (and the mode metadata) to disk before the rename so a
    // crash before rename does not leave a partial temp file as the only
    // recoverable token state.
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  // 3. POSIX rename is atomic w.r.t. concurrent readers and replaces the
  //    destination in-place. If the destination was a loose file (upgrade
  //    path), tighten the new file too so subsequent loads get a clean mode.
  fs.renameSync(tmpPath, filePath);
  tightenLoginDataIfLoose(filePath);
}

/**
 * Decodes the payload (claims) of a JWT access token without verifying its
 * signature — we only read claims we already trust the server for (exp,
 * token_details). Returns null for a malformed token.
 */
export function decodeTokenPayload(accessToken: string): Record<string, unknown> | null {
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function isTokenExpired(accessToken: string): boolean {
  const payload = decodeTokenPayload(accessToken);
  if (!payload || typeof payload.exp !== 'number') return true;

  // Expired if less than 10 minutes remaining — wide enough that a token
  // passing this check can't expire mid-fetch (matches the margin used by
  // carelink-python-client's reference implementation).
  return payload.exp * 1000 < Date.now() + 600 * 1000;
}

export async function refreshToken(loginData: LoginData): Promise<LoginData> {
  logger.info('Refreshing access token...', { component: 'token' });

  // On non-2xx we want enough context to diagnose Auth0 failures later
  // (issue #65: Auth0 has been seen returning an empty body with HTTP
  // 403 when the refresh token is revoked out-of-band by the CareLink
  // phone app). Axios throws on non-2xx, so the catch below logs status
  // + body before rethrowing so the caller — and operator reading the
  // bridge logs — can tell permanent-auth-failure apart from
  // transport-flapping without re-running the failing request.
  let data;
  try {
    const resp = await axios.post(
      loginData.token_url,
      qs.stringify({
        grant_type: 'refresh_token',
        client_id: loginData.client_id,
        refresh_token: loginData.refresh_token,
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        // ⚠ WITHOUT THIS the refresh has NO timeout (#241).
        //
        // `axios.post` here is the GLOBAL axios, whose `timeout` defaults to 0
        // (no limit) — the client instance's 15 s and the upload's 30 s do not
        // apply to it. This call runs inside authenticate() -> fetch() -> the
        // poll loop, so a token endpoint (or a proxy in front of it) that
        // accepts the connection and never answers blocks `requestLoop()`
        // indefinitely: no polls, no watchdog, no circuit trip, and
        // `systemctl is-active` stays green the whole time.
        //
        // 15 s matches `client.ts`, so the existing `decideRetry` classifies the
        // resulting ECONNABORTED as transport and the normal failure path runs.
        timeout: 15_000,
      },
    );
    data = resp.data;
  } catch (e) {
    const err = e as { response?: { status?: unknown; data?: unknown }; message?: string };
    const status = err.response?.status;
    const responseBody = err.response?.data;
    // ⚠ The raw body is NOT logged (#242). Redaction in `logger.ts` is
    // key-name matching, and it returns STRINGS unchanged — so an object body
    // was redacted correctly while a string body went to journald verbatim.
    // This request sends `refresh_token=<secret>` as a form body, so any
    // non-JSON 4xx that echoes the request (a WAF page, a reverse proxy, a
    // mis-pointed token_url) would have published a live refresh token at error
    // level. Auth0 also revokes the whole token family on reuse, so that leak is
    // a lockout as well.
    //
    // Only the shape and the vendor's own error code are logged: enough to tell
    // a revoked token from a transport failure, which is what this line is for.
    const bodyError =
      responseBody && typeof responseBody === 'object' && 'error' in responseBody
        ? String((responseBody as Record<string, unknown>)['error'])
        : undefined;
    logger.error('Refresh token request failed', {
      component: 'token',
      status: typeof status === 'number' ? status : 'no-response',
      token_url: loginData.token_url,
      has_response: Boolean(err.response),
      response_body_kind: responseBody === null ? 'null' : typeof responseBody,
      response_body_error: bodyError,
      error_message: err.message,
    });
    throw e;
  }

  loginData.access_token = data.access_token;
  if (data.refresh_token) {
    loginData.refresh_token = data.refresh_token;
  }

  logger.info('Token refreshed successfully', { component: 'token' });
  return loginData;
}

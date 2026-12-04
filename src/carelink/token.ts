import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as logger from '../logger.js';
import axios from 'axios';
import qs from 'qs';
import type { LoginData } from '../types/carelink.js';

const SECRET_FILE_MODE = 0o600;

/**
 * Sidecar that prevents a consumed refresh token from being replayed after a
 * restart (#327).
 *
 * THE PROBLEM
 * -----------
 * A refresh succeeds on the token endpoint: Auth0 rotates the refresh token and
 * invalidates the old one. Writing the new tokens to `logindata.json` then fails
 * (EACCES / ENOSPC / ENOENT). The process keeps serving from memory, but the
 * file on disk still holds the OLD, already-consumed refresh token. If the
 * process restarts before a later write succeeds, it reads that file and sends
 * the consumed token. Auth0's reuse detection treats that as theft, revokes the
 * whole credential family, and the bridge deletes its token file — a manual
 * `npm run login` away from recovery.
 *
 * THE MECHANISM: a write-ahead record
 * -----------------------------------
 * `logindata.json.pending` is written BEFORE the refresh POST and rewritten
 * after the response, then removed by the successful primary write. Three
 * phases, each a total order with no waiting on anything:
 *
 *   1. `writePendingRefresh(..., 'intent')` — records the SHA-256 of the refresh
 *      token about to be sent. Written before the POST.
 *   2. `writePendingRefresh(..., 'replacement', newTokens)` — after a 2xx,
 *      records the tokens that could not (yet) be written to the primary file.
 *   3. `writeLoginDataAtomic` — a successful primary write clears the record.
 *
 * On startup `reconcilePendingRefresh()` compares the record's digest with the
 * refresh token actually on disk:
 *
 *   - digest differs → the primary file already holds something newer than the
 *     record (the clear failed, or `npm run login` replaced the tokens), so the
 *     record is stale and is discarded.
 *   - digest matches, `replacement` present → the on-disk token is the one that
 *     refresh consumed and the replacement is durable: adopt it. No replay, no
 *     revocation, no re-login.
 *   - digest matches, only `intent` → it is unknown whether the POST reached
 *     Auth0, so sending the on-disk token could revoke the family. Refuse, and
 *     tell the operator to re-login.
 *   - unreadable / malformed → refuse for the same reason; `npm run login`
 *     clears it (the primary write clears the record), so this cannot deadlock.
 *
 * WHY NOT THE ALTERNATIVES
 * ------------------------
 * - "Persist the new refresh token atomically before it is used" is what the
 *   client already does; it is the write that fails, so it cannot help.
 * - "Record the consumed token's hash and refuse to replay it" without the
 *   intent phase leaves a window: a crash between the POST and the response.
 *   The intent record closes it.
 * - A best-effort in-memory flag cannot survive the restart that is the whole
 *   failure mode.
 *
 * The record is a secret (phase 2 carries a full token set), so it inherits the
 * ADR 0003 threat model exactly: `O_CREAT|O_EXCL` at mode 0600, `fsync` before
 * `rename`, atomic replacement, fresh sibling temp path.
 */
export type PendingRefreshPhase = 'intent' | 'replacement';

export interface PendingRefreshRecord {
  version: 1;
  phase: PendingRefreshPhase;
  /** SHA-256 of the refresh token this refresh sent to the token endpoint. */
  sentRefreshTokenSha256: string;
  /** Phase `replacement` only: the tokens the refresh returned. */
  data?: LoginData;
  /** Epoch ms the record was written; diagnosis only, never compared. */
  createdAt: number;
}

export const PENDING_REFRESH_SUFFIX = '.pending';

/**
 * Primary sidecar path — a sibling of the token file, so it shares the same
 * filesystem and (under the systemd unit) the same `ReadWritePaths=` grant.
 */
export function pendingRefreshPath(filePath: string): string {
  return filePath + PENDING_REFRESH_SUFFIX;
}

/**
 * Every place a record may live, in preference order.
 *
 * The sibling path is primary and is the only one that matters on a healthy
 * host. The fallback exists because the failure this guards against is a disk
 * path the bridge cannot write — a *directory-level* EACCES has to be
 * survivable, or the guard is absent exactly when it is needed. `os.tmpdir()`
 * is world-writable, so a directory permission problem cannot take it away;
 * the record is 0600 and its filename carries the uid.
 *
 * Reading consults every candidate, so a record written to the fallback is
 * still found by the next process — the path is derived, not remembered.
 *
 * Override: `CARELINK_PENDING_REFRESH_FILE` (single path) for an operator who
 * needs the record on a specific volume.
 */
export function pendingRefreshPaths(filePath: string): string[] {
  const paths: string[] = [];
  const override = process.env['CARELINK_PENDING_REFRESH_FILE'];
  if (override) paths.push(override);
  paths.push(pendingRefreshPath(filePath));
  // Fallback filename carries a digest of the token path, so two bridges on one
  // host (or two test instances) cannot read each other's records.
  const tag = createHash('sha256').update(filePath, 'utf8').digest('hex').slice(0, 16);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  paths.push(path.join(os.tmpdir(), `carelink-bridge-refresh-pending-${uid}-${tag}.json`));
  return [...new Set(paths)];
}

/** SHA-256 hex of a refresh token. Only the digest is ever stored. */
export function refreshTokenDigest(refreshToken: string): string {
  return createHash('sha256').update(refreshToken, 'utf8').digest('hex');
}

/**
 * Result of reading the sidecar. `corrupt` is distinct from `none` on purpose:
 * a record that exists but cannot be trusted proves a refresh was attempted and
 * that its outcome is unknown, so replaying the on-disk token is exactly the
 * wrong move. The caller must refuse and tell the operator to re-login.
 */
export type PendingRefreshLoad =
  | { kind: 'none' }
  | { kind: 'record'; record: PendingRefreshRecord; path: string }
  | { kind: 'corrupt'; reason: string; path: string };

function isValidPendingRefresh(data: unknown): data is PendingRefreshRecord {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  if (d['version'] !== 1) return false;
  if (d['phase'] !== 'intent' && d['phase'] !== 'replacement') return false;
  const digest = d['sentRefreshTokenSha256'];
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return false;
  if (typeof d['createdAt'] !== 'number') return false;
  if (d['phase'] === 'replacement') {
    const tokens = d['data'];
    if (!tokens || typeof tokens !== 'object') return false;
    const t = tokens as Record<string, unknown>;
    for (const field of ['access_token', 'refresh_token', 'client_id', 'token_url']) {
      if (typeof t[field] !== 'string' || t[field] === '') return false;
    }
  }
  return true;
}

/**
 * Reads every candidate without ever throwing.
 *
 * A missing file everywhere is `none`. An unparseable or shape-invalid one
 * ANYWHERE is `corrupt` and must stop a replay: it is the only indication that a
 * refresh was in flight, and a record we cannot read cannot be ruled out.
 *
 * When several candidates hold a record, a `replacement` record wins over an
 * `intent` one, and the newest `createdAt` breaks a tie. That ordering is not
 * cosmetic: the primary path can already hold the `intent` record from before a
 * POST while the fallback receives the `replacement` written after it, and the
 * caller must see the replacement — the record that makes replay unnecessary.
 */
export function loadPendingRefresh(filePath: string): PendingRefreshLoad {
  const found: Array<{ record: PendingRefreshRecord; path: string }> = [];

  for (const candidate of pendingRefreshPaths(filePath)) {
    let raw: string;
    try {
      raw = fs.readFileSync(candidate, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // Unreadable for another reason (EACCES on a folder we could not read):
      // we cannot rule out a record there, so treat it as corrupt.
      return { kind: 'corrupt', reason: (e as Error).message, path: candidate };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return {
        kind: 'corrupt',
        reason: 'not valid JSON: ' + (e as Error).message,
        path: candidate,
      };
    }
    if (!isValidPendingRefresh(parsed)) {
      return { kind: 'corrupt', reason: 'shape is not a valid pending refresh record', path: candidate };
    }
    found.push({ record: parsed, path: candidate });
  }

  if (found.length === 0) return { kind: 'none' };

  found.sort((a, b) => {
    const phaseRank = (r: PendingRefreshRecord) => (r.phase === 'replacement' ? 1 : 0);
    const byPhase = phaseRank(b.record) - phaseRank(a.record);
    return byPhase !== 0 ? byPhase : b.record.createdAt - a.record.createdAt;
  });
  return { kind: 'record', record: found[0]!.record, path: found[0]!.path };
}

/**
 * Writes (or overwrites) the sidecar atomically via the ADR 0003 sequence:
 * mode 0600 at open, `fsync` before `rename`, sibling temp path so a planted
 * symlink is replaced rather than written through.
 *
 * Tries each candidate in turn, because the failure being guarded against is a
 * directory the bridge cannot write. Throws only when no candidate accepted the
 * record — which is the one case where a restart can no longer be made safe.
 */
export function writePendingRefresh(
  filePath: string,
  phase: PendingRefreshPhase,
  sentRefreshToken: string,
  data?: LoginData,
): void {
  const record: PendingRefreshRecord = {
    version: 1,
    phase,
    sentRefreshTokenSha256: refreshTokenDigest(sentRefreshToken),
    ...(data ? { data } : {}),
    createdAt: Date.now(),
  };
  const payload = JSON.stringify(record, null, 4);

  let lastError: unknown;
  for (const candidate of pendingRefreshPaths(filePath)) {
    try {
      writeSecretFileAtomic(candidate, payload);
      return;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('no writable pending-refresh path');
}

/**
 * Removes every candidate. Best-effort — a record that survives a successful
 * primary write is harmless (startup discards it as stale once the digest no
 * longer matches), so a failed unlink is logged and never fails the token write
 * that just succeeded.
 */
export function clearPendingRefresh(filePath: string): void {
  for (const candidate of pendingRefreshPaths(filePath)) {
    try {
      fs.unlinkSync(candidate);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('Could not remove the pending-refresh record', {
          component: 'token',
          error: (e as Error).message,
          path: candidate,
        });
      }
    }
  }
}

export type PendingReconcile =
  | { kind: 'ok'; loginData: LoginData; adopted: boolean }
  | { kind: 'refuse'; message: string };

/**
 * Decides what a starting process may do with the token file on disk, given any
 * pending-refresh record. Pure apart from one stale-record unlink.
 *
 * Called with the freshly loaded `logindata.json`. Returns `refuse` when the
 * on-disk refresh token is (or may be) one Auth0 has already consumed — in that
 * case the caller MUST NOT send it. Never deletes `logindata.json` itself:
 * deleting the only credential is not a recovery.
 */
export function reconcilePendingRefresh(filePath: string, onDisk: LoginData): PendingReconcile {
  const pending = loadPendingRefresh(filePath);

  if (pending.kind === 'none') return { kind: 'ok', loginData: onDisk, adopted: false };

  if (pending.kind === 'corrupt') {
    return {
      kind: 'refuse',
      message:
        'Refusing to refresh: the pending-refresh record (' +
        pending.path +
        ') is unreadable (' +
        pending.reason +
        '), so it cannot be ruled out that the refresh token on disk has already been ' +
        'consumed. Sending it could revoke the whole credential family. Run ' +
        '"npm run login" to re-authenticate.',
    };
  }

  const { record } = pending;
  const onDiskDigest = refreshTokenDigest(onDisk.refresh_token);

  if (record.sentRefreshTokenSha256 !== onDiskDigest) {
    // The primary file moved past this record — a later write succeeded but the
    // clear did not, or `npm run login` replaced the tokens. Nothing to guard.
    clearPendingRefresh(filePath);
    logger.info('Discarded a stale pending-refresh record (token file is newer)', {
      component: 'token',
      path: pending.path,
    });
    return { kind: 'ok', loginData: onDisk, adopted: false };
  }

  if (record.data) {
    // The replacement tokens are durable: adopt them instead of replaying the
    // consumed token. This is the case the sidecar exists for.
    logger.warn(
      'Recovered unpersisted refreshed tokens from the pending-refresh record — ' +
        'the primary token file was behind, and replaying it would have revoked the credential family.',
      { component: 'token', path: pending.path },
    );
    return { kind: 'ok', loginData: record.data, adopted: true };
  }

  return {
    kind: 'refuse',
    message:
      'Refusing to refresh: a token refresh was started but its result was never saved, ' +
      'so the refresh token on disk may already be consumed. Sending it could revoke the ' +
      'whole credential family. Run "npm run login" to re-authenticate.',
  };
}

/**
 * Atomic 0600 write of a JSON payload — the shared implementation behind
 * `writeLoginDataAtomic` and `writePendingRefresh`.
 *
 * See ADR 0003 for the threat model: the window between creating the file and
 * it becoming world-readable does not exist because the mode is applied at
 * `open()`, and the destination is replaced by `rename` so it is never partial.
 */
function writeSecretFileAtomic(filePath: string, payload: string): void {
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

  // 2. O_CREAT|O_EXCL|O_WRONLY so we never truncate an existing destination and
  //    the mode is set atomically at file creation. POSIX applies `mode` at
  //    open time — no chmod-after-create gap. O_EXCL also defends against a
  //    symlinked tmpPath: the open fails rather than writing through it.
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
  writeSecretFileAtomic(filePath, JSON.stringify(data, null, 4));
  // A successful primary write makes any pending-refresh record obsolete: the
  // file now holds the newest tokens, so the #327 guard has nothing left to
  // protect. Done here (not only in the refresh path) so `npm run login` also
  // clears a record left by a previous run — otherwise a fresh login could be
  // followed by a spurious refusal.
  clearPendingRefresh(filePath);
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

  /**
   * ⚠ A 200 WITHOUT `access_token` IS NOT A SUCCESSFUL REFRESH.
   *
   * The assignment below used to be unconditional. A token endpoint that answers
   * 200 with a JSON body carrying no `access_token` (a captive portal page, a
   * proxy's own error document, a vendor change, a truncated response) therefore
   * wrote `access_token: undefined` over a working file — and the loader then
   * refuses that file, so the ONLY copy of a working credential is destroyed by
   * a response that told us nothing.
   *
   * Measured consequence if it is allowed through: `updateNextScheduledRefresh`
   * is handed `undefined`, and `writeLoginDataAtomic` persists an invalid
   * document. The operator's next start cannot log in and has no file to keep.
   *
   * Rejecting here is safe for the retry loop: the thrown error has no
   * `response`, so `decideRetry` classifies it as an unknown error rather than a
   * permanent credential failure, and `isPermanentRefreshFailure` is false — so
   * the file is RETAINED and the poll retries. The `#327` intent record is left
   * in place, because a body we could not read tells us nothing about whether
   * the token was consumed.
   */
  const accessToken = (data as { access_token?: unknown }).access_token;
  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    logger.error(
      'Token endpoint answered 200 with no usable access_token — keeping the existing credential. ' +
        'A 200 carrying no token means the response was not a token: check for a captive portal, a ' +
        'proxy error page, or a vendor change.',
      {
        component: 'token',
        access_token_kind: accessToken === undefined ? 'absent' : typeof accessToken,
        response_body_kind: data === null ? 'null' : typeof data,
      },
    );
    throw new Error(
      'Token refresh returned no access_token. The credential file was kept, not overwritten.',
    );
  }

  loginData.access_token = accessToken;
  if (data.refresh_token) {
    loginData.refresh_token = data.refresh_token;
  }

  logger.info('Token refreshed successfully', { component: 'token' });
  return loginData;
}

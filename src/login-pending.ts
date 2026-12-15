import fs from 'node:fs';
import crypto from 'node:crypto';
import * as logger from './logger.js';

/**
 * The PKCE verifier for a login that is waiting for a human (#341).
 *
 * WHY THIS FILE HAS TO EXIST
 * --------------------------
 * A supplied `CARELINK_LOGIN_CALLBACK_URL` is only redeemable with the PKCE
 * `code_verifier` that produced the `code_challenge` in the authorize URL the
 * operator logged in with. Auth0 checks it: the code is bound to the challenge,
 * so a code obtained in one process cannot be exchanged by another one that
 * generated a fresh verifier. Two runs, one credential — the verifier has to be
 * carried between them.
 *
 * That is not a workaround, it is the same two-step shape
 * `carelink_pkce_login.py` already uses (`start` → `finish`), and it is the only
 * way a login can be completed when the paste prompt and the token exchange are
 * not in the same interactive session — which is exactly the headless case.
 *
 * The flow it enables:
 *
 *   1. `dist/main.js` (or `npm run login`) reaches strategy 3, prints the
 *      authorize URL, saves `{verifier, state}` here and fails non-interactively
 *      (exit 78, or the prompt's EOF error).
 *   2. The operator opens that URL from the journal, logs in, and gets the
 *      redirect URL with `code=…&state=…`.
 *   3. The service starts again with `CARELINK_LOGIN_CALLBACK_URL` set. The
 *      verifier is loaded from here, the `state` is checked against the
 *      supplied URL, and the exchange uses the matching verifier.
 *
 * The file lives beside the token (`logindata.json.pending-login.json`) and is
 * mode 0600: a verifier plus a code is a credential pair, so it gets the same
 * posture as `logindata.json` (ADR 0003). It is deleted once a token is written.
 *
 * ⚠ Namespaced deliberately: `token.ts` uses `logindata.json.pending` for its
 * refresh-intent record, and two records on one path would be a bug of exactly
 * the kind this repo keeps finding.
 */

export interface PendingLogin {
  /** The PKCE code_verifier the authorize URL's challenge was built from. */
  verifier: string;
  /** The `state` the authorize URL carried, echoed back on the redirect. */
  state: string;
  /** When this login attempt started (ms since epoch). */
  createdAt: number;
}

/**
 * How long a parked verifier is worth trying.
 *
 * Auth0's login session expires quickly (that expiry is the reason
 * `carelink_pkce_login.py` exists at all), and an authorization code is
 * short-lived and single-use regardless. A stale verifier can only produce an
 * `invalid_grant` that reads like a client bug, so an old record is discarded
 * and reported as "start a fresh login" instead.
 */
export const PENDING_LOGIN_MAX_AGE_MS = 15 * 60 * 1000;

/** Where the pending record for a given token path lives. */
export function pendingLoginFile(tokenPath: string): string {
  return tokenPath + '.pending-login.json';
}

/**
 * Park a verifier for a later run. Best-effort: a read-only directory must not
 * turn a login that is otherwise working into a crash, so callers log and
 * continue on a throw.
 */
export function savePendingLogin(tokenPath: string, pending: PendingLogin): void {
  const target = pendingLoginFile(tokenPath);
  const tmp = target + '.tmp';
  // A crash between open and rename leaves `*.tmp` behind, and an O_EXCL open
  // would then fail forever with EEXIST — turning a one-off crash into a
  // permanent "the callback route cannot be saved" failure. Clear a stale
  // sidecar first (same defence as src/carelink/token.ts).
  try {
    fs.unlinkSync(tmp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  // 0600 at creation, not via a later chmod — the window is the bug ADR 0003
  // exists to close.
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(pending));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

/**
 * Load a pending record, or `undefined` when there is none, it is unreadable,
 * or it is older than `maxAgeMs`.
 *
 * Never throws: an unparseable record means "no usable attempt", and the caller's
 * error message says to start a fresh login, which is the correct action for
 * every failure mode here.
 */
export function loadPendingLogin(
  tokenPath: string,
  now: number = Date.now(),
  maxAgeMs: number = PENDING_LOGIN_MAX_AGE_MS,
): PendingLogin | undefined {
  const target = pendingLoginFile(tokenPath);
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn('Ignoring an unparseable pending-login record', {
      component: 'login',
      path: target,
    });
    return undefined;
  }
  const record = parsed as Partial<PendingLogin> | null;
  if (
    !record ||
    typeof record.verifier !== 'string' || record.verifier === '' ||
    typeof record.state !== 'string' || record.state === '' ||
    typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)
  ) {
    logger.warn('Ignoring a malformed pending-login record', { component: 'login', path: target });
    return undefined;
  }
  if (now - record.createdAt > maxAgeMs) return undefined;
  return { verifier: record.verifier, state: record.state, createdAt: record.createdAt };
}

/** Remove the pending record. No-op when there is nothing to remove. */
export function clearPendingLogin(tokenPath: string): void {
  try {
    fs.unlinkSync(pendingLoginFile(tokenPath));
  } catch {
    /* already gone */
  }
}

/** The S256 challenge for a verifier — the same arithmetic every strategy uses. */
export function codeChallengeFor(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

import { describe, it, expect } from 'vitest';
import { isPermanentRefreshFailure, refreshOutcomeUnknown } from '../src/refresh-failure.js';

/**
 * Refresh-failure classification contract.
 *
 * Source: https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/medtronic-carelink-2026-07-21/02-ecosystem-parity.md
 * (memo line 40: "classify permanent auth failures separately from
 * transport/5xx failures").
 *
 * Issue #65 established that a 401/403 is permanent even with an EMPTY body:
 * Auth0 answers 403 when the refresh token is revoked out-of-band (e.g. the
 * CareLink phone app logging in), so the body cannot be required there.
 * Issue #319 established the other half: a bare 4xx is NOT evidence about the
 * credential. 408, 425 and 429-without-Retry-After are transient, and so are
 * 404/410 (the endpoint moved, not the token) and a 400 that does not name
 * `invalid_grant` / `invalid_client`.
 *
 * The behaviours the predicate must enforce:
 *   1. 400/422 + `invalid_grant`/`invalid_client` → permanent (delete token).
 *   2. 401/403 → permanent, body or no body (the observed revocation, #65).
 *   3. Any other 4xx → transient. Deleting the only credential cannot fix a
 *      rate limit, a timeout, a moved endpoint or a malformed request.
 *   4. 4xx + a usable Retry-After → transient (honour Retry-After); an empty
 *      Retry-After value is absent, not an instruction.
 *   5. HTTP 5xx and transport errors → transient (server/network, not token).
 *
 * 4xx + Retry-After is a narrow edge case — Auth0 in practice never
 * sends it — but the predicate handles it correctly so a future tenant
 * change can't silently delete the token file.
 */

function axiosError(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): unknown {
  return {
    response: { status, data: body, headers },
  };
}

function transportError(code: string): unknown {
  // Axios sets `code` for transport-level failures.
  return { code, message: 'simulated transport error' };
}

describe('isPermanentRefreshFailure', () => {
  describe('permanent (token MUST be deleted)', () => {
    it('returns true for HTTP 400 + invalid_grant', () => {
      expect(
        isPermanentRefreshFailure(axiosError(400, { error: 'invalid_grant' })),
      ).toBe(true);
    });

    it('returns true for HTTP 400 + invalid_client', () => {
      expect(
        isPermanentRefreshFailure(axiosError(400, { error: 'invalid_client' })),
      ).toBe(true);
    });

    it('returns true even when the body also carries an error_description', () => {
      // Auth0 commonly returns both `error` and `error_description`. The
      // predicate must key on status alone (with no Retry-After); the
      // description is human text and must not be inspected.
      expect(
        isPermanentRefreshFailure(axiosError(400, {
          error: 'invalid_grant',
          error_description: 'Refresh token expired',
        })),
      ).toBe(true);
    });

    // Issue #65: this is the regression test that pinned the bug.
    // Auth0 returns HTTP 403 with an empty body when the refresh token
    // has been revoked out-of-band (carepartner account logging in on
    // the CareLink phone app is the canonical trigger). Pre-fix the
    // predicate returned false → bridge looped forever. Post-fix it
    // returns true → bridge prompts for re-login.
    it('returns true for HTTP 403 with an empty body (#65 regression)', () => {
      expect(
        isPermanentRefreshFailure(axiosError(403, null)),
      ).toBe(true);
    });

    it('returns true for HTTP 403 with a JSON body (#65 regression, JSON shape)', () => {
      // Some Auth0 tenants return a small JSON body alongside 403; the
      // predicate must not require an empty body.
      expect(
        isPermanentRefreshFailure(axiosError(403, { error: 'forbidden' })),
      ).toBe(true);
    });

    it('returns true for HTTP 401 with no body', () => {
      expect(
        isPermanentRefreshFailure(axiosError(401, null)),
      ).toBe(true);
    });

    // CHANGED for #319. This used to assert `true` ("misconfigured token_url or
    // moved endpoint — surface it"). A 404 is evidence about the ENDPOINT, not
    // about the refresh token: deleting the only copy of the credential does not
    // repair a wrong `token_url`, and it converts a configuration error into a
    // re-login. The fetch loop still surfaces it — decideRetry fails fast on 404
    // and the circuit breaker trips on repeats — so it is loud without being
    // destructive.
    it('returns false for HTTP 404 from the refresh endpoint (endpoint, not credential)', () => {
      expect(
        isPermanentRefreshFailure(axiosError(404, { error: 'not_found' })),
      ).toBe(false);
    });

    it('returns false for HTTP 410 from the refresh endpoint (endpoint, not credential)', () => {
      expect(
        isPermanentRefreshFailure(axiosError(410, { error: 'gone' })),
      ).toBe(false);
    });

    it('returns true for HTTP 422 (e.g. malformed refresh token)', () => {
      expect(
        isPermanentRefreshFailure(axiosError(422, { error: 'invalid_grant' })),
      ).toBe(true);
    });

    it('returns false for HTTP 422 WITHOUT an invalid_grant body', () => {
      // 422 is not canonical OAuth; only the body can make it evidence.
      expect(isPermanentRefreshFailure(axiosError(422, { error: 'unprocessable' }))).toBe(false);
    });

    it('returns false for HTTP 400 + invalid_request (our request was malformed)', () => {
      // The token is not accused; the request is. Re-login would not help.
      expect(
        isPermanentRefreshFailure(axiosError(400, { error: 'invalid_request' })),
      ).toBe(false);
    });

    it('returns false for HTTP 400 with an empty body', () => {
      // Auth0's revocation signal is 401/403. A bare 400 says nothing.
      expect(isPermanentRefreshFailure(axiosError(400, null))).toBe(false);
      expect(isPermanentRefreshFailure(axiosError(400, {}))).toBe(false);
    });
  });

  describe('recoverable (token MUST be retained)', () => {
    it('returns false for HTTP 500', () => {
      expect(
        isPermanentRefreshFailure(axiosError(500, { error: 'server_error' })),
      ).toBe(false);
    });

    it('returns false for HTTP 503', () => {
      expect(
        isPermanentRefreshFailure(axiosError(503, { error: 'unavailable' })),
      ).toBe(false);
    });

    it('returns false for HTTP 502 / 504 (transient gateway failures)', () => {
      expect(isPermanentRefreshFailure(axiosError(502, null))).toBe(false);
      expect(isPermanentRefreshFailure(axiosError(504, null))).toBe(false);
    });

    it('returns false for HTTP 408 Request Timeout (#319)', () => {
      // Transport-shaped: the server gave up waiting for our request. Nothing
      // about the refresh token. The old predicate deleted the credential here.
      expect(isPermanentRefreshFailure(axiosError(408, null))).toBe(false);
      expect(isPermanentRefreshFailure(axiosError(408, { error: 'timeout' }))).toBe(false);
    });

    it('returns false for HTTP 425 Too Early (#319)', () => {
      // Replay protection on a retried request. Transient by definition.
      expect(isPermanentRefreshFailure(axiosError(425, null))).toBe(false);
    });

    it('returns false for HTTP 429 WITHOUT Retry-After (#319)', () => {
      // RFC 7231 makes the header optional. "Slow down" is not "your token is
      // dead"; decideRetry supplies capped exponential backoff instead.
      expect(isPermanentRefreshFailure(axiosError(429, { error: 'rate_limited' }))).toBe(false);
      expect(isPermanentRefreshFailure(axiosError(429, null))).toBe(false);
    });

    it('returns false for HTTP 409 / 418 / 451 / 499 (no established meaning here) (#319)', () => {
      for (const status of [409, 418, 451, 499]) {
        expect(isPermanentRefreshFailure(axiosError(status, { error: 'whatever' })), String(status)).toBe(false);
      }
    });

    it('treats an EMPTY Retry-After value as absent, not as a backoff instruction', () => {
      // `retry-after: ''` carries no delay. It must not suppress the permanent
      // classification of a genuine revocation, and it must not make a bare 4xx
      // permanent either — status alone decides that.
      expect(isPermanentRefreshFailure(axiosError(403, null, { 'retry-after': '' }))).toBe(true);
      expect(isPermanentRefreshFailure(axiosError(429, null, { 'retry-after': '' }))).toBe(false);
      expect(isPermanentRefreshFailure(axiosError(408, null, { 'retry-after': '' }))).toBe(false);
    });

    it('returns false for HTTP 429 with a Retry-After header (transient)', () => {
      // Auth0 / a future tenant change could start returning 429 +
      // Retry-After on the refresh endpoint. Server is asking us to
      // back off, so the refresh token may still be valid.
      expect(
        isPermanentRefreshFailure(axiosError(
          429,
          { error: 'rate_limited' },
          { 'retry-after': '5' },
        )),
      ).toBe(false);
    });

    it('returns false for HTTP 403 with a Retry-After header (transient)', () => {
      // 4xx + Retry-After is the narrow edge case the predicate handles
      // to stay robust against future tenant behaviour changes.
      expect(
        isPermanentRefreshFailure(axiosError(
          403,
          { error: 'temporarily_blocked' },
          { 'retry-after': '30' },
        )),
      ).toBe(false);
    });

    it('returns false for HTTP 400 with a Retry-After header (transient)', () => {
      // Same edge case at the OAuth-canonical status.
      expect(
        isPermanentRefreshFailure(axiosError(
          400,
          { error: 'invalid_grant' },
          { 'retry-after': '60' },
        )),
      ).toBe(false);
    });

    it('honours a numeric Retry-After value of 0 as a no-op signal', () => {
      // RFC 7231 allows retry-after=0 (try again immediately). The
      // presence of the header alone signals "transient", so the
      // predicate must classify this as recoverable. The fetch loop's
      // decideRetry decides the *delay*; this predicate decides *whether
      // to delete the token*.
      expect(
        isPermanentRefreshFailure(axiosError(
          429,
          { error: 'rate_limited' },
          { 'retry-after': '0' },
        )),
      ).toBe(false);
    });

    it('returns false for ECONNRESET (transport failure)', () => {
      expect(isPermanentRefreshFailure(transportError('ECONNRESET'))).toBe(false);
    });

    it('returns false for ETIMEDOUT (transport failure)', () => {
      expect(isPermanentRefreshFailure(transportError('ETIMEDOUT'))).toBe(false);
    });

    it('returns false for ENOTFOUND (DNS failure)', () => {
      expect(isPermanentRefreshFailure(transportError('ENOTFOUND'))).toBe(false);
    });
  });

  describe('refreshOutcomeUnknown — did the token endpoint possibly consume it?', () => {
    it('is false when the endpoint answered, whatever the status', () => {
      // A 5xx means Auth0 did NOT issue a replacement, so the token was not
      // rotated and a restart may safely retry it.
      expect(refreshOutcomeUnknown(axiosError(500, null))).toBe(false);
      expect(refreshOutcomeUnknown(axiosError(429, null))).toBe(false);
      expect(refreshOutcomeUnknown(axiosError(400, { error: 'invalid_grant' }))).toBe(false);
    });

    it('is false when the request provably never reached the host', () => {
      for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']) {
        expect(refreshOutcomeUnknown({ code }), code).toBe(false);
      }
    });

    it('is true when a request may have been processed and the response lost', () => {
      // Timeout / mid-flight reset: the token may already be consumed.
      expect(refreshOutcomeUnknown({ code: 'ECONNABORTED' })).toBe(true);
      expect(refreshOutcomeUnknown({ code: 'ETIMEDOUT' })).toBe(true);
      expect(refreshOutcomeUnknown({ code: 'ECONNRESET' })).toBe(true);
      expect(refreshOutcomeUnknown(new Error('socket hang up'))).toBe(true);
      // Axios 1.x wraps some of these in `cause`.
      expect(refreshOutcomeUnknown({ cause: { code: 'ETIMEDOUT' } })).toBe(true);
    });

    it('is true for a bare object with no response and no recognised code', () => {
      expect(refreshOutcomeUnknown({})).toBe(true);
    });
  });

  describe('defensive defaults', () => {
    it('returns false for null', () => {
      expect(isPermanentRefreshFailure(null)).toBe(false);
    });

    it('returns false for undefined', () => {
      expect(isPermanentRefreshFailure(undefined)).toBe(false);
    });

    it('returns false for a plain Error with no response', () => {
      // Local exceptions from our own code (e.g. writeLoginDataAtomic's
      // ENOENT/EACCES) must not be classified as permanent.
      expect(isPermanentRefreshFailure(new Error('EACCES'))).toBe(false);
    });

    it('returns false for a string (TypeScript unknown at the boundary)', () => {
      expect(isPermanentRefreshFailure('something')).toBe(false);
    });

    it('returns false for a number', () => {
      expect(isPermanentRefreshFailure(42)).toBe(false);
    });

    it('returns false for an error-like object with response but no status', () => {
      expect(isPermanentRefreshFailure({ response: { data: { error: 'x' } } })).toBe(false);
    });

    it('returns false for an error-like object with response but a non-numeric status', () => {
      expect(isPermanentRefreshFailure({ response: { status: 'bad', data: {} } })).toBe(false);
    });
  });
});
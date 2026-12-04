/**
 * Refresh-failure classification predicate.
 *
 * The bridge previously deleted `logindata.json` on *any* exception thrown
 * from the refresh code path, which conflated three distinct failure modes:
 *
 *   (a) Permanent auth failures — the refresh token is invalid and the
 *       operator must re-login.
 *
 *   (b) Transport / 5xx / throttling failures — server is unreachable,
 *       rate-limiting, or transiently broken. Refresh token is still good;
 *       retain the file so the next fetch cycle can re-attempt refresh.
 *
 *   (c) Non-OAuth exceptions thrown from our own code path
 *       (`writeLoginDataAtomic` EACCES / ENOSPC, malformed JSON, etc.)
 *       — these are local-disk failures, not Auth0 contracts. Retain
 *       the file and surface the real error.
 *
 * ── THE RULE ─────────────────────────────────────────────────────────────
 *
 * Delete the cached credential only on *positive evidence* that the refresh
 * token itself is dead:
 *
 *   - HTTP 400 / 422 whose body carries the OAuth error `invalid_grant` or
 *     `invalid_client` — the token endpoint saying, in the protocol's own
 *     vocabulary, that this credential will not work.
 *   - HTTP 401 / 403 — the authority refusing this client. Auth0 answers 403
 *     with an *empty body* when the refresh token is revoked out of band by
 *     the CareLink phone app (#65), so the body cannot be required here.
 *
 * Everything else is recoverable, because a bare 4xx is not evidence about
 * the token:
 *
 *   - 408 (request timeout) and 425 (too early) are transport-shaped.
 *   - 429 without `Retry-After` is legal per RFC 7231 and says only "slow
 *     down"; decideRetry supplies capped exponential backoff.
 *   - 404 / 410 say the *endpoint* moved or is gone — evidence about
 *     configuration, not about the credential, and deleting the only copy of
 *     a refresh token does not fix a wrong `token_url`. The retry loop
 *     surfaces the status at error level and the circuit breaker trips.
 *   - 400 without `invalid_grant` / `invalid_client` (e.g. `invalid_request`)
 *     means *our request* was malformed, not that the token is dead.
 *   - 409 / 418 / 451 / 499 and any other unenumerated 4xx: no established
 *     meaning for this endpoint, so no evidence.
 *
 * The asymmetry is deliberate (#319). A false "transient" keeps a dead token
 * and loops with a visible error and a moving metric until the operator acts;
 * the feed is down either way, and the action is the same. A false
 * "permanent" deletes the only credential and turns a proxy hiccup into a
 * manual re-login.
 *
 * `Retry-After` wins over the 400/401/403/422 cases: if the server says when
 * to come back, it is not telling us the token is dead. An *empty*
 * `Retry-After` value carries no delay, so it is treated as absent rather than
 * as an instruction.
 *
 * Source: https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/medtronic-carelink-2026-07-21/02-ecosystem-parity.md
 * (memo line 40: "classify permanent auth failures separately from
 * transport/5xx failures; honour Retry-After, add jitter, use capped
 * exponential delay, use status-aware retry").
 */

/** Statuses that reject this client regardless of body (observed, #65). */
const PERMANENT_STATUS: ReadonlySet<number> = new Set([401, 403]);

/**
 * Statuses where the body decides. 422 is not canonical OAuth, but a tenant
 * that returns it *with* `invalid_grant` / `invalid_client` has said the same
 * thing, and `test/refresh-failure.test.ts` already pinned that shape.
 */
const BODY_DECIDES_STATUS: ReadonlySet<number> = new Set([400, 422]);

/** The two OAuth error codes that mean "this credential is no good". */
const DEAD_TOKEN_ERRORS: ReadonlySet<string> = new Set(['invalid_grant', 'invalid_client']);

/**
 * Returns true when `error` represents a permanent Auth0 refresh failure that
 * justifies deleting the cached `logindata.json`. Returns false for transport
 * errors, 5xx, throttling, 4xx-with-Retry-After, 4xx carrying no evidence
 * about the credential, and any non-Axios exception.
 *
 * Accepts the loose `unknown` shape so callers don't need to narrow before
 * passing the error in.
 */
export function isPermanentRefreshFailure(error: unknown): boolean {
  // Axios HTTP errors carry the response on `error.response` (an Axios
  // extension; not on standard Error). Inspect it without forcing a cast
  // that would mislead readers — narrow inline.
  if (!error || typeof error !== 'object') return false;
  const e = error as { response?: unknown; code?: unknown };

  const response = e.response;
  if (!response || typeof response !== 'object') return false;
  const r = response as { status?: unknown; data?: unknown; headers?: unknown };
  if (typeof r.status !== 'number') return false;

  // 5xx is always transient — server is the problem, not the token.
  // The retry-policy's capped-exponential + jitter handles 5xx.
  if (r.status >= 500) return false;

  // Only 4xx-from-refresh can be a permanent auth failure. Anything
  // else (1xx/2xx/3xx) reaching here is a non-error status — treat as
  // not-permanent so the caller doesn't accidentally delete the token
  // file on a successful-but-misclassified response.
  if (r.status < 400) return false;

  // 4xx with Retry-After: the server is asking us to back off and try
  // again later. That's transient, regardless of the body's `error`
  // field. (Retry-After on a 4xx is uncommon but legal per RFC 7231;
  // honour it.)
  if (hasRetryAfter(r.headers)) return false;

  // 401 / 403: the token endpoint refusing this client. The observed shape
  // for an out-of-band revocation (#65), and the one case where the body is
  // expected to be empty, so it cannot be made to carry evidence.
  if (PERMANENT_STATUS.has(r.status)) return true;

  // 400 / 422: only when the body names the credential as unusable.
  if (BODY_DECIDES_STATUS.has(r.status)) return bodySignalsDeadToken(r.data);

  // Everything else: no evidence that the refresh token is dead. 404/410
  // describe the endpoint; 408/425/429 describe the network or the rate;
  // the rest have no established meaning here (#319).
  return false;
}

/**
 * True when an OAuth error body carries `invalid_grant` or `invalid_client`.
 *
 * The body is normally a parsed object (axios parses JSON), but a proxy or
 * WAF can hand back a form-encoded or plain-text body, and some endpoints
 * answer `application/x-www-form-urlencoded`. Both shapes are read; anything
 * else is "no evidence".
 */
function bodySignalsDeadToken(data: unknown): boolean {
  let body: unknown = data;

  if (typeof body === 'string') {
    const text = body;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON. Look for the OAuth code as a whole word in the raw text —
      // bounded by non-word characters so `invalid_grant_here` does not match
      // on a substring.
      return /(?:^|[^a-z_])invalid_(?:grant|client)(?:[^a-z_]|$)/i.test(text);
    }
  }

  if (body && typeof body === 'object') {
    const value = (body as Record<string, unknown>)['error'];
    if (typeof value === 'string') {
      return DEAD_TOKEN_ERRORS.has(value.trim().toLowerCase());
    }
  }

  return false;
}

/**
 * True when a refresh failure leaves it genuinely UNKNOWN whether the token
 * endpoint processed the request — i.e. whether the refresh token we sent has
 * been consumed and replaced.
 *
 * This decides whether the durable "I sent this token" record (#327) may be
 * cleared after a failed refresh:
 *
 *   - Any HTTP response, even a 5xx: the endpoint answered and did not issue a
 *     replacement, so the token was not rotated. Clear the record; a restart may
 *     safely send the same token again.
 *   - No response, but an error code that proves the request never reached the
 *     host (DNS failure, connection refused, unparseable URL): also clear — the
 *     token certainly was not spent.
 *   - Anything else with no response (timeout, connection reset mid-flight):
 *     UNKNOWN. Keep the record: on the next start the bridge must not send a
 *     token that may already have been consumed.
 *
 * Deliberately conservative on the last case. The cost of guessing wrong is a
 * revoked credential family; the cost of keeping the record is a re-login the
 * operator would have needed anyway.
 */
export function refreshOutcomeUnknown(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { response?: unknown; code?: unknown; cause?: { code?: unknown } };

  if (e.response && typeof e.response === 'object') return false;

  const code = typeof e.code === 'string'
    ? e.code
    : typeof e.cause?.code === 'string' ? e.cause.code : '';

  // Codes that prove no connection was established to the token endpoint.
  const NEVER_SENT: ReadonlySet<string> = new Set([
    'ENOTFOUND',      // DNS: host does not resolve
    'EAI_AGAIN',      // DNS: temporary resolver failure
    'ECONNREFUSED',   // nothing listening
    'EHOSTUNREACH',   // no route to the host
    'ENETUNREACH',    // no route to the network
    'ERR_INVALID_URL',// request never built
  ]);
  if (NEVER_SENT.has(code)) return false;

  // No response and no proof it was never sent: the request may have been
  // processed and the response lost.
  return true;
}

/**
 * Reads the `Retry-After` header from an Axios response.headers bag.
 *
 * We don't parse the value here (we don't need the delay in milliseconds;
 * the refresh path always rethrows on non-2xx and lets the fetch loop's
 * decideRetry apply its own backoff). Presence of a *usable* value alone is
 * the contract: an empty string is a header with no delay in it, not an
 * instruction to come back later, so it does not suppress a permanent
 * classification.
 */
function hasRetryAfter(headers: unknown): boolean {
  if (!headers || typeof headers !== 'object') return false;
  const h = headers as Record<string, unknown>;
  // Axios normalises header keys to lowercase. Look for the canonical
  // name and a few case variants the broader HTTP ecosystem uses.
  const candidates = ['retry-after', 'Retry-After', 'RETRY-AFTER'];
  for (const key of candidates) {
    const v = h[key];
    if (typeof v === 'string' && v.trim() !== '') return true;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return true;
  }
  return false;
}

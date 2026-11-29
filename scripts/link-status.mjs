// Link-status classification, shared between the checker and its tests.
//
// WHY THIS IS A SEPARATE MODULE
// ----------------------------
// `cross-links` runs on every PR and is a required context, so a wrong verdict
// blocks unrelated merges — which is exactly what happened on 2026-11-28, when
// GitHub throttled the CI runner and answered 429/503 for links that return 200
// when fetched directly. The failure count even GREW across identical runs on
// unchanged content (1 → 12 → 17). The script reported that as "broken".
//
// A status is only a verdict about the LINK when the server has actually
// answered about it. Everything else is a verdict about the SERVER, and must be
// surfaced without failing the gate.

/**
 * Statuses meaning "the server declined to answer", not "the file is gone".
 *
 * 5xx and the throttle codes. 408 (request timeout) and 425 (too early) are
 * included because they are the same shape: no opinion about the resource.
 */
export const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 508, 522, 524]);

/** Subset worth retrying in place — GitHub's throttle is short-lived. */
export const RETRY_STATUSES = new Set([429, 502, 503, 504]);

/** Backoff between retries. Measured shape: a throttle that tightens, not clears. */
export const RETRY_DELAYS_MS = [1_000, 4_000, 10_000];

/** Statuses that are a definitive "this link is wrong". */
export const DEFINITIVE_LINK_FAILURES = new Set([404, 410]);

/**
 * Classify an HTTP status for one link.
 *
 * `ok`         — 2xx/3xx: verified.
 * `broken`     — the server said this resource is gone: fail the gate.
 * `unverified` — no verdict was obtained: report, do not fail.
 */
export function classifyStatus(status) {
  if (typeof status !== 'number' || !Number.isFinite(status) || status === 0) {
    return 'unverified';
  }
  if (status >= 200 && status < 400) return 'ok';
  if (DEFINITIVE_LINK_FAILURES.has(status)) return 'broken';
  if (TRANSIENT_STATUS.has(status)) return 'unverified';
  // Everything else (401, 403, 451, odd 4xx) is not proof a link is wrong
  // either — GitHub answers 404 for private repos to anonymous callers, and a
  // 403 from a WAF is the server's decision, not the path's. Treat as
  // unverified rather than accusing the link.
  return 'unverified';
}

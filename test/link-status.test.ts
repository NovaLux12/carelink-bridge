import { describe, it, expect } from 'vitest';
import {
  classifyStatus,
  TRANSIENT_STATUS,
  DEFINITIVE_LINK_FAILURES,
  RETRY_STATUSES,
} from '../scripts/link-status.mjs';

/**
 * `cross-links` is a required context on `main`, so a wrong verdict blocks
 * every unrelated PR. Measured 2026-11-28: GitHub throttled the CI runner and
 * answered 503 for a link that returns 200 when fetched directly; the reported
 * failure count GREW across identical runs on unchanged content (1 → 12 → 17)
 * and the message blamed a rename on the research side that never happened.
 *
 * These assertions exist so the gate cannot regress to treating a server's
 * refusal to answer as evidence that a path moved.
 */
describe('classifyStatus', () => {
  it('treats a definitive 404/410 as broken', () => {
    expect(classifyStatus(404)).toBe('broken');
    expect(classifyStatus(410)).toBe('broken');
    expect(DEFINITIVE_LINK_FAILURES.has(404)).toBe(true);
  });

  it('never calls a throttle or a 5xx a broken link', () => {
    for (const status of [429, 500, 502, 503, 504, 522, 524]) {
      expect(classifyStatus(status), `HTTP ${status}`).toBe('unverified');
      expect(TRANSIENT_STATUS.has(status), `HTTP ${status}`).toBe(true);
    }
  });

  it('treats no-response as unverified, not broken', () => {
    // A DNS or TLS failure leaves status at 0. It is indistinguishable from a
    // throttle from the checker's point of view, and accusing the link of being
    // wrong on that basis is the class of defect this file prevents.
    expect(classifyStatus(0)).toBe('unverified');
    expect(classifyStatus(undefined)).toBe('unverified');
    expect(classifyStatus(Number.NaN)).toBe('unverified');
  });

  it('treats 2xx and 3xx as verified', () => {
    expect(classifyStatus(200)).toBe('ok');
    expect(classifyStatus(204)).toBe('ok');
    expect(classifyStatus(301)).toBe('ok');
  });

  it('does not accuse a link of being broken on an auth or WAF answer', () => {
    // GitHub answers 404 to anonymous callers for private repos and 403 from a
    // WAF for rate-limited agents. Neither is the path's fault.
    expect(classifyStatus(401)).toBe('unverified');
    expect(classifyStatus(403)).toBe('unverified');
    expect(classifyStatus(451)).toBe('unverified');
  });

  it('retries exactly the statuses that are worth retrying', () => {
    for (const status of RETRY_STATUSES) {
      expect(TRANSIENT_STATUS.has(status), `retry ${status} must be unverified`).toBe(true);
    }
    // 404 must never be retried: it is a verdict, and retrying it only slows
    // the gate down for the case that genuinely needs to fail.
    expect(RETRY_STATUSES.has(404)).toBe(false);
  });
});

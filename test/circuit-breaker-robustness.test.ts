import { describe, it, expect } from 'vitest';
import { CircuitBreaker } from '../src/circuit-breaker.js';

/**
 * Two ways the breaker could lie about health (#255, #256).
 *
 * 1. A 200 with an empty body was recorded as a SUCCESS, so a vendor host
 *    answering `{}` forever produced `consecutiveFailures: 0` during a total
 *    outage.
 * 2. `circuitOpenUntil` was restored from disk with no upper bound, so a
 *    backwards clock step could pin the circuit open indefinitely.
 */
describe('an unusable payload is not a breaker success (#255)', () => {
  it('opens the circuit on repeated unusable 200s', () => {
    const breaker = new CircuitBreaker(3, 60_000);
    // The caller records a failure for an unusable payload; three of them must
    // cross the threshold.
    expect(breaker.recordFailure(1_000)).toBe(false);
    expect(breaker.recordFailure(2_000)).toBe(false);
    expect(breaker.recordFailure(3_000)).toBe(true);
    expect(breaker.isOpen(3_001)).toBe(true);
  });

  it('does not reset the failure count without a usable payload', () => {
    // The defect: `recordSuccess()` on an empty 200 zeroed the count, so the
    // threshold could never be reached however long the outage lasted.
    const breaker = new CircuitBreaker(3, 60_000);
    breaker.recordFailure(1_000);
    breaker.recordFailure(2_000);
    expect(breaker.getConsecutiveFailures()).toBe(2);
    // ...and a genuine success is what resets it.
    breaker.recordSuccess();
    expect(breaker.getConsecutiveFailures()).toBe(0);
  });
});

describe('restored circuit state is clamped (#256)', () => {
  const NOW = 1_700_000_000_000;
  const COOLDOWN = 60_000;

  it('accepts a restored expiry inside one cooldown', () => {
    const breaker = new CircuitBreaker(5, COOLDOWN);
    breaker.restore({ circuitOpenUntil: NOW + 30_000, consecutiveFailures: 5 }, NOW);
    expect(breaker.isOpen(NOW)).toBe(true);
    // It still expires on its own.
    expect(breaker.isOpen(NOW + 30_001)).toBe(false);
  });

  it('clamps a far-future expiry to one cooldown from now', () => {
    // A backwards clock step leaves a stale absolute timestamp in state.json.
    // Accepting it verbatim pinned the breaker open for the size of the skew —
    // a silent data outage whose only trace was one warn line at trip time.
    const breaker = new CircuitBreaker(5, COOLDOWN);
    breaker.restore({ circuitOpenUntil: NOW + 30 * 24 * 3600_000 }, NOW);
    expect(breaker.isOpen(NOW)).toBe(true);
    expect(breaker.isOpen(NOW + COOLDOWN + 1)).toBe(false);
  });

  it('leaves a closed circuit closed', () => {
    const breaker = new CircuitBreaker(5, COOLDOWN);
    breaker.restore({ circuitOpenUntil: 0, consecutiveFailures: 0 }, NOW);
    expect(breaker.isOpen(NOW)).toBe(false);
  });
});

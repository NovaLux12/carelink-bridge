/**
 * Upstream-stale freeze episodes (#370).
 *
 * A frozen-but-reachable CareLink payload is neither a fetch success nor a
 * fetch failure: the host answered 200 with a complete payload whose own
 * clocks say publishing stopped. Counting it as a failure fed the circuit
 * breaker until it opened (throttling real polls to ~1/min against a host
 * answering every minute) and made /healthz report `degraded` +
 * `consecutiveFailures: 133` — indistinguishable from a network/token outage.
 *
 * This tracker is the separate accounting: how many CONSECUTIVE polls were
 * stale, how long the current episode has run, the worst payload age in it,
 * and how many episodes have completed. One episode = a maximal run of
 * consecutive stale polls; any fresh poll (or any thrown failure, which is
 * not this condition) ends it.
 *
 * Zero dependencies, injected timestamps — same shape as CircuitBreaker.
 */

export interface FreezeState {
  /** Consecutive stale polls in the current episode; 0 when not frozen. */
  consecutiveStale: number;
  /** Completed-episode count this process; starts at 0, reads 1 after the first episode ends. */
  episodes: number;
  /** Worst payload age (minutes) across all episodes, current included. */
  maxAgeMinutes: number;
  /** Payload age (minutes) of the most recent stale poll, or null. */
  lastAgeMinutes: number | null;
  /** Epoch ms the current episode started, or null when not frozen. */
  sinceMs: number | null;
}

export class UpstreamStaleTracker {
  private consecutiveStaleCount = 0;
  private episodeCount = 0;
  private worstAgeMinutes = 0;
  private lastAge: number | null = null;
  private episodeSinceMs: number | null = null;

  /** True while an episode is open (≥1 consecutive stale poll). */
  isFrozen(): boolean {
    return this.consecutiveStaleCount > 0;
  }

  /**
   * Record one stale poll. Returns true when this poll STARTED an episode,
   * so the caller can log the transition exactly once.
   */
  recordStale(ageMinutes: number | null, now = Date.now()): boolean {
    const started = this.consecutiveStaleCount === 0;
    this.consecutiveStaleCount++;
    if (started) this.episodeSinceMs = now;
    if (typeof ageMinutes === 'number' && Number.isFinite(ageMinutes)) {
      this.lastAge = ageMinutes;
      if (ageMinutes > this.worstAgeMinutes) this.worstAgeMinutes = ageMinutes;
    }
    return started;
  }

  /**
   * End any open episode. Called on a fresh payload AND on a thrown fetch
   * failure (a failure is not this condition, so a freeze followed by a
   * network error is two episodes of two kinds, not one long one).
   * Returns true when an episode was open.
   */
  recordFreshOrFailed(): boolean {
    if (this.consecutiveStaleCount === 0) return false;
    this.episodeCount++;
    this.consecutiveStaleCount = 0;
    this.episodeSinceMs = null;
    return true;
  }

  getState(): FreezeState {
    return {
      consecutiveStale: this.consecutiveStaleCount,
      episodes: this.episodeCount,
      maxAgeMinutes: this.worstAgeMinutes,
      lastAgeMinutes: this.lastAge,
      sinceMs: this.episodeSinceMs,
    };
  }

  /** Current-episode duration in ms at `now`; 0 when not frozen. */
  episodeDurationMs(now = Date.now()): number {
    if (this.episodeSinceMs === null) return 0;
    return Math.max(0, now - this.episodeSinceMs);
  }
}

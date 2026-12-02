import { describe, it, expect } from 'vitest';
import { decideStale } from '../src/stale-watchdog.js';
import { describeStale, shouldClearStaleFlag } from '../src/stale-message.js';

/**
 * Two defects in the same three lines (#243).
 *
 * 1. `staleNotified` was reset on every accepted fetch, so once #236 made
 *    staleness also mean "the newest reading is old", the incident shape —
 *    every fetch 200, readings 30 min old — re-armed and re-fired on every
 *    poll: a webhook POST every interval, ~180/hour.
 * 2. The warning always said "no successful fetch", even when the fetches were
 *    succeeding and the READINGS were the old thing. The webhook `since` was
 *    always the last fetch, so a consumer was told the outage began seconds ago.
 */
const NOW = Date.parse('2026-12-02T12:00:00Z');
const THRESH = 15 * 60_000;
const ago = (min: number): number => NOW - min * 60_000;

describe('the stale flag is cleared only by a feed recovery (#243)', () => {
  it('does not clear on a fresh fetch while the reading stays old', () => {
    // The incident shape: fetch 20 s ago, newest reading 30 min ago.
    const d = decideStale(ago(1 / 3), NOW, THRESH, ago(30));
    expect(d.stale).toBe(true);
    expect(shouldClearStaleFlag(d)).toBe(false);
  });

  it('clears once a new reading actually arrives', () => {
    const d = decideStale(ago(0.3), NOW, THRESH, ago(0.3));
    expect(d.stale).toBe(false);
    expect(shouldClearStaleFlag(d)).toBe(true);
  });

  it('does not treat "no opinion" as a recovery', () => {
    // `null` means no successful fetch has ever happened — not an all-clear.
    const d = decideStale(null, NOW, THRESH, null);
    expect(d.stale).toBeNull();
    expect(shouldClearStaleFlag(d)).toBe(false);
  });
});

describe('the stale message names the binding cause (#243)', () => {
  it('blames the READING when fetches succeed and readings are old', () => {
    const d = decideStale(ago(0.3), NOW, THRESH, ago(30));
    const msg = describeStale(d, THRESH, ago(0.3), ago(30));
    expect(msg.cause).toBe('reading');
    expect(msg.text).toContain('newest reading is 30 min old');
    expect(msg.text).not.toContain('no successful fetch');
    expect(msg.text).toContain('Fetches are succeeding');
  });

  it('dates the reading-age outage from the READING, not the fetch', () => {
    const d = decideStale(ago(0.3), NOW, THRESH, ago(30));
    const msg = describeStale(d, THRESH, ago(0.3), ago(30));
    // Sending the fetch time would tell a consumer the outage began 20 s ago.
    expect(msg.sinceMs).toBe(ago(30));
    expect(msg.sinceMs).not.toBe(ago(0.3));
  });

  it('blames the FETCH when fetches are failing', () => {
    const d = decideStale(ago(40), NOW, THRESH, ago(1));
    const msg = describeStale(d, THRESH, ago(40), ago(1));
    expect(msg.cause).toBe('fetch');
    expect(msg.text).toContain('no successful fetch for 40 min');
    expect(msg.sinceMs).toBe(ago(40));
  });

  it('reports the fetch cause on a tie, because it is the actionable one', () => {
    const d = decideStale(ago(30), NOW, THRESH, ago(30));
    const msg = describeStale(d, THRESH, ago(30), ago(30));
    expect(msg.cause).toBe('fetch');
  });
});

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * src/main.ts is a top-level script (starts the fetch loop on import) and
 * cannot be unit-tested directly, which is how two extracted state machines
 * shipped without being wired into the daemon:
 *   - #309: main.ts cleared staleNotified on every successful fetch, so a
 *     reading-age stall re-fired the STALE warning and webhook every poll.
 *   - #311: main.ts never persisted or restored newestAcceptedReadingTimestamp,
 *     so a restart during a Nightscout write outage reported /healthz ok.
 * These assertions pin the wiring points so the extracted modules cannot
 * become decorative again.
 */
const main = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/main.ts'),
  'utf8',
);

describe('main.ts runtime wiring (static source assertions)', () => {
  it('uses the extracted one-shot stale alerter and never clears it on fetch success', () => {
    expect(main).toContain('createStaleAlerter');
    expect(main).toContain('staleAlerter.poll(decision)');
    expect(main).not.toMatch(/staleNotified\s*=\s*false/);
  });

  it('restores and persists the accepted-reading watermark (#311)', () => {
    expect(main).toContain('metrics.setNewestReading(restoredWatermark)');
    expect(main).toContain(
      'newestAcceptedReadingTimestamp: metrics.getSnapshot().newestReadingTimestampMs',
    );
    expect(main).toMatch(
      /metrics\.setNewestReading\(nextAge\.newestAcceptedReadingMs\);\s*(?:\/\/[^\n]*\n\s*)*persistState\(\);/,
    );
  });

  it('passes knownUnpairedIds and emittedUnpairedIds to transform, merges both and persists them (#358)', () => {
    // Match the arguments inside the transform(...) call specifically: the
    // merge lines below also contain the variable names and used to satisfy
    // this assertion even when an argument was deleted.
    expect(main).toMatch(
      /transform\(data, config\.sgvLimit, \{\s*suspendedPreviously: suspended,\s*(?:\/\/[^\n]*\n\s*)*knownUnpairedIds,\s*(?:\/\/[^\n]*\n\s*)*emittedUnpairedIds: knownEmittedUnpairedIds,\s*\}\)/,
    );
    expect(main).toContain('knownUnpairedIds = mergeKnownUnpairedIds(knownUnpairedIds, transformed.unpairedIds)');
    expect(main).toContain('Array.isArray(persisted.knownUnpairedIds)');
    expect(main).toContain('Array.isArray(persisted.emittedUnpairedIds)');
    expect(main).toContain('let knownUnpairedIds: string[]');
    expect(main).toContain('emittedUnpairedIds: knownEmittedUnpairedIds');
    // Emitted carb ids are merged only from rows the treatments POST echoed,
    // and persisted after that merge — never committed before the upload.
    expect(main).toContain('const acceptedEmittedIds = (transformed.emittedUnpairedIds ?? []).filter((id) =>');
    expect(main).toMatch(
      /if \(treatmentsResult\.ok\) \{[\s\S]*?const acceptedTreatmentIds = new Set\([\s\S]*?const acceptedEmittedIds = [\s\S]*?if \(acceptedEmittedIds\.length > 0\) \{\s*knownEmittedUnpairedIds = mergeKnownUnpairedIds\(\s*knownEmittedUnpairedIds,\s*acceptedEmittedIds,\s*\);\s*persistState\(\);\s*\}\s*\}/,
    );
    const beforeTreatments = main.split('const treatmentsResult =')[0];
    expect(beforeTreatments).not.toContain('knownEmittedUnpairedIds = mergeKnownUnpairedIds');
  });

  it('feeds devicestatus content changes into the recency filter (#320)', () => {
    expect(main).toMatch(/contentKey:\s*item\s*=>\s*`\$\{item\._id \?\? ''\}\|\$\{deviceStatusContentSignature\(item\)\}`/);
  });

  it('persists breakers recorded on a 200-with-unusable or stale payload (#315)', () => {
    // client.fetch() records the failure and returns rather than throwing; the
    // caller must persist the counters before sleeping, or a restart before
    // the next open-circuit poll restores 0 and never keeps the breaker shut.
    expect(main).toMatch(
      /if \(shape !== 'ok'\) \{[\s\S]*?persistState\(\);[\s\S]*?\} else \{/,
    );
    expect(main).toMatch(
      /if \(transformed\.stale\) \{[\s\S]*?metrics\.setStale\(true\);[\s\S]*?persistState\(\);[\s\S]*?continue;/,
    );
  });

  it('wires the future-skew clock into metrics, /healthz and the watchdog (#308)', () => {
    expect(main).toMatch(/futureSkewUntilMs:\s*metrics\.getSnapshot\(\)\.readingFutureSkewUntilMs \?\? undefined/);
    expect(main).toContain('metrics.setReadingFutureSkewUntil(nextAge.futureSkewUntilMs ?? null)');
    expect(main).toContain('futureSkewMs: metrics.readingFutureSkewMs(),');
    expect(main).toMatch(
      /decideStale\(\s*lastSuccessTimestamp,\s*Date\.now\(\),\s*config\.staleThresholdMs,\s*metrics\.getSnapshot\(\)\.newestReadingTimestampMs,\s*metrics\.readingFutureSkewMs\(\),\s*\)/,
    );
  });
});

/**
 * The v13 `display/message` payload gate.
 *
 * `src/main.ts` used to decide a fetch was valid with
 * `if (!data?.lastMedicalDeviceDataUpdateServerTime)` — one field that the v13
 * display/message route NEVER sends. `src/transform/index.ts` says so in a
 * comment, and `test/ble-payload-shape.test.ts` builds its v13 fixture by
 * deleting exactly that field, so the two halves of the bridge disagreed about
 * the shape they were handling.
 *
 * Measured before this suite existed: the gate returned false for a payload
 * that `transform()` converted into 2 entries + 1 devicestatus + 1 treatment.
 * The bridge fetched good data on the exact device the v0.3 line targets,
 * logged "Empty or invalid data from CareLink", incremented `failure`, uploaded
 * nothing, and tripped the stale watchdog.
 *
 * `src/main.ts` itself still has no test (it is a top-level script that starts a
 * loop on import), so the predicate it now delegates to is pinned here.
 */

import { describe, expect, it } from 'vitest';
import { classifyPayloadShape, isUsablePayload } from '../src/payload-shape.js';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';

const CLOCK = Date.UTC(2026, 10, 12, 12, 0, 0);

/** The v13 display/message shape: `sgs` present, no device clock at all. */
function v13(overrides: Record<string, unknown> = {}): CareLinkData {
  return {
    deviceFamily: 'INSTINCT',
    clientTimeZoneName: 'Europe/London',
    sgs: [
      { sg: 7.2, timestamp: 'Nov 12, 2026 11:55:00', version: 1, timeChange: false, kind: 'SG' },
      { sg: 7.9, timestamp: 'Nov 12, 2026 12:00:00', version: 1, timeChange: false, kind: 'SG' },
    ],
    ...overrides,
  } as unknown as CareLinkData;
}

describe('isUsablePayload — the fetch-loop gate', () => {
  it('accepts a v13 display/message payload that carries no device clock', () => {
    expect(isUsablePayload(v13())).toBe(true);
  });

  it('accepts a legacy payload that carries the device clock', () => {
    expect(
      isUsablePayload({ lastMedicalDeviceDataUpdateServerTime: CLOCK } as CareLinkData),
    ).toBe(true);
  });

  it('rejects an empty object, null and undefined', () => {
    expect(isUsablePayload({} as CareLinkData)).toBe(false);
    expect(isUsablePayload(null)).toBe(false);
    expect(isUsablePayload(undefined)).toBe(false);
  });

  it('rejects an empty sgs array with no clock — nothing to upload', () => {
    expect(isUsablePayload(v13({ sgs: [] }))).toBe(false);
  });

  it('rejects a markers-only payload — a marker with no anchor is undatable', () => {
    // Deliberate: accepting it would only move the failure downstream into
    // mapMarkers(), which refuses an anchorless array rather than dating it.
    expect(
      isUsablePayload({ markers: [{ index: 280, type: 'MEAL', amount: 45 }] } as CareLinkData),
    ).toBe(false);
  });

  it('the gate and transform() agree on the v13 payload', () => {
    // The regression. Before the fix these two disagreed, and the gate was the
    // one that decided.
    const payload = v13({
      markers: [
        { index: 280, type: 'MEAL', amount: 45 },
        { index: 280, type: 'INSULIN', amount: 4 },
      ],
    });
    expect(isUsablePayload(payload)).toBe(true);

    const out = transform(payload, 24);
    expect(out.entries.length).toBe(2);
    expect(out.devicestatus.length).toBe(1);
    expect(out.treatments.length).toBe(1);
  });
});

/**
 * Issue #260: a `{metadata, patientData}` envelope fetched by any route other
 * than `display/message` must be NAMED, not reported as empty.
 *
 * The reported failure: `client.ts` `hasPayload()` accepts any non-empty
 * object, so a wrapped envelope sailed through the host-fallback check;
 * `isUsablePayload()` then said false because the flat shape lookup finds no
 * clock and no `sgs[]` at the top level, and `main.ts` logged the generic
 * "Empty or invalid data from CareLink" against ~300 KB of valid JSON.
 *
 * These assertions pin the distinction. `isUsablePayload` keeps its boolean
 * contract — a wrapped envelope is still NOT usable by `transform()` (it would
 * throw `timestampAsString received a non-finite timestamp`) — but the shape
 * is now separable from "the server sent nothing".
 */
describe('classifyPayloadShape — a wrapped envelope is not an empty payload', () => {
  /** v12/v13 wire shape: everything interesting lives under `patientData`. */
  function wrapped(patientData: unknown = v13()): CareLinkData {
    return {
      metadata: { version: 13, generatedAt: '2026-12-02T10:00:00Z' },
      patientData,
    } as unknown as CareLinkData;
  }

  it('classifies a {metadata, patientData} envelope as "wrapped-envelope"', () => {
    const shape = classifyPayloadShape(wrapped());
    expect(shape).toBe('wrapped-envelope');
    // The point of the issue: the outcome must be distinct from "empty",
    // which is what produced the misleading log line.
    expect(shape).not.toBe('empty');
  });

  it('names an envelope whose patientData is itself empty', () => {
    // `{metadata, patientData: {}}` is still a recognisable vendor envelope —
    // naming it sends the reader to unwrapping, not to "the account is empty".
    expect(classifyPayloadShape(wrapped({}))).toBe('wrapped-envelope');
  });

  it('still refuses a wrapped envelope at the boolean gate — no behaviour change', () => {
    // Deliberate: nothing here unwraps, so accepting it would only move the
    // failure into transform(), which throws on a missing device clock.
    expect(isUsablePayload(wrapped())).toBe(false);
  });

  it('keeps "ok" and "empty" for the shapes that already had them', () => {
    expect(classifyPayloadShape(v13())).toBe('ok');
    expect(classifyPayloadShape({ lastMedicalDeviceDataUpdateServerTime: CLOCK } as CareLinkData)).toBe('ok');
    expect(classifyPayloadShape({} as CareLinkData)).toBe('empty');
    expect(classifyPayloadShape(null)).toBe('empty');
    expect(classifyPayloadShape(undefined)).toBe('empty');
  });

  it('does not mistake a message-only rejection for a wrapped envelope', () => {
    // `{"message": "Upgrade application"}` is the 206 refusal shape, handled
    // by unwrapDisplayMessage() on its own route; it carries no data.
    expect(classifyPayloadShape({ message: 'Upgrade application' } as unknown as CareLinkData)).toBe('empty');
  });
});

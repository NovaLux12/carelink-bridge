import type { CareLinkData } from './types/carelink.js';

/**
 * What shape did the vendor hand us? (issue #260)
 *
 * `isUsablePayload` is a boolean, and a boolean cannot tell "the server sent
 * nothing" apart from "the server sent something we do not recognise". That
 * distinction is exactly what cost a repo read to diagnose: v12/v13 payloads
 * wrap everything in `{metadata, patientData}`, and only the `display/message`
 * route unwraps them (`unwrapDisplayMessage` in `src/carelink/cumulus.ts`).
 * Reached by any other route, such an envelope passes `hasPayload` in
 * `src/carelink/client.ts` — it accepts any non-empty object — then fails
 * `isUsablePayload` because neither a device clock nor `sgs[]` exists at the
 * TOP level. The bridge logged the generic `Empty or invalid data from
 * CareLink` against ~300 KB of valid JSON.
 *
 * Measured on the pre-fix code:
 *
 *   isUsablePayload({metadata, patientData}) -> false
 *   transform({metadata, patientData}) throws
 *     `timestampAsString received a non-finite timestamp`
 *
 * So the envelope is genuinely unusable by the current pipeline — this does
 * NOT pretend otherwise. It names the condition instead of calling valid data
 * empty, which is the storage standard: a shape silently parsed as empty
 * rather than loudly rejected is a defect.
 *
 * Why not unwrap here: a shape predicate must not rewrite the value it is
 * asked to judge, and unwrapping is only safe where the route contract is
 * known (see `unwrapDisplayMessage`). The callers log the named outcome.
 */
export type PayloadShape = 'ok' | 'empty' | 'wrapped-envelope';

/**
 * Classify a fetched body. `'wrapped-envelope'` means a `patientData` object
 * was found at the top level but nothing usable beside it — the v12/v13
 * envelope that reached a route which does not unwrap.
 *
 * `'ok'` is checked first so a payload that carries BOTH a flat shape and a
 * nested one keeps the exact acceptance it had before; this change adds no
 * new acceptances and no new rejections, only a name for the rejections that
 * used to look like emptiness.
 */
export function classifyPayloadShape(data: CareLinkData | null | undefined): PayloadShape {
  if (!data || typeof data !== 'object') return 'empty';
  if (Number.isFinite(data.lastMedicalDeviceDataUpdateServerTime)) return 'ok';
  if (Array.isArray(data.sgs) && data.sgs.length > 0) return 'ok';
  // `patientData: {}` is still a recognisable vendor envelope, not an empty
  // response: the reader should look for a missing unwrap, not at the account.
  const envelope = data as unknown as { patientData?: unknown };
  if (envelope.patientData !== null && typeof envelope.patientData === 'object') {
    return 'wrapped-envelope';
  }
  return 'empty';
}

/**
 * Does this CareLink payload contain anything worth uploading?
 *
 * This exists because the fetch loop used to answer that question with a single
 * field — `lastMedicalDeviceDataUpdateServerTime` — and v13 `display/message`
 * never sends it (`src/transform/index.ts` says so, and
 * `test/ble-payload-shape.test.ts` builds the v13 fixture by deleting it). The
 * result was that the bridge fetched good data on the exact device the v0.3
 * line targets, called it `Empty or invalid data`, and uploaded nothing.
 *
 * So the test is CONTENT, not one legacy clock:
 *
 *   - a device clock  → the legacy/connect-data shape, and the staleness gate
 *                       in `transform()` can run against it;
 *   - a non-empty `sgs[]` → the display/message shape, which is self-dating
 *                       because each reading carries its own timestamp.
 *
 * Deliberately NOT satisfied by `lastSG` alone or by a markers-only payload:
 * a marker array with no anchor cannot be dated (see `mapMarkers`), so
 * accepting it here would only move the failure downstream into a throw.
 *
 * Same reason for NOT accepting a wrapped envelope (#260): nothing on this
 * path unwraps it, so `transform()` would throw. The boolean contract is
 * unchanged — `classifyPayloadShape` is what lets a caller tell the two
 * failures apart.
 */
export function isUsablePayload(data: CareLinkData | null | undefined): boolean {
  return classifyPayloadShape(data) === 'ok';
}

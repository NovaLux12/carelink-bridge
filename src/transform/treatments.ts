import { createHash } from 'node:crypto';
import type { CareLinkMarker } from '../types/carelink.js';
import { offsetTime } from './reading-offset.js';

/**
 * CareLink `markers[]` → Nightscout treatments.
 *
 * WHY THIS EXISTS. Until now the bridge posted two Nightscout documents per
 * fetch — entries and devicestatus — and silently dropped `markers`, which is
 * where CareLink puts every meal, bolus and fingerstick. That made a working
 * pump look like a CGM with no insulin history. The research repo calls this
 * the single largest "available but unused" gap
 * (carelink-api-research findings-log/medtronic-carelink-2026-07-21 §P1.1).
 *
 * THE WIRE SHAPE (OBSERVED, carelink-api-research area S4 §5.1). A marker
 * carries `index` (an INTEGER slot, NOT a timestamp), `type`, `value`, and
 * optionally `deliverySuspended`. The timestamp is derived:
 *
 *     t = anchor − (287 − index) × 300_000 ms
 *
 * where `anchor` is the newest datapoint's time and 300 s is CareLink's slot
 * width. So a marker's time is only expressible relative to an anchor — a
 * marker array with no anchor cannot be dated, and this module refuses to
 * guess (see `markerTime`).
 *
 * WHAT IS DELIBERATELY NOT MAPPED. `AUTO_BASAL_DELIVERY` and
 * `AUTO_MODE_STATUS` are declared in the 11-token vocabulary but are never
 * handled by the vendor's own client either (area S4 §5.2 — declared but
 * unreachable, falling to `default`). They are dropped here for the same
 * reason stated when this map was written: their payload was unobserved then,
 * and inventing a treatment shape whose semantics are unmeasured would be
 * fabrication. They are
 * counted and logged instead, so an operator can see they exist and are not
 * silently lost.
 *
 * The 2026-12-06 and 2026-12-15 research passes re-opened this and left it
 * closed, on better evidence than "unmeasured":
 *
 *  - **`AUTO_BASAL_DELIVERY`'s shape is observed, its SEMANTICS are STILL
 *    unresolved** (areas CA, CG, EK). A live 2026-12-15 capture recorded
 *    159/159 `AUTO_BASAL_DELIVERY` markers whose `dataValues` were exactly
 *    `{bolusAmount, maxAutoBasalRate}`, and `AUTO_MODE_STATUS` carrying `{}`.
 *    What `bolusAmount` *means* as delivered basal is not established; v13
 *    drops the marker `index`, `id`, `autoModeOn` and `previousDateTime`, so
 *    even the five-minute bucket is not established for a v13 marker.
 *    [source: findings-log/2026-12-15-area-ek-display-message-fields;
 *     findings-log/2026-12-06-area-cg-basal-representation]
 *  - **A within-window marker gap is DURABLE — do not treat it as a pending
 *    arrival.** Area CB's positive ("markers back-fill into an earlier gap")
 *    was **withdrawn by area CC**: across three captures the marker set only
 *    *advances* with the ~24-hour retention window — new slots at the leading
 *    edge, old ones at the trailing edge, **0** added inside an already-covered
 *    window. So a gap present in one poll stays absent for as long as that slot
 *    remains in the window. It is still not "zero delivery": its meaning is
 *    UNDETERMINED (area CA), and it is not "unlogged delivery" either.
 *    [source: findings-log/2026-12-06-area-cc-marker-window-advance]
 *  - **The Nightscout write path remains GATED.** Area CG closed NOT VIABLE
 *    YET for both existing and new users — no truthful delivered-basal series
 *    or event type is expressible until the meaning of an absent marker and of
 *    `bolusAmount` settle (its gates G1–G5). No basal write path ships before
 *    then, and this function's job is to keep saying so.
 *    [source: findings-log/2026-12-06-area-cg-basal-representation]
 */

/**
 * Marker types the vendor's own client acts on, mapped to a Nightscout event.
 *
 * The glucose spellings are not redundant: the vendor's client branches on
 * `connectType` and matches the literal `BG_READING` on the BLE (NGP) path but
 * the enum `BG` on the non-BLE path, so a consumer switching on only one drops
 * every marker from the other family (area S4 §5.3, "the two vocabularies
 * diverge").
 *
 * `'BG READING'` (with a space) is a third spelling documented in
 * `findings-log/medtronic-carelink-2026-07-21/03-data-model-and-gaps.md` §P1.1
 * for paradigm-era payloads, and is the spelling the 2015 sample actually
 * carries. All three mean one thing — a glucose value entered as a BG — so
 * they share a branch.
 *
 * ⚠ CALIBRATION IS NOT A MEMBER, and it used to be (issue #205).
 *
 * A calibration is a sensor adjustment, not a capillary measurement, and on a
 * factory-calibrated sensor it is not a measurement at all. Merging it into
 * this set made the distinction unrepresentable: the handler below is
 * undifferentiated, so the split has to happen at the type level.
 *
 * Measured 2026-11-29 on a live 780G + Instinct, one payload, 25 markers:
 * **every glucose marker in the array was a `CALIBRATION`** — 7 of them, and
 * zero `BG_READING`/`BG`/`BG READING`. That also retires #200's premise: the
 * Bolus Wizard flow that Jack described ("I go to bolus wiz and select BG and
 * it pulls it from cgm") produces a CALIBRATION marker carrying
 * `calibrationSuccess: true`, not a `BG_READING`. So the population that #200
 * was written for is, on this device, the calibration population — which is
 * why the two issues are one fix.
 */
const MEAL_TYPES = new Set(['MEAL']);
const INSULIN_TYPES = new Set(['INSULIN']);
const BG_TYPES = new Set(['BG_READING', 'BG', 'BG READING']);
/**
 * A calibration: a glucose value associated with adjusting the sensor.
 *
 * Emitted as a `BG Check` so it still renders on the glucose track — the value
 * is real and comes from the pump — but with **no `glucoseType`**, because the
 * bridge has no evidence which method produced it. See the emit site.
 */
const CALIBRATION_TYPES = new Set(['CALIBRATION']);

/**
 * Highest value that could be a real blood glucose in mmol/L.
 *
 * 40 mmol/L ≈ 720 mg/dL: survivable but extreme, and well below anything an
 * mg/dL value would look like after a mistaken conversion. Used to decide
 * whether a marker value is in the unit the payload declared.
 */
const MMOL_CEILING = 40;

/** mg/dL → mmol/L divisor, the exact same constant the SGV path uses. */
const MMOL_L_TO_MGDL = 18.0182;

/** CareLink's slot width: 287 slots of 5 minutes ≈ 24 h. */
export const MARKER_SLOT_MS = 300_000;

/**
 * How far apart a meal and its bolus may be and still be one event (#239).
 *
 * The pump restates each marker's second independently — measured live, one
 * breakfast arrived as meal `…09:19:20` with its bolus at `…09:19:19` — and a
 * pair that straddles a minute boundary would otherwise split into two
 * documents.
 *
 * 90 s: three times the ±1 s wobble, and comfortably under `MARKER_SLOT_MS`
 * (300 s), so a meal can never reach a marker it is not adjacent to. Pairing
 * takes the CLOSEST bolus, so widening this cannot cause a steal; it only
 * decides how far away a candidate may be when nothing closer exists.
 */
export const PAIRING_TOLERANCE_MS = 90_000;
/**
 * Only hold a standalone MEAL row when it is recent relative to the payload
 * anchor. A first sighting of a meal near the 24 h rolling-window edge (after a
 * restart or long outage) can drain before the next poll; holding it would lose
 * the carb entry permanently because its marker is gone on the next payload.
 * Recent meals are held for one poll so a partner bolus can pair first; old
 * ones emit immediately, preserving the pre-#358 behaviour for the edge.
 */
export const MAX_DEFER_AGE_MS = 60 * 60_000;
export const MARKER_LAST_SLOT = 287;

export { KNOWN_UNPAIRED_ID_LIMIT, mergeKnownUnpairedIds } from './known-unpaired.js';
import { KNOWN_UNPAIRED_ID_LIMIT } from './known-unpaired.js';

/**
 * Snap a marker anchor onto the marker slot grid.
 *
 * `markerTime()` places a marker at `anchor − (287 − index) × 300_000`, so a
 * marker's derived time inherits whatever sub-slot residue the anchor carries.
 * The anchor is `lastMedicalDeviceDataUpdateServerTime`, a raw server
 * millisecond value that is NOT slot-aligned (real fixtures carry residues of
 * 170_381 ms and 275_436 ms), and CareLink re-sends the same rolling 24 h of
 * markers on every poll with the anchor drifting by a couple of seconds.
 *
 * That made `treatmentId()` unstable: measured, one physical meal (index 280,
 * then 279, 7 s of anchor jitter) produced `carelink-marker-7890e2…` at
 * 11:25:00.381Z and `carelink-marker-5633cf…` at 11:25:02.881Z. Nightscout
 * dedups treatments on `_id` alone, so every poll appended another row for the
 * same meal — and its IOB/COB sums then counted that insulin and those carbs
 * twice, in the app people dose from.
 *
 * Quantising the anchor here makes both the `_id` and `created_at` land on the
 * same value for the same physical marker across polls. Flooring (not rounding)
 * is deliberate: the anchor means "the newest slot", so it belongs to the slot
 * it sits in.
 */
export function quantiseAnchor(anchorMs: number): number {
  if (!Number.isFinite(anchorMs)) return anchorMs;
  return Math.floor(anchorMs / MARKER_SLOT_MS) * MARKER_SLOT_MS;
}

/**
 * Derive a marker's absolute time.
 *
 * `index` is a slot in a 288-slot window whose last slot (287) is the anchor.
 * Anything outside 0..287 is rejected rather than clamped: a negative offset
 * would silently move a marker into the future, which is the exact defect that
 * produced future-dated readings in another client (research repo `docs/10`,
 * timestamp semantics row).
 *
 * A non-integer index is rejected too. The slot is an integer by definition
 * (area S4 §5.1), so `280.5` is not a coarser time — it is a malformed slot,
 * and honouring it would mint a timestamp at :27:30 that corresponds to no
 * CareLink slot and can never be reconciled with the pump's own log.
 */
export function markerTime(index: unknown, anchorMs: number): number | null {
  if (typeof index !== 'number' || !Number.isFinite(index)) return null;
  if (!Number.isInteger(index)) return null;
  if (index < 0 || index > MARKER_LAST_SLOT) return null;
  if (!Number.isFinite(anchorMs)) return null;
  return anchorMs - (MARKER_LAST_SLOT - index) * MARKER_SLOT_MS;
}

/**
 * A marker's time from the pump's own ISO `dateTime` wherever possible,
 * otherwise from `relativeOffset`, otherwise from slot arithmetic.
 *
 * ⚠ `relativeOffset` IS NOW PREFERRED OVER THE SLOT INDEX, and the slot index is
 * demoted to last resort. This reverses the previous order, on measurement, not
 * preference — issue #147 asked for the comparison and this is its result.
 *
 * MEASURED 2026-11-29, live 780G + Instinct, one payload, 23 slot-carrying
 * markers, each compared against that marker's own `dateTime` string:
 *
 *   relativeOffset path (anchor + ro)      min +1.0 s,  max +1.0 s
 *   slot path (anchor − (287−index)×300 s) min +3.0 s, median +139.0 s,
 *                                          max +287.0 s
 *
 * and across TWO polls ~5 min apart, for all 310 events common to both, the
 * `relativeOffset` derivation differed by **exactly 0 ms** while the slot index
 * of an unchanged meal moved 32 slots (166 s) — the slide recorded below.
 *
 * So the slot path is not merely coarser; it is wrong by up to 4.8 minutes and
 * unstable between fetches. `treatmentId()` hashes the derived time, which is
 * why that instability minted a new `_id` per poll and Nightscout appended
 * duplicates (measured: three rows for one 34 g meal, COB reading 15.1 g).
 *
 * The anchor used here must be `lastMedicalDeviceDataUpdateServerTime` — the
 * same field the payload's offsets are relative to. Anchoring on
 * `currentServerTime` instead misses by −139.2 s on every event (measured),
 * because that field is CDN-cached; see `pump-offset.ts`.
 */
export function markerTimeOrOffset(
  marker: CareLinkMarker,
  anchorMs: number,
  /**
   * Anchor for the SLOT path only. Defaults to `anchorMs`.
   *
   * The two paths need different anchors, and using one for both was issue #220:
   * `relativeOffset` is measured in seconds before the RAW
   * `lastMedicalDeviceDataUpdateServerTime`, while the slot path must use an
   * anchor snapped to the 5-minute grid or its derived time drifts between
   * polls. The production caller passed the QUANTISED anchor for both, so an
   * offset-derived marker landed up to 299.999 s early — by exactly the
   * anchor's sub-slot residue, which changes every fetch.
   *
   * Two consequences, both measured: the wrong time (a meal up to 4.9 min
   * early), and an unstable `_id` (because `treatmentId()` hashes that time,
   * so each poll minted a new one and Nightscout kept both rows — the duplicate
   * defect the offset branch exists to fix, reintroduced).
   */
  slotAnchorMs: number = anchorMs,
): number | null {
  const byOffset = offsetTime(marker.relativeOffset, anchorMs);
  if (byOffset !== undefined) return byOffset;

  const bySlot = markerTime(marker.index, slotAnchorMs);
  if (bySlot !== null) return bySlot;
  return null;
}

/**
 * The identity of a marker, as a string, for hashing into a stable `_id`.
 *
 * ⚠ THIS EXISTS BECAUSE THE DERIVED MILLISECOND IS NOT AN IDENTITY (#223).
 *
 * `treatmentId()` hashed `createdMs` verbatim. That is sound for every marker
 * whose time comes from a `dateTime` string, because that string is a full ISO
 * value the pump does not restate. It is NOT sound on the v13 `display/message`
 * route, which carries no `dateTime` and no `relativeOffset` — only a zoneless
 * `timestamp` at SECOND resolution that the pump re-states with a ±1 s wobble
 * for a marker it has not touched since it was created.
 *
 * Measured on a real 780G + Instinct account, one 30 g breakfast marker:
 *
 *   poll 09:24:51  created_at 09:19:19  _id …ea150bf6
 *   poll 09:25:52  created_at 09:19:20  _id …0642f239
 *   poll 11:03:32  created_at 09:19:18  _id …9d2ea9e2
 *
 * Sixteen transitions between three derived seconds in one morning. Each flip
 * minted a new `_id`, and Nightscout dedups treatments on `_id` alone, so each
 * flip inserted another row. Result on that account: a large fraction of the
 * stored rows were phantoms, with recorded insulin and carbs at roughly twice
 * what was delivered and eaten — a constant inflation of every carb-derived
 * figure, including COB. (Exact counts and totals redacted: they are one
 * person's clinical record. Reproduce from a test fixture, not this comment.)
 *
 * So the identity is the marker's own wall-clock **minute**, not its second.
 * The earlier claim that markers always sat on :00 was wrong. Measured on the
 * live account, 126 of 558 insulin rows (22.6%) carry a second of :29–:31:
 * the jitter sits exactly ON the :30 boundary. Rounding there turns a ±1 s
 * wobble into a whole-minute change (17:54:29 → bucket N, 17:54:30 → N+1),
 * minting a second id for one dose. FLOOR, not round: that keeps the measured
 * :29–:31 family inside one minute bucket.
 *
 * LIMITATION (proven by probe, not observed live): a restated second within
 * ~1 s of a minute boundary (:59 → :00) can still land in adjacent buckets and
 * mint a second id. No fixed bucket offset removes every boundary; moving it
 * would also re-key stored rows, so the offset is NOT changed silently. A
 * change would need a one-off reconciliation after measuring the preimage
 * recovery. Moving the boundary off the two reported second families (:00 and
 * :30) would require a 30 s bucket anchored at :15, which is only safe if the
 * restatement span stays under 15 s (measured span: 3 s).
 *
 * The cost is mirrored, not removed: two genuinely distinct doses a second or
 * two apart on opposite sides of :30 now share a bucket where rounding split
 * them. That risk is bounded by `markerContent` (dose and bolus shape are
 * intrinsic and stay distinct) and, for markers identical in every intrinsic
 * field, by the canonical `ordinal` from the pre-pass in `mapMarkers`. A real
 * double bolus inside one second would be a dosing error, not a routine shape.
 *
 * WHY NOT THE 5-MINUTE SLOT (the issue's option 1): a slot is derived from
 * `index`, and on v13 there is no `index` at all. Where an index does exist the
 * slot path is already measurably unstable — one 12 g meal came back with index
 * 228 then 196 while `dateTime` never moved — so slot-quantising would import
 * exactly the instability this is removing.
 *
 * WHY NOT REMEMBER THE FIRST ID IN `state.json` (option 3): the process is
 * stateless by design and a restart would then mint a fresh family of ids for
 * events still inside CareLink's 24 h window, which is the same duplicate
 * arriving by a slower route. A pure function of the payload cannot do that.
 *
 * COST: up to 60 s of granularity on the id only. `created_at` keeps the
 * pump's own second, so nothing a human reads gets coarser — and on this route
 * the second was never trustworthy to better than ±1 s anyway.
 *
 * A marker with no resolvable time at all returns the caller's fallback, and
 * `emit()` has already refused those before reaching here.
 */
export function identityOf(marker: CareLinkMarker, resolvedMs?: number): string {
  const ms = resolvedMs ?? markerTimeOrOffset(marker, NaN, NaN);
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    // No time: the marker is undatable and `emit()` never gets here. Return a
    // value that cannot collide with a real minute so a caller that ignores
    // that contract still gets a distinct id rather than a silent merge.
    return 'undatable';
  }
  return String(Math.floor(ms / 60_000));
}

/**
 * A stable `identifier` so a re-post UPDATES rather than inserts.
 *
 * THE SCHEME, AND WHY IT IS THIS SHAPE (issues #237/#301/#304).
 *
 *     identifier = 'carelink-marker-' + sha1(`${identity}|${type}|${content}|${ordinal}`)[:24]
 *
 * and nothing else. Every input is a property of THE MARKER ITSELF, so no
 * property of the surrounding payload — how many siblings there are, where this
 * one sits among them, whether its bolus was found, what the pump had delivered
 * at the moment of the poll — can move it. That is what the old scheme got
 * wrong, and it got it wrong in five separate ways:
 *
 *  - `occurrence` was the emission POSITION within the payload, so a sibling
 *    draining out of CareLink's rolling 24 h window renumbered every later one
 *    and Nightscout stored a second row for an already-recorded dose (#237).
 *  - The counter key omitted the marker type, so an unrelated type sharing a
 *    minute stole this event's occurrence (#304).
 *  - `eventType` was hashed, but a MEAL is published as `Carb Correction`
 *    before its bolus is datable and `Meal Bolus` afterwards — one meal, two
 *    ids, carbs counted twice by COB (#301).
 *  - `carbs` was hashed, so the same meal re-ided when its amount appeared or
 *    was corrected (#301 again — an eventType-only change leaves this open).
 *  - A sibling's CONTENT was a function of its position, so reordering two
 *    same-minute markers swapped their payloads under stable ids (#304).
 *
 * The inputs:
 *
 *  `identity` — the marker's wall-clock MINUTE, FLOORED by `identityOf()`.
 *    Not the derived millisecond: the pump restates the second with ±1 s
 *    jitter (#223), and at :29/:30 rounding would cross the bucket boundary.
 *
 *  `type` — the MARKER's own wire token (`MEAL`, `INSULIN`, `BG_READING`,
 *    `CALIBRATION`, …), not the emitted `eventType`. A marker has exactly one
 *    treatment, so this separates a meal from a bolus at the same instant
 *    without letting the pairing OUTCOME into the hash. It also puts the event
 *    type in the sibling key, which is #304's other half.
 *
 *  `content` — the marker's INTRINSIC distinguishing fields, and only those
 *    that are stable across re-sends. For an INSULIN marker that means the
 *    DOSE in one canonical slot (whichever field the route stated it in),
 *    the extended portion, the duration and `bolusType`. Absent and zero
 *    normalise to the same token, so the display and legacy routes produce
 *    the same preimage for one bolus.
 *    `delivered*` is excluded on purpose (#202): a bolus observed mid-delivery
 *    reports `programmedFastAmount: 4.4` and then `deliveredFastAmount: 1.85`,
 *    and hashing the delivered figure would mint a second row for one dose.
 *    `programmed*` is present and unchanged in BOTH of those reports, so it
 *    separates two different boluses without re-iding one bolus as it lands.
 *    For a MEAL it is EMPTY: carbs are deliberately not an input, because a
 *    meal whose amount appears late or is corrected must keep its row (#301).
 *
 *  `ordinal` — which of several markers that are *identical in every intrinsic
 *    field above* this is, numbered in a canonical content order (see the
 *    pre-pass in `mapMarkers`). It is 0 for a lone marker, and 0 stays 0 when a
 *    later-ranked sibling drains, so the common case never moves. It is the
 *    only positional residue left, and it is only reachable when two markers
 *    are literally indistinguishable — where no content-derived id can exist.
 *
 * ⚠ `CareLinkMarker.id` — the pump's own de-duplicating marker id, typed at
 * `src/types/carelink.ts` — is NOT used. It is read by no code, present in NO
 * captured payload the bridge has been tested against, and a live probe could
 * not reach the wire to confirm it (the token form was rejected). Keying the
 * whole record on an unverified field would make every identifier a hash of
 * `undefined`: the failure mode would be worse than the bug. It stays a
 * candidate for a future scheme once someone measures it across two polls.
 */
export function treatmentId(
  /** The marker's identity — a string from `identityOf()`, NOT a raw ms (see
   * above, and #223 for why a number is no longer accepted here). */
  identity: string,
  /** The marker's own wire `type`, e.g. `MEAL`. NOT the emitted eventType. */
  markerType: string,
  /** Intrinsic, re-send-stable content of the marker; `''` when it has none. */
  content = '',
  /** Canonical rank among markers identical on all of the above. 0 when lone. */
  ordinal = 0,
): string {
  const digest = createHash('sha1')
    .update(`${identity}|${markerType}|${content}|${ordinal}`)
    .digest('hex');
  return `carelink-marker-${digest.slice(0, 24)}`;
}

/**
 * The intrinsic, re-send-stable content of a marker, as a string for hashing.
 *
 * WHY THIS IS NOT "ALL THE FIELDS WE HAVE". The hash must survive every
 * restatement the pump makes: the derived second, the slot index, the delivered
 * figure as a bolus lands. What remains is the bolus as it was PROGRAMMED, and
 * on the legacy route the stated `amount`. See `treatmentId` for the argument.
 *
 * `bolusType` participates because it is a stable statement about the shape of
 * the bolus (`FAST`/`COMBO`/`EXTENDED`) and distinguishes two same-second
 * boluses that happen to carry equal amounts but are not the same event shape.
 *
 * A READING (`BG_READING`/`CALIBRATION`) contributes its glucose VALUE and
 * nothing else. That is not the same as hashing a meal's carbs, which is
 * forbidden (#301) because a meal exists before its amount is known and the
 * amount can be corrected — for a reading the value IS the event, and a marker
 * with no value never emits at all (`glucoseValue` refuses it). Without it, two
 * different readings in one wall-clock minute would collide on one identifier
 * and the second would overwrite the first, losing a measurement.
 *
 * A MEAL contributes nothing: carbs are excluded, deliberately (#301).
 */
function markerContent(m: CareLinkMarker): string {
  const type = String(m.type);
  if (INSULIN_TYPES.has(type)) {
    // One slot for the DOSE, whichever field a route used to state it. The
    // display route puts it in `programmedFastAmount`; the legacy route also
    // states the extended fields as 0, and a payload with no programmed report
    // carries the dose in `amount`/`value`. Canonicalising means all three
    // shapes mint the SAME preimage for one bolus: `FAST,d,0,0` from both
    // `FAST,d,,,` (display) and `FAST,d,0,0,` (legacy). Slots 3 and 4
    // normalise absent and zero to the same token; slot 2 must NOT be zeroed,
    // or every bolus on a route would hash identically and one dose would
    // silently overwrite another (pinned by E in the regression test).
    const dose = num(m.programmedFastAmount) ?? num(m.amount) ?? num(m.value) ?? 0;
    const extended = num(m.programmedExtendedAmount) ?? 0;
    const duration = num(m.programmedDuration) ?? 0;
    return [m.bolusType ?? '', dose, extended, duration].join(',');
  }
  if (BG_TYPES.has(type) || CALIBRATION_TYPES.has(type)) {
    return String(num(m.value) ?? num(m.amount) ?? '');
  }
  // The two state markers that ARE published as `Note`. Both carry one intrinsic
  // field that distinguishes two of them in the same minute: the clock value for
  // a TIME_CHANGE, the suspend state for an LGS. Without it, two notes in one
  // minute would share an identifier and one would overwrite the other.
  if (type === 'TIME_CHANGE') return String(m.previousDateTime ?? '');
  if (type === 'LOW_GLUCOSE_SUSPENDED') return String(m.deliverySuspended === true);
  return '';
}

/**
 * Read a numeric field that may arrive as a number or a numeric string.
 *
 * The wire is documented as numeric (`value` is "numeric, clamped by the
 * consumer", area S4 §5.1), but a stringified number is a lossless variant and
 * refusing it silently deleted the carbs off a meal. Measured before this
 * change: `{type:'MEAL', amount:'45'}` emitted a `Carb Correction` with NO
 * `carbs` field at all — an event that says a meal happened and not how big.
 *
 * Negative values are rejected, not clamped. The corpus records `-1` as a
 * sentinel on `activeInsulin.amount` ("no IOB", `field-census.json`), so a
 * negative amount is a flag rather than a dose, and a negative insulin or carb
 * value is physically impossible. Writing `insulin: -3` would subtract from a
 * dosing record; dropping the event and counting it is the honest direction.
 */
function num(v: unknown): number | undefined {
  let n: number | undefined;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim() !== '') n = Number(v);
  if (n === undefined || !Number.isFinite(n)) return undefined;
  if (n < 0) return undefined;
  return n;
}

/** Why a value was unusable, for the `unmapped` census. */
function amountProblem(v: unknown): 'no amount' | 'negative amount' | undefined {
  if (num(v) !== undefined) return undefined;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n < 0
    ? 'negative amount'
    : 'no amount';
}

/** Trim to 3dp without float noise — insulin values are reported to 0.05 U. */
function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Units of insulin actually delivered by one INSULIN marker.
 *
 * TWO payload shapes exist and they must not be conflated:
 *
 *  - **BLE / NGP (780G, Instinct).** No `amount`/`value` at all. The dose is a
 *    pair of split amounts: `deliveredFastAmount` + `deliveredExtendedAmount`
 *    for a `COMBO` bolus. This is the shape the 780G actually sends, and the
 *    reason every bolus was previously counted as `INSULIN(no amount)` — the
 *    bridge looked in a field this route never populates.
 *
 *  - **Legacy / carepartner.** A single `amount` or `value`.
 *
 * **DELIVERED, never PROGRAMMED.** Measured 2026-11-27 on a real 780G: a bolus
 * was programmed at 4.4 U and delivered 1.85 U, because the pump raised
 * `BC_SID_ACTIVE_INSULIN_CLEARED_DUE_PUMP_ERROR` mid-bolus. The two differ by
 * 2.55 U. Writing the programmed figure would overstate IOB at the exact
 * moment the true figure matters, so `programmed*` is never used as a dose —
 * it is only ever the fallback when the delivered fields are absent, and then
 * only because a payload that reports nothing delivered yet is mid-bolus.
 *
 * ⚠ THE PUBLISHED CORRECTION AMOUNT CARRIES ~0.21 U OF CO-DELIVERED BASAL
 * (measured 2026-12-15, research areas EX / RECON). Across the pump's own
 * 13–14 Dec DataTable, every auto-correction sent on the wire/treatment path
 * exceeded the pump's delivered bolus record by a constant — 0.211 U (39/39 on
 * 13 Dec) and 0.205 U (27/27 on 14 Dec) — while meals agreed exactly. The
 * pump books that quantum in its basal column; the bridge publishes no basal
 * series, so correction rows (INSULIN without a MEAL partner) read high by
 * that constant and the two errors partly cancel in total insulin. Its origin
 * is unresolved, so **do not subtract a fudge constant here** — a made-up
 * offset in a dosing field is worse than the documented bias. A clinician
 * reading the bolus total is reading a split that is ~16 % over the pump's own
 * bolus sum for the day; the pump report is the authority for the split.
 * [source: findings-log/2026-12-15-area-ex-report-totals;
 *  findings-log/2026-12-15-area-recon-datatable-accounting]
 */
function bolusDelivered(m: CareLinkMarker): number | undefined {
  const fastPresent = m.deliveredFastAmount !== undefined;
  const extendedPresent = m.deliveredExtendedAmount !== undefined;
  const fast = num(m.deliveredFastAmount);
  const extended = num(m.deliveredExtendedAmount);

  // BLE shape: at least one delivered field present. `0` is meaningful here —
  // a pure square-wave bolus has deliveredFastAmount 0 and a real extended
  // amount, and a cancelled bolus has both zero — so treat presence, not
  // truthiness.
  if (fastPresent || extendedPresent) {
    const total = (fast ?? 0) + (extended ?? 0);
    if (total > 0) return total;
    // ⚠ THE ASYMMETRIC MID-DELIVERY CASE (#312).
    //
    // `deliveredFastAmount: 0` with NO `deliveredExtendedAmount` yet is a
    // square-wave bolus that has started but whose extended half has not been
    // reported. Returning `undefined` here dropped the bolus entirely on the
    // poll where IOB matters most, while the fast-only equivalent published its
    // programmed amount. The distinguishing fact is the ABSENT field: if the
    // pump has not yet said how much extended was delivered, but DID program a
    // positive extended amount or a duration, the programmed figure is the only
    // honest number and the next poll will overwrite this row (the id does not
    // hash the delivered figure — #202).
    //
    // This must NOT fire when the pump has explicitly said both are zero: that
    // is a cancelled bolus, and publishing the programmed dose would invent
    // insulin that never went in (see the all-zero test beside #219).
    if (fast === 0 && !extendedPresent) {
      const programmedExtended = num(m.programmedExtendedAmount);
      const duration = num(m.programmedDuration);
      if ((programmedExtended ?? 0) > 0 || (duration ?? 0) > 0) {
        const total = (num(m.programmedFastAmount) ?? 0) + (programmedExtended ?? 0);
        return total > 0 ? total : undefined;
      }
    }
    return undefined;
  }

  // Mid-bolus on the BLE route: the delivered fields are absent because nothing
  // has been delivered yet, but the pump HAS been told an amount. Report the
  // programmed figure rather than dropping a bolus the user actually gave.
  //
  // This ONLY works because `treatmentId()` no longer hashes the amount (#202):
  // the next poll carries the delivered total and updates the same row. While
  // the amount WAS hashed, these two polls minted two ids and Nightscout kept
  // both, double-counting one physical bolus at two different totals.
  const programmedFast = num(m.programmedFastAmount);
  const programmedExtended = num(m.programmedExtendedAmount);
  if (programmedFast !== undefined || programmedExtended !== undefined) {
    const total = (programmedFast ?? 0) + (programmedExtended ?? 0);
    return total > 0 ? total : undefined;
  }

  // Legacy shape. A zero here is "0 U" — a prime or a cancelled bolus — which
  // is a marker with no dose, not a dose of nothing. Undefined routes it to the
  // zero-amount counter instead of emitting an empty bolus.
  const legacy = num(m.amount) ?? num(m.value);
  return legacy !== undefined && legacy > 0 ? legacy : undefined;
}

/**
 * The delivered split of one INSULIN marker, in the shape Nightscout's treatment
 * schema defines for a dual-wave bolus.
 *
 * WHY THIS EXISTS (issue #203). `programmedDuration` was read, understood, and
 * written into `notes` — a human-readable string — while the emitted document
 * said `insulin: 5` at one instant with no duration. Anyone computing IOB saw
 * the whole dose on board immediately and decaying from the wrong start: too
 * high for the first hours, then wrong by the entire extended tail, which is
 * exactly the window a correction decision gets made in.
 *
 * Nightscout has carried `duration`, `splitNow` and `splitExt` for extended
 * boluses for years, and its own Care Portal writes them (`eventType: 'Combo
 * Bolus'`, `duration` in minutes, splits as PERCENT). This returns them.
 *
 * `splitNow`/`splitExt` are fractions here (0..1) and converted to percent at
 * the emit site, because the wire carries absolute units and a percentage is a
 * display convention.
 */
function bolusSplit(m: CareLinkMarker): {
  fast?: number;
  extended?: number;
  /** Minutes. Zero and absent are treated the same: not an extended bolus. */
  durationMinutes?: number;
} {
  /**
   * ⚠ THE PROGRAMMED FALLBACK IS PER-HALF, AND ONLY WHILE NOTHING HAS LANDED
   * (#312, symmetric half).
   *
   * `{deliveredFastAmount: 2, programmedExtendedAmount: 3}` used to publish
   * `enteredinsulin: 5`: the fast half from the delivered figure and the
   * extended half from the PROGRAMMED figure, added together as if both were
   * delivered. That is the same invention as publishing a programmed dose, one
   * field at a time. Once fast delivery has started, an absent
   * `deliveredExtendedAmount` means the extended half is UNREPORTED — not that
   * it will be the programmed amount — so it must contribute nothing rather
   * than a fabricated tail. The extension remains visible in `duration` and in
   * the `notes` shortfall, so nothing a reader needs is lost.
   *
   * Falling back to `programmed*` is still right when neither delivered field is
   * present at all: that is a bolus observed before any delivery, where the
   * programmed split is the only statement the pump has made.
   */
  const anyDelivered =
    m.deliveredFastAmount !== undefined || m.deliveredExtendedAmount !== undefined;
  const deliveredFast = num(m.deliveredFastAmount);
  const deliveredExtended = num(m.deliveredExtendedAmount);
  /**
   * Nothing has landed yet: either no delivered field at all, or the pump says
   * the fast half is 0 and has not yet reported the extended half. In both
   * cases the programmed split is the only statement made, and `bolusDelivered`
   * already publishes the programmed total for them — so the shape must agree
   * with the dose, or a COMBO would carry `insulin: 3` and no `enteredinsulin`.
   */
  const nothingLandedYet =
    !anyDelivered ||
    (m.deliveredFastAmount === 0 && m.deliveredExtendedAmount === undefined);
  const fast = nothingLandedYet
    ? num(m.programmedFastAmount)
    : (deliveredFast ?? (anyDelivered ? 0 : undefined));
  /**
   * When the pump has NOT reported the extended half but DID program one, the
   * extended figure is UNKNOWN — not zero. Reporting `0` would assert "nothing
   * was extended", which is false, and it is also what made
   * `{deliveredFastAmount: 2, programmedExtendedAmount: 3}` publish
   * `enteredinsulin: 5` when the `0` was replaced by the programmed figure
   * (#312). Leaving it undefined keeps the total honest at 2 U.
   */
  const programmedExtended = num(m.programmedExtendedAmount);
  const extended = nothingLandedYet
    ? programmedExtended
    : (deliveredExtended ?? ((programmedExtended ?? 0) > 0 ? undefined : 0));
  const duration = num(m.programmedDuration);
  return {
    fast,
    extended,
    durationMinutes: duration !== undefined && duration > 0 ? duration : undefined,
  };
}

/**
 * Whether this bolus was extended at all — a COMBO (dual-wave) or a pure
 * square-wave delivery.
 *
 * `bolusType` is present on every INSULIN marker on the BLE route (measured:
 * `FAST` on all 7 in one live payload), but it is not trusted alone: a marker
 * that carries a positive extended amount or a duration IS extended whatever
 * the type says. The type is a hint; the fields are the evidence.
 */
function isExtendedBolus(m: CareLinkMarker): boolean {
  const split = bolusSplit(m);
  if (split.durationMinutes !== undefined) return true;
  if ((split.extended ?? 0) > 0) return true;
  return m.bolusType === 'COMBO' || m.bolusType === 'EXTENDED';
}

/**
 * How the event should be labelled from the pump's own bolus metadata.
 *
 * The COMPUTABLE fields (duration, splits) are set by `applyBolusShape()`; this
 * is the human-readable half. A stopped or incomplete bolus is worth being able
 * to find later, because it is the difference between "I gave 4.4" and "the
 * pump gave me 1.85".
 */
function bolusNote(m: CareLinkMarker): string | undefined {
  const parts: string[] = ['carelink-marker'];
  if (m.bolusType && m.bolusType !== 'FAST') parts.push(`bolus=${m.bolusType}`);
  if (m.activationType) parts.push(`activation=${m.activationType}`);
  if (m.completed === false) parts.push('INCOMPLETE');
  if (m.programmedDuration) parts.push(`extended=${m.programmedDuration}min`);

  // The shortfall is the clinically load-bearing part. A bolus programmed at
  // 4.4 U and delivered at 1.85 U explains a rise that no other field records.
  const programmed = (num(m.programmedFastAmount) ?? 0) + (num(m.programmedExtendedAmount) ?? 0);
  const delivered = (num(m.deliveredFastAmount) ?? 0) + (num(m.deliveredExtendedAmount) ?? 0);
  if (programmed > 0 && delivered >= 0 && Math.abs(programmed - delivered) > 0.01) {
    parts.push(`programmed=${round(programmed)}U delivered=${round(delivered)}U`);
  }
  return parts.join(' ');
}

export interface MarkerMappingResult {
  treatments: Record<string, unknown>[];
  /** Marker types present but deliberately unmapped, with their counts. */
  unmapped: Record<string, number>;
  /** Markers dropped because they could not be dated. */
  undatable: number;
  /**
   * The suspend level after this payload, to be fed back in as
   * `ctx.suspendedPreviously` on the next call. `null` when the payload carried
   * no LGS marker at all, meaning the caller learned nothing and should keep
   * whatever it had.
   */
  suspendLevel: boolean | null;
  /**
   * Standalone MEAL treatment identifiers present in this payload. Only set
   * when `ctx.knownUnpairedIds` was supplied (deferral enabled): main.ts merges
   * these into its remembered list so the held meal row is emitted on the next
   * poll (or the paired Meal Bolus is emitted once if the partner arrives).
   */
  unpairedIds?: string[];
  /**
   * Standalone MEAL identifiers actually emitted as `Carb Correction` rows in
   * this poll while deferral was active. Persisted by main.ts so that if the
   * partner bolus turns up on a later poll, the paired row is emitted as an
   * insulin-only Correction Bolus (under the bolus anchor) instead of repeating
   * the carbs a second time under a different identifier.
   */
  emittedUnpairedIds?: string[];
}

/**
 * Everything about the enclosing payload that a marker needs but does not
 * carry.
 *
 * WHY A CONTEXT OBJECT. A BG marker's `value` has no unit field of its own
 * (measured 2026-11-29: a CALIBRATION marker's key set is
 * `calibrationSuccess, dateTime, index, kind, relativeOffset, type, value,
 * version`). The only unit statement is the payload's, so the unit can only be
 * resolved by something that can see the payload. Before this existed the
 * marker path hardcoded `units: 'mg/dL'` and applied no conversion, which on a
 * mmol/L account is an 18× understatement of a value people dose from (#201).
 */
export interface MarkerContext {
  /**
   * True when the payload reports glucose in mmol/L, as decided by
   * `isMmolL()` — which is not the same as "the payload declares mmol/L": the
   * declaration is known to lie (measured 2026-11-27, `bgUnits: "MMOL_L"` with
   * mg/dL readings throughout), so the caller passes the *guarded* answer.
   */
  mmolL?: boolean;
  /**
   * Whether the PREVIOUS payload left the pump in a low-glucose suspend.
   *
   * `LOW_GLUCOSE_SUSPENDED` is a LEVEL: every marker inside a suspend episode
   * carries `deliverySuspended: true`, so one payload cannot say which marker
   * is the onset. Measured on the live account 2026-11-29 over 48 h: 74
   * published `basal suspended` notes covering **5 real episodes** — the first
   * episode alone produced 30+ consecutive notes, one per poll.
   *
   * Only the onset is an event, so the transition is tracked ACROSS payloads.
   * This module maps one payload at a time by design, so the caller owns the
   * state and passes it in. `null`/absent means "no previous observation",
   * which emits the current level — a restart must not lose an episode already
   * in progress.
   */
  suspendedPreviously?: boolean | null;
  /**
   * Identifiers of unpaired MEAL rows the caller has already held or emitted in
   * a previous poll. Supplying this ARRAY (even an empty one) opts into
   * one-poll deferral (#358): a standalone MEAL row whose identifier is not in
   * the list is held for this poll and returned in `unpairedIds`; once the list
   * contains it the row is emitted. Omitting the property preserves the
   * historical immediate-emit behaviour for tests and callers that map a
   * single payload statelessly.
   *
   * Bolus rows are NOT deferred: the paired Meal Bolus already anchors on the
   * INSULIN marker (#330), so a standalone Correction Bolus and the later Meal
   * Bolus share one identifier without any hold — deferring them would only
   * add a poll of latency to correction insulin.
   */
  knownUnpairedIds?: readonly string[];
  /**
   * Identifiers of standalone Carb Correction rows already emitted in an
   * earlier deferred poll. When a meal pairs later, the paired row suppresses
   * its carbs (they are already published under the remembered id) and emits
   * an insulin-only Correction Bolus under the bolus anchor.
   */
  emittedUnpairedIds?: readonly string[];
}

/**
 * Reject a marker value that cannot be a glucose reading.
 *
 * `num()` deliberately lets `0` through because a delivered 0 U is a real
 * statement (a prime, a cancelled bolus). A glucose of 0 is not a statement
 * anyone made — it is the vendor's "no reading at this slot" sentinel, which
 * the SGV path already skips explicitly (`if (sgv.sg === 0) continue`). The
 * two paths disagreeing about what 0 means is issue #206: publishing
 * `glucose: 0` writes a severe, fabricated hypo into a record people dose
 * from, and can drive low-glucose logic downstream.
 *
 * Counted separately from "no value" so the sentinel's presence stays visible:
 * folding it into `no value` would hide the one piece of evidence that would
 * tell an operator whether the marker path uses the same convention as `sgs[]`.
 */
function glucoseValue(m: CareLinkMarker): { value?: number; problem?: string } {
  const raw = m.value ?? m.amount;
  const n = num(raw);
  if (n === undefined) return { problem: amountProblem(raw) ?? 'no value' };
  if (n === 0) return { problem: 'zero value' };
  return { value: n };
}

/**
 * Express a marker glucose in mg/dL, the unit Nightscout stores.
 *
 * Nightscout's treatment schema declares `units` as "mg/dl or mmol/l" and
 * *recommends* filling it in, but its API, its IOB/COB plugin and the
 * glucose-track rendering all treat `glucose` as the account's own display
 * unit; publishing a converted value with a truthful `units: 'mg/dL'` is what
 * this bridge's SGV path already does, and what #201 asks for.
 *
 * The marker carries no unit of its own, so on a plausibly-mmol/L payload the
 * value's OWN magnitude decides, exactly as `unitDeclarationIsImplausible()`
 * does for `sgs[]`: no blood glucose exceeds 40 mmol/L, so a value above that
 * is mg/dL wearing the payload's label. This is a heuristic, and it is stated
 * as one — but both directions of the alternative are worse. Trusting the
 * declaration blindly is the 18×-understatement bug (#201); ignoring it
 * entirely is the 18×-overstatement bug that shipped on 2026-11-27 and put
 * 4559 mg/dL into Nightscout.
 */
export function markerGlucoseToMgdl(
  value: number,
  ctx: MarkerContext | undefined,
): { glucose: number; converted: boolean } {
  if (!ctx?.mmolL) return { glucose: round(value), converted: false };
  // ⚠ NO PER-VALUE CEILING ONCE THE UNIT IS DECIDED (#253).
  //
  // There used to be `if (value > MMOL_CEILING) return not converted`, which was
  // the same shape as the payload-level defect in #238 but INVERTED: on a
  // payload already resolved as mmol/L it published the HIGHEST values — the
  // DKA fingersticks where the number matters most — raw, as mg/dL. Measured:
  // 39.9 mmol → 719 mg/dL, but 41 mmol → 41 mg/dL.
  //
  // A fingerstick of 41 mmol/L is 738 mg/dL: survivable, and exactly the reading
  // that must not become a fabricated severe hypo. The ceiling's only job was to
  // detect a mislabelled payload, and that decision has already been made
  // upstream by `isMmolL()` — which now uses a majority of the payload's values,
  // so it cannot be flipped by this one either.
  return { glucose: Math.round(value * MMOL_L_TO_MGDL), converted: true };
}

/**
 * Map a CareLink marker array to Nightscout treatments.
 *
 * PAIRING. A meal and its bolus arrive as two markers sharing one `index`.
 * They are emitted as a single `Meal Bolus` carrying both carbs and insulin,
 * because that is what the user did and what every downstream report expects.
 * An INSULIN marker with no MEAL partner is a correction.
 *
 * Returns an empty list when `anchorMs` is not finite — a marker array with no
 * anchor is undatable, and emitting `Date.now()` there would stamp every
 * historic meal with the fetch time. That is the failure this bridge already
 * carries a correction for on the CGM path, and it is not repeated here.
 */
export function mapMarkers(
  markers: unknown,
  anchorMs: number,
  /**
   * Resolves a marker's absolute time. Injected so this module stays free of
   * `parsePumpTime` and the logger, which live in transform/index.ts.
   *
   * Defaults to slot arithmetic for callers (and tests) that have no pump clock
   * context — but every real caller should pass the `dateTime`-preferring
   * resolver, because slot arithmetic is unstable on the 780G. See
   * `markerTimeOrOffset` for the measurements.
   */
  resolveTime: (marker: CareLinkMarker) => number | null =
    (marker) => markerTimeOrOffset(marker, anchorMs),
  /**
   * Payload-level facts a marker cannot state about itself — currently just
   * the glucose unit. Optional so existing callers and tests keep working, but
   * the production caller passes it: without it a mmol/L account gets mg/dL
   * assumed, which is #201.
   */
  ctx?: MarkerContext,
): MarkerMappingResult {
  const out: MarkerMappingResult = {
    treatments: [],
    // Null prototype on purpose. This object is keyed by WIRE-SUPPLIED text, so
    // with a plain `{}` a marker whose type is `constructor` or `toString`
    // resolved to an inherited function and the count became the string
    // "function Object() { [native code] }1", while `__proto__` was silently
    // discarded (measured). A census that corrupts itself is worse than none.
    unmapped: Object.create(null) as Record<string, number>,
    undatable: 0,
    suspendLevel: null,
  };
  const deferUnpaired = ctx?.knownUnpairedIds !== undefined;
  if (deferUnpaired) out.unpairedIds = [];
  const knownUnpaired = new Set(ctx?.knownUnpairedIds ?? []);
  const emittedUnpaired = new Set(ctx?.emittedUnpairedIds ?? []);
  if (!Array.isArray(markers) || markers.length === 0) return out;
  // Snap once, here, so every marker in this payload is dated off the same
  // slot-aligned grid — see quantiseAnchor() for why the raw anchor is unusable.
  const alignedAnchor = quantiseAnchor(anchorMs);
  if (!Number.isFinite(alignedAnchor)) {
    // Every marker in the array is undatable; report the population rather than
    // silently returning nothing and looking like "no markers this fetch".
    out.undatable = markers.length;
    return out;
  }

  const countUnmapped = (key: string): void => {
    out.unmapped[key] = (out.unmapped[key] ?? 0) + 1;
  };

  // A Map here silently LOST insulin: two INSULIN markers sharing an index
  // overwrote one another, so 3 U + 4 U was recorded as 4 U. Under-counting
  // delivered insulin is the dangerous direction for a dosing record, so the
  // boluses are kept as a LIST and consumed one at a time. Probed and confirmed
  // before the fix (7 U in, 4 U out).
  // Keyed by slot index (legacy) OR resolved millisecond (v13, which has no
  // index) — see the bucket comment in the marker loop.
  /**
   * Every INSULIN marker in this payload, with its resolved time, in one list.
   *
   * WHY ONE LIST AND NOT TWO BUCKETS (#302/#303/#305). The old code kept two
   * Maps — one keyed on the exact slot index, one on the minute — and paired a
   * meal by looking up a KEY, then took `takeBolus()`'s first positive bolus
   * from that bucket. Three separate defects fell out of that:
   *
   *  - `nearestBolus()` picked the closest bolus, then re-derived its bucket key
   *    and let `takeBolus()` hand back whichever bolus came FIRST in that
   *    bucket. The dose was attributed to the wrong bolus (#302).
   *  - Index-carrying boluses paired on exact index equality with no tolerance,
   *    so one slot of index drift split a meal+bolus into two documents (#305).
   *  - Pairing walked meals in raw wire order, so of two meals within 90 s of
   *    one bolus, whichever came first in the array took it (#303).
   *
   * With one list, pairing is an explicit, global assignment over intrinsic
   * times (see `pairMealsToBoluses`), which addresses all three at once.
   */
  const boluses: { marker: CareLinkMarker; at: number | null; amount: number | undefined }[] = [];
  const meals: { marker: CareLinkMarker; at: number | null }[] = [];
  const others: CareLinkMarker[] = [];

  const MAPPER_TYPES = new Set([
    ...MEAL_TYPES, ...INSULIN_TYPES, ...BG_TYPES, ...CALIBRATION_TYPES,
  ]);

  /**
   * The suspend level as of the marker currently being walked, seeded from the
   * previous payload.
   *
   * Seeded rather than re-derived because one payload can contain several LGS
   * markers — the live array holds five, alternating `false, true, false,
   * true, false` — and each `false` is a genuine end of episode, so a later
   * `true` in the SAME array is a new onset and must be published. Walking the
   * level here makes that fall out instead of needing a special case.
   */
  let suspendLevel: boolean | null = ctx?.suspendedPreviously ?? null;

  /**
   * Whether this payload carried an LGS marker at all.
   *
   * The seeded level must NOT be reported back as if it were an observation:
   * `suspendLevel: null` is the caller's signal that nothing was learned and it
   * should keep what it had. Returning the seed instead would make "this
   * payload said nothing" indistinguishable from "this payload said still
   * suspended", and the caller would have no way to tell a truncated payload
   * from a real one.
   */
  let sawSuspendMarker = false;

  /**
   * Sibling ordinals, and the collapse of a RESTATEMENT (issues #237/#304).
   *
   * Two jobs, in one pre-pass over the whole payload:
   *
   * **1. Collapse a restatement.** A marker whose only difference from another
   * is a sub-minute time is not a second event — it is the pump re-stating one.
   * #237 records this happening for a CALIBRATION: two markers at the same slot
   * with `relativeOffset` 0 and −1 and the same value 150, published as two
   * `BG Check` rows a second apart. The old `occurrence` counter *manufactured*
   * that duplicate, because it numbered whatever it saw.
   *
   * So for the READING types — `BG_READING`/`BG`/`BG READING`/`CALIBRATION` —
   * two markers that share a minute, a type and a glucose VALUE are one event,
   * and only the first is emitted. That is the decision, stated: two identical
   * fingersticks genuinely taken in the same wall-clock minute collapse into one
   * row. Accepted deliberately — a reading is not additive, so the failure mode
   * is one missing duplicate reading rather than a missing dose or meal, and the
   * alternative (keeping both) reproduces the duplicate rows #237 is about.
   * A different value in the same minute is a different reading and is kept.
   *
   * MEAL and INSULIN are NOT collapsed: a meal and a dose are ADDITIVE, and two
   * 3 U boluses in one minute are 6 U delivered, not one bolus restated. They
   * are separated by `ordinal` instead (job 2).
   *
   * **2. Number the remaining siblings by CONTENT.** Within a
   * (minute, marker-type, intrinsic-content) group the members are sorted by
   * their VALUE — a meal's carbs, a bolus's dose — and the index in that order
   * becomes the ordinal. Sorting by value rather than by wire position means
   * reordering two same-minute markers does not swap their ordinals, so their
   * identifiers and their content stay together (#304). And a lone marker is
   * always `0`, so #301's "the meal amount arrives on a later poll" never moves
   * the id (the group goes from one member to one member).
   *
   * Residual, stated rather than hidden: two meals with DIFFERENT carb figures
   * in the same minute are ranked, so if the lower-carb one drains out of the
   * rolling window the higher-carb one moves from ordinal 1 to 0 and re-ids once.
   * This cannot be avoided while carbs must stay out of the hash (#301): two
   * same-minute meals are separable ONLY by the figure that must not be hashed,
   * so some set-dependence is irreducible there. Two meals in one wall-clock
   * minute is not a shape the pump produces — it is recorded here so the
   * limitation is known rather than discovered.
   */
  const ordinals = new Map<CareLinkMarker, number>();
  /** Markers that are a restatement of one already present, and must not emit. */
  const collapsed = new Set<CareLinkMarker>();
  {
    type Entry = { marker: CareLinkMarker; value: number; };
    const readingSeen = new Set<string>();
    const groups = new Map<string, Entry[]>();
    for (const raw of markers) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const m = raw as CareLinkMarker;
      const type = m.type;
      if (typeof type !== 'string') continue;
      const at = resolveTime(m);
      if (at === null) continue;
      const minute = identityOf(m, at);
      const isReading = BG_TYPES.has(type) || CALIBRATION_TYPES.has(type);
      /**
       * The RANK key. Ranking is not hashing: it only decides which of two
       * indistinguishable markers gets ordinal 0, so it is free to read a field
       * the hash must not. Falling back to the DELIVERED amount matters for the
       * one case the hash cannot separate — two boluses with the same programmed
       * split but different doses delivered. Ranking them on the dose keeps
       * their identifiers attached to their content under a reorder. It cannot
       * re-id a lone marker (ordinal is 0 either way), and when it DOES tie, the
       * markers are interchangeable — same content, same dose — so a swap is
       * invisible.
       */
      const value = num(m.value) ?? num(m.amount) ?? num(m.programmedFastAmount)
        ?? num(m.deliveredFastAmount) ?? -Infinity;

      if (isReading) {
        // The content of a reading IS its glucose value (see `markerContent`),
        // so this key is exactly the hash's own preimage.
        //
        // #237's restatement pair sits at :00 and :59, one second apart. The
        // identity bucket is now FLOORED to kill jitter at :30, which would put
        // those two in different buckets. Collapse therefore keys on a rounded
        // minute, the quantisation that is stable at :00; the emitted row still
        // carries the floored id. A pair that floors together but rounds apart
        // (jitter at :30) shares an id, so Nightscout's upsert cannot double
        // count it even though the transform emits two rows here.
        const collapseMinute = String(Math.round(at / 60_000));
        const key = [collapseMinute, type, markerContent(m)].join('\u0001');
        if (readingSeen.has(key)) {
          collapsed.add(m);
          ordinals.set(m, 0);
          continue;
        }
        readingSeen.add(key);
        ordinals.set(m, 0);
        continue;
      }

      const groupKey = [minute, type, markerContent(m)].join('\u0001');
      const entry = { marker: m, value };
      const g = groups.get(groupKey);
      if (g) g.push(entry);
      else groups.set(groupKey, [entry]);
    }
    for (const list of groups.values()) {
      // Value is the ranking key; wire order only breaks a tie between markers
      // that are otherwise identical, where any order is equivalent because the
      // emitted content is the same.
      list.sort((a, b) => a.value - b.value);
      for (let i = 0; i < list.length; i++) ordinals.set(list[i].marker, i);
    }
  }

  for (const raw of markers) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      // A non-object entry cannot be classified at all. Count it rather than
      // skipping in silence — the caller's log is the only way an operator
      // learns the array carried something unexpected.
      countUnmapped('(not an object)');
      continue;
    }
    const m = raw as CareLinkMarker;
    // A restatement of a reading already in this payload — see the pre-pass.
    if (collapsed.has(m)) continue;
    const t = m.type;
    if (typeof t !== 'string') {
      // No `type` means no dispatch is possible; measured before this change,
      // `{index: 280, amount: 45}` produced an EMPTY result with an empty
      // census, i.e. a dropped meal that nothing reported.
      countUnmapped(t === undefined ? '(no type)' : '(non-string type)');
      continue;
    }
    // A marker can be datable without a slot index. The v13 `display/message`
    // route has NO `index` at all — it dates every marker with a `timestamp`
    // — so requiring a numeric index here rejected 16 of 23 markers as
    // "undatable" on the first live fetch of that route, and treatments
    // stopped publishing entirely.
    //
    // So a marker is accepted when EITHER an index or a resolvable time exists.
    // The index no longer drives PAIRING at all (see `pairMealsToBoluses`): it
    // is only the slot-arithmetic fallback for markers with no usable time
    // string.
    const hasIndex = typeof m.index === 'number';
    const resolvedForBucket = hasIndex ? null : resolveTime(m);
    if (!hasIndex && resolvedForBucket === null) {
      // Neither a slot nor a time. Now it is genuinely undatable, and saying
      // so is correct: this is a payload defect, not a vocabulary gap.
      if (MAPPER_TYPES.has(t)) { out.undatable++; continue; }
      countUnmapped(t);
      continue;
    }
    if (INSULIN_TYPES.has(t)) {
      boluses.push({ marker: m, at: resolveTime(m), amount: bolusDelivered(m) });
    } else if (MEAL_TYPES.has(t)) {
      meals.push({ marker: m, at: resolveTime(m) });
    } else {
      others.push(m);
    }
  }

  /**
   * Emit one treatment, or `null` when the marker cannot be dated.
   *
   * RETURNING the treatment rather than letting callers index back into
   * `out.treatments` is the fix for a mis-attribution bug: the BG branch used
   * to write `glucose` onto `out.treatments[length - 1]`, and when the BG
   * marker was undatable `emit` returned early, so the glucose landed on
   * whatever had been pushed BEFORE it. Measured: a fingerstick at index 400
   * stamped `glucose: 118, glucoseType: 'Finger'` onto an unrelated
   * `Meal Bolus` at index 280 — corrupting a different event's permanent
   * record. A null return makes that state unrepresentable.
   *
   * ⚠ THE `eventType` ARGUMENT DOES NOT REACH `treatmentId()` (#301).
   *
   * That is deliberate and is the whole of the meal-duplication fix: a MEAL is
   * published as `Carb Correction` on the poll before its bolus is datable and
   * as `Meal Bolus` on the poll after, and both must carry ONE identifier so
   * Nightscout's upsert replaces the earlier row instead of adding a second one
   * that COB counts again. `carbs` is not hashed for the same reason. What IS
   * hashed is the MARKER — its type, minute and (for a bolus) programmed
   * split — none of which the pairing outcome can move.
   */
  const idForMarker = (m: CareLinkMarker, created: number): string =>
    treatmentId(
      identityOf(m, created),
      String(m.type),
      markerContent(m),
      ordinals.get(m) ?? 0,
    );

  const emit = (
    m: CareLinkMarker,
    eventType: string,
    carbs?: number,
    insulin?: number,
  ): Record<string, unknown> | null => {
    const created = resolveTime(m);
    if (created === null) { out.undatable++; return null; }
    const id = idForMarker(m, created);
    const t: Record<string, unknown> = {
      _id: id,
      // ⚠ THE DEDUPE KEY ON A REAL NIGHTSCOUT IS `identifier`, NOT `_id` (#240).
      //
      // `carelink-marker-<24 hex>` is 40 characters, and Nightscout 15.0.9's
      // `normalizeTreatmentId()` only accepts a `_id` matching
      // /^[0-9a-fA-F]{24}$/. Anything else is MOVED to `identifier` and the
      // `_id` is deleted, so on this server the string below is the identity and
      // `_id` is cosmetic:
      //
      //   if (typeof obj._id === 'string' && !idForms.isHexId(obj._id)) {
      //     if (env.uuidHandling && !obj.identifier) { obj.identifier = obj._id; }
      //     delete obj._id;
      //   }
      //
      // That rehoming depends on `UUID_HANDLING`, which defaults to true but is
      // not set anywhere in this project's deployment. If it were ever false,
      // the string would stay a string `_id`, the dedupe key would silently
      // move, and every poll would append duplicates — a latent fault invisible
      // in configuration. Sending `identifier` ourselves makes the key explicit
      // and independent of that default.
      //
      // Deliberately the SAME value as `_id`, so the two cannot disagree. Sending
      // a different value would be actively wrong: `upsertQueryFor()` prefers
      // `identifier` and discards `_id`, so a divergent pair would match on one
      // and ignore the other.
      identifier: id,
      eventType,
      created_at: new Date(created).toISOString(),
      // `timestamp` as well as `created_at`, because Loop requires it.
      //
      // LoopKit's `NightscoutTreatment.init?` guards on `entry["timestamp"] as
      // String` and is FAILABLE — it returns nil without it, so Loop silently
      // discards every treatment this bridge uploads. Nightscout itself never
      // synthesises the field: `lib/server/treatments.js` (v15.0.9) contains
      // zero writes of `timestamp`, so `created_at` alone is not enough.
      // AAPS is unaffected (it falls back `date ?: mills ?: timestamp ?:
      // created_at`, RemoteTreatment.kt:114), which is why this went unnoticed.
      // Same value as `created_at` deliberately: one event, one time.
      timestamp: new Date(created).toISOString(),
      enteredBy: 'carelink-bridge',
      notes: 'carelink-marker',
    };
    if (carbs !== undefined) t.carbs = carbs;
    if (insulin !== undefined) t.insulin = insulin;
    out.treatments.push(t);
    return t;
  };

  /**
   * Which bolus each meal gets, resolved GLOBALLY before anything is emitted.
   *
   * *(#302, #303, #305 — one assignment, three defects.)*
   *
   * WHY NOT A BUCKET LOOKUP. The old code paired a meal by computing a key
   * (slot index, or the minute) and taking the first positive bolus in that
   * bucket. That made the outcome depend on two things it should not:
   *
   *  - **which bolus came first in the array.** `nearestBolus()` picked the
   *    closest candidate, then re-derived its bucket and let `takeBolus()` hand
   *    back the bucket's FIRST positive bolus. Measured in #302: a 6 U bolus 1 s
   *    from the meal lost to a 2 U bolus 19 s away, purely on wire order.
   *  - **which meal came first in the array.** #303: one bolus within 90 s of
   *    two meals went to whichever meal the wire listed first, so reversing the
   *    array produced a different meal viscosity *and* different ids.
   *
   * The rule here is stated once and applies to every meal at once:
   *
   *   1. score every (meal, bolus) pair by COST — absolute time distance when
   *      both resolve within `PAIRING_TOLERANCE_MS`; otherwise, for markers that
   *      carry a slot `index`, one slot of index disagreement (see #305);
   *   2. sort all candidate pairs by (cost, meal time, bolus time, content);
   *   3. walk that sorted list and accept a pair when NEITHER side is taken yet.
   *
   * Nearest wins because cost is the primary key. Ties break on the earlier
   * meal, then the earlier bolus, then intrinsic content — all properties of the
   * markers, none of them a position — so the assignment is identical for every
   * wire order (the #303 requirement). And because the accepted pair carries the
   * marker OBJECT that was scored, the bolus consumed is the bolus chosen, not a
   * re-lookup (#302).
   *
   * #305 IN DETAIL, AND WHY THERE IS NO INDEX FALLBACK. Index-carrying markers
   * used to pair on exact index equality only, so one slot of index slide split
   * a meal+bolus into `Carb Correction` + `Correction Bolus`, doubling COB and
   * IOB. The fix is to pair on TIME for every marker, index or not. The issue
   * offers "or fall back to resolved `dateTime` when index and time disagree";
   * this is that branch, chosen over "tolerate |Δindex| ≤ 1" for a measured
   * reason: a slot is 5 minutes, so index tolerance silently absorbs a genuine
   * correction bolus given five minutes after a meal into that meal. The pump's
   * own `dateTime` resolves the #305 case exactly, and the 90 s time window
   * then bounds pairing to less than a third of a slot, so a bolus at the far
   * end of the 288-slot window is unreachable by construction.
   *
   * NOT A GENERAL ASSIGNMENT SOLVER, deliberately. Greedy over a canonical
   * (cost, meal time, carbs) order is deterministic and near-optimal here
   * because a genuine meal+bolus pair is seconds apart while unrelated events
   * are minutes apart. A Hungarian solve would be O(n³) over a payload that can
   * carry thousands of markers (the `scale` test below).
   */
  const pairing = new Map<CareLinkMarker, CareLinkMarker>();   // meal → bolus
  {
    type Item = { marker: CareLinkMarker; at: number | null; amount: number | undefined };
    type Timed = Item & { at: number };
    const eligible = boluses.filter((b) => b.amount !== undefined && b.amount > 0 && b.at !== null) as Timed[];
    const contentOf = (b: Item): string => markerContent(b.marker);
    /** Higher amount first; then content — both intrinsic, never positional. */
    const byPreference = (a: Item, b: Item): number => {
      if ((a.amount ?? 0) !== (b.amount ?? 0)) return (b.amount ?? 0) - (a.amount ?? 0);
      const ka = contentOf(a);
      const kb = contentOf(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    };

    /**
     * Boluses grouped by their exact resolved instant.
     *
     * Grouping by instant, rather than enumerating every (meal, bolus) pair, is
     * what keeps this linear-ish at scale: a payload with 5000 meals and 5000
     * boluses on one slot is ONE bucket, not 25 million candidate pairs. The
     * distinct instants are searched in order of distance from the meal, so the
     * scan stops as soon as the tolerance is exceeded.
     */
    const byInstant = new Map<number, Timed[]>();
    for (const b of eligible) {
      const list = byInstant.get(b.at);
      if (list) list.push(b);
      else byInstant.set(b.at, [b]);
    }
    const instants = [...byInstant.keys()].sort((a, b) => a - b);
    for (const list of byInstant.values()) list.sort(byPreference);

    /** First index in `instants` with value ≥ `ms`. */
    const lowerBound = (ms: number): number => {
      let lo = 0;
      let hi = instants.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (instants[mid] < ms) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    /**
     * Instants within the pairing tolerance of `ms`, nearest first.
     *
     * Ordering by distance is what makes "CLOSEST WINS" (#239) fall out without
     * a per-pair loop: the first non-empty instant in this order is the nearest
     * bolus that exists.
     */
    const instantsNear = (ms: number): number[] => {
      const out: number[] = [];
      const from = lowerBound(ms - PAIRING_TOLERANCE_MS);
      for (let i = from; i < instants.length; i++) {
        const at = instants[i];
        if (at > ms + PAIRING_TOLERANCE_MS) break;
        out.push(at);
      }
      return out.sort((a, b) => Math.abs(a - ms) - Math.abs(b - ms) || a - b);
    };

    /** The best bolus within tolerance of `ms`, or undefined. */
    const bestFor = (ms: number): Timed | undefined => {
      for (const at of instantsNear(ms)) {
        const list = byInstant.get(at);
        if (list && list.length > 0) return list[0];
      }
      return undefined;
    };

    // Phase 1: every meal's achievable cost, so assignment can be ordered by how
    // strong a claim each meal has. This is what makes #303 order-independent —
    // the meal closest to the shared bolus is served first whichever way the
    // wire listed them.
    const ranked = meals
      .filter((m): m is { marker: CareLinkMarker; at: number } => m.at !== null)
      .map((m) => {
        const best = bestFor(m.at);
        return {
          meal: m,
          cost: best === undefined ? Infinity : Math.abs(best.at - m.at),
        };
      })
      .filter((r) => r.cost !== Infinity);

    const carbsOf = (m: CareLinkMarker): number => num(m.amount) ?? num(m.value) ?? 0;
    ranked.sort((a, b) => {
      if (a.cost !== b.cost) return a.cost - b.cost;
      if (a.meal.at !== b.meal.at) return a.meal.at - b.meal.at;
      if (carbsOf(a.meal.marker) !== carbsOf(b.meal.marker)) {
        return carbsOf(a.meal.marker) - carbsOf(b.meal.marker);
      }
      const ka = markerContent(a.meal.marker);
      const kb = markerContent(b.meal.marker);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    // Phase 2: serve in that order. Re-read the buckets, because an earlier meal
    // may have emptied the instant this one wanted.
    for (const { meal } of ranked) {
      const best = bestFor(meal.at);
      if (best === undefined) continue;
      const list = byInstant.get(best.at)!;
      // `best` is the head; drop exactly that object, not "the first one".
      list.splice(0, 1);
      pairing.set(meal.marker, best.marker);
    }
  }

  /**
   * Put the extended-bolus shape into the fields a consumer can COMPUTE from.
   *
   * Issue #203: `programmedDuration` was preserved only in `notes`, so a 2 U
   * now + 3 U over 2 h COMBO was published as `insulin: 5` at one instant.
   * Anyone computing IOB from that sees all 5 U on board immediately and
   * decaying from the wrong start — too high for the first hours, then wrong by
   * the whole extended tail, which is the window a correction is decided in.
   *
   * A dual-wave bolus is Nightscout's `Combo Bolus` eventType, which its Care
   * Portal writes with `duration` in minutes and `splitNow`/`splitExt` as
   * percentages. Those are the fields Loop and AAPS read.
   *
   * The NOTE is kept as well as the fields, not instead of them: it carries
   * provenance (which marker type, activation, incompleteness) that has no
   * schema field, and dropping it would lose information the issues do not ask
   * to lose.
   */
  const applyBolusShape = (t: Record<string, unknown>, bolus: CareLinkMarker): void => {
    if (!isExtendedBolus(bolus)) return;
    const split = bolusSplit(bolus);
    t.eventType = 'Combo Bolus';
    if (split.durationMinutes !== undefined) t.duration = split.durationMinutes;
    const fast = split.fast ?? 0;
    const ext = split.extended ?? 0;
    const total = fast + ext;

    // ⚠ `insulin` is the IMMEDIATE part, not the total (issue #219).
    //
    // Nightscout's IOB plugin reads `treatment.insulin` and nothing else
    // (`lib/plugins/iob.js`), so publishing the total made it see the whole dose
    // on board at t=0 and decay from the wrong start. Measured error for a
    // 2 U + 3 U over 2 h combo: +3.00 U at t+0, still +2.02 U at t+30 min, then
    // −3.00 U by t+180 min — over-stated by the entire extended tail in the
    // window a correction is decided in.
    //
    // The shape below is exactly what Nightscout's own Care Portal writes
    // (`lib/client/careportal.js`): `enteredinsulin` holds the total, `insulin`
    // the immediate share, `relative` the extended share expressed as units per
    // hour. AAPS's `TreatmentMapper` reads `enteredinsulin` for the combo branch
    // and REQUIRES it, so without these fields a follower either ingests the
    // whole dose as an instant bolus or drops the record entirely.
    //
    // Honest limitation, verified rather than assumed: Nightscout's `iob.js`
    // never reads `relative`, `duration`, `splitNow` or `splitExt` — grepped,
    // zero matches. So this makes the DOCUMENT correct and AAPS correct, but
    // Nightscout's own IOB pill will still count only the immediate part and
    // ignore the tail. The only true splay of the tail available to Nightscout
    // is the pump's own `devicestatus.activeInsulin`, which the bridge already
    // uploads.
    if (total > 0) {
      t.enteredinsulin = round(total);
      t.insulin = round(fast);
      /**
       * The SPLIT is only a statement about delivered insulin when both halves
       * are actually known. If `extended` is undefined the pump has not reported
       * that half (#312), so writing `splitExt: 0` would assert "nothing
       * extended" — a different, false claim. `duration` still records that the
       * bolus was PROGRAMMED to extend, which is the honest half of the story.
       */
      const extKnown = split.extended !== undefined;
      if (extKnown && split.durationMinutes !== undefined && split.durationMinutes > 0) {
        t.relative = round((ext / split.durationMinutes) * 60);
      }
      if (extKnown) {
        t.splitNow = Math.round((fast / total) * 1000) / 10;
        t.splitExt = Math.round((ext / total) * 1000) / 10;
      }
    }
  };

  for (const meal of meals) {
    const mealMarker = meal.marker;
    const bolus = pairing.get(mealMarker);

    /**
     * THE IDENTITY ANCHOR (#330, and the reason it is not just `mealMarker`).
     *
     * A meal row was keyed on the MEAL marker. That fixed #301 — where the meal
     * is published first and its bolus turns up later — because the meal marker
     * is present in both polls. It did NOT fix the mirror case: a bolus can be
     * published as a standalone `Correction Bolus` BEFORE its meal is datable,
     * keyed on the INSULIN marker, and then be absorbed into a `Meal Bolus` row
     * keyed on the MEAL marker. Two keys, so Nightscout keeps both rows and the
     * DOSE is counted twice — once alone, once inside the meal.
     *
     * Both cases are satisfied by anchoring on the INSULIN marker whenever the
     * payload contains one for this meal, because:
     *   - it is present in every poll that publishes either row, and
     *   - the delivered amount does not reach the hash (#202), so a bolus the
     *     pump has not finished reporting (0 U now, 3 U next poll) keeps its id.
     *
     * `boluses` rather than `pairing`, deliberately: a 0 U bolus is NOT paired
     * (there is nothing to deliver), but it IS the marker the later poll will
     * pair, so it has to anchor identity from the first poll onwards. Reading the
     * pairing map here would reproduce exactly the bug being fixed.
     *
     * Falls back to the meal marker when the payload has no insulin marker near
     * this meal — a carb-only entry with no bolus at all. There is nothing to
     * duplicate in that case and the meal marker is stable on its own.
     */
    let identityMarker: CareLinkMarker = mealMarker;
    if (bolus) {
      // Keep the bolus anchor (#330): the INSULIN marker is the one present in
      // every poll that publishes either row, including when a meal marker
      // drains out of CareLink's 24 h window before its bolus. Flipping to the
      // meal marker here would duplicate the dose or erase `insulin` at the
      // window edge.
      identityMarker = bolus;
    } else if (meal.at !== null) {
      // A bolus already spoken for belongs to ANOTHER meal. Anchoring this meal
      // to it too would give two distinct meals one identifier — measured as a
      // regression: two 45 g and 12 g meals at the same slot collapsed to a
      // single row. Only an unclaimed insulin marker can anchor this one.
      const claimed = new Set(pairing.values());
      let best: { marker: CareLinkMarker; at: number | null } | undefined;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const b of boluses) {
        if (b.at === null || claimed.has(b.marker)) continue;
        const distance = Math.abs(b.at - meal.at);
        if (distance > PAIRING_TOLERANCE_MS) continue;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = b;
        }
      }
      if (best) identityMarker = best.marker;
    }
    // `amount` is carbs on a MEAL and units on an INSULIN; the vendor's own
    // mapping reads them from the same field name (`docs` §P1.1).
    const carbs = num(mealMarker.amount) ?? num(mealMarker.value);
    const insulin = bolus ? bolusDelivered(bolus) : undefined;

    if (carbs === undefined && insulin === undefined) {
      // A meal with neither carbs nor a bolus would become a treatment that
      // asserts a meal happened while carrying no information about it. Count
      // it instead of writing an empty event.
      countUnmapped(`MEAL(${amountProblem(mealMarker.amount ?? mealMarker.value) ?? 'no amount'})`);
      continue;
    }
    if (bolus) {
      // A paired 0 g meal is a bolus with no carbs; writing `carbs: 0` would
      // assert a carb entry that does not exist.
      //
      // If the standalone Carb Correction was already emitted on an earlier
      // deferred poll (e.g. bolus arrived 2+ polls later while still within the
      // 90 s pairing tolerance), the carbs are already in Nightscout under the
      // MEAL id. Emit only the insulin under the bolus anchor as a Correction
      // Bolus so carbs are counted once and the bolus still cannot double at
      // the 24 h window edge.
      const mealCreated = meal.at;
      const mealId =
        mealCreated !== null && Number.isFinite(mealCreated)
          ? idForMarker(mealMarker, mealCreated)
          : null;
      const carbsAlreadyPublished = mealId !== null && emittedUnpaired.has(mealId);
      if (carbsAlreadyPublished) {
        const t = emit(
          identityMarker,
          'Correction Bolus',
          undefined,
          insulin === undefined ? undefined : round(insulin),
        );
        if (t) {
          applyBolusShape(t, bolus);
          const note = bolusNote(bolus);
          if (note && note !== 'carelink-marker') t.notes = note;
        }
      } else {
        // NOTE `emit()`'s eventType does NOT reach the id: a MEAL hashes the
        // same whether it is published as `Meal Bolus` here or as
        // `Carb Correction` below, which is what lets a later poll's paired
        // payload replace the earlier bare row instead of adding a second one
        // (#301).
        const t = emit(identityMarker, 'Meal Bolus',
          carbs === undefined || carbs === 0 ? undefined : round(carbs),
          insulin === undefined ? undefined : round(insulin));
        if (t) {
          applyBolusShape(t, bolus);
          const note = bolusNote(bolus);
          if (note && note !== 'carelink-marker') t.notes = note;
        }
      }
    } else if (carbs !== undefined && carbs > 0) {
      // A meal with no bolus still happened; record the carbs.
      // #358: hold the first sighting for one poll. If the bolus arrives on the
      // next payload the paired Meal Bolus is emitted once under the bolus
      // anchor and no Carb Correction row was ever published. If the meal is
      // still alone next poll, `knownUnpairedIds` lets it emit under its
      // remembered identifier. Old markers (near the rolling-window edge) emit
      // immediately instead of being held, so a marker that drains before the
      // next poll is not lost.
      const created = resolveTime(identityMarker);
      let standaloneId: string | null = null;
      if (deferUnpaired && created !== null) {
        standaloneId = idForMarker(identityMarker, created);
        out.unpairedIds!.push(standaloneId);
        const recent = Number.isFinite(anchorMs) && anchorMs - created <= MAX_DEFER_AGE_MS;
        if (!knownUnpaired.has(standaloneId) && recent) continue;
      }
      const t = emit(identityMarker, 'Carb Correction', round(carbs));
      if (t && standaloneId !== null) {
        out.emittedUnpairedIds = out.emittedUnpairedIds ?? [];
        out.emittedUnpairedIds.push(standaloneId);
      }
    } else {
      // 0 g of carbs corrects nothing and asserts nothing: an empty event.
      countUnmapped('MEAL(zero amount)');
    }
  }

  // Whatever boluses were not paired are corrections. Iterated in a canonical
  // order — resolved time, then intrinsic content — so the OUTPUT ORDER is
  // deterministic regardless of wire order, while each row's identifier is a
  // function of the marker alone and does not depend on this order.
  const pairedBoluses = new Set(pairing.values());
  const leftovers = boluses
    .filter((b) => !pairedBoluses.has(b.marker))
    .sort((a, b) => {
      const at = (x: typeof a): number => (x.at === null ? 0 : x.at);
      if (at(a) !== at(b)) return at(a) - at(b);
      const ka = `${markerContent(a.marker)}\u0001${String(a.marker.type)}`;
      const kb = `${markerContent(b.marker)}\u0001${String(b.marker.type)}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  for (const bolus of leftovers) {
      const marker = bolus.marker;
      const insulin = bolusDelivered(marker);
      if (insulin === undefined) {
        // Name the reason precisely. "no amount" used to cover three different
        // failures, one of which — a BLE bolus carrying only the split
        // programmed/delivered amounts — was a total loss of insulin. Now the
        // counter says which of the three it actually was:
        //   zero amount  : the pump reported a dose of 0 (prime / cancelled)
        //   no amount    : no dose field at all, in any vocabulary
        const statedZero =
          marker.deliveredFastAmount === 0 ||
          marker.deliveredExtendedAmount === 0 ||
          marker.programmedFastAmount !== undefined ||
          num(marker.amount) === 0 ||
          num(marker.value) === 0;
        countUnmapped(
          statedZero
            ? 'INSULIN(zero amount)'
            : `INSULIN(${amountProblem(marker.amount ?? marker.value) ?? 'no amount'})`,
        );
        continue;
      }
      // Standalone boluses emit immediately: the paired row anchors on the
      // same INSULIN marker (#330), so there is no identity to protect and a
      // hold would only delay correction IOB by a poll.
      const t = emit(marker, 'Correction Bolus', undefined, round(insulin));
      if (t) {
        applyBolusShape(t, marker);
        const note = bolusNote(marker);
        if (note && note !== 'carelink-marker') t.notes = note;
      }
  }

  for (const m of others) {
    const t = String(m.type);
    const isCalibration = CALIBRATION_TYPES.has(t);
    if (BG_TYPES.has(t) || isCalibration) {
      const { value: glucose, problem } = glucoseValue(m);
      if (glucose === undefined) {
        // `zero value` is counted under its own key on purpose: it is the
        // vendor's no-reading sentinel, and its presence is the evidence an
        // operator needs to decide whether the marker path shares `sgs[]`'s
        // convention (issue #206).
        countUnmapped(`${t}(${problem ?? 'no value'})`);
        continue;
      }
      // Attach the glucose to the treatment emit() RETURNED — never to
      // `out.treatments[out.treatments.length - 1]`, which is the previous
      // event whenever this marker could not be dated.
      const treatment = emit(m, 'BG Check');
      if (treatment) {
        const { glucose: mgdl, converted } = markerGlucoseToMgdl(glucose, ctx);
        treatment.glucose = mgdl;
        // `units` because Loop requires it: `BGCheckNightscoutTreatment
        // .fromServer` reads `entry["units"] as String` and is failable, so
        // without this Loop discards every glucose event. The value is what was
        // actually published — mg/dL, converted above when the payload said
        // mmol/L — so this is now a statement about the value rather than a
        // hardcoded claim about the wire (#201).
        treatment.units = 'mg/dL';
        if (converted) treatment.note = `${glucose} mmol/L`;

        // `glucoseType` is a claim about PROVENANCE, and the bridge only has
        // evidence for one of the two cases.
        //
        // A calibration is a sensor adjustment. Nothing on the wire says
        // whether the number came from a meter, and on a factory-calibrated
        // sensor (`calFreeSensor: true` on the live payload, measured
        // 2026-11-29) there is no fingerstick in the workflow at all. Loop's
        // parser makes the field REQUIRED, so leaving it off costs Loop the
        // row — but asserting "Finger" costs every consumer the truth, and
        // makes any fingerstick-vs-CGM agreement analysis circular. Omission is
        // the honest direction: Nightscout's own schema lists it as optional
        // and its glucose column renders a bare value without it (issues #200,
        // #205).
        if (BG_TYPES.has(t)) {
          treatment.glucoseType = 'Finger';
        } else {
          treatment.notes = `carelink-marker calibration${
            m.calibrationSuccess === true ? ' accepted' : ''
          }`;
        }
      }
      continue;
    }
    // Declared in the vocabulary but never handled by the vendor either. Count
    // them so their existence is visible rather than silently swallowed.
    //
    // ---- the three the 780G actually sends (measured 2026-11-27) ------------
    //
    // TIME_CHANGE, AUTO_MODE_STATUS and LOW_GLUCOSE_SUSPENDED all arrive on a
    // real NGP payload and were previously counted as unmapped and discarded.
    // Each one is a real event with a permanent meaning, and each explains a
    // glucose curve that otherwise has no cause recorded:
    //
    //  - TIME_CHANGE (the pump's clock was altered). Any refractory window is
    //    one of these, so a gap in treatment history that is really a clock
    //    edit looks like missing data forever.
    //  - AUTO_MODE_STATUS. SmartGuard switching on or off is the single most
    //    important context for reading a 780G trace, and from Monday it is what
    //    distinguishes "the algorithm did that" from "I did that".
    //  - LOW_GLUCOSE_SUSPENDED. Basal interrupted because of a predicted or
    //    actual low. This is an insulin DELIVERY event: without it, a rise
    //    after a suspend looks like under-bolusing.
    //
    // Written as a `Note` rather than an invented eventType, because
    // Nightscout's treatment vocabulary is closed and a novel type is dropped
    // by filters and by Loop's failable parser. A Note is permanent, greppable
    // and typed as free text by design — which is exactly what these are.
    if (t === 'TIME_CHANGE') {
      const prev = m.previousDateTime ? String(m.previousDateTime) : 'unknown';
      const note = emit(m, 'Note');
      if (note) note.notes = `pump clock changed (previous reading dated ${prev})`;
      continue;
    }
    if (t === 'AUTO_MODE_STATUS') {
      // `autoModeOn` is a LEVEL — the pump's current SmartGuard mode,
      // re-asserted on every payload — published as if it were an EDGE.
      //
      // Measured on the live account 2026-11-29: 647 identical
      // `SmartGuard auto-mode OFF` notes in 48 h, median gap 299 s — one per
      // CGM slot. Every genuine transition is buried, and a consumer counting
      // SmartGuard changes over-counts by two orders of magnitude.
      //
      // Dedup is per-treatment `_id` at Nightscout, and the marker's `index` is
      // -1 with `dateTime`/`relativeOffset` both keyed to the fetch anchor, so
      // each poll mints a new `_id` and nothing can collide.
      //
      // The value is already published CORRECTLY and cheaply elsewhere:
      // `devicestatus.pump.autoMode.shieldState`. So the note is dropped
      // entirely rather than deduped — a second copy of a level, emitted once
      // per transition, is still a copy of something a consumer can read from
      // the devicestatus row without a stateful comparison over the whole
      // treatment history.
      //
      // Counted, not silent: an operator should be able to see the markers are
      // arriving and are deliberately not treatments.
      countUnmapped('AUTO_MODE_STATUS(level, in devicestatus)');
      continue;
    }
    if (t === 'LOW_GLUCOSE_SUSPENDED') {
      // Same shape, same defect, and it is the more dangerous half: a suspend
      // is an insulin DELIVERY event, and these are the notes that say why the
      // basal stopped.
      //
      // Measured on the live account 2026-11-29: **74 `basal suspended` notes
      // for 5 real suspend episodes** over 48 h. The first episode alone wrote
      // 30+ consecutive notes at ~5-minute intervals, one per poll, because
      // `deliverySuspended: true` stays true for the whole episode and each
      // re-assertion got a fresh `_id`.
      //
      // Only the ONSET is an event. The marker's own `deliverySuspended` cannot
      // express "this is the onset" — every marker inside the episode says
      // `true` — so the transition has to be tracked across marker arrays.
      // `suspendState` carries that from the caller (null = unknown), because
      // this function sees one payload at a time.
      const suspended = m.deliverySuspended === true;
      sawSuspendMarker = true;
      if (suspended) {
        if (suspendLevel === true) {
          // Still suspended — the level has not changed, so this re-assertion
          // is not a second event.
          countUnmapped('LOW_GLUCOSE_SUSPENDED(still suspended)');
          continue;
        }
        const note = emit(m, 'Note');
        if (note) note.notes = 'basal suspended — low glucose suspend triggered';
        suspendLevel = true;
      } else {
        // The resume is not published: the absence of a suspend is not a
        // second event, and the episode's end is visible as the next
        // non-suspended reading. It still has to clear the level, or the next
        // onset in the same array would be swallowed.
        countUnmapped('LOW_GLUCOSE_SUSPENDED(resumed)');
        suspendLevel = false;
      }
      continue;
    }

    countUnmapped(t);
  }

  // Report the level so the caller can carry it into the next payload. Left
  // null when this payload carried no LGS marker, so a payload without one
  // cannot silently reset the caller's state to "not suspended" and manufacture
  // an onset on the next one.
  out.suspendLevel = sawSuspendMarker ? suspendLevel : null;

  if (out.unpairedIds) out.unpairedIds = [...new Set(out.unpairedIds)];
  if (out.emittedUnpairedIds) out.emittedUnpairedIds = [...new Set(out.emittedUnpairedIds)];
  return out;
}
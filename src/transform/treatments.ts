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
 * reason: nobody has observed their payload, and inventing a treatment shape
 * for a token whose semantics are unmeasured would be fabrication. They are
 * counted and logged instead, so an operator can see they exist and are not
 * silently lost.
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
export const MARKER_LAST_SLOT = 287;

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
 * Measured on the live account, every marker derived from a `dateTime` carries
 * a second-of-minute of **0** (632 readings, 271 more at :01 — the pump records
 * on the minute). A boundary at :30 is therefore as far from any real marker as
 * a boundary can be, and the ±1 s wobble moves 09:19:19/20/18 to 09:19:19 or
 * 09:19:20 — one bucket either way — while two genuinely distinct events stay
 * distinct.
 *
 * ROUND, not floor. Flooring splits :59.9→:00 across two buckets while the
 * pump's own jitter sits at exactly the minute, which would resurrect the very
 * defect this removes. Rounding keeps every value within ±1 s of a :00 on the
 * same side of the boundary.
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
 * COST: up to 30 s of timestamp accuracy on the id only. `created_at` keeps the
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
  return String(Math.round(ms / 60_000));
}

/**
 * A stable `_id` so a re-post UPDATES rather than inserts.
 *
 * Nightscout dedups entries on (sysTime, type) but treatments only on `_id`,
 * and it silently drops a duplicate `_id`. Without a deterministic id, every
 * poll would append a second copy of the same meal — CareLink re-sends the
 * same rolling 24 h of markers on every fetch.
 *
 * The id is derived from the fields that define the event, not from its
 * arrival time, so the same meal always hashes the same.
 *
 * ⚠ THE AMOUNT IS DELIBERATELY NOT HASHED (issue #202).
 *
 * It used to be, and that broke the one case the `programmed` fallback exists
 * to serve. A bolus observed mid-delivery reports `programmedFastAmount: 4.4`
 * with no `delivered*` fields; the next poll reports `deliveredFastAmount:
 * 1.85`. Hashing the amount gave those two polls two different `_id`s —
 * measured: `carelink-marker-421e877…` at 4.4 U and
 * `carelink-marker-024b14a…` at 1.85 U, same timestamp — so Nightscout kept
 * BOTH and IOB counted one physical bolus twice, at two different totals.
 *
 * The comment in `bolusDelivered()` asserted this invariant ("the next poll
 * carries the delivered total and overwrites it, because the treatment `_id`
 * is derived from time and not from the amount") while the code did the
 * opposite. Removing the amount from the hash makes the comment true.
 *
 * Collision safety is unaffected: two boluses at the same marker slot hash the
 * same WITHOUT `occurrence`, and `occurrence` is still hashed — so the second
 * gets a different id. That count is stable across polls because the marker set
 * at a given slot does not change between re-sends.
 */
export function treatmentId(
  /** The marker's identity — a string from `identityOf()`, NOT a raw ms.
   *
   * It was `createdMs: number` until #223. Hashing the derived millisecond made
   * the id depend on a value the pump re-states with ±1 s jitter on the v13
   * route, so each wobble minted a new id and Nightscout appended a row. A
   * string keeps this a pure identity: callers can no longer pass a number by
   * accident and quietly reintroduce that. */
  identity: string,
  eventType: string,
  carbs: number | undefined,
  /** Kept in the signature: callers and tests pass it, and it documents that a
   * dose is part of the event's identity even though it is not part of the id. */
  _insulin: number | undefined,
  /**
   * Position among same-keyed siblings, 0 for the first. Two IDENTICAL boluses
   * at the same marker index share every field the hash reads — timestamp,
   * eventType, and both amounts — so without this they hash to one id and
   * Nightscout's `_id` dedup silently discards the second. That is the same
   * lost-insulin defect as the Map overwrite, arriving by a different route.
   */
  occurrence = 0
): string {
  const digest = createHash('sha1')
    .update(`${identity}|${eventType}|${carbs ?? ''}|${occurrence}`)
    .digest('hex');
  return `carelink-marker-${digest.slice(0, 24)}`;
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
 */
function bolusDelivered(m: CareLinkMarker): number | undefined {
  const fast = num(m.deliveredFastAmount);
  const extended = num(m.deliveredExtendedAmount);

  // BLE shape: at least one delivered field present. `0` is meaningful here —
  // a pure square-wave bolus has deliveredFastAmount 0 and a real extended
  // amount, and a cancelled bolus has both zero — so treat presence, not
  // truthiness.
  if (m.deliveredFastAmount !== undefined || m.deliveredExtendedAmount !== undefined) {
    const total = (fast ?? 0) + (extended ?? 0);
    return total > 0 ? total : undefined;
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
  const fast = m.deliveredFastAmount !== undefined
    ? num(m.deliveredFastAmount)
    : num(m.programmedFastAmount);
  const extended = m.deliveredExtendedAmount !== undefined
    ? num(m.deliveredExtendedAmount)
    : num(m.programmedExtendedAmount);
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
  const insulinByIndex = new Map<number, CareLinkMarker[]>();
  /**
   * Boluses bucketed by minute identity, for markers that carry NO slot index.
   *
   * The v13 route has no `index`, so the only available pairing key is the
   * resolved time — and a millisecond key misses whenever the pump restates the
   * meal's second differently from its bolus's (measured: meal :20, bolus :19).
   * Keeping a second map keyed on the same minute tolerance as `identityOf()`
   * pairs them; `insulinByIndex` still handles every index-carrying marker
   * exactly as before.
   */
  const insulinByMinute = new Map<string, CareLinkMarker[]>();
  const meals: CareLinkMarker[] = [];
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

  for (const raw of markers) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      // A non-object entry cannot be classified at all. Count it rather than
      // skipping in silence — the caller's log is the only way an operator
      // learns the array carried something unexpected.
      countUnmapped('(not an object)');
      continue;
    }
    const m = raw as CareLinkMarker;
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
    // The index has exactly two jobs, and neither needs the wire to supply it:
    //   - pairing a bolus with its meal (`insulinByIndex`), and
    //   - the slot-arithmetic fallback for markers with no usable time string.
    // So a marker is accepted when EITHER an index or a resolvable time
    // exists, and the pairing bucket is keyed on whichever it has. On v13 the
    // meal and the bolus of one event share a `timestamp` to the second
    // (measured), so keying on the time pairs them exactly as the index did.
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
      // `resolvedForBucket` is non-null whenever `hasIndex` is false (the
      // guard above returns otherwise), so this narrowing is total.
      const key: number = hasIndex ? (m.index as number) : (resolvedForBucket as number);
      const bucket = insulinByIndex.get(key);
      if (bucket) bucket.push(m);
      else insulinByIndex.set(key, [m]);
      // Index-less markers ALSO go into the minute bucket, so the meal loop can
      // pair them tolerantly. Index-carrying markers do not: their exact slot is
      // the better key, and adding them here would let a bolus be consumed by a
      // meal in a neighbouring minute.
      if (!hasIndex) {
        const minuteKey = identityOf(m, resolvedForBucket as number);
        const mBucket = insulinByMinute.get(minuteKey);
        if (mBucket) mBucket.push(m);
        else insulinByMinute.set(minuteKey, [m]);
      }
    } else if (MEAL_TYPES.has(t)) {
      meals.push(m);
    } else {
      others.push(m);
    }
  }

  // Sibling counter: how many times this exact (time, eventType, carbs,
  // insulin) tuple has already been emitted. Keeps identical markers distinct.
  const seen = new Map<string, number>();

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
   */
  const emit = (
    m: CareLinkMarker,
    eventType: string,
    carbs?: number,
    insulin?: number,
  ): Record<string, unknown> | null => {
    const created = resolveTime(m);
    if (created === null) { out.undatable++; return null; }
    // The sibling key MUST match what `treatmentId()` hashes, field for field.
    //
    // It used to include `insulin` while the id does not (since #202), which is
    // now actively wrong: two different boluses at the same slot would compute
    // different KEYS but the same OCCURRENCE (both 0), and therefore the same
    // `_id` — so the second would silently overwrite the first in Nightscout.
    // That is the lost-insulin defect this counter exists to prevent,
    // reintroduced by a mismatch between two hash inputs that are supposed to
    // describe the same tuple.
    //
    // Which is why both now go through `identityOf()` — see the note there for
    // why the key is no longer the bare millisecond (#223).
    const key = identityOf(m, created);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const id = treatmentId(key, eventType, carbs, insulin, occurrence);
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
   * Take the bolus that best represents what the pump was told for this meal.
   *
   * A zero-amount INSULIN marker is a real marker (a prime, or a bolus the user
   * cancelled) but it is not a dose. Measured before this change: a meal
   * followed by `0 U` then `4 U` paired with the zero, so Nightscout recorded
   * a 45 g meal bolused 0 U while the actual 4 U appeared as an unrelated
   * correction. Only a POSITIVE bolus is eligible to pair; zero-amount markers
   * stay in the bucket and are reported by the leftover pass.
   */
  const takeBolus = (bucket: CareLinkMarker[] | undefined): CareLinkMarker | undefined => {
    if (!bucket || bucket.length === 0) return undefined;
    const i = bucket.findIndex((b) => {
      const v = bolusDelivered(b);
      return v !== undefined && v > 0;
    });
    if (i < 0) return undefined;
    const taken = bucket.splice(i, 1)[0];
    // The bolus is now spoken for. Drop it from the OTHER bucket as well, or the
    // leftover pass still sees it and emits it a second time as a
    // `Correction Bolus` beside the meal it was just paired with.
    //
    // Before this the two maps did not exist — there was one — so a consumed
    // bolus disappeared from the only place it was held. With a second index on
    // the same objects, consuming has to be a delete from both.
    for (const [k, list] of insulinByIndex) {
      const j = list.indexOf(taken);
      if (j >= 0) { list.splice(j, 1); if (list.length === 0) insulinByIndex.delete(k); break; }
    }
    for (const [k, list] of insulinByMinute) {
      const j = list.indexOf(taken);
      if (j >= 0) { list.splice(j, 1); if (list.length === 0) insulinByMinute.delete(k); break; }
    }
    return taken;
  };

  /**
   * Take the bolus CLOSEST in time to a meal, within a tolerance (#239).
   *
   * Why this exists rather than the minute bucket it replaces: the pump restates
   * each marker's second independently, so one breakfast arrived as meal
   * `…09:19:20` with its bolus at `…09:19:19`. Keying both on the minute fixes
   * that case — and breaks the one where the pair straddles a boundary: a meal
   * at `:19:59` and its bolus at `:20:00` land in different buckets and the one
   * event becomes `Carb Correction` + `Correction Bolus`, doubling COB.
   *
   * No identity scheme can fix that; it changes the DOCUMENT COUNT, not a
   * document's id. So the pairing has to tolerate a few seconds either side.
   *
   * CLOSEST WINS, and that is what makes the tolerance safe: a genuine food and
   * its bolus are seconds apart, while two unrelated events are minutes apart,
   * so widening the window cannot make a meal steal a neighbour's dose. The
   * window is 90 s — three times the ±1 s wobble, under the 300 s slot, so it
   * can never reach a marker this one is not adjacent to.
   */
  const nearestBolus = (mealMs: number): CareLinkMarker | undefined => {
    let best: { marker: CareLinkMarker; delta: number } | undefined;
    for (const [, list] of insulinByMinute) {
      for (const candidate of list) {
        const amount = bolusDelivered(candidate);
        // Same eligibility rule as `takeBolus`: a zero-amount marker is a real
        // marker (a prime, or a cancelled bolus) but it is not a dose.
        if (amount === undefined || amount <= 0) continue;
        const at = resolveTime(candidate);
        if (at === null) continue;
        const delta = Math.abs(at - mealMs);
        if (delta > PAIRING_TOLERANCE_MS) continue;
        if (best === undefined || delta < best.delta) best = { marker: candidate, delta };
      }
    }
    if (best === undefined) return undefined;
    // Consume it through `takeBolus` so it is removed from BOTH maps by the one
    // code path that knows how; otherwise the leftover pass would emit it again
    // as a `Correction Bolus` beside the meal it was just paired with.
    const bucketKey = identityOf(best.marker, resolveTime(best.marker) as number);
    return takeBolus(insulinByMinute.get(bucketKey));
  };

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
      if (split.durationMinutes !== undefined && split.durationMinutes > 0) {
        t.relative = round((ext / split.durationMinutes) * 60);
      }
      t.splitNow = Math.round((fast / total) * 1000) / 10;
      t.splitExt = Math.round((ext / total) * 1000) / 10;
    }
  };

  for (const meal of meals) {
    const mealResolved = resolveTime(meal);
    const datable = mealResolved !== null;
    // Same key the marker loop bucketed the boluses under: the slot index when
    // the wire supplies one, otherwise the resolved time. Looking up
    // `meal.index` unconditionally meant a v13 meal never found its bolus and
    // published as a bare Carb Correction beside an unrelated Correction Bolus.
    const mealKey = typeof meal.index === 'number' ? meal.index : mealResolved;
    // A millisecond key does not pair a meal with its bolus on the v13 route.
    //
    // With no `index`, both are bucketed by resolved time, and the pump restates
    // each marker's second INDEPENDENTLY: measured live, one breakfast came back
    // as meal `…09:19:20` with its bolus at `…09:19:19`. The keys differ by
    // 1000 ms, `takeBolus()` misses, and the event publishes as a bare
    // `Carb Correction` beside a `Correction Bolus` — doubling COB for that meal
    // because Nightscout counts both. Both shapes are in this account's data.
    //
    // The minute bucket below handles the common case, but a restatement that
    // crosses the minute boundary still splits: a meal at :19:59 with its bolus
    // at :20:00 lands the pair either side of the boundary and produces TWO
    // documents where one event happened (issue #239). No id scheme can fix
    // that — one merged document cannot carry two ids — so the PAIRING has to be
    // tolerant instead.
    //
    // `nearestBolus()` searches every bucket for the closest unconsumed positive
    // bolus within PAIRING_TOLERANCE_MS and takes THAT. Closest wins, so a meal
    // cannot steal a neighbour's bolus: a real food+insulin pair is seconds
    // apart, while two unrelated events are minutes apart.
    const bolus = datable && mealKey !== null
      ? (typeof meal.index === 'number'
          ? takeBolus(insulinByIndex.get(mealKey as number))
          : nearestBolus(mealResolved as number))
      : undefined;
    // `amount` is carbs on a MEAL and units on an INSULIN; the vendor's own
    // mapping reads them from the same field name (`docs` §P1.1).
    const carbs = num(meal.amount) ?? num(meal.value);
    const insulin = bolus ? bolusDelivered(bolus) : undefined;

    if (carbs === undefined && insulin === undefined) {
      // A meal with neither carbs nor a bolus would become a treatment that
      // asserts a meal happened while carrying no information about it. Count
      // it instead of writing an empty event.
      countUnmapped(`MEAL(${amountProblem(meal.amount ?? meal.value) ?? 'no amount'})`);
      continue;
    }
    if (bolus) {
      // A paired 0 g meal is a bolus with no carbs; writing `carbs: 0` would
      // assert a carb entry that does not exist.
      const t = emit(meal, 'Meal Bolus', carbs === undefined || carbs === 0 ? undefined : round(carbs),
           insulin === undefined ? undefined : round(insulin));
      if (t && bolus) {
        applyBolusShape(t, bolus);
        const note = bolusNote(bolus);
        if (note && note !== 'carelink-marker') t.notes = note;
      }
    } else if (carbs !== undefined && carbs > 0) {
      // A meal with no bolus still happened; record the carbs.
      emit(meal, 'Carb Correction', round(carbs));
    } else {
      // 0 g of carbs corrects nothing and asserts nothing: an empty event.
      countUnmapped('MEAL(zero amount)');
    }
  }

  // Whatever boluses were left over are corrections. Iterate in index order so
  // the output is deterministic regardless of the wire order.
  for (const idx of [...insulinByIndex.keys()].sort((a, b) => a - b)) {
    for (const bolus of insulinByIndex.get(idx) ?? []) {
      const insulin = bolusDelivered(bolus);
      if (insulin === undefined) {
        // Name the reason precisely. "no amount" used to cover three different
        // failures, one of which — a BLE bolus carrying only the split
        // programmed/delivered amounts — was a total loss of insulin. Now the
        // counter says which of the three it actually was:
        //   zero amount  : the pump reported a dose of 0 (prime / cancelled)
        //   no amount    : no dose field at all, in any vocabulary
        const statedZero =
          bolus.deliveredFastAmount === 0 ||
          bolus.deliveredExtendedAmount === 0 ||
          bolus.programmedFastAmount !== undefined ||
          num(bolus.amount) === 0 ||
          num(bolus.value) === 0;
        countUnmapped(
          statedZero
            ? 'INSULIN(zero amount)'
            : `INSULIN(${amountProblem(bolus.amount ?? bolus.value) ?? 'no amount'})`,
        );
        continue;
      }
      const t = emit(bolus, 'Correction Bolus', undefined, round(insulin));
      if (t) {
        applyBolusShape(t, bolus);
        const note = bolusNote(bolus);
        if (note && note !== 'carelink-marker') t.notes = note;
      }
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

  return out;
}
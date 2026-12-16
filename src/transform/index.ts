import * as logger from '../logger.js';
import type { CareLinkData, CareLinkSG } from '../types/carelink.js';
import { evaluateLastAlarm, logLastAlarm } from '../last-alarm.js';
import { mapMarkers, markerTimeOrOffset, quantiseAnchor } from './treatments.js';
import { normaliseMarkers } from './markers.js';
import { resolveBgTargets } from './bg-targets.js';
import { offsetTime, resolveSensorState, sensorStateCensus } from './reading-offset.js';

import type { NightscoutSGVEntry, NightscoutDeviceStatus, NightscoutLastAlarmAnnotation, TransformResult } from '../types/nightscout.js';
import { CARELINK_TREND_TO_NIGHTSCOUT_TREND } from './trend-map.js';
import { guessPumpOffset, guessPumpOffsetMilliseconds, pumpClockReading } from './pump-offset.js';

/**
 * A devicestatus entry carrying the optional pump-clock drift annotation.
 *
 * Declared here rather than on `NightscoutDeviceStatus` so the published shape
 * stays as-is until a Nightscout consumer is confirmed to read it. The field is
 * additive and top-level (alongside `last_alarm`), which is where the research
 * memo's P0.3 recommendation places it.
 */
type DeviceStatusWithDrift = NightscoutDeviceStatus & {
  /**
   * Pump clock drift, in minutes, off the nearest real UTC offset.
   *
   * Present ONLY when (a) the payload carries a device clock we can compare
   * against the server's, and (b) the measured drift is non-zero. Absent means
   * "not measurable" — never 0 as a default. A `0` here is a positive claim
   * that the pump's clock sits on the quarter-hour grid; a v13
   * display/message payload has no pump clock at all, so writing 0 for it
   * would assert something we never measured.
   *
   * SCOPE, measured: this annotation detects CLOCK DRIFT, not DST. A DST shift
   * is a whole number of quarter hours, so it rounds away and reports no
   * drift while the offset is an hour wrong (see test/dst-drift.test.ts).
   */
  clock_drift_minutes?: number;
};

/**
 * How old a payload's own device clock may be before `transform()` refuses it.
 *
 * Exported for `doctor --deep` (issue #145): the "stale but 200" failure mode is
 * a decision made HERE, so a pre-flight that used a second, separately-invented
 * threshold could report healthy data the pipeline would then throw away. One
 * constant, two readers.
 */
export const STALE_DATA_THRESHOLD_MINUTES = 20;

export const MMOL_L_TO_MGDL = 18.0182;

/**
 * Highest value accepted as a blood glucose, in mg/dL.
 *
 * Far above any survivable reading (~40 mmol/L ≈ 720 mg/dL) and far below the
 * sentinel values a payload uses for “no reading”. Anything above this is a
 * corrupt or mis-scaled value, and publishing it is worse than a gap.
 */
const MAX_SG_MGDL = 1000;

/**
 * Detects whether a CareLink payload reports glucose in mmol/L.
 *
 * CareLink has shipped both `bgUnits` and `bgunits` casing historically; we
 * prefer the lower-case one and accept either. Returns true only for the
 * explicit mmol marker — any other/unknown unit is treated as mg/dL (do not
 * silently convert).
 *
 * ⚠ THE PAYLOAD CAN LIE ABOUT THIS — do not trust `bgUnits` alone.
 *
 * Measured 2026-11-27 against a real 780G (MMT-1885, medicalDeviceFamily NGP,
 * Instinct sensor): the BLE `display/message` response declared
 * `"bgUnits":"MMOL_L"` while every `sgs[].sg` in it was mg/dL. Trusting the
 * declaration multiplied each reading by 18.0182, so Nightscout received
 * 4559 mg/dL for a true 253 and rendered 253 mmol/L. Both ends of the chain
 * were "working"; the number was simply nonsense.
 *
 * The payload carries its own proof of scale, and it is the proof we use:
 * `sgBelowLimit` (50) and `limits[].lowLimit` (68) are in the SAME unit as
 * `sg`. 68 mg/dL is 3.78 mmol/L — exactly the pump's configured low alert —
 * whereas 68 mmol/L is not a blood glucose at all. A declared-mmol payload
 * whose own low limit exceeds any survivable mmol/L value is mg/dL wearing
 * the wrong label.
 */
export function isMmolL(data: CareLinkData): boolean {
  const u = (data.bgunits ?? data.bgUnits ?? '').toUpperCase();
  const declaredMmol = u === 'MMOL_L' || u === 'MMOL/L' || u === 'MMOL';
  if (!declaredMmol) return false;
  return !unitDeclarationIsImplausible(data);
}

/** Highest reading that could be a real mmol/L blood glucose. */
const MMOL_PLAUSIBILITY_CEILING = 40;

/**
 * Payload shapes already reported as mislabelled, so the warning is emitted
 * once per distinct evidence rather than once per reading or per fetch.
 *
 * The guard runs inside the per-reading conversion, so without this a single
 * 288-reading payload logs 288 identical warnings — which is how a real signal
 * becomes noise an operator learns to skip.
 */
const mislabelledUnitShapesReported = new Set<string>();

/** Test seam: forget which mislabelled shapes have been reported. */
export function resetMislabelledUnitWarning(): void {
  mislabelledUnitShapesReported.clear();
}

/**
 * Values the vendor uses to mean "there is no value here".
 *
 * These must NEVER be evidence about units. `sg: 255` is an unset slot, not a
 * reading of 255 of anything — and it is emitted on real payloads (the same
 * vocabulary `UNSET_SENTINELS` in this file documents for battery and
 * calibration fields). Counting one as a reading is what let a single empty
 * slot re-label a whole payload: measured 2026-12-02, a mmol payload of
 * [6.5, 7.2] with one `sg: 255` slot published 6.5 and 7.2 as mg/dL — every
 * reading 18x too low, i.e. a flat line of lethal hypos.
 */
const UNIT_EVIDENCE_SENTINELS: ReadonlySet<number> = new Set([255, 65535, -1]);

/**
 * Does this `sgs[]` row count as evidence about the payload's UNIT?
 *
 * Only rows the publication path will actually PLOT may vote (#306). Mutation
 * rows tagged `CAL`/`CALIBRATION`/`BG`/`METER` are dropped by `sgvEntries()`
 * before publication, yet they used to be counted here — so 5 calibration rows
 * could outvote 2 real readings and relabel a correct mmol/L payload as mg/dL,
 * publishing every reading 18x too low.
 *
 * The test mirrors `sgvEntries()` EXACTLY rather than requiring `kind === 'SG'`:
 * an absent kind or an unrecognised token falls through to the SGV path there,
 * so it is a reading and must count here too. A `kind` filter that disagreed
 * with the publisher would move the defect rather than fix it.
 */
function isUnitEvidenceRow(sg: CareLinkSG | undefined): boolean {
  const kind: unknown = sg?.kind;
  if (kind === undefined || kind === null) return true;
  if (typeof kind === 'string' && kind.toUpperCase() === 'SG') return true;
  // Known non-SG kinds are excluded; unknown ones are accepted as glucose by
  // `sgvEntries()` and therefore count as unit evidence here.
  return !isNonSgKind(kind);
}


/**
 * True when a payload declaring mmol/L carries a POPULATION that cannot be
 * mmol/L.
 *
 * ⚠ THE DECISION IS A MAJORITY, NOT A MAXIMUM.
 *
 * It used to be `Math.max(candidates) > 40`, which let one bad value override
 * 287 good ones. The premise behind that — "they all share the unit of `sg`, so
 * they cannot disagree unless the label is wrong" — is true of the *unit* but
 * false of the *values*: a payload can legitimately contain one out-of-range
 * entry, or one unset sentinel, without the label being wrong at all.
 *
 * The two populations are not close, so a majority test separates them with
 * enormous margin:
 *
 *    genuinely mmol/L   every real value < 30        -> ~0% above 40
 *    genuinely mg/dL    every real value > ~50      -> ~100% above 40
 *
 * A mislabelled payload (the measured incident: `MMOL_L` over `sgs` up to 310)
 * is ~100% above the ceiling and is still caught. A correct payload with one
 * DKA reading, or one sentinel, is a fraction of a percent and is not.
 */
function unitDeclarationIsImplausible(data: CareLinkData): boolean {
  const raw = data as unknown as Record<string, unknown>;

  const limits = Array.isArray(raw['limits']) ? (raw['limits'] as Record<string, unknown>[]) : [];
  const readings: number[] = [];
  const push = (v: unknown): void => {
    const n = typeof v === 'number' ? v : Number(v);
    // 0 is how this payload spells "no limit configured" and is not evidence
    // either way; the sentinels are the vendor saying "no value here".
    if (!Number.isFinite(n) || n <= 0 || UNIT_EVIDENCE_SENTINELS.has(n)) return;
    readings.push(n);
  };

  const thresholdValues: number[] = [];
  const pushThreshold = (v: unknown): void => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n <= 0 || UNIT_EVIDENCE_SENTINELS.has(n)) return;
    thresholdValues.push(n);
    readings.push(n);
  };
  pushThreshold(raw['sgBelowLimit']);
  pushThreshold(raw['belowHypoLimit']);
  pushThreshold(raw['aboveHyperLimit']);
  for (const limit of limits) {
    pushThreshold(limit['lowLimit']);
    pushThreshold(limit['highLimit']);
  }
  for (const s of Array.isArray(data.sgs) ? data.sgs : []) {
    // #306: only rows the publisher will PLOT may vote on the unit. Counting
    // calibration/meter rows here let 5 CAL slots outvote 2 real readings and
    // flip a correct mmol/L payload to mg/dL.
    if (!isUnitEvidenceRow(s)) continue;
    push(s?.sg);
  }

  if (readings.length === 0) return false;

  const above = readings.filter((v) => v > MMOL_PLAUSIBILITY_CEILING).length;
  // A payload's OWN alert threshold above 40 is decisive mg/dL evidence: no
  // pump configures a 68 mmol/L low alert. Once the population is mostly
  // <= 40 (a severe-low window), a majority vote can otherwise let a
  // mislabelled mg/dL population be accepted as mmol/L and published 18x high.
  const thresholdProvesMgdl = thresholdValues.some((v) => v > MMOL_PLAUSIBILITY_CEILING);
  // Strict majority for the readings otherwise: half is not enough evidence to
  // re-label a payload, and a tie must fall on the side of believing the
  // declaration.
  if (!thresholdProvesMgdl && above * 2 <= readings.length) return false;

  const max = Math.max(...readings);
  const lowLimit = raw['sgBelowLimit'] ?? limits[0]?.['lowLimit'] ?? '?';
  const declared = String(raw['bgUnits'] ?? raw['bgunits']);
  const shape = `${declared}|max=${max}|above=${above}/${readings.length}|low=${String(lowLimit)}|thresholdProof=${thresholdProvesMgdl}`;
  if (!mislabelledUnitShapesReported.has(shape)) {
    mislabelledUnitShapesReported.add(shape);
    logger.warn(
      `Payload declares ${declared} but ` +
        (thresholdProvesMgdl
          ? `its own alert limit exceeds ${MMOL_PLAUSIBILITY_CEILING} (low limit ${String(lowLimit)}), which cannot be mmol/L. `
          : `${above} of ${readings.length} values exceed ${MMOL_PLAUSIBILITY_CEILING}, which cannot be mmol/L. `) +
        `Treating readings as mg/dL.`,
      { component: 'transform', declared, above, total: readings.length, thresholdProvesMgdl },
    );
  }
  return true;
}

/**
 * The device family as it should appear in Nightscout's `device` field.
 *
 * `medicalDeviceFamily` is declared non-optional on `CareLinkData`, but that is
 * a description of the legacy payload, not a guarantee: the BLE endpoint
 * (`blePereodicDataEndpoint`, used for 780G / Guardian / Instinct-era devices)
 * returns the family under `deviceFamily` and MAY omit `medicalDeviceFamily`
 * entirely. Reading it blind threw
 * `TypeError: Cannot read properties of undefined (reading 'toLowerCase')`
 * inside transform() — a crash on the very first real BLE payload, which is
 * exactly the shape arriving when the Instinct sensor enters service.
 *
 * Falls through `deviceFamily` before giving up, and never throws: an unnamed
 * device is a cosmetic wart; a crashed transform is a total data outage.
 */
function deviceFamilyName(data: CareLinkData): string | undefined {
  const candidates = [data.medicalDeviceFamily, data.deviceFamily];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  return undefined;
}

function deviceName(data: CareLinkData): string {
  const family = deviceFamilyName(data);
  // Lowercase matches the historical `connect-paradigm` / `connect-guardian`
  // shape Nightscout already holds, so existing series are not split.
  return family ? 'connect-' + family.toLowerCase() : 'connect-unknown';
}

function normalizeSgToMgdl(sg: number, mmolL: boolean): number {
  if (!mmolL) return sg;
  // Round to the nearest integer mg/dL — Nightscout is mg/dL-native and
  // fractional entries are confusing downstream (Loop, xDrip, AAPS all
  // expect whole-number mg/dL).
  return Math.round(sg * MMOL_L_TO_MGDL);
}

/**
 * Resolve a reading's absolute time.
 *
 * `datetime`/`timestamp` from CareLink are **local wall-clock strings with no
 * zone**. The bridge corrects them with an offset inferred from
 * `sMedicalDeviceTime` minus `currentServerTime` (see pump-offset.ts).
 *
 * v13 `display/message` payloads do not carry `sMedicalDeviceTime` or
 * `currentServerTime` at the root — they carry `clientTimeZoneName` instead.
 * When the offset cannot be computed, `parsePumpTime` returned `NaN`, and
 * `timestampAsString` then fell back to `new Date()` — silently stamping
 * EVERY reading with the time the fetch happened, which Nightscout accepts and
 * plots as a flat line at "now". Reproduced with a display/message-shaped
 * payload: `date: NaN`, `dateString: <now>`.
 *
 * Falling back to clientTimeZoneName is strictly better than either NaN or
 * local-server time: it is the patient's own zone, which is what the wire
 * string is expressed in. A `±HH:MM`-style numeric fallback is used when the
 * named zone is absent; otherwise the string is parsed as-is.
 */
/**
 * Interpret a zoneless wall-clock string as a time in a named IANA zone,
 * returning epoch ms. Returns NaN when the zone or the string is unusable.
 *
 * Two problems are being solved at once.
 *
 * 1. `Date.parse('Nov 8, 2026 01:30:00')` binds the string to the HOST's zone.
 *    Measured: the same reading yields `2026-11-08T01:30Z` on a London host and
 *    `2026-11-08T06:30Z` on a New York host — five hours apart, purely from
 *    where the process runs. Appending ` UTC` makes the parse host-independent
 *    (verified on New York and Tokyo hosts), giving the reading's own
 *    components as if they were UTC. That value is a scaffold, not the answer.
 *
 * 2. The scaffold must then be shifted by the target zone's offset AT THAT
 *    INSTANT (so DST is handled). `Intl.DateTimeFormat` with an explicit
 *    `timeZone` renders any instant in that zone, which is how the offset is
 *    measured — no date library needed.
 *
 * Iterated twice because the offset itself can change the instant's zone
 * bucket across a DST boundary; one pass is correct except within an hour of a
 * transition, two settles it.
 */
/**
 * Parse a fixed-offset zone NAME into milliseconds, or undefined.
 *
 * MEASURED 2026-11-29 against the live v13 `display/message` payload: its
 * `clientTimeZoneName` is **`"GMT+00:00"`**, not an IANA name. Passing that to
 * `Intl.DateTimeFormat({timeZone})` throws `RangeError: Invalid time zone
 * specified`, so `parseInZone` returned NaN for EVERY reading in the payload
 * whenever the device-offset path was unavailable — and the UTC fallback then
 * also failed (see `parseWallClockAsUtc`), giving NaN for the whole array.
 *
 * The legacy `connect/data` path does carry `sMedicalDeviceTime` +
 * `currentServerTime`, so a device offset usually rescues it and the bug was
 * invisible there. The v13 shape deliberately carries neither, which is exactly
 * the shape `newestReadingTime()` exists for as the `created_at` fallback, and
 * the shape doctor's newest-SGV check reads. So the zero-offset path is not an
 * edge case on the route the bridge is being moved to.
 *
 * Accepted forms (the vendor's own `GMT±HH:MM` spelling, plus the common
 * variants): `GMT+00:00`, `GMT-05:00`, `UTC+01:00`, `GMT+0100`, `+02:00`.
 * Anything else returns undefined and the caller falls through to Intl.
 */
export function fixedOffsetZoneMs(zone: string): number | undefined {
  const m = /^(?:GMT|UTC)?\s*([+-])(\d{2}):?(\d{2})$/.exec(zone.trim().toUpperCase());
  if (!m) return undefined;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || minutes > 59) return undefined;
  return sign * (hours * 60 + minutes) * 60_000;
}

/**
 * Bind a zoneless wall-clock string to UTC, accepting BOTH wire formats.
 *
 * `Date.parse("2026-11-29 21:00:00 UTC")` works; `"2026-11-29T21:00:00 UTC"` is
 * NaN — a space-separator with a trailing " UTC" is not ISO 8601, and V8 refuses
 * the `T` form. The v13 payload sends exactly that `T` form
 * (`"timestamp": "2026-11-29T21:00:00"`, measured live 2026-11-29), while the
 * legacy `connect/data` shape sends the spelled-out form. Normalising the
 * separator before appending the suffix is what keeps one resolver serving both
 * instead of returning NaN for the newer route.
 */
function parseWallClockAsUtc(rawTime: string): number {
  const normalised = rawTime.trim().replace(/^(\d{4}-\d{2}-\d{2})T/, '$1 ');
  const parsed = Date.parse(normalised + ' UTC');
  if (Number.isFinite(parsed)) return parsed;
  return Date.parse(rawTime.trim());
}

/**
 * Bind a wall-clock string to a named zone.
 *
 * Fixed-offset names are handled arithmetically (see `fixedOffsetZoneMs`) before
 * Intl is consulted, because `"GMT+00:00"` is not an IANA zone and Intl throws.
 */
function parseInZone(rawTime: string, zone: string): number {
  // Scafold: the reading's components, armed as UTC so the host cannot skew it.
  const scaffold = parseWallClockAsUtc(rawTime);
  if (!Number.isFinite(scaffold)) return NaN;

  const fixed = fixedOffsetZoneMs(zone);
  if (fixed !== undefined) return scaffold - fixed;

  const fmt = (() => {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
    } catch {
      return undefined; // invalid IANA zone
    }
  })();
  if (!fmt) return NaN;

  /** Offset (ms) of `zone` at instant `at`, i.e. localWallClock - utc. */
  const offsetAt = (at: number): number => {
    // Whole-second fields only: truncate `at` to its own second so the
    // sub-second residue cannot leak into the offset (each solver pass
    // otherwise adds the residue again: .021 became .063, three times late).
    const base = Math.floor(at / 1000) * 1000;
    const r = fmt.formatToParts(new Date(base));
    const g = (t: string) => Number(r.find((p) => p.type === t)?.value);
    const asIfUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second'));
    return Number.isFinite(asIfUtc) ? asIfUtc - base : NaN;
  };

  let instant = scaffold;
  for (let i = 0; i < 2; i++) {
    const off = offsetAt(instant);
    if (!Number.isFinite(off)) return NaN;
    instant = scaffold - off;
  }

  // Ambiguous local times (DST fall-back) have two valid instants. The seed
  // `scaffold` sits after the transition, so the plain solve picks the LATER
  // occurrence — dating the repeated hour an hour ahead and suppressing the
  // genuine reading when it arrives. Probe offsets around BOTH the scaffold
  // and the solved instant: for +10:30/+11/+13 zones the transition is
  // 10–14 h from the scaffold, so a ±6 h window around the scaffold alone
  // never samples the pre-transition offset. The solved instant is within one
  // offset shift of the transition, so ±6 h around it sees both sides.
  const offsets = new Set<number>();
  for (const centre of [scaffold, instant]) {
    for (const delta of [-6, -3, 0, 3, 6]) {
      const o = offsetAt(centre + delta * 3_600_000);
      if (Number.isFinite(o)) offsets.add(o);
    }
  }
  const candidates: number[] = [];
  for (const off of offsets) {
    const candidate = scaffold - off;
    if (offsetAt(candidate) === off) candidates.push(candidate);
  }
  if (candidates.length > 1) return Math.min(...candidates);
  return instant;
}

/**
 * Bind a zoneless wall-clock string to a DETERMINISTIC frame: the string's own
 * offset when it has one, else the payload's `clientTimeZoneName`, else UTC.
 *
 * Never the host zone (#307). Returns NaN when the string is unparseable.
 */
function bindWallClock(rawTime: string, data: CareLinkData): number {
  const trimmed = rawTime.trim();
  const hasOwnOffset = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  if (hasOwnOffset) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  const zone = data.clientTimeZoneName;
  const assumed = process.env['CARELINK_ASSUME_TIMEZONE']?.trim();
  // Same precedence `resolveReadingTime()` applies: a payload CONSTANT offset
  // ("GMT+00:00") cannot follow DST, so a configured IANA zone wins over it. A
  // payload IANA zone is real information and always wins.
  if (zone && assumed && fixedOffsetZoneMs(zone) !== undefined) {
    const configured = parseInZone(trimmed, assumed);
    if (Number.isFinite(configured)) return configured;
  }
  if (zone) {
    const zoned = parseInZone(trimmed, zone);
    if (Number.isFinite(zoned)) return zoned;
  }
  if (assumed) {
    const zoned = parseInZone(trimmed, assumed);
    if (Number.isFinite(zoned)) return zoned;
  }
  return parseWallClockAsUtc(trimmed);
}

/**
 * Is the payload's DEVICE clock an absolute instant (numeric, or a string
 * carrying its own offset) rather than a zoneless wall clock?
 *
 * This decides how a zoneless READING beside it is parsed (#307). When the
 * device clock is also zoneless, `Date.parse` binds both to the host zone and
 * the error CANCELS — measured identical output under Europe/London and
 * Asia/Tokyo on the live shape, so that case must be left alone. When the
 * device clock is absolute the offset carries no host-zone error, so a
 * host-bound reading would leak the host zone into the published instant.
 */
function deviceClockIsAbsolute(data: CareLinkData): boolean {
  const reading = pumpClockReading(data);
  if (!reading) return false;
  const device = reading.deviceTime;
  if (typeof device === 'number') return Number.isFinite(device);
  return typeof device === 'string' && /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(device.trim());
}

/**
 * Apply the inferred pump offset to a wall-clock string.
 *
 * The offset is `deviceClock − serverClock`, so a reading's instant is its own
 * wall clock minus that delta. WHICH frame the wall clock is parsed in depends
 * on the anchor's provenance:
 *
 *   - anchor absolute (numeric / explicit offset): parse deterministically,
 *     because the offset has no host-zone component to cancel (#307);
 *   - anchor zoneless: keep the host-bound parse — the identical error in both
 *     strings cancels, and the measured live-shape output is host-independent.
 */
function applyPumpOffset(rawTime: string, offsetMilliseconds: number, data: CareLinkData): number {
  if (deviceClockIsAbsolute(data)) {
    return bindWallClock(rawTime, data) - offsetMilliseconds;
  }
  return parsePumpTime(rawTime, '', offsetMilliseconds);
}

function resolveReadingTime(
  rawTime: string,
  offsetMilliseconds: number,
  data: CareLinkData,
): number {
  // A string that carries its OWN zone or offset is already unambiguous and
  // needs no pump clock and no `clientTimeZoneName`.
  //
  // This case was unhandled, and it crashed: every path below appends
  // " UTC" to the string, so `2026-11-29T20:32:01.418-00:00` — the form a live
  // 780G actually sends for `sMedicalDeviceTime` — parsed to NaN once the
  // device offset was unavailable. The NaN then reached `timestampAsString()`,
  // which throws by design, taking down the whole transform. Reached whenever a
  // payload has no `sMedicalDeviceTime`/`currentServerTime` pair (v13
  // display/message) yet still carries ISO-formatted readings.
  //
  // Checked BEFORE the offset path deliberately: an explicit offset in the
  // string is a stronger statement than an inferred device clock.
  const explicit = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(rawTime.trim());
  if (explicit) {
    const parsed = Date.parse(rawTime.trim());
    if (Number.isFinite(parsed)) return parsed;
  }

  const finiteOffset = Number.isFinite(offsetMilliseconds);
  if (finiteOffset) {
    const parsed = applyPumpOffset(rawTime, offsetMilliseconds, data);
    if (Number.isFinite(parsed)) return parsed;
  }

  // No usable device offset. The payload's `clientTimeZoneName` says which zone
  // the wall-clock string is expressed in, so bind it to THAT zone — never to
  // the host's. Falling back to the host zone is the bug this avoids: it makes
  // the same payload mean different instants on different machines.
  //
  // ⚠ A CONSTANT OFFSET LOSES TO A CONFIGURED IANA ZONE (measured 2026-11-30).
  //
  // The live v13 payload sends `clientTimeZoneName: "GMT+00:00"` — a constant,
  // not a zone. A constant cannot follow DST: it is right in winter and an hour
  // wrong in summer, and it parses WITHOUT error, so the failure is silent.
  // Verified with transform() under three host zones: with the conduit clock
  // pair absent, `GMT+00:00` dated a BST reading an hour late while
  // `Europe/London` was correct.
  //
  // So when the payload names a constant and the operator has told us the real
  // zone, the operator wins. Precedence is unchanged in every other case —
  // payload IANA zone, payload constant with no config, and no zone at all all
  // behave exactly as before. This is not "trust config over data": a constant
  // offset is not a zone name at all, so there is nothing to trust; it is a
  // strictly weaker statement than an IANA name, from either source.
  const zone = data.clientTimeZoneName;
  const assumed = process.env['CARELINK_ASSUME_TIMEZONE']?.trim();
  const zoneIsConstant = zone !== undefined && fixedOffsetZoneMs(zone) !== undefined;

  if (zone && zoneIsConstant && assumed) {
    const configured = parseInZone(rawTime, assumed);
    if (Number.isFinite(configured)) {
      logger.log(
        'Payload zone "' + zone + '" is a constant offset, which cannot follow DST; ' +
          'using CARELINK_ASSUME_TIMEZONE=' + assumed + ' instead.',
      );
      return configured;
    }
    // The configured zone did not resolve — fall through to the payload's
    // constant rather than dropping the reading.
  }

  if (zone) {
    const zoned = parseInZone(rawTime, zone);
    if (Number.isFinite(zoned)) return zoned;
  }

  // No zone, or it did not resolve.
  //
  // Fall back to UTC, NOT the host zone. The host zone makes the same payload
  // mean different instants on different machines — the exact bug this function
  // exists to prevent. UTC is at least deterministic: it is wrong by a known,
  // constant offset rather than by whatever the deployment happens to be set
  // to, and the log line below makes the assumption visible.
  //
  // An operator who knows the patient's zone can pin it with
  // CARELINK_ASSUME_TIMEZONE, which is the honest way to supply the missing
  // fact rather than inferring it from the server's locale.
  if (assumed) {
    const zoned = parseInZone(rawTime, assumed);
    if (Number.isFinite(zoned)) return zoned;
  }

  logger.log(
    'No usable clientTimeZoneName — interpreting "' + rawTime +
      '" as UTC. If the patient is not in UTC, set CARELINK_ASSUME_TIMEZONE ' +
      "(e.g. 'Europe/London') or every reading will be offset.",
  );
  return parseWallClockAsUtc(rawTime);
}

/**
 * Timestamp of the newest reading in the payload, or NaN when none parse.
 *
 * Used as the `created_at` fallback when the payload carries no
 * `lastMedicalDeviceDataUpdateServerTime` (the v13 display/message shape).
 * The newest reading IS the age of the data, which is what `created_at`
 * means; substituting `Date.now()` would assert the data is fresh.
 */
function newestReadingTime(data: CareLinkData): number {
  let newest = NaN;
  for (const sgv of data.sgs ?? []) {
    const raw = sgv.datetime ?? sgv.timestamp;
    if (!raw) continue;
    const parsed = resolveReadingTime(raw, NaN, data);
    if (Number.isFinite(parsed) && (!Number.isFinite(newest) || parsed > newest)) {
      newest = parsed;
    }
  }
  return newest;
}

/**
 * Timestamp (epoch ms) of the newest SGV in a payload, or NaN when none parse.
 *
 * Exported for `doctor --deep` (issue #145). The age of the newest reading is
 * the ONE number that separates "stale but 200" from "fresh": a legacy backend
 * answering 200 with the last records it ever held looks identical to a healthy
 * fetch in every status-code or row-count check. Reusing the transform's own
 * resolver means doctor and the pipeline agree on the zone handling too — a
 * second implementation would double-report the offset bugs
 * (`resolveReadingTime` above exists because five of them shipped).
 */
export function newestReadingTimeMs(data: CareLinkData): number {
  return newestReadingTime(data);
}

function parsePumpTime(
  pumpTimeString: string,
  _offset: string,
  offsetMilliseconds: number,
): number {
  return Date.parse(pumpTimeString) - offsetMilliseconds;
}

/**
 * Format a resolved timestamp for Nightscout.
 *
 * Never returns "now" for an unparseable value. The previous fallback did
 * exactly that, which is how a missing device clock turned into every reading
 * carrying the fetch time instead of an error — invisible, and worse than a
 * gap. Callers now guarantee a finite value; this throws if one slips through
 * so the bug surfaces in tests and logs rather than in the glucose graph.
 */
function timestampAsString(timestamp: number): string {
  if (!Number.isFinite(timestamp)) {
    throw new Error('timestampAsString received a non-finite timestamp');
  }
  return new Date(timestamp).toISOString();
}

/**
 * Device battery level, preferring the pump-reported value (#82). The
 * reference client reads `pumpBatteryLevelPercent` first and falls back to
 * `medicalDeviceBatteryLevelPercent` only when the former is 0 or absent, so
 * a device reporting only the new field does not surface as 0% battery.
 * `||` (not `??`) mirrors that: 0 means "not reported" here.
 */
function deviceBatteryPercent(data: CareLinkData): number {
  return data.pumpBatteryLevelPercent || data.medicalDeviceBatteryLevelPercent;
}

/**
 * Is this value a "no value" sentinel rather than a measurement?
 *
 * The 780G reports several uint8/uint16 counters as **all-ones when unknown**:
 * measured 2026-11-27, `gstBatteryLevel: 255` and `timeToNextCalibHours: 65535`
 * (0xFFFF), on a pump whose battery is simultaneously reported as 100% by
 * `medicalDeviceBatteryLevelPercent`. Passing those through would publish a
 * 255% battery and a 65535-hour calibration countdown — two numbers that look
 * like data, are obviously impossible, and would make every future reading of
 * this record suspect.
 *
 * ⚠ THE SENTINEL DEPENDS ON THE UNIT, so this is two sets, not one (#244).
 *
 * 255 is "unset" for a field counted in HOURS: a 15-day Instinct has 360 h of
 * wear, so 255 would be an odd but possible reading, and the vendor uses it to
 * mean "unknown". It is NOT a sentinel in MINUTES — 255 minutes is 4 h 15 m,
 * an entirely ordinary value in a sensor's last hours. Applying the hours set
 * to the minutes field silently dropped the "Sensor remaining" pill at exactly
 * the moment the wearer needed it: measured, 254 min → 4.233 h, 255 min →
 * undefined, 256 min → 4.267 h.
 *
 * The sets are explicit rather than a `>= 255` test so an unobserved sentinel is
 * not silently folded into "unknown" without someone noticing it exist.
 */
const UNSET_SENTINELS: ReadonlySet<number> = new Set([255, 65535, -1]);
/** Sentinels valid in a field counted in MINUTES. 255 is a real value here. */
const UNSET_SENTINELS_MINUTES: ReadonlySet<number> = new Set([65535, -1]);

function withoutSentinel(
  v: number | undefined,
  sentinels: ReadonlySet<number> = UNSET_SENTINELS,
): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return sentinels.has(v) ? undefined : v;
}

/**
 * Sensor time-REMAINING / time-to-calibration in HOURS.
 *
 * ⚠ NOT "sensor age". The field name carries no direction and this was recorded
 * backwards once: `sensorDurationHours` / `sensorDurationMinutes` are the time
 * LEFT, not the time elapsed (VERIFIED live 2026-11-27 on a 780G + Instinct —
 * 21163 minutes read 7.5 h after insertion, against 360 h of 15-day wear, places
 * insertion at the right minute; as elapsed it is impossible). Anything that
 * renders this as age puts an expiry alarm on a sensor fitted that morning.
 * The pump also OMITS the pair when it loses the sensor, while `sensorState`
 * stays NO_ERROR_MESSAGE — so a missing value here means the LINK is down, not
 * that there is no sensor. Detail: carelink-api-research
 * findings-log/2026-11-27-display-message-field-semantics.
 *
 * The wire has two spellings depending on payload generation (xDrip
 * RecentData.java:112-113 legacy `*Hours`; :146-147 newer `*Minutes`, in the
 * same block as `clientTimeZoneName`). A v13 display/message payload sends the
 * minutes pair, so reading only `*Hours` yields `undefined` on exactly the
 * device this bridge is being prepared for.
 *
 * Nightscout's `connect` block is documented in hours (and every value this
 * bridge has ever written there was hours), so minutes are converted rather
 * than passed through — passing 10080 for a 7-day sensor would be a
 * 60x lie in a medical field.
 */
function sensorHours(
  hours: number | undefined,
  minutes: number | undefined,
): number | undefined {
  if (typeof hours === 'number' && Number.isFinite(hours)) return withoutSentinel(hours);
  if (typeof minutes === 'number' && Number.isFinite(minutes)) {
    // The MINUTES sentinel set, not the hours one: 255 minutes is 4 h 15 m of
    // ordinary sensor wear, not "unknown" (#244).
    const clean = withoutSentinel(minutes, UNSET_SENTINELS_MINUTES);
    return clean === undefined ? undefined : clean / 60;
  }
  return undefined;
}

/**
 * The two recorded `therapyAlgorithmState` vocabularies
 * (carelink-api-research area DP §3). Disjoint sets, five and three tokens.
 */
const AUTO_MODE_SHIELD_STATES = new Set(['AUTO_BASAL', 'SAFE_BASAL', 'FEATURE_OFF']);
const PLGM_LGS_STATES = new Set([
  'FEATURE_OFF',
  'REFRACTORY_PERIOD',
  'MONITORING',
  'SUSPEND_FIRED_PLGM',
  'SUSPEND_FIRED_LGS',
]);
const SUSPEND_FIRED_STATES = new Set(['SUSPEND_FIRED_PLGM', 'SUSPEND_FIRED_LGS']);

export interface AutoModeSnapshot {
  shieldState?: string;
  plgmState?: string;
  /**
   * True only for the two tokens that mean delivery has stopped. `false` for
   * every other KNOWN token — and `null` when the token was not recognised, so
   * an unknown state cannot be read as "not suspended". A boolean `false`
   * there would be a quiet lie in a clinical field: the whole point of
   * surfacing the raw token is that the consumer must not assume it.
   */
  suspendFired: boolean | null;
  /** Whether both present tokens were inside the recorded vocabulary. */
  recognised: boolean;
  /** Tokens that were present but outside the recorded vocabulary. */
  unrecognisedStates: string[];
}

/**
 * A stable 24-hex Nightscout `_id` for a devicestatus record.
 *
 * Nightscout's devicestatus `create()` only skips a duplicate whose `_id` is a
 * 24-hex string; with no `_id` it inserts on every POST (see the call site).
 * The value is the device-update time floored to the minute, hashed into the
 * 12-byte hex form Mongo uses — so a re-send within the same minute updates in
 * place, and a new fetch a minute later is a new document.
 *
 * Falling back to `0` for a non-finite time keeps a deterministic id: the
 * alternative is an id that changes per call, which is the bug this fixes.
 */
export function deviceStatusId(deviceUpdateAtMs: number): string {
  const bucket = Number.isFinite(deviceUpdateAtMs)
    ? Math.floor(deviceUpdateAtMs / 60_000)
    : 0;
  // 24 hex chars == 12 bytes, the shape Mongo's ObjectId string takes and the
  // shape Nightscout's hex check accepts.
  return bucket.toString(16).padStart(24, '0').slice(-24);
}

/**
 * The delivery-status block Nightscout actually renders.
 *
 * `lib/plugins/pump.js` `updateStatus()` (cgm-remote-monitor v15.0.9, read
 * directly) reads `pump.status.suspended` / `pump.status.bolusing` as BOOLEANS
 * and raises a WARNING ("Pump Suspended") when `prefs.warnOnSuspend` is on.
 * Nothing in that repo reads `autoMode.suspendFired`, so before this the
 * bridge's most important "not delivering" fact was invisible.
 *
 * Two independent sources mean suspended:
 *   1. `medicalDeviceSuspended: true` — the pump's own report. Confirmed as a
 *      real wire field, not a guess: it appears 8 times in the vendor's own
 *      client parser (carelink-api-research area DP field census, token
 *      `medicalDeviceSuspended`, chunk byte 47,380).
 *   2. `autoMode.suspendFired === true` — SmartGuard took basal away
 *      (plgmLgsState SUSPEND_FIRED_PLGM / SUSPEND_FIRED_LGS).
 *
 * `suspendFired` is `boolean | null`, where null means "a token we do not
 * recognise" — not a suspend, and deliberately not treated as one.
 *
 * Returns undefined when neither source says suspended, so `status` is absent
 * rather than asserting a running pump. Also deliberately NOT emitting
 * `bolusing`: the payload has no trustworthy "a bolus is running right now"
 * field, and `activeInsulin` is a decayed total, not a delivery flag.
 */
export function suspendStatus(
  data: { medicalDeviceSuspended?: boolean },
  autoMode: AutoModeSnapshot | undefined,
): { status: { suspended: true } } | undefined {
  if (data.medicalDeviceSuspended === true) return { status: { suspended: true } };
  if (autoMode?.suspendFired === true) return { status: { suspended: true } };
  return undefined;
}

/**
 * Describe `therapyAlgorithmState` without translating it.
 *
 * The tokens are passed through verbatim: they were recovered from the
 * vendor's own parser and never seen on a captured payload (area DP §3), so a
 * new token is data, not corruption, and mapping it into an invented enum
 * would destroy the only evidence of it. What must NOT happen is the state
 * being silently invisible — before this change an unrecognised
 * `plgmLgsState` produced `suspendFired: false` and nothing else, so a
 * consumer saw a confident "not suspended" for a token nobody understands.
 *
 * Returns undefined only when the payload carries no object at all: a
 * CGM-only account must not gain a phantom annotation.
 */
export function describeAutoMode(therapy: unknown): AutoModeSnapshot | undefined {
  if (!therapy || typeof therapy !== 'object' || Array.isArray(therapy)) return undefined;
  const state = therapy as { autoModeShieldState?: unknown; plgmLgsState?: unknown };

  const shield = typeof state.autoModeShieldState === 'string' ? state.autoModeShieldState : undefined;
  const plgm = typeof state.plgmLgsState === 'string' ? state.plgmLgsState : undefined;

  // An object with neither field carries no state at all. Emitting
  // `{suspendFired: null}` for it would be an annotation that says nothing
  // about the pump, which is worse than no annotation — a consumer cannot tell
  // it apart from a payload whose fields were stripped.
  if (state.autoModeShieldState === undefined && state.plgmLgsState === undefined) {
    return undefined;
  }

  const unrecognised: string[] = [];
  // A field that is absent is not a mislabel; only a present-but-unknown token
  // is. A non-string present value is likewise surfaced, coerced for the log.
  if (state.autoModeShieldState !== undefined && shield === undefined) {
    unrecognised.push(String(state.autoModeShieldState));
  } else if (shield !== undefined && !AUTO_MODE_SHIELD_STATES.has(shield)) {
    unrecognised.push(shield);
  }
  if (state.plgmLgsState !== undefined && plgm === undefined) {
    unrecognised.push(String(state.plgmLgsState));
  } else if (plgm !== undefined && !PLGM_LGS_STATES.has(plgm)) {
    unrecognised.push(plgm);
  }

  if (unrecognised.length > 0) {
    // Loud on purpose: the token set was never observed on the wire, so an
    // unknown value is the one signal that the vocabulary is incomplete.
    logger.warn(
      'therapyAlgorithmState carries token(s) outside the recorded vocabulary: ' +
        unrecognised.join(', ') +
        ' — the raw value is passed through, not interpreted',
      { autoModeState: state },
    );
  }

  const snapshot: AutoModeSnapshot = {
    suspendFired: plgm === undefined ? null : SUSPEND_FIRED_STATES.has(plgm) ? true
      : PLGM_LGS_STATES.has(plgm) ? false : null,
    recognised: unrecognised.length === 0,
    unrecognisedStates: unrecognised,
  };
  if (shield !== undefined) snapshot.shieldState = shield;
  else if (state.autoModeShieldState !== undefined) {
    snapshot.shieldState = String(state.autoModeShieldState);
  }
  if (plgm !== undefined) snapshot.plgmState = plgm;
  else if (state.plgmLgsState !== undefined) {
    snapshot.plgmState = String(state.plgmLgsState);
  }
  return snapshot;
}

/**
 * Reservoir in the units Nightscout's `pump.reservoir` is documented in.
 *
 * Units fields win over `reservoirLevelPercent` (#83): the percent is
 * quantised to five snap-points (0/25/50/75/100 — research memo §P2.1) and the
 * units are rounded, so they can disagree slightly, and downstream looping
 * clients read the units value.
 *
 * A percent is NOT converted into units as a last resort. That conversion
 * needs the reservoir's capacity, which is not in the payload and is not
 * measured, so `25` would become an invented `75` (or `60`, or `100`) — a
 * fabricated dose-supply figure in a medical field. Instead the percent is
 * surfaced separately as `pump.reservoirPercent`, so a percent-only payload is
 * visible rather than silently `undefined`. Research memo §P2.1 asks for
 * exactly that field, and it is the honest half of the mapping: coarse beats
 * absent, but only when labelled as coarse.
 */
function reservoirUnits(data: CareLinkData): number | undefined {
  for (const v of [data.reservoirRemainingUnits, data.reservoirAmount]) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

function reservoirPercent(data: CareLinkData): number | undefined {
  const v = data.reservoirLevelPercent;
  // 0..100 or nothing: a percent outside that range is malformed, and a
  // negative percent would read as "more than full" downstream.
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return undefined;
  return v;
}

function deviceStatusEntry(
  data: CareLinkData,
  offset: string,
  offsetMilliseconds: number,
): DeviceStatusWithDrift {
  // Pump clock drift annotation (research memo P0.3). Present only when a
  // device clock exists AND the drift is non-zero — see DeviceStatusWithDrift.
  // `Math.abs` because a pump running 6 min fast and one running 6 min slow are
  // equally worth an operator's attention, and the sign is already carried by
  // the raw delta in the log line; the annotation is a magnitude alarm.
  const clockReading = pumpClockReading(data);
  const clockDrift =
    clockReading && clockReading.driftMinutes !== 0
      ? { clock_drift_minutes: Math.abs(clockReading.driftMinutes) }
      : {};
  // Compute lastAlarm annotation + side-effect log once per transform call.
  // Both branches (GUARDIAN, pump) attach the same annotation. NEVER
  // publishes to /api/v1/treatments.json — see src/last-alarm.ts.
  const lastAlarmEval = evaluateLastAlarm(
    data.lastAlarm,
    data,
    isMmolL(data) ? (sg) => Math.round(sg * MMOL_L_TO_MGDL) : undefined,
  );
  if (lastAlarmEval) {
    logLastAlarm(lastAlarmEval); // priority-1 codes always warn
  }
  const lastAlarm: NightscoutLastAlarmAnnotation | undefined =
    lastAlarmEval?.annotation;

  // SmartGuard auto-mode state, read off `therapyAlgorithmState`. Emitted only
  // when the payload carries the object — a CGM-only account has no pump and
  // must not gain a phantom annotation. See describeAutoMode() for why an
  // unknown token is surfaced instead of translated.
  const autoMode = describeAutoMode(data.therapyAlgorithmState);

  // Resolve once: on a BLE payload the family may arrive only as
  // `deviceFamily`, so reading `medicalDeviceFamily` directly would miss the
  // GUARDIAN branch as well as crash in deviceName(). Same fix, same reason.
  const family = deviceFamilyName(data);

  // Computed once so `reservoir` and `reservoirPercent` cannot disagree.
  const pct = reservoirPercent(data);

  // `created_at` must never be "now". v13 display/message sends no
  // `lastMedicalDeviceDataUpdateServerTime`, so fall back to the newest
  // reading's own timestamp — the age of the data is what this field means.
  const deviceUpdateAt = Number.isFinite(data.lastMedicalDeviceDataUpdateServerTime)
    ? data.lastMedicalDeviceDataUpdateServerTime
    : newestReadingTime(data);

  // `mills` as well as `created_at`, because Nightscout's IOB plugin reads it.
  //
  // `lib/plugins/iob.js` (v15.0.9) fromDeviceStatus(), pump branch:
  //
  //     iob: iobPump.iob || iobPump.bolusiob,
  //     mills: devicestatusEntry.mills
  //
  // It takes the timestamp from the TOP-LEVEL `mills`, not from
  // `pump.iob.timestamp` — so without this field the plugin computes
  // `time - undefined` = NaN and discards the whole IOB figure, however
  // correct the number inside `pump.iob` is. Measured: Nightscout reported
  // `iob_u: null` for a devicestatus row carrying `pump.iob.bolusiob: 0`.
  const mills = deviceUpdateAt;

  // A stable 24-hex `_id`, because without one Nightscout appends on every poll.
  //
  // `lib/server/devicestatus.js` (v15.0.9) only skips a record whose `_id` is a
  // 24-hex string (lines 57-59, 75); with no `_id` at all it runs `insertMany`
  // every POST. The bridge's in-memory recency filter hides this during a run,
  // but it persists nothing, so every restart re-inserts too — unbounded growth
  // at ~288 docs/day on a 5-minute poll.
  //
  // The value is the device-update time snapped to the poll's own minute, so
  // re-sending the same payload in the same minute updates rather than appends,
  // while a genuine new fetch a minute later is a genuinely new record. That is
  // also why this is derived from the payload clock rather than `Date.now()`:
  // the latter would mint a new id on every re-send and defeat the purpose.
  const statusId = deviceStatusId(deviceUpdateAt);

  // Sensor state, resolved from all three carriers rather than trusting the
  // top-level field (issue #193). Computed once so the GUARDIAN branch and the
  // pump branch cannot disagree, and so a disagreement between carriers is
  // logged rather than silently resolved.
  const sensorState = resolveSensorState(data.sensorState, data.lastSG, data.sgs);
  if (sensorState?.disagreement) {
    logger.warn(
      'sensorState disagrees between carriers; publishing the pessimistic one' +
        ' — this is the #193 shape and worth reporting upstream',
      {
        component: 'transform',
        published: sensorState.state,
        from: sensorState.source,
        ...sensorState.disagreement,
      },
    );
  }

  if (family === 'GUARDIAN') {
    return {
      _id: statusId,
      created_at: timestampAsString(deviceUpdateAt),
      mills,
      device: deviceName(data),
      uploader: {
        battery: deviceBatteryPercent(data),
      },
      last_alarm: lastAlarm,
      ...clockDrift,


      connect: {
        sensorState: sensorState?.state,
        calibStatus: data.calibStatus,
        sensorDurationHours: sensorHours(data.sensorDurationHours, data.sensorDurationMinutes),
        timeToNextCalibHours: sensorHours(data.timeToNextCalibHours, data.timeToNextCalibrationMinutes),
        conduitInRange: data.conduitInRange,
        conduitMedicalDeviceInRange: data.conduitMedicalDeviceInRange,
        conduitSensorInRange: data.conduitSensorInRange,
        medicalDeviceBatteryLevelPercent: data.medicalDeviceBatteryLevelPercent,
        pumpBatteryLevelPercent: data.pumpBatteryLevelPercent,
        medicalDeviceFamily: family,
      },
    };
  }

  return {
    _id: statusId,
    created_at: timestampAsString(deviceUpdateAt),
    mills,
    device: deviceName(data),
    uploader: {
      battery: data.conduitBatteryLevel,
    },
    last_alarm: lastAlarm,
    ...clockDrift,


    pump: {
      battery: { percent: deviceBatteryPercent(data) },
      // Units fields win over reservoirLevelPercent (#83): the percent is
      // quantised and the units are rounded, so they can disagree slightly,
      // and downstream looping clients read the units value. A percent-only
      // payload keeps `reservoir` undefined — converting it would need the
      // reservoir capacity, which is not in the payload — but the percent is
      // published separately so the value is not silently lost.
      reservoir: reservoirUnits(data),
      ...(pct !== undefined ? { reservoirPercent: pct } : {}),
      // Nightscout renders `256U` on its own, which sat next to an unlabelled
      // battery percentage as two numbers with no way to tell which was which.
      // Name both quantities by their units instead. Only the DISPLAY is
      // overridden — `reservoir` and `reservoirPercent` above still carry the
      // raw values for anything that computes from them.
      ...(() => {
        const units = reservoirUnits(data);
        if (units === undefined) return {};
        const rounded = Math.round(units);
        return {
          reservoir_display_override:
            pct !== undefined
              ? `${rounded}U · ${pct}%`
              : `${rounded}U`,
        };
      })(),
      iob: (() => {
        const amount = data.activeInsulin?.amount;
        // `iob` AND `bolusiob`, deliberately both.
        //
        // Nightscout's plugin does `iobPump.iob || iobPump.bolusiob`. With only
        // `bolusiob: 0` that expression is `undefined || 0`, which is 0 and
        // fine — but a genuine 0 must not be mistaken for "absent", and more
        // importantly the MM Connect convention is `iob`, so emitting only the
        // alias relies on the fallback working. Write the value to both keys:
        // `0 || 0` is 0, and any consumer reading either name gets the truth.
        const value = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
          ? amount
          : undefined;
        return {
          timestamp: timestampAsString(deviceUpdateAt),
          ...(value !== undefined ? { iob: value, bolusiob: value } : {}),
        };
      })(),
      // The pump clock is what this field reports. When the payload carries no
      // device time (v13 display/message), the newest reading is the best
      // available statement about "when this device last spoke", and is
      // honest in a way that `Date.now()` is not.
      //
      // ⚠ AN UNPARSEABLE CLOCK IS OMITTED, NOT THROWN (#252).
      //
      // `timestampAsString()` throws by design on a non-finite value — that is
      // right for the READING path, where a NaN means the whole payload is
      // undatable. It is wrong here: `pump.clock` is a diagnostic convenience,
      // and throwing took down the entire transform. Measured: a payload with
      // `sMedicalDeviceTime: 'not-a-date'` and two perfectly good readings threw
      // "timestampAsString received a non-finite timestamp", `main.ts` caught it
      // as a fetch failure and uploaded NOTHING — entries, treatments and
      // devicestatus all lost, on every poll, while the field stayed garbled.
      //
      // One cosmetic field must not cost the CGM feed.
      clock: (() => {
        const resolved = data.sMedicalDeviceTime
          ? resolveReadingTime(data.sMedicalDeviceTime, offsetMilliseconds, data)
          : deviceUpdateAt;
        return Number.isFinite(resolved) ? timestampAsString(resolved) : undefined;
      })(),
      // SmartGuard's own auto-mode state (carelink-api-research area DP §3).
      // `plgmLgsState` is the clinically interesting half: SUSPEND_FIRED_PLGM /
      // SUSPEND_FIRED_LGS mean the pump has stopped delivering. Both fields are
      // passed through verbatim rather than translated into an invented enum —
      // a value outside the recorded vocabulary is data, not corruption, and a
      // consumer should be able to see it.
      ...(autoMode ? { autoMode } : {}),
      // The delivery-status field Nightscout's pump plugin actually renders
      // (lib/plugins/pump.js:284-293). Two independent sources say "not
      // delivering": the pump reporting a user suspend, and SmartGuard's own
      // suspend. Either is enough.
      //
      // `bolusing` is deliberately NOT emitted. The payload has no trustworthy
      // "a bolus is running right now" field — `activeInsulin` is a decayed
      // total, not a delivery flag — and inventing one would put a fabricated
      // state on the pump pill.
      ...(suspendStatus(data, autoMode) ?? {}),
      /**
       * Rows for the pump pill's info panel.
       *
       * Nightscout's pump plugin renders every key/value here as a labelled
       * row when the pill is opened (`lib/plugins/pump.js`, the `extended`
       * branch). It has no native slot for any of the 780G-specific facts
       * below, so without this they are visible only in the raw API — which is
       * not "in Nightscout" in any sense Jack can use.
       *
       * Kept to facts that CHANGE a decision, and flat strings: a nested object
       * renders as `[object Object]`.
       */
      extended: (() => {
        const rows: Record<string, string | number> = {};
        const info = data.medicalDeviceInformation;

        // The recall check, on screen. FDA Class 2 Z-2698-2026 covers 6.62
        // paired with the Instinct sensor; 6.63 is the fix.
        if (info?.softwareRevision) rows['Pump software'] = String(info.softwareRevision);
        if (info?.modelNumber) rows['Pump model'] = String(info.modelNumber);

        // What basal is actually programmed. The BASAL pill shows the
        // Nightscout PROFILE's rate, which is a different number and was
        // 2.08 against the pump's 1.2 until 2026-11-27.
        //
        // ⚠ 2026-12-15: the live v13 `display/message` payload carried
        // `basal: null` and no pump-setting field of any kind (research area
        // EK), so this row — and the `carelink.basal` block below — simply do
        // not render on that payload shape. Kept for the manual-mode /
        // basal-carrying shape; nothing here should be read as saying the
        // pump's programmed rate is unavailable by accident.
        const rate = data.basal?.basalRate;
        if (typeof rate === 'number' && Number.isFinite(rate)) {
          rows['Pump basal'] = `${rate} U/hr (${data.basal?.activeBasalPattern ?? 'profile'})`;
        }

        // SmartGuard. `FEATURE_OFF` until Monday, then AUTO_BASAL.
        const shield = autoMode?.shieldState;
        if (shield) rows['SmartGuard'] = String(shield);
        if (autoMode?.plgmState) rows['Low suspend'] = String(autoMode.plgmState);

        // Reservoir as the pump's own percent — the units figure is on the pill
        // already; the percent is what the 780G actually reports.
        //
        // Use the VALIDATED `pct` computed once at the top of this function, not
        // the raw field. `reservoirPercent()` rejects anything outside 0..100,
        // because a malformed percent would read as "more than full" downstream
        // — and the two consumers then disagree: `pump.reservoirPercent` omits a
        // bad value while this row rendered it verbatim, so a payload carrying
        // `250` produced a pill reading "250%" beside a `reservoirPercent` of
        // undefined (issue #322). Both must emit the same value or both omit it.
        if (pct !== undefined) rows['Reservoir level'] = `${pct}%`;

        // Sensor time REMAINING and calibration, in the units clinicians read.
        //
        // `sensorDurationHours`/`Minutes` are time LEFT, not elapsed — verified
        // live on 2026-11-27: 21,163 min (352.7 h) reported ~7.5 h after
        // insertion on a 15-day Instinct, i.e. 360 h wear minus 7.3 h elapsed.
        // Labelling it "Sensor age" printed a nearly-new sensor as nearly
        // expired on the pump pill. See sensorHours() and types/carelink.ts.
        const sensorH = sensorHours(data.sensorDurationHours, data.sensorDurationMinutes);
        if (sensorH !== undefined) rows['Sensor remaining'] = `${Math.round(sensorH)} h`;
        const calibH = sensorHours(data.timeToNextCalibHours, data.timeToNextCalibrationMinutes);
        if (calibH !== undefined) rows['Next calibration'] = `${Math.round(calibH)} h`;

        if (data.conduitBatteryStatus) rows['Phone link'] = String(data.conduitBatteryStatus);
        // Same resolved value as `connect.sensorState` (issue #193) — the pill
        // and the machine-readable field must not disagree about health.
        if (sensorState && sensorState.state !== 'NO_ERROR_MESSAGE') {
          rows['Sensor state'] = String(sensorState.state);
        }
        if (data.systemStatusMessage && data.systemStatusMessage !== 'NO_ERROR_MESSAGE') {
          rows['Pump message'] = String(data.systemStatusMessage);
        }

        return rows;
      })(),
    },
    /**
     * Pump identity and the settings that qualify the numbers above.
     *
     * Everything here is on the wire and was previously discarded. Two fields
     * are load-bearing rather than decorative:
     *
     *  - `softwareRevision` answers the FDA Class 2 recall check (Z-2698-2026:
     *    6.62 + Instinct stops delivery). The pump in use reports 6.63V, so
     *    the fix is present — a fact nothing else in Nightscout records.
     *  - `basalRate` is the only record of what basal was running — WHEN IT IS
     *    PRESENT. The live 2026-12-15 v13 `display/message` payload carried
     *    `basal: null` and no pump-setting/TDD/profile key (areas EK/EU), so
     *    `carelink.basal` is absent on that shape; the field stays typed for
     *    the manual-mode/basal-carrying payload. In MANUAL mode it IS the
     *    delivered rate; under SmartGuard the algorithm sets delivery and this
     *    is the underlying profile, which is why it is nested under
     *    `pump.basal` rather than presented as `pump.basal` at top level where
     *    it would read as an enacted rate.
     *
     * Emitted only when the payload carries something: a CGM-only account must
     * not gain a phantom pump block, same rule as `autoMode`.
     */
    ...(() => {
      const info = data.medicalDeviceInformation;
      const basal = data.basal;
      const hardware: Record<string, unknown> = {};
      if (info?.manufacturer !== undefined) hardware.manufacturer = info.manufacturer;
      if (info?.modelNumber !== undefined) hardware.model = info.modelNumber;
      if (info?.hardwareRevision !== undefined) hardware.hardwareRevision = info.hardwareRevision;
      if (info?.firmwareRevision !== undefined) hardware.firmwareRevision = info.firmwareRevision;
      if (info?.softwareRevision !== undefined) hardware.softwareRevision = info.softwareRevision;

      const basalBlock: Record<string, unknown> = {};
      if (basal?.activeBasalPattern !== undefined) basalBlock.pattern = basal.activeBasalPattern;
      if (typeof basal?.basalRate === 'number' && Number.isFinite(basal.basalRate)) {
        basalBlock.rate = basal.basalRate;
        // U/hr is the pump's unit; state it so a consumer cannot read the
        // number as a daily total.
        basalBlock.units = 'U/hr';
      }

      const limits: Record<string, unknown> = {};
      if (typeof data.maxAutoBasalRate === 'number') limits.maxBasalRate = data.maxAutoBasalRate;
      if (typeof data.maxBolusAmount === 'number') limits.maxBolus = data.maxBolusAmount;

      // The BG target range the pump is configured with (issue #148).
      //
      // Lives HERE, next to `pump.limits` (the PUMP's delivery ceilings), and
      // not in the Nightscout `profile` collection — see `resolveBgTargets()`
      // for the measured evidence and the reason a profile POST would be
      // destructive. The two are named apart on purpose: `limits` is what the
      // pump will accept, `bgTargets` is what it is aimed at.
      const bgTargets = resolveBgTargets(data, isMmolL(data));

      const block: Record<string, unknown> = {};
      if (Object.keys(hardware).length) block.hardware = hardware;
      if (Object.keys(basalBlock).length) block.basal = basalBlock;
      if (Object.keys(limits).length) block.limits = limits;
      if (bgTargets) block.bgTargets = bgTargets;
      if (data.systemStatusMessage !== undefined) block.statusMessage = data.systemStatusMessage;
      return Object.keys(block).length ? { carelink: block } : {};
    })(),
    connect: {
      sensorState: sensorState?.state,
      /**
       * Per-slot sensor-state census (issue #147).
       *
       * `sgs[].sensorState` is present on 288 of 288 readings on a live 780G
       * (2026-11-29) and carries information the single top-level
       * `sensorState` cannot: 10 of those readings were `NO_DATA_FROM_PUMP`,
       * all of them with `sg: 0`, i.e. slots the pump had nothing for. Those
       * slots are dropped by `sgvEntries()`, so without this census a gap in
       * the Nightscout graph is indistinguishable from a bridge that skipped
       * readings. Only emitted when at least one reading carries the field.
       */
      ...(() => {
        const census = sensorStateCensus(data.sgs);
        return census ? { sensorStateCounts: census } : {};
      })(),
      calibStatus: data.calibStatus,
      sensorDurationHours: sensorHours(data.sensorDurationHours, data.sensorDurationMinutes),
      timeToNextCalibHours: sensorHours(data.timeToNextCalibHours, data.timeToNextCalibrationMinutes),
      conduitInRange: data.conduitInRange,
      conduitMedicalDeviceInRange: data.conduitMedicalDeviceInRange,
      conduitSensorInRange: data.conduitSensorInRange,
      medicalDeviceBatteryLevelPercent: data.medicalDeviceBatteryLevelPercent,
      pumpBatteryLevelPercent: data.pumpBatteryLevelPercent,
    },
  };
}

/**
 * `kind` tokens that mean "this reading is NOT sensor glucose".
 *
 * Deliberately a small allowlist of KNOWN non-SG vocabulary rather than an
 * accept-list of `'SG'`: the wire form has never been observed on the
 * display/message route, so an unknown token is more likely to be glucose under
 * a name we have not met than to be a calibration. Known calibration and
 * meter-BG kinds are rejected because plotting those as sensor glucose would
 * fabricate a reading the sensor never produced.
 */
const NON_SG_KINDS: ReadonlySet<string> = new Set([
  'CAL',
  'CALIBRATION',
  'BG',
  'METER',
]);

function isNonSgKind(kind: unknown): boolean {
  return typeof kind === 'string' && NON_SG_KINDS.has(kind.toUpperCase());
}

function sgvEntries(
  data: CareLinkData,
  offset: string,
  offsetMilliseconds: number,
): NightscoutSGVEntry[] {
  if (!data.sgs?.length) {
    return [];
  }

  const sgvs: NightscoutSGVEntry[] = [];
  let countedOutSgv = 0;
  // The unit decision is a PROPERTY OF THE PAYLOAD, not of a reading: evaluate
  // it once. It gates both the sentinel check below and the conversion, so the
  // two cannot disagree about whether this payload is mmol/L.
  const mmolL = isMmolL(data);
  for (const sgv of data.sgs) {
    // `kind` is a GUESS: it is typed required in types/carelink.ts, but it has
    // never been observed on the display/message route — the route this bridge's
    // v0.3 line exists to support. Measured: a payload with no `kind` produced
    // 0 entries, and one with `kind: "sg"` produced 0 entries, i.e. a silent
    // total glucose outage from a field-name assumption. So accept absence, and
    // reject only a DIFFERENT known non-SG token.
    if (sgv.kind !== undefined && sgv.kind !== null && sgv.kind !== 'SG') {
      if (!isNonSgKind(sgv.kind)) {
        // Unknown kind: fall through to the SGV path rather than dropping data.
        logger.log('SGV with unrecognised kind, accepted as SG', {
          kind: String(sgv.kind),
        });
      } else {
        continue;
      }
    }
    // Validate the value BEFORE anything else looks at it (issue #213).
    //
    // The only check here used to be `sgv.sg === 0` — type-strict, so exactly
    // one spelling of the vendor's empty-slot sentinel was caught and every
    // other shape was published as a reading. Measured through `transform()`:
    //
    //   sg=0     -> 0 entries   (correct)
    //   sg="0"   -> 1 entry, sgv ["0"]    <- the sentinel as a string
    //   sg=null  -> 1 entry, sgv [null]
    //   sg=NaN   -> 1 entry, sgv [null]
    //   sg=-5    -> 1 entry, sgv [-5]
    //   sg="120" -> 1 entry, sgv ["120"]
    //
    // The row still counts as "a reading at that time", so a gap is disguised
    // as data; a null/string/negative cannot be plotted and turns downstream
    // arithmetic into NaN. `CareLinkSG.sg` is typed `number` but the wire is not
    // typed, and this payload already demonstrates one style variant (an
    // omitted key rather than a zero on `NO_DATA_FROM_PUMP` slots).
    //
    // Coerce, then gate: a numeric string is real data and is converted, while
    // anything non-finite, non-positive or above any survivable blood glucose is
    // dropped. 1000 mg/dL is deliberately far above a real value and far below
    // a sentinel.
    const rawSg: unknown = sgv.sg;
    const coercedSg =
      typeof rawSg === 'string' && rawSg.trim() !== '' ? Number(rawSg) : rawSg;
    // The value gate runs in the PAYLOAD'S OWN UNIT, before any conversion
    // (#324). `sg: 255` is the vendor's unset slot, and on an mg/dL payload it
    // is also a real (if high) glucose — so the sentinel reading is only
    // defensible for a payload that has genuinely declared mmol/L, where
    // 255 mmol/L is physically impossible. Checking AFTER conversion let 255
    // through as 4595 mg/dL because MAX_SG_MGDL applies to mg/dL.
    const isMmolSentinel =
      mmolL && typeof coercedSg === 'number' && UNIT_EVIDENCE_SENTINELS.has(coercedSg);
    if (
      isMmolSentinel ||
      typeof coercedSg !== 'number' ||
      !Number.isFinite(coercedSg) ||
      coercedSg <= 0 ||
      coercedSg > MAX_SG_MGDL
    ) {
      // Counted, not silent: a systematic shape change should be visible in the
      // journal rather than showing up as a quieter graph.
      countedOutSgv++;
      continue;
    }

    // Precedence: `datetime` FIRST, then `timestamp`.
    //
    // SensorGlucose.getDate() (xDrip SensorGlucose.java:31-36) returns
    // `datetimeAsDate` when non-null and only falls back to `timestamp`:
    //
    //     if (this.datetimeAsDate != null) return datetimeAsDate;
    //     else return timestamp;
    //
    // An earlier version of this code claimed the opposite "matches the
    // reference client" — it did not. Both carry the same zoneless wall-clock
    // form, so preferring `datetime` costs nothing and agrees with the client
    // that has years of production use.
    const rawTime = sgv.datetime ?? sgv.timestamp ?? '';

    // Never fall through to the current time. An unresolvable reading is
    // dropped, not stamped "now": a dropped reading is a visible gap in the
    // graph, whereas a reading stamped "now" silently corrupts the series
    // (Nightscout accepts it and plots a flat line at the fetch time).
    //
    // FALLBACK: `relativeOffset`, measured on a live 780G 2026-11-29 to agree
    // with the same reading's ISO `datetime` to within +1.0 s (288 of 288
    // readings in one payload; across two polls the derivation did not move at
    // all). That is far more useful than dropping a reading whose time string
    // is missing or malformed — but it is a FALLBACK and not the preference,
    // because `datetime` places a reading on the pump's exact 5-minute grid
    // (:00 s) while `anchor + relativeOffset` carries the anchor's own
    // sub-second residue (:01.02). Advancing that would shift the whole series
    // by a second for no gain. Same rule, same reason as the marker path.
    let timestamp = rawTime
      ? resolveReadingTime(rawTime, offsetMilliseconds, data)
      : NaN;
    if (!Number.isFinite(timestamp)) {
      // #325: quantise the anchor HERE, at the reading call site, and not in
      // `offsetTime()` — whose snap is load-bearing for marker `_id` identity
      // (310 events measured poll-invariant) and must not move.
      //
      // `offsetTime()` snaps with `Math.round(anchor / 1000)`, so a raw anchor
      // whose residue crosses .5 s between polls flips the derived time by
      // exactly 1000 ms: measured anchors ...400 and ...503 with
      // relativeOffset −300 gave 1766999700000 and 1766999701000 — the same
      // reading stored as two Nightscout documents (upsert is on
      // `(sysTime, type)`). FLOORING first makes `offsetTime()`'s round a
      // no-op, so the derived instant depends only on the anchor's whole
      // second, which the offset compensates for exactly.
      const rawAnchor = data.lastMedicalDeviceDataUpdateServerTime;
      const readingAnchor = Number.isFinite(rawAnchor)
        ? Math.floor((rawAnchor as number) / 1000) * 1000
        : NaN;
      const byOffset = offsetTime(sgv.relativeOffset, readingAnchor);
      if (byOffset !== undefined) {
        logger.log(
          'Reading has no parseable time; dated from relativeOffset ' +
            String(sgv.relativeOffset) + 's before the payload anchor',
        );
        timestamp = byOffset;
      }
    }
    if (!Number.isFinite(timestamp)) {
      logger.log('Dropping SGV with unparseable time: ' + JSON.stringify(rawTime));
      continue;
    }

    const convertedSgv = normalizeSgToMgdl(coercedSg, mmolL);
    // Second gate, in the PUBLISHED unit. The first gate runs against
    // `MAX_SG_MGDL` on the raw value, which for a mmol payload checks a number
    // that is not mg/dL at all: 255 slipped through as 4595 (#324), and any
    // mmol value above ~55.5 would convert past 1000 the same way. 41 mmol
    // (739 mg/dL, the real DKA reading) stays well clear.
    if (convertedSgv > MAX_SG_MGDL) {
      countedOutSgv++;
      continue;
    }

    sgvs.push({
      type: 'sgv' as const,
      sgv: convertedSgv,
      date: timestamp,
      dateString: timestampAsString(timestamp),
      device: deviceName(data),
    });
  }

  // Sort ASCENDING by time before anything downstream reads a position.
  //
  // Two silent wrongs followed from the missing sort, both reproduced:
  //   - the trend was attached to `sgvs[sgvs.length - 1]`, which for a
  //     descending payload is the OLDEST reading — measured, trend "DoubleUp"
  //     landed on sgv 90 while the newest (200) got none;
  //   - `transform()` then does `.slice(-limit)`, so on a descending payload it
  //     kept the OLDEST `limit` readings and discarded the newest — measured
  //     with limit 2: kept [100, 90] and dropped 200.
  //
  // The cumulus path already sorts upstream; the legacy `connect/data` path
  // does not, and that is the path whose ordering is unverified against a real
  // account. Sorting here makes both paths agree.
  //
  // Ties are broken by VALUE, ascending, matching `cumulus.ts` — and this is a
  // determinism fix, not a cosmetic one. `Array.prototype.sort` is stable, so
  // with `a.date - b.date` alone the survivors of an equal timestamp keep WIRE
  // order, and both `sgvs[length - 1]` (the trend arrow) and `.slice(-limit)`
  // read position. Measured with `limit: 1` on two readings sharing the newest
  // timestamp (`test/payload-sort.test.ts` pins it):
  //
  //   wire [100@T, 200@T] -> published 200
  //   wire [200@T, 100@T] -> published 100
  //
  // Same readings, two different published values, decided by the vendor's
  // array order. A retry of an identical poll could then publish a different
  // "latest" glucose. Ascending value puts the HIGHER reading last, so the
  // latest slot and the trend arrow land on it for either wire order. This
  // changes behaviour only when two readings share a timestamp — everywhere
  // else the first comparison decides and the result is unchanged.
  sgvs.sort((a, b) => a.date - b.date || a.sgv - b.sgv);

  // Apply the trend only when the payload's NEWEST slot actually carries a
  // reading.
  //
  // `sg === 0` is the vendor's "no glucose at this slot" sentinel, and the
  // newest slot can be empty while older readings are present — the legacy
  // connect/data shape represents that as a trailing `sg: 0` entry, sometimes
  // with an empty `datetime`. Attaching `lastSGTrend` then would label the last
  // good reading with a trend belonging to a slot that has no reading, which is
  // what the `missingLastSgv` fixture and "should not add a trend if the most
  // recent sgv is absent" have always guarded.
  //
  // Two ways a slot can be the newest and empty, so both are checked:
  //   - dated: a `sg: 0` entry whose time is at or after the newest real
  //     reading (survives the sort, and is correct for a descending payload);
  //   - undated: a `sg: 0` entry at the array tail with no parseable time,
  //     which is positional — the wire array is slot-ordered.
  const newestReading = sgvs.length > 0 ? sgvs[sgvs.length - 1].date : NaN;

  // ONE predicate for "this slot holds no reading", used by BOTH branches below.
  //
  // They used to compare `s.sg === 0` raw, while `sgvEntries()` had already
  // learned (issue #213) that the vendor spells the same absence as `0`, `'0'`,
  // `null`, `NaN` or a missing key. So the trend arrow was attached to the last
  // GOOD reading whenever the empty newest slot arrived in any spelling other
  // than the integer zero — measured, `'0'`, `null` and `undefined` all took the
  // `DoubleUp` arrow that belongs to a slot with no value (issue #313).
  //
  // A sentinel is not a glucose value, so it is defined the same way the value
  // gate defines an unusable one: not a finite number, or <= 0. Keeping this in
  // one place is what stops the two branches drifting apart again.
  const slotHoldsNoReading = (sg: unknown): boolean => {
    const n = typeof sg === 'string' && sg.trim() !== '' ? Number(sg) : sg;
    return typeof n !== 'number' || !Number.isFinite(n) || n <= 0;
  };

  const rawTail = data.sgs[data.sgs.length - 1];
  const undatedEmptyTail =
    rawTail !== undefined &&
    slotHoldsNoReading(rawTail.sg) &&
    !(rawTail.datetime ?? rawTail.timestamp);

  const newestSlotIsEmpty =
    sgvs.length > 0 &&
    (undatedEmptyTail ||
      data.sgs.some((s) => {
        if (!slotHoldsNoReading(s.sg)) return false;
        const raw = s.datetime ?? s.timestamp ?? '';
        if (!raw) return false;
        const t = resolveReadingTime(raw, offsetMilliseconds, data);
        return Number.isFinite(t) && t >= newestReading;
      }));

  if (sgvs.length > 0 && !newestSlotIsEmpty) {
    const trendData = CARELINK_TREND_TO_NIGHTSCOUT_TREND[data.lastSGTrend];
    if (trendData) {
      sgvs[sgvs.length - 1] = { ...sgvs[sgvs.length - 1], ...trendData };
    }
  }

  // One line per poll, not per reading: a systematic shape change (a new
  // sentinel spelling, a mis-scaled payload) should be visible in the journal
  // without 288 identical lines burying it.
  if (countedOutSgv > 0) {
    logger.warn(
      'Dropped ' + countedOutSgv + ' reading(s) with an unusable glucose value ' +
        '(not a finite number in 1..' + MAX_SG_MGDL + (mmolL ? ' mmol/L, or an unset sentinel' : ' mg/dL') + ')',
      { component: 'transform', dropped: countedOutSgv },
    );
  }

  return sgvs;
}

export interface TransformOptions {
  /**
   * The pump's low-glucose-suspend level as observed on the PREVIOUS payload.
   *
   * `LOW_GLUCOSE_SUSPENDED` markers are a level re-asserted on every fetch, so
   * one payload cannot tell an onset from a continuation. Carrying it here is
   * what turns ~74 notes into the 5 real episodes they describe (measured
   * 2026-11-29). Null/absent means "no previous observation".
   */
  suspendedPreviously?: boolean | null;
  /**
   * Override "now" for the marker future-date gate (tests / replay).
   * Defaults to Date.now(). The gate must not use the newest READING's slot as
   * the clock on the v13 route, which has no device clock and whose newest
   * reading is up to a slot (or a whole sensor gap) behind real time.
   */
  nowMs?: number;
  /**
   * Unpaired MEAL row identifiers remembered from earlier polls.
   *
   * Supplying this array opts into one-poll deferral of standalone MEAL rows
   * (#358) — see `MarkerContext.knownUnpairedIds`. Omitting it keeps stateless
   * immediate-emit behaviour.
   */
  knownUnpairedIds?: readonly string[];
  /**
   * Standalone Carb Correction ids already emitted on earlier deferred polls.
   * Passed through to mapMarkers so a later paired bolus emits insulin only and
   * does not repeat the carbs under a second identifier (#358 follow-up).
   */
  emittedUnpairedIds?: readonly string[];
}

export interface TransformResultWithSuspend extends TransformResult {
  /**
   * The suspend level after this payload, for the caller to feed back in next
   * time. Null when the payload carried no LGS marker — the caller must keep
   * its previous value rather than reading null as "not suspended".
   */
  suspendLevel?: boolean | null;
  /** Present only when `opts.knownUnpairedIds` was supplied (deferral on). */
  unpairedIds?: string[];
  /** Standalone Carb Correction ids emitted this poll; present when non-empty. */
  emittedUnpairedIds?: string[];
}

export function transform(
  data: CareLinkData,
  sgvLimit?: number,
  opts?: TransformOptions,
): TransformResultWithSuspend {
  // The staleness gate asks ONE question: how old is this data RELATIVE TO NOW.
  // "Now" therefore has to come from a clock that is actually current, and the
  // candidate fields are not interchangeable.
  //
  // MEASURED 2026-11-29 against a live 780G, three fetches seconds apart:
  //
  //   currentServerTime − request end   −96, −82, −92 ms
  //   (earlier capture)                  −81 ms
  //
  // So `currentServerTime` is the server's real clock, accurate to ~100 ms — it
  // sits INSIDE the request window, which a cached value could not do across
  // three consecutive requests. Issue #194 measured it leading by 28–205 s; the
  // field is honest now and the guard simply did not re-run.
  //
  // ⚠ `lastConduitUpdateServerTime` CANNOT be used here, and using it made this
  // gate a no-op. It is the instant the CONDUIT last uploaded — the DATA's own
  // timestamp — and on an offline pump it is identical to
  // `lastMedicalDeviceDataUpdateServerTime`, so the difference below is ~0 and a
  // payload two hours old passed a 20-minute refusal. Verified by construction:
  // a payload with both conduit fields two hours old and an accurate
  // `currentServerTime` was accepted, not refused.
  //
  // That is the exact failure mode the watchdog exists to catch ("stale but
  // 200"), so the permissive direction was the wrong one to get wrong.
  //
  // `currentServerTime` is the only field that answers "what time is it", and it
  // is measured accurate to ~100 ms (above). If it is ABSENT the age cannot be
  // measured at all, and this gate must then skip rather than assume:
  //
  //  - falling back to `lastConduitUpdateServerTime` compared the payload to
  //    ITSELF (the no-op above);
  //  - falling back to `Date.now()` makes every historical fixture and every
  //    replay read as "decades stale", which is a false positive on the exact
  //    check an operator relies on to mean something.
  //
  // Skipping is the honest state: "not measurable" is reported as such, never as
  // fresh and never as stale.
  const serverNow =
    typeof data.currentServerTime === 'number' && Number.isFinite(data.currentServerTime)
      ? data.currentServerTime
      : undefined;
  let recency: number | undefined;
  if (typeof serverNow === 'number') {
    if (
      typeof data.lastMedicalDeviceDataUpdateServerTime === 'number' &&
      Number.isFinite(data.lastMedicalDeviceDataUpdateServerTime)
    ) {
      recency = (serverNow - data.lastMedicalDeviceDataUpdateServerTime) / (60 * 1000);
    } else if (!data.sMedicalDeviceTime) {
      // v13 display/message omits the device clock pair but carries reading
      // times. Age the payload from the newest reading so a frozen v13 payload
      // is refused like a frozen legacy one (#338). A payload carrying
      // `sMedicalDeviceTime` needs the pump offset to date its readings; leave
      // that legacy half-present shape to the existing skip.
      const newestReading = newestReadingTime(data);
      if (Number.isFinite(newestReading)) {
        recency = (serverNow - newestReading) / (60 * 1000);
      }
    }
  }
  if (recency !== undefined) {
    if (recency > STALE_DATA_THRESHOLD_MINUTES) {
      // WARN, not log. At the default CARELINK_QUIET=true, logger.log emits
      // nothing, so this — the one condition the stale watchdog exists to catch
      // — was silent. The return value also carries the verdict so the caller
      // can refuse to count it as a healthy fetch.
      logger.warn(
        'Stale CareLink data: ' + recency.toFixed(2) + ' minutes old (> ' +
        STALE_DATA_THRESHOLD_MINUTES + ' min) — payload refused',
        { component: 'transform', staleMinutes: Number(recency.toFixed(2)) },
      );
      return {
        devicestatus: [],
        entries: [],
        treatments: [],
        stale: true,
        staleMinutes: recency,
      };
    }
  } else {
    logger.log(
      'No device clock in payload — staleness check skipped (display/message shape)',
    );
  }

  const offset = guessPumpOffset(data);
  const offsetMilliseconds = guessPumpOffsetMilliseconds(data);
  const limit = sgvLimit ?? Infinity;

  // Markers are dated RELATIVE to the newest datapoint, so they need the same
  // anchor the SGV path uses. Reusing `deviceUpdateAt` rather than re-deriving
  // it keeps one clock: a marker and the reading beside it cannot disagree
  // about what "now" is.
  const markerAnchor = Number.isFinite(data.lastMedicalDeviceDataUpdateServerTime)
    ? (data.lastMedicalDeviceDataUpdateServerTime as number)
    : newestReadingTime(data);
  const wallNow = opts?.nowMs ?? Date.now();
  const markerFutureCutoff = Math.max(markerAnchor, wallNow) + 2 * 60_000;

  // Date markers from the pump's own `dateTime` string, NOT from the slot index.
  //
  // The slot index is measured against a different clock than the anchor
  // (`lastMedicalDeviceDataUpdateServerTime`), so the derived time slides between
  // fetches — measured 166 s of drift on an unchanged meal marker across two
  // polls 2 h 40 m apart, and the quantised value flipped between :15, :20 and
  // :25 on the hour. `treatmentId()` hashes that time, so each poll minted a new
  // `_id` and Nightscout appended a duplicate. Measured consequence: **three**
  // rows for the 34 g meal and **three** for the 12 g, so COB read 15.1 g on a
  // dashboard where the pump reported 46 g of carbs absorbed hours earlier.
  //
  // `dateTime` did not move at all across the same polls, and it is the pump's
  // own statement of when the event happened.
  //
  // The fallback still has to be deterministic, so it uses the QUANTISED anchor
  // — the same value `emit()` passes as `alignedAnchor`, and the same one
  // `quantiseAnchor` exists to pin. Passing the raw anchor here re-introduced
  // the sub-slot jitter that function was written to remove, which the
  // idempotence test caught immediately.
  const alignedMarkerAnchor = quantiseAnchor(markerAnchor);

  const resolveMarkerTime = (marker: { dateTime?: string; index?: number; timestamp?: string }):
    number | null => {
    if (typeof marker.dateTime === 'string' && marker.dateTime.trim() !== '') {
      // A marker `dateTime` is a FULL ISO string carrying its own offset
      // (`2026-11-27T12:23:03.000-00:00`), so it needs no pump clock to
      // resolve. `parsePumpTime` subtracts `offsetMilliseconds`, and that value
      // is NaN whenever the payload has no `sMedicalDeviceTime` — which made
      // the whole branch fall through to the unstable slot path exactly when
      // the payload was least complete. Use the string directly when there is
      // no offset to apply.
      //
      // AND use the string directly when it carries its OWN offset, even if one
      // IS available (#251). `2026-12-02T12:00:00.000Z` is an absolute instant
      // already; subtracting an inferred device delta from it moves a correct
      // time. Measured with a pump running 1 h fast: the reading beside it was
      // dated 11:55Z correctly while the marker landed at 11:00Z — an hour
      // early, and IOB/COB then decay from the wrong start.
      //
      // This is the same precedence `resolveReadingTime()` already applies —
      // "an explicit offset in the string is a stronger statement than an
      // inferred device clock" — so the two paths now treat identical
      // provenance identically.
      const hasOwnOffset = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(marker.dateTime.trim());
      // #307: a zoneless marker `dateTime` must not bind to the HOST zone when
      // the clock pair beside it is absolute. `applyPumpOffset` keeps the
      // host-bound parse only where the anchor's matching error cancels.
      const parsed = !hasOwnOffset && Number.isFinite(offsetMilliseconds)
        ? applyPumpOffset(marker.dateTime, offsetMilliseconds, data)
        : Date.parse(marker.dateTime);
      if (Number.isFinite(parsed)) {
        // Allow a couple of minutes of pump/server skew before calling it
        // future-dated; a genuinely future marker is the defect corrected for
        // elsewhere and must not be emitted.
        if (parsed <= markerFutureCutoff) return parsed;
        logger.warn(
          'Dropping future-dated marker: ' + marker.dateTime + ' is after the payload anchor',
        );
        return null;
      }
    }
    // v13 `display/message` carries `timestamp` (zoneless local wall-clock,
    // `2026-11-29T09:08:21`) and NO `dateTime`. Without this branch every v13
    // marker was undatable, which is what "Dropped 16 marker(s)" meant on the
    // first live fetch after the route became reachable.
    //
    // Resolved through `resolveReadingTime`, not `Date.parse`: a zoneless
    // string must be bound to the payload's own zone, never the host's — the
    // same rule readings use, and the reason `clientTimeZoneName` exists.
    if (typeof marker.timestamp === 'string' && marker.timestamp.trim() !== '') {
      const parsed = resolveReadingTime(marker.timestamp, offsetMilliseconds, data);
      if (Number.isFinite(parsed)) {
        if (parsed <= markerFutureCutoff) return parsed;
        logger.warn(
          'Dropping future-dated marker: ' + marker.timestamp + ' is after the payload anchor',
        );
        return null;
      }
    }
    // Two anchors on purpose (#220): the offset is relative to the RAW
    // anchor, the slot arithmetic needs the grid-aligned one.
    return markerTimeOrOffset(marker, markerAnchor, alignedMarkerAnchor);
  };

  // Normalise BEFORE mapping: the v13 wrapper nests every value under
  // `data.dataValues` and has no `index`/`dateTime`. See markers.ts for the two
  // measured shapes and why the v13 one was never exercised until the
  // `display/message` username bug was fixed.
  const markers = mapMarkers(normaliseMarkers(data.markers), markerAnchor, resolveMarkerTime, {
    // The GUARDED answer, not the payload's declaration: `isMmolL()` applies
    // the plausibility check, because a live 780G payload declared MMOL_L while
    // every `sgs[].sg` in it was mg/dL. Passing the declaration alone would
    // repeat that 18× error on the marker path (#201).
    mmolL: isMmolL(data),
    // Level, not edge: seeded from the previous payload so a still-suspended
    // pump does not write a note per poll (#204).
    suspendedPreviously: opts?.suspendedPreviously ?? null,
    ...(opts?.knownUnpairedIds !== undefined
      ? { knownUnpairedIds: opts.knownUnpairedIds }
      : {}),
    ...(opts?.emittedUnpairedIds !== undefined
      ? { emittedUnpairedIds: opts.emittedUnpairedIds }
      : {}),
  });
  if (markers.undatable > 0) {
    // Loud, because the alternative reading is "this fetch had no meals" when
    // in fact it had some that could not be placed in time.
    logger.warn(
      'Dropped ' + markers.undatable + ' marker(s) that could not be dated ' +
        '(no usable anchor)',
      { undatable: markers.undatable },
    );
  }
  const unmappedKinds = Object.entries(markers.unmapped);
  if (unmappedKinds.length > 0) {
    logger.log('Markers present but not mapped to treatments', {
      unmapped: markers.unmapped,
    });
  }

  return {
    devicestatus: [deviceStatusEntry(data, offset, offsetMilliseconds)],
    entries: sgvEntries(data, offset, offsetMilliseconds).slice(-limit),
    treatments: markers.treatments,
    // Carried out so main.ts can feed it back on the next poll. Passed through
    // even when null, because the caller's rule is "null means I learned
    // nothing", not "null means not suspended".
    suspendLevel: markers.suspendLevel,
    ...(markers.unpairedIds !== undefined ? { unpairedIds: markers.unpairedIds } : {}),
    ...(markers.emittedUnpairedIds !== undefined
      ? { emittedUnpairedIds: markers.emittedUnpairedIds }
      : {}),
  };
}

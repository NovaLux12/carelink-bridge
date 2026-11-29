import type { CareLinkData } from '../types/carelink.js';

/**
 * One BG target range, in mg/dL, ready for Nightscout.
 *
 * `low`/`high` are ABSENT — not 0 — when the pump has no limit configured.
 * See `resolveBgTargets()` for why that distinction is load-bearing.
 */
export interface BgTargetRange {
  low?: number;
  high?: number;
}

/** The pump's BG target schedule, normalised to mg/dL. */
export interface BgTargets extends BgTargetRange {
  units: 'mg/dL';
  /** Which payload field the numbers came from, so a reader can trace them. */
  source: 'limits' | 'bgLimitScalars';
  /**
   * Every DISTINCT range the payload carried, ascending by `low`.
   *
   * Present only when the payload carried more than one distinct pair — i.e.
   * when it really described a schedule rather than one target. See
   * `resolveBgTargets()` for why the wire `index` is deliberately not
   * published.
   */
  ranges?: BgTargetRange[];
}

/** Convert a mmol/L BG target to Nightscout's mg/dL; same constant as the SGV path. */
const MMOL_L_TO_MGDL = 18.0182;

/**
 * Read a limit that may arrive as a number or a numeric string.
 *
 * Returns `undefined` for anything that is not a POSITIVE finite number.
 * `0` is the payload's spelling of "no limit set", and it is the one value
 * that must never survive: a high target of 0 mg/dL is not a target, and a low
 * target of 0 mg/dL is not a hypo threshold — it is "unset" arriving as a
 * number, which every consumer would treat as a real, lethal-looking setting.
 *
 * This mirrors the `push()` helper in `unitDeclarationIsImplausible()`
 * (`src/transform/index.ts`), which already skips 0 for exactly this reason.
 * That helper is local to the plausibility guard and is not reused here because
 * its job is to collect *evidence of scale*, not to publish a target.
 */
function positive(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Normalise one `limits[]` entry.
 *
 * ⚠ `limits[]` IS ALWAYS mg/dL, whatever `bgUnits` claims — this is MEASURED,
 * not assumed, and it is the reason no unit conversion is applied here.
 *
 * Live 780G + Instinct, EU account, 2026-11-29 (two captures ~5 min apart):
 *
 *   bgUnits            "MMOL_L"          <- declaration
 *   sgBelowLimit       50                <- mg/dL
 *   limits[].lowLimit  68                <- mg/dL (68 mg/dL = 3.8 mmol/L,
 *   sgs[].sg           0..310               the pump's own low alert;
 *                                            68 mmol/L is not a blood glucose)
 *
 * The same payload's `sgs[].sg` values (up to 310) settle the scale: they are
 * mg/dL on an account that declares mmol/L, which is the mislabelled-unit trap
 * `isMmolL()` already guards. Converting a limit here would therefore multiply
 * an already-mg/dL 68 by 18.0182 and publish a 1225 mg/dL low target.
 */
function rangeFromLimit(entry: Record<string, unknown>): BgTargetRange {
  const low = positive(entry['lowLimit']);
  const high = positive(entry['highLimit']);
  return {
    ...(low !== undefined ? { low } : {}),
    ...(high !== undefined ? { high } : {}),
  };
}

function hasAnyValue(r: BgTargetRange): boolean {
  return r.low !== undefined || r.high !== undefined;
}

function sameRange(a: BgTargetRange, b: BgTargetRange): boolean {
  return a.low === b.low && a.high === b.high;
}

/**
 * The pump's BG target range(s), or `undefined` when the payload carries none.
 *
 * DESTINATION: `devicestatus.carelink.bgTargets`, NOT the Nightscout `profile`
 * collection — and that choice is deliberate; the reasoning is at the bottom of
 * this comment.
 *
 * ## What the payload actually carries
 *
 * Measured 2026-11-29 on a live 780G + Instinct (issue #148 was blocked on
 * "no response shows a schedule populated"; two captures now show it):
 *
 *   limits: [ {index: 0,  highLimit: 0, lowLimit: 68, kind: "Limits", version: 1},
 *             {index: 37, highLimit: 0, lowLimit: 68, kind: "Limits", version: 1} ]
 *
 * Both entries are identical, and `highLimit` is 0 on both — i.e. the pump has
 * a low target configured (68 mg/dL) and NO high target. The earlier capture
 * reported the same pair with `index: 41` instead of 37, so:
 *
 *  - `index` is a SLOT in the same rolling 288-slot window as `markers[]` and it
 *    MOVES between polls for the same unchanged target. Publishing it would put
 *    churn in every devicestatus row (and is the same class of defect as the
 *    marker slot arithmetic in `treatments.ts`). It is therefore not emitted;
 *    distinct (low, high) PAIRS are, which is what a consumer can act on.
 *  - A payload whose entries all agree is one target, not a schedule. So
 *    `ranges` is emitted only when there is more than one distinct pair —
 *    calling one range a "schedule" would overstate what was observed.
 *
 * ## The scalar siblings
 *
 * `bgHighLimit`/`bgLowLimit` are the scalar form the vendor's own parser reads
 * (research repo area DP, chunk byte 78,875). They are ABSENT from both live
 * captures — so their unit and their relationship to `limits[]` are
 * UNOBSERVED, and this function prefers `limits[]` whenever it carries a usable
 * value. When only the scalars are present they are converted with the SAME
 * unit decision the readings use (`readingsAreMmolL`), because they are BG
 * numbers on the same payload as `sgs[].sg` and the bridge has exactly one rule
 * for what unit a BG number on a payload is in. Stated as an assumption, not as
 * a measurement: no observation exists yet.
 *
 * ## Why not the Nightscout `profile` collection
 *
 * A `profile` document is the semantically correct home for `target_low` /
 * `target_high`, and the bridge has never posted one. It is NOT safe to start:
 *
 *  - `lib/server/profile.js` `create()` (cgm-remote-monitor, master) is a plain
 *    `insertMany` with no `_id`, and `last()` — which backs
 *    `GET /api/v1/profile/current`, the "active" profile every consumer reads —
 *    returns the newest by `{startDate: -1, _id: -1}`. A bridge POST would
 *    therefore become the ACTIVE profile.
 *  - The bridge cannot fill the rest of that document honestly: `sens`,
 *    `carbratio`, `basal`, `dia` and `carbs_hr` are not in the CareLink payload.
 *    So the active profile would gain two correct targets and lose (or invent)
 *    the insulin settings that Loop/AAPS dose from — a strictly worse trade than
 *    leaving the profile alone.
 *  - The collection is append-only by design, so a POST every poll would also
 *    accrete a document per fetch.
 *
 * `devicestatus` it is: additive, poll-scoped (the row is already deduped on a
 * deterministic `_id`), and it cannot overwrite anything a user configured.
 */
export function resolveBgTargets(
  data: CareLinkData,
  /** The same guarded unit decision the reading path uses (`isMmolL()`). */
  readingsAreMmolL: boolean,
): BgTargets | undefined {
  const raw = data as unknown as Record<string, unknown>;

  // ---- preferred: the limits[] schedule --------------------------------
  const entries = Array.isArray(raw['limits'])
    ? (raw['limits'] as unknown[])
    : [];
  const ranges: BgTargetRange[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const r = rangeFromLimit(entry as Record<string, unknown>);
    if (!hasAnyValue(r)) continue;
    if (!ranges.some((seen) => sameRange(seen, r))) ranges.push(r);
  }

  if (ranges.length > 0) {
    // Ascending by low, with a `low`-less range last: a consumer rendering the
    // first entry as "the target" should get the lowest configured one.
    ranges.sort((a, b) => (a.low ?? Infinity) - (b.low ?? Infinity));
    const first = ranges[0] as BgTargetRange;
    return {
      units: 'mg/dL',
      source: 'limits',
      ...first,
      ...(ranges.length > 1 ? { ranges } : {}),
    };
  }

  // ---- fallback: the scalar siblings -----------------------------------
  const lowRaw = positive(raw['bgLowLimit']);
  const highRaw = positive(raw['bgHighLimit']);
  if (lowRaw === undefined && highRaw === undefined) return undefined;

  const convert = (v: number | undefined): number | undefined =>
    v === undefined ? undefined : readingsAreMmolL ? Math.round(v * MMOL_L_TO_MGDL) : Math.round(v);

  return {
    units: 'mg/dL',
    source: 'bgLimitScalars',
    ...(() => {
      const low = convert(lowRaw);
      const high = convert(highRaw);
      return {
        ...(low !== undefined ? { low } : {}),
        ...(high !== undefined ? { high } : {}),
      };
    })(),
  };
}

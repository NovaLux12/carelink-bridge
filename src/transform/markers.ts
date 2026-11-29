/**
 * Normalise CareLink markers to the one shape the mapper understands.
 *
 * WHY THIS EXISTS
 * ---------------
 * There are TWO marker vocabularies, and the bridge only ever handled one.
 *
 * The legacy route (`connect/carepartner/v6/display/message`'s fallback,
 * `connect/data`) sends a FLAT marker:
 *
 *     { type: 'MEAL', index: 280, dateTime: '2026-11-29T09:08:22.000-00:00',
 *       amount: 30, relativeOffset: -41019 }
 *
 * The v13 route (`POST {cumulus}/display/message`) sends a WRAPPED one:
 *
 *     { type: 'MEAL', timestamp: '2026-11-29T09:08:21',
 *       displayTime: '2026-11-29T09:08:22',
 *       data: { dataValues: { amount: 30 },
 *               resourceValues: { LS_Grams: ['30'], ... } },
 *       views: [ ... ] }
 *
 * There is no `index`, no `dateTime`, no `relativeOffset`, and every value is
 * nested a level down and typed as a STRING.
 *
 * This went unnoticed for the whole life of the v13 code path, because that path
 * was UNREACHABLE: `fetchDisplayMessage()` threw on `/patient/users/me returned
 * no username` and fell back to the legacy route on every single fetch. Fixed in
 * the same commit that added `doctor --deep` — and the first live v13 fetch
 * immediately showed the consequence:
 *
 *     Dropped 16 marker(s) that could not be dated (no usable anchor)
 *     treatmentCount: 0
 *
 * i.e. meals, boluses and glucose checks silently stopped being published. The
 * payload had all of them; the mapper was reading fields that were not there.
 *
 * Measured marker shapes on a live 780G, 2026-11-29 (23 markers):
 *
 *   MEAL                 dataValues.amount                  = 30        (number)
 *   INSULIN              dataValues.programmedFastAmount   = "5.6"     (string)
 *                        dataValues.deliveredFastAmount    = "5.6"
 *                        dataValues.bolusType              = "FAST"
 *                        dataValues.activationType         = "RECOMMENDED"
 *                        dataValues.completed              = true
 *   CALIBRATION          dataValues.unitValue              = "186"     (string)
 *                        dataValues.bgUnits                = "MMOL_L"
 *                        dataValues.calibrationSuccess     = true
 *                        dataValues.calibrationType        = "BG_CHECK_PASS"
 *   LOW_GLUCOSE_SUSPENDED dataValues.deliverySuspended     = false
 *   AUTO_MODE_STATUS     dataValues                        = {}  (empty!)
 *
 * `AUTO_MODE_STATUS` carries NOTHING on this route — no `autoModeOn`. That is
 * fine for the current behaviour (the marker is not published as a treatment at
 * all; the state comes from `devicestatus.pump.autoMode`), and it is recorded
 * here so nobody later assumes the field is missing by accident.
 */

/** Fields the marker mapper reads as NUMBERS, which v13 sends as strings. */
const NUMERIC_FIELDS = [
  'amount',
  'value',
  'programmedFastAmount',
  'deliveredFastAmount',
  'programmedExtendedAmount',
  'deliveredExtendedAmount',
  'programmedDuration',
  'effectiveDuration',
  'relativeOffset',
] as const;

/** v13 spells a BG marker's glucose `unitValue`; the mapper reads `value`. */
const V13_VALUE_ALIAS = 'unitValue';

function flattenOne(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;

  const m = raw as Record<string, unknown>;
  const data = m['data'];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    // Legacy flat shape — already what the mapper expects.
    return raw;
  }

  const dataValues = (data as Record<string, unknown>)['dataValues'];
  if (!dataValues || typeof dataValues !== 'object' || Array.isArray(dataValues)) {
    return raw;
  }

  const v13 = dataValues as Record<string, unknown>;
  const out: Record<string, unknown> = { ...m, ...v13 };

  // Coerce the numeric strings. Only when the field is a string: a number stays
  // as it is, and an unparseable string is left alone so the mapper's existing
  // "unparseable amount" census reports it rather than silently becoming NaN.
  for (const field of NUMERIC_FIELDS) {
    const v = out[field];
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) out[field] = n;
    }
  }

  // `value` is the mapper's name for a BG marker's glucose; v13 calls it
  // `unitValue`. Only fill it when `value` is genuinely absent.
  if (out['value'] === undefined && v13[V13_VALUE_ALIAS] !== undefined) {
    const n = Number(v13[V13_VALUE_ALIAS]);
    if (Number.isFinite(n)) out['value'] = n;
  }

  return out;
}

/**
 * Normalise a whole marker array.
 *
 * Tolerant by design: a non-array, or an array of anything, passes through
 * unchanged so the mapper's own census still reports what arrived. A marker with
 * no `data` wrapper is returned as-is, which is what makes this safe to run over
 * both routes without knowing which one answered.
 */
export function normaliseMarkers(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map(flattenOne);
}

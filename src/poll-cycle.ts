/**
 * The poll step's decision logic, extracted from `src/main.ts` so it can be
 * tested.
 *
 * ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────
 *
 * `main.ts` starts the poll loop on import, so no test can import it. Every
 * ordering bug in this cluster lived in code that nothing could exercise:
 *
 *   - #310: the LGS level was persisted BEFORE the treatment POST, so a failed
 *     POST lost the onset note for the rest of the episode.
 *   - #316: a short Nightscout echo was logged and the WHOLE batch committed as
 *     delivered, so the rows the server dropped were never re-offered.
 *   - #320: the devicestatus dedupe key was `created_at` alone, which derives
 *     only from the device clock — a changed `last_alarm` at a frozen clock was
 *     suppressed.
 *   - #321: the staleness gate returns before `deviceStatusEntry()`, so a fresh
 *     critical alarm on a stale payload was neither logged nor annotated.
 *
 * Same pattern as `sleep.ts`, `shutdown.ts`, `data-age.ts` and
 * `stale-watchdog.ts`: the logic that decides whether medical data is safe to
 * publish moves somewhere a regression test can reach it, and `main.ts` keeps
 * only the wiring.
 */

import type { CareLinkData, CareLinkSG } from './types/carelink.js';
import type { NightscoutDeviceStatus, NightscoutLastAlarmAnnotation } from './types/nightscout.js';
import { evaluateLastAlarm, logLastAlarm, type LastAlarmEvaluation } from './last-alarm.js';
import { deviceStatusId, isMmolL, MMOL_L_TO_MGDL } from './transform/index.js';

/* ────────────────────────────  #321  ──────────────────────────────────── */

/**
 * The alarm carried by a payload the staleness gate REFUSED.
 *
 * `transform()` checks staleness before it builds the device-status row, so
 * `deviceStatusEntry()` — the only caller of `evaluateLastAlarm()` — never
 * runs. Measured: a payload with a 30-minute-old device clock and a code-24
 * alarm cleared 10 s ago produced ZERO `[LastAlarm]` lines, while the same
 * payload with a fresh clock produced `STOP USING PUMP`. The generic
 * `Stale CareLink data … payload refused` WARN was the only trace.
 *
 * The alarm is INDEPENDENT of the readings' age: a pump can stop delivering
 * while the sensor data behind it is frozen. So the verdict stays "stale" and
 * the alarm is evaluated alongside it — not instead of it.
 */
export function alarmOnRefusedPayload(data: CareLinkData): LastAlarmEvaluation | null {
  return evaluateLastAlarm(
    data.lastAlarm,
    data,
    isMmolL(data) ? (sg) => Math.round(sg * MMOL_L_TO_MGDL) : undefined,
  );
}

/**
 * A stable identity for one alarm OCCURRENCE, so a payload re-served every
 * poll logs (and annotates) once rather than once a minute.
 *
 * Keyed on the trigger/clear datetime and the code: a NEW alarm is a new
 * datetime, and a repeated poll of the same alarm is the same pair. Deliberately
 * not the whole payload — `currentServerTime` changes on every fetch.
 */
export function alarmSignature(evaluation: LastAlarmEvaluation): string {
  return `${evaluation.annotation.code}@${evaluation.annotation.datetime}`;
}

/**
 * The minimum devicestatus document that carries an alarm annotation, for a
 * payload whose readings were refused as stale.
 *
 * WHY A DEDICATED ROW. The normal path annotates the devicestatus row built by
 * `deviceStatusEntry()`, which does not exist when the payload is refused. This
 * row exists only to carry `last_alarm`; it is deliberately NOT a device
 * snapshot, so it omits `pump`, `connect`, `uploader` and the rest. In
 * particular it omits `uploader.battery`, because a fabricated battery reading
 * would drive Nightscout's upbat plugin to alert on a value the pump never
 * reported.
 *
 * `created_at` is the ALARM's own instant, not the frozen device clock: the row
 * is about when the pump stopped, and dating it from a clock known to be
 * 30 minutes behind would misfile it. `_id` is deterministic (the alarm's
 * minute), so re-sending the same alarm UPDATES the row Nightscout already has
 * instead of appending one per poll.
 *
 * Returns null when the alarm has no usable time — there is then no truthful
 * `created_at` to publish.
 */
export interface AlarmOnlyDeviceStatus {
  _id: string;
  created_at: string;
  mills: number;
  device: string;
  last_alarm: NightscoutLastAlarmAnnotation;
}

export function alarmOnlyDeviceStatus(
  data: CareLinkData,
  evaluation?: LastAlarmEvaluation | null,
): AlarmOnlyDeviceStatus | null {
  const evaluated = evaluation ?? evaluateLastAlarm(
    data.lastAlarm,
    data,
    isMmolL(data) ? (sg) => Math.round(sg * MMOL_L_TO_MGDL) : undefined,
  );
  if (!evaluated) return null;

  const at = Date.parse(evaluated.annotation.datetime);
  if (!Number.isFinite(at)) return null;

  return {
    _id: deviceStatusId(at),
    created_at: new Date(at).toISOString(),
    mills: at,
    device: 'carelink-bridge',
    last_alarm: evaluated.annotation,
  };
}

export interface RefusedAlarmOutcome {
  /** A line was written to the journal for this alarm occurrence. */
  logged: boolean;
  /** A devicestatus annotation was accepted by the sink. */
  published: boolean;
  severity: LastAlarmEvaluation['severity'] | null;
}

/**
 * The `main.ts` stale branch's alarm publisher, as a testable state machine.
 *
 * `transform()` returns before `deviceStatusEntry()`, the only caller of
 * `evaluateLastAlarm()`, so the alarm path of a REFUSED payload has to be driven
 * from the caller. That is exactly the kind of ordering that lived in
 * `main.ts` and could not be exercised (#321), so it lives here with the
 * transport injected.
 *
 * Three properties the tests pin:
 *
 *   1. The `[LastAlarm]` line is emitted for a critical alarm even though the
 *      payload was refused — the safety-logging contract.
 *   2. A devicestatus row carrying `last_alarm` reaches the sink, so the
 *      annotation exists rather than only the log line.
 *   3. The SAME alarm re-served on the next poll is not re-logged and not
 *      re-posted, while a DELIVERY FAILURE is not remembered — the next poll
 *      retries, and Nightscout upserts on the deterministic `_id`.
 */
export function makeRefusedAlarmPublisher(deps: {
  upload: (row: AlarmOnlyDeviceStatus) => Promise<boolean>;
}) {
  let lastSignature: string | null = null;

  return async function publishRefusedAlarm(data: CareLinkData): Promise<RefusedAlarmOutcome> {
    const evaluation = alarmOnRefusedPayload(data);
    if (!evaluation) return { logged: false, published: false, severity: null };

    const severity = evaluation.severity;
    const signature = alarmSignature(evaluation);
    if (signature === lastSignature) return { logged: false, published: false, severity };

    logLastAlarm(evaluation);

    // Benign chatter (code 62 "New notification received from CareLink" and the
    // like) is logged — `logLastAlarm` handles its tiering — but it does not
    // mint a devicestatus row on a payload whose readings were refused: an
    // annotation of "nothing happened" adds a document per notification while
    // telling a reader nothing.
    if (severity === 'other') {
      lastSignature = signature;
      return { logged: true, published: false, severity };
    }

    const row = alarmOnlyDeviceStatus(data, evaluation);
    if (!row) {
      // No usable alarm time means no truthful `created_at`. The log line above
      // is the whole record; say so rather than inventing a timestamp.
      lastSignature = signature;
      return { logged: true, published: false, severity };
    }

    const published = await deps.upload(row);
    if (published) lastSignature = signature;
    return { logged: true, published, severity };
  };
}

/* ────────────────────────────  #310  ──────────────────────────────────── */

/**
 * The LGS level to PERSIST after a poll — i.e. the value fed back as
 * `suspendedPreviously` on the next poll (#310).
 *
 * THE DEFECT. `main.ts` assigned the level and wrote it to `state.json` BEFORE
 * `uploadIfNew(newTreatments, …)`. `mapMarkers()` emits the onset note once and
 * suppresses re-assertions while the level is true, so when the POST failed the
 * onset was never re-emitted: the level said "already announced", nothing had
 * been delivered. Measured recovery is partial — a `false` marker anywhere in
 * the rolling window walks the level true→false→true and re-emits the same
 * `_id` — so the note is genuinely lost only when the payload carries no
 * `false` at all. Either way the persisted level must not run ahead of
 * delivery.
 *
 * THE RULE. Only an UNDELIVERED ONSET is held back. Holding anything else would
 * lose data in the other direction: if a failed poll held `true` while the pump
 * had actually resumed, the next `true` would read as "still suspended" and be
 * swallowed.
 *
 *   - no marker this payload (`null`/`undefined`) → keep the previous level
 *     ("learned nothing" must not look like a resume);
 *   - onset (`true` where we were not suspended) not delivered → keep the
 *     previous level, so the next poll re-emits the same deterministic `_id`
 *     and Nightscout upserts it;
 *   - everything else (a resume, a delivered onset) → take the payload's level.
 */
export function suspendLevelAfterDelivery(
  previous: boolean | null,
  observed: boolean | null | undefined,
  delivered: boolean,
): boolean | null {
  if (observed === null || observed === undefined) return previous;
  if (observed && previous !== true && !delivered) return previous;
  return observed;
}

/* ────────────────────────────  #316  ──────────────────────────────────── */

/**
 * Which of the rows we sent did Nightscout actually echo back (#316).
 *
 * `upload()` returns the length of the response body, which is the request
 * ECHOED, not the stored set — so a shorter, non-empty array is a normal
 * return, and the caller used to commit the whole batch regardless. The rows
 * the server dropped were then marked forwarded by the recency filter and never
 * re-offered: CareLink re-serves the same rolling window, the timestamps were
 * already recorded, and the data aged out un-sent.
 *
 * A count cannot say WHICH rows were accepted, so this matches on identity:
 * a caller-supplied signature (`date` for readings, `_id`/`created_at` for
 * devicestatus) that survives the round trip because Nightscout echoes the
 * submitted document. Matched rows are consumed from a multiset, so two
 * genuinely identical rows cannot both claim one echo.
 */
export function selectAccepted<R>(
  sent: readonly R[],
  echoed: readonly unknown[],
  keyOf: (row: R) => string,
): R[] {
  if (echoed.length === 0) return [];

  const remaining = new Map<string, number>();
  for (const row of echoed) {
    const key = keyOf(row as R);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }

  const accepted: R[] = [];
  for (const row of sent) {
    const key = keyOf(row);
    const left = remaining.get(key) ?? 0;
    if (left <= 0) continue;
    remaining.set(key, left - 1);
    accepted.push(row);
  }

  // IDENTITY MATCH FAILED, COUNT MATCHED. If the echo carries at least as many
  // documents as were sent but not one of them matches on the key we chose, the
  // echo is a shape this function cannot read (a proxy rewriting the body, a
  // future Nightscout returning bare `_id`s). Refusing the whole batch there
  // would re-post every item on every poll for ever, which is worse than the
  // bug being fixed; the count is then the only evidence available and it says
  // nothing was dropped.
  if (accepted.length === 0 && echoed.length >= sent.length) return [...sent];

  return accepted;
}

/** Signature for a reading: `date` is unique per 5-minute slot and echoed. */
export function sgvSignature(row: { date: number }): string {
  return String(row.date);
}

/** Signature for a devicestatus row: the deterministic `_id`, else its time. */
export function deviceStatusSignature(row: NightscoutDeviceStatus): string {
  return row._id ?? row.created_at;
}

/* ────────────────────────────  #313  ──────────────────────────────────── */

/**
 * Coerce a wire `sg` the way `sgvEntries()` does (#213): a numeric STRING is
 * real data, everything else is passed through unchanged.
 *
 * Duplicated here on purpose, and only because `src/transform/index.ts`'s
 * coercion is inline inside `sgvEntries()` and that file is out of this task's
 * writing scope. When it becomes a shared export this copy should go.
 */
function coerceSg(raw: unknown): unknown {
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
}

/**
 * Is this `sg` the vendor's "no glucose at this slot" sentinel, for EVERY
 * spelling the wire has been seen to use?
 *
 * The trend gate in `transform()` compares the RAW value against `0`
 * (`rawTail.sg === 0`), so only the numeric spelling is caught. Measured
 * repro — readings `[120 @09:00, sentinel @09:05]`, `lastSGTrend: 'UP_DOUBLE'`:
 *
 *   | newest sentinel | published entry                                  |
 *   | 0               | `{sgv:120}` — no trend (correct)                 |
 *   | '0'             | `{sgv:120, trend:1, direction:'DoubleUp'}`       |
 *   | null            | `{sgv:120, trend:1, direction:'DoubleUp'}`       |
 *   | undefined       | `{sgv:120, trend:1, direction:'DoubleUp'}`       |
 *
 * A trend arrow belonging to an empty slot then labels a real reading, and
 * arrows feed bolus calculators.
 */
export function isSentinelSg(raw: unknown): boolean {
  const value = coerceSg(raw);
  if (value === null || value === undefined) return true;
  if (typeof value !== 'number') return true;
  return !Number.isFinite(value) || value <= 0;
}

/**
 * Does this payload's NEWEST slot carry no reading?
 *
 * Two ways a slot can be newest and empty, both mirroring `transform()`:
 *
 *   - dated: a sentinel whose time is at or after the newest real reading;
 *   - undated: a sentinel at the array tail with no usable time, which is
 *     positional — the wire array is slot-ordered.
 *
 * Time parsing here is best-effort (`Date.parse`, which handles the ISO forms
 * the modern routes send). A string it cannot parse is treated as undated,
 * which is the conservative reading: it can only make the guard fire, and the
 * guard only ever REMOVES an arrow from a reading whose slot was empty.
 */
export function newestSlotIsEmpty(data: CareLinkData): boolean {
  const sgs = data.sgs;
  if (!sgs || sgs.length === 0) return false;

  const rawOf = (s: CareLinkSG): string => {
    const raw = (s.datetime ?? s.timestamp) as unknown;
    return typeof raw === 'string' ? raw : '';
  };

  let newestReal = -Infinity;
  for (const s of sgs) {
    if (isSentinelSg(s.sg)) continue;
    const t = Date.parse(rawOf(s));
    if (Number.isFinite(t) && t > newestReal) newestReal = t;
  }

  for (let i = 0; i < sgs.length; i++) {
    const s = sgs[i];
    if (!isSentinelSg(s.sg)) continue;
    const raw = rawOf(s);

    if (raw.trim() === '') {
      // Undated: positional ONLY at the array tail, which is how `transform()`
      // reads it (the wire array is slot-ordered). A middle sentinel with no
      // time says nothing about the newest slot, so it must not strip an arrow.
      return i === sgs.length - 1;
    }

    const t = Date.parse(raw);
    // Cannot place it in time — `transform()` resolves the same string with the
    // payload's pump offset, which this side does not reproduce. Do not guess:
    // a wrong guess here removes an arrow that belongs to a real reading.
    if (!Number.isFinite(t)) continue;

    if (!Number.isFinite(newestReal) || t >= newestReal) return true;
  }
  return false;
}

/**
 * Remove a trend arrow that `transform()` attached to a reading which is NOT the
 * newest slot (#313).
 *
 * WHY THIS IS NOT THE REAL FIX. The gate belongs beside the coercion it failed
 * to share — inside `src/transform/index.ts` — and that file is owned by
 * another change. This is the annotation-side guard: `main.ts` knows the raw
 * payload, so it can tell that the newest slot was empty and refuse to publish
 * an arrow for it. It is deliberately narrow — it strips from the LAST
 * published entry only, which is the entry `transform()` merged the arrow into,
 * so a genuine arrow on an older reading is untouched.
 *
 * Idempotent, and a no-op on a payload whose newest slot carries a reading, so
 * it can stay in place after the transform is fixed.
 *
 * NOTE — the transform's own gate has since been fixed (one `slotHoldsNoReading`
 * predicate used by both branches), so this is now a SECOND line of defence and
 * a no-op on a correct transform. It is kept because the two sides fail
 * independently: the transform gate decides whether to MERGE the arrow, this one
 * decides whether to PUBLISH it, and a regression in the first must not be able
 * to put an arrow on a reading that has no slot. Both time comparisons here use
 * `Date.parse` in a single zone, so the relative ordering it relies on holds even
 * when the absolute instant does not; the worst case is a dropped arrow, never a
 * wrong one.
 */
export function stripTrendOnEmptyNewestSlot<T extends { trend?: number; direction?: string }>(
  entries: readonly T[],
  data: CareLinkData,
): T[] {
  if (entries.length === 0 || !newestSlotIsEmpty(data)) return [...entries];
  const last = entries[entries.length - 1];
  if (last.trend === undefined && last.direction === undefined) return [...entries];
  const { trend: _trend, direction: _direction, ...rest } = last;
  return [...entries.slice(0, -1), rest as T];
}

/* ────────────────────────────  #320  ──────────────────────────────────── */

/**
 * A content signature for a devicestatus row, used to notice a payload whose
 * CLOCK did not move but whose CONTENT did (#320).
 *
 * `created_at`, `mills` and `_id` all derive from
 * `lastMedicalDeviceDataUpdateServerTime`; `last_alarm` does not. So a new
 * alarm at a frozen device clock produced an identical dedupe key, the recency
 * filter suppressed the row, and the annotation never reached Nightscout.
 * Measured: filter(poll1) = 1, filter(poll2) = 0 across a CHANGED alarm.
 */
export function deviceStatusContentSignature(row: NightscoutDeviceStatus): string {
  const alarm = row.last_alarm;
  const alarmPart = alarm ? `${alarm.code}@${alarm.datetime}` : 'none';
  return `${deviceStatusSignature(row)}|${alarmPart}`;
}

/**
 * Offer a devicestatus row again when its CONTENT changed, even though the
 * recency filter suppressed it (#320).
 *
 * The filter is a timestamp filter: it answers "has this instant been sent",
 * and a changed alarm at an unchanged instant is invisible to it. Fixing the
 * key inside the filter is the structural fix (see the note in `filter.ts`),
 * but the filter is shared with the entry feed and this side is enough to stop
 * the annotation being lost: a row whose content signature differs from the
 * last delivered one is included regardless of the filter's verdict. Nightscout
 * dedups devicestatus on `_id`, so re-sending an existing row is an UPDATE.
 *
 * ⚠ THE OVERRIDE IS BOUNDED TO THE SAME WINDOW THE FILTER APPLIES. Without the
 * `inWindow` test this would re-send a row the filter had rejected as TOO OLD
 * or BEYOND THE FUTURE-SKEW BOUND on every poll whose content moved — trading a
 * suppressed annotation for a stream of rows the filter exists to stop. The
 * verdict being overridden is "already forwarded", never "not plottable".
 */
export function includeOnContentChange<R>(
  offered: readonly R[],
  all: readonly R[],
  signatureOf: (row: R) => string,
  previousSignature: string | null,
  inWindow: (row: R) => boolean = () => true,
): { rows: R[]; signature: string | null } {
  if (all.length === 0) return { rows: [...offered], signature: previousSignature };

  const signature = all.map(signatureOf).join(';');
  if (signature === previousSignature) return { rows: [...offered], signature };

  // Content changed: send the payload's rows that are inside the timestamp
  // window (the filter may have suppressed them as already-forwarded), in
  // payload order.
  return { rows: all.filter(inWindow), signature };
}

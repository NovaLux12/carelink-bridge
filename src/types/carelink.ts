export interface CareLinkSG {
  sg: number;
  /**
   * Legacy reading time. Optional because the `display/message` route sends
   * `timestamp` instead — a reading carries one or the other, not both. The
   * transform prefers `timestamp` and falls back here.
   */
  datetime?: string;
  version: number;
  timeChange: boolean;
  /**
   * `'SG'` for a real sensor reading. NOT an invariant (#306): the wire also
   * carries mutation rows here, tagged `CAL`, `CALIBRATION`, `BG` or `METER`,
   * which `sgvEntries()` drops before publication. The type used to say `'SG'`
   * only, and that false narrowness is part of why those rows were counted as
   * unit evidence and could relabel a whole mmol/L payload as mg/dL.
   */
  kind?: string;
  // Per-reading optional fields (#85). `sensorState` lets a warm-up or
  // calibration-required reading be distinguished from a normal one, and is
  // published on the devicestatus `connect` block when present.
  //
  // `sensorState` OBSERVED per reading on a live 780G + Instinct, 2026-11-29:
  // present on all 288 of 288 `sgs[]` entries, valued `NO_ERROR_MESSAGE` on
  // 278 and `NO_DATA_FROM_PUMP` on 10 — and every one of those 10 carried
  // `sg: 0`, the vendor's "no reading in this slot" sentinel. So the per-slot
  // state says WHY a slot is empty, which the top-level `sensorState` (a
  // single, current value) cannot. It is consumed for that census only; it
  // never decides whether a reading is plotted.
  //
  // ⚠ `relativeOffset` was documented here as "does NOT belong on a reading"
  // because the vendor's client parser only showed it on Markers. That was
  // WRONG, and it is now measured: a live payload carries it on 288 of 288
  // `sgs[]` entries as well as on all 25 markers. It is SECONDS before the
  // payload's own anchor (`lastMedicalDeviceDataUpdateServerTime`, the same
  // value as `lastConduitUpdateServerTime`), negative for the past. Measured
  // agreement with the same reading's ISO `datetime`: +333 ms when anchored on
  // `sMedicalDeviceTime`, −1,021 ms when anchored on
  // `lastMedicalDeviceDataUpdateServerTime`, and −139,179 ms — i.e. wrong by
  // over two minutes — when anchored on `currentServerTime`, which is CDN
  // cached. See `markerTimeOrOffset()` for the numbers and the rule.
  sensorState?: string;
  relativeOffset?: number;
  /**
   * Newer payloads (`POST {baseUrlCumulus}/display/message`, the route
   * Instinct-era devices use) carry the reading time as `timestamp` instead
   * of `datetime`, and it is a local-time string with no zone. `datetime`
   * stays the older field; a reading may carry either, so both are optional
   * at the type level even though every payload seen so far has one.
   */
  timestamp?: string;
}

export interface CareLinkActiveInsulin {
  datetime: string;
  version: number;
  amount: number;
  kind: 'Insulin';
}

export interface CareLinkAlarm {
  type: string;
  version: number;
  flash: boolean;
  /**
   * ⚠ The moment the alarm was CLEARED, not the moment it was raised.
   *
   * Verified against `notificationHistory` on a live 780G + Instinct: this field
   * is byte-identical to `clearedNotifications[].dateTime`, and the alarm itself
   * is a separate `triggeredDateTime` that `lastAlarm` does not carry at all.
   * Observed lag between the two: 3 s to 36 m 27 s (median 133.5 s, n=10), plus
   * one 12-day outlier. Publishing this as the alarm time reports a hypo suspend
   * as up to half an hour later than it began.
   *
   * The true alarm time is only recoverable from `notificationHistory`, matched
   * by `referenceGUID`. See carelink-api-research
   * findings-log/2026-11-28-alarm-semantics.
   */
  datetime: string;
  kind: 'Alarm';
  // Wire form. Paradigm-era pumps send a number (4, 5, 6, 16, 43, 61…); NGP-era
  // pumps (780G, 770G) send the same numeric form. OBSERVED live 2026-11-28 on a
  // 780G: a plain number (802, 803, 808, 810, 827), not an "N"-prefixed string.
  code: number | string;
  /**
   * The vendor's own symbolic name for the same alarm, e.g.
   * `BC_MESSAGE_DELIVERY_STOPPED_SG_APPROACHILG_LOW_LIMIT_CHECK_BG`.
   *
   * OBSERVED on a live 780G: present on `lastAlarm` alongside the numeric `code`,
   * which makes the code↔name mapping direct rather than inferred. The
   * `"N"`-prefix story in the comment above is superseded for this pump family.
   */
  messageId?: string;
  /** GUID that ties this alarm to its `notificationHistory` entry. */
  referenceGUID?: string;
  /** Pump-side sequence number; monotonic per alarm instance. */
  instanceId?: number;
  /**
   * Glucose at the moment the alarm fired, in the payload's unit.
   *
   * OBSERVED present on low-glucose alarms only (e.g. `sg: 52` on an urgent-low
   * alarm, `sg: 66` on a low-sensor alarm) and ABSENT on delivery-suspend and
   * bolus-timeout alarms. Discarding it loses the reading that explains the
   * alarm — "Urgent Low" alone does not say how low.
   */
  sg?: number;
  /**
   * ⚠ DEAD on the 780G generation — do not build on it.
   *
   * Observed `false` on every alarm in every one of eight payloads, including
   * alarms whose `messageId` literally reads `INSULIN_DELIVERY_SUSPENDED`. Both
   * plausible readings are refuted: six events fall inside suspend windows the
   * same payload's `markers[] LOW_GLUCOSE_SUSPENDED` records as
   * `deliverySuspended: true`, and one response reports
   * `medicalDeviceSuspended: true` with `false` on every alarm in it.
   *
   * Read `medicalDeviceSuspended` / `pumpBannerState` for suspend state instead.
   */
  pumpDeliverySuspendState?: boolean;
  alertSilenced?: boolean;
}

/**
 * One entry in `notificationHistory.clearedNotifications[]`.
 *
 * This is the only place the true alarm time survives — `lastAlarm` carries the
 * clear time instead. Roughly 24 hours of events are retained.
 */
export interface CareLinkNotification {
  referenceGUID: string;
  /** The CLEAR moment. Same value as `lastAlarm.datetime` for the same event. */
  dateTime: string;
  /** The moment the alarm actually fired. This is what an operator means. */
  triggeredDateTime?: string;
  type: string;
  faultId: number;
  instanceId: number;
  messageId: string;
  /** Glucose at trigger, where the alarm type carries one. */
  sg?: number;
  alertSilenced?: boolean;
  pumpDeliverySuspendState?: boolean;
  relativeOffset?: number;
  /** Present on "…SUSPENDED SINCE X…" events; a bare `HH:MM`. */
  secondaryTime?: string;
}

export interface CareLinkData {
  sgs: CareLinkSG[];
  lastSG: CareLinkSG;
  lastSGTrend: string;
  currentServerTime?: number;
  sMedicalDeviceTime?: string;
  lastMedicalDeviceDataUpdateServerTime: number;
  /**
   * Optional, not required: the BLE / display-message shapes may omit it and
   * carry the family under `deviceFamily` instead. Declaring it required is
   * what let the original crash through with no type error.
   */
  medicalDeviceFamily?: string;
  deviceFamily?: string;
  /**
   * The patient's own IANA time zone, carried by v13 `display/message`
   * payloads inside `patientData`. Readings are local wall-clock strings with
   * no offset, so this is the fallback when the device/server clock delta that
   * `pump-offset.ts` uses is unavailable — which is the case for that route,
   * since it does not send `sMedicalDeviceTime` or `currentServerTime`.
   */
  clientTimeZoneName?: string;
  /**
   * Duration fields, minutes spellings (xDrip RecentData.java:146-147).
   *
   * CORRECTION to an earlier comment here: `RecentData.java` has **no legacy
   * block**. The generation marker at :79 precedes every instance field, so
   * BOTH `sensorDurationHours` (:112-113) and `sensorDurationMinutes`
   * (:146-147) are in the same, newer declaration block. The split is not
   * "old file vs new file" — it is which of two spellings Medtronic actually
   * sends on a given payload, and `clientTimeZoneName` (:148) is the marker
   * that a payload is the newer display/message shape.
   *
   * Both are declared and the transform prefers whichever is present, because
   * a v13 payload has been reported to send the MINUTES pair while the older
   * responses send HOURS. Reading only one would silently write `undefined` for
   * sensor time remaining.
   *
   * ⚠ These are time REMAINING, not elapsed — do not read them as sensor age.
   * Verified live 2026-11-27; see `sensorHours()` in `transform/index.ts`.
   */
  sensorDurationMinutes?: number;
  timeToNextCalibrationMinutes?: number;
  /** Newer-payload sensor/loop flags. Not yet surfaced downstream. */
  gstCommunicationState?: boolean;
  gstBatteryLevel?: number;
  averageSGFloat?: number;
  calFreeSensor?: boolean;
  finalCalibration?: boolean;
  /** Pump suspension flag (RecentData.java:120). Not surfaced downstream. */
  medicalDeviceSuspended?: boolean;
  /**
   * The conduit clock pair.
   *
   * xDrip's v13 path (`correctTimeInDisplayMessage`) derives its correction from
   * `lastConduitUpdateServerDateTime` / `lastConduitDateTime`:
   *
   *   diffInHour = round((lastConduitUpdateServerDateTime - lastConduitDateTime) / 3600000)
   *
   * Note `lastConduitDateTime` carries a custom deserializer
   * (`@JsonAdapter(CareLinkJsonAdapter.class)`) — one of only two annotated
   * fields in the whole contract — so its wire form is not a plain ISO string.
   */
  lastConduitDateTime?: string | number;
  /**
   * ⚠ `lastConduitUpdateServerDateTime` is a name from xDrip's Java model, and
   * it is **NOT SENT** by a 780G — absent from 8 of 8 live payloads (2026-11-28).
   * It is kept optional so a pump that does send it still resolves, but nothing
   * should rely on it. The field that IS sent is
   * `lastConduitUpdateServerTime` below.
   */
  lastConduitUpdateServerDateTime?: number;
  /**
   * The conduit update instant, epoch ms — the real head of the conduit clock
   * pair on this pump.
   *
   * `lastConduitDateTime` minus this is sub-second on every live capture
   * (−0.5 to −1.2 s), which is device→server transit plus rounding. That makes
   * the pair a genuine clock measurement, unlike the device pair, whose server
   * half (`currentServerTime`) is CDN-cached and 28–205 s stale.
   */
  lastConduitUpdateServerTime?: number;
  medicalDeviceBatteryLevelPercent: number;
  // Newer NGP-tier pumps report this instead of (or alongside)
  // medicalDeviceBatteryLevelPercent (#82). The reference client prefers it
  // and falls back only when it is 0; this bridge mirrors that precedence
  // (see deviceBatteryPercent() in src/transform/index.ts). INFERRED from
  // the reference client's model — unverified on the wire.
  pumpBatteryLevelPercent?: number;
  conduitBatteryLevel: number;
  conduitBatteryStatus: string;
  conduitInRange: boolean;
  conduitMedicalDeviceInRange: boolean;
  conduitSensorInRange: boolean;
  sensorState: string;
  calibStatus: string;
  sensorDurationHours: number;
  timeToNextCalibHours: number;
  reservoirRemainingUnits?: number;
  reservoirAmount?: number;
  // Percent form of the reservoir, alongside the two units fields (#83).
  // Present in the payload schema; typed here so it is available. The
  // Nightscout `pump.reservoir` output deliberately keeps using the units
  // fields (see below) — the percent is quantised and the units are rounded,
  // so they can disagree slightly, and downstream looping clients read the
  // units value.
  reservoirLevelPercent?: number;
  activeInsulin?: CareLinkActiveInsulin;

  // ---- pump identity, basal and algorithm settings (780G BLE payload) -------
  //
  // These were previously unread. `basal` is the one that would change a
  // delivered-dose statement: without it there is no record of what basal rate
  // was running during any given hour.
  //
  // ⚠ Corrected 2026-12-15 — "all present on a real NGP payload" was too
  // strong. That day's live `display/message` payload carried
  // `basal: null` at top level and **no pump-setting field of any kind** (no
  // max-basal setting, no TDD, no profile, no basal schedule), so absence is an
  // observed shape, not a theoretical one. The field stays typed because the
  // manual-mode / basal-carrying payload shape still exists and this type is
  // descriptive; nothing reads it either way.
  medicalDeviceInformation?: CareLinkMedicalDeviceInformation;
  basal?: CareLinkActiveBasal;
  /**
   * Observed fetch-time metadata, U/hr — NOT a pump setting and NOT the printed
   * max basal.
   *
   * Five reads on record moved within a single day: 2.3859 (2026-12-06),
   * 2.4635 twice on 2026-12-14 23:52–23:53Z, then 2.4489 twice on 2026-12-15
   * (00:20:47Z and 13:20:01Z). Across 149 common 5-minute slots the same fetch
   * held `bolusAmount` constant 149/149 while this value changed 2.4635 →
   * 2.4489 in 27 minutes — so it is re-stamped onto the whole returned window
   * at fetch time, not read per marker. It does not match the pump's printed
   * Max basal of **2.40** U/h, and it does not bound the per-slot amount on a
   * ×12 basis (17/153 markers at 0.225 U/5 min = 2.70 U/h exceed it).
   *
   * **What sets it is undetermined.** A rolling total daily dose, a scheduled
   * recalculation and a settings change are all consistent with the readings;
   * no committed body assigns it and no pump-settings snapshot was captured
   * beside a fetch. Do not use it as a ceiling or a setting — the bridge reads
   * it for nothing.
   * [source: findings-log/2026-12-15-area-cm-maxautobasal-source,
   *  findings-log/2026-12-15-area-ek-display-message-fields,
   *  findings-log/2026-12-15-area-eu-maxautobasal-setter]
   */
  maxAutoBasalRate?: number;
  /** Largest single bolus the pump will accept, U. */
  maxBolusAmount?: number;
  /** Mean SG over the pump's own window — mg/dL here even when `bgUnits` says mmol. */
  averageSG?: number;
  /** Pump's own percent-in-range figure. */
  timeInRange?: number;
  /** Thresholds the pump itself uses, in the SAME unit as `sgs[].sg`. */
  sgBelowLimit?: number;
  belowHypoLimit?: number;
  aboveHyperLimit?: number;
  /**
   * The BG target schedule — the range(s) the pump is configured to aim at.
   *
   * OBSERVED POPULATED on a live 780G + Instinct 2026-11-29 (issue #148 was
   * blocked on exactly this: "no response shows a schedule populated"). Two
   * entries, identical, `highLimit: 0`:
   *
   *   {index: 0,  highLimit: 0, lowLimit: 68, kind: "Limits", version: 1}
   *   {index: 37, highLimit: 0, lowLimit: 68, kind: "Limits", version: 1}
   *
   * ⚠ The values are in the payload's REAL BG unit, not necessarily mg/dL. The
   * capture above declared `MMOL_L` and carried `sgs[].sg` up to 310, so its own
   * numbers prove the scale: 68 mg/dL is 3.8 mmol/L, the pump's low alert —
   * `isMmolL()` rejects that declaration and nothing is converted. On a GENUINE
   * mmol/L payload the limits really are mmol/L (issue #254: `lowLimit: 3.9`
   * beside a 8.1 mmol/L reading), and `resolveBgTargets()` in
   * `src/transform/bg-targets.ts` converts both `limits[]` and the scalars on
   * the same guarded flag the readings use.
   *
   * ⚠ `index` is a SLOT in the same rolling 288-slot window as `markers[]` and
   * it MOVES between polls for an unchanged target (0/41 in one capture, 0/37
   * five minutes later). Do not publish it or key on it.
   */
  limits?: CareLinkBgLimit[];
  /**
   * Scalar BG limits — the form the vendor's own client parser reads
   * (`n.bgHighLimit=i.bgHighLimit, n.bgLowLimit=i.bgLowLimit`; research repo
   * area DP, chunk byte 78,875).
   *
   * ⚠ ABSENT from both live captures (2026-11-29), so their unit and their
   * relationship to `limits[]` are UNOBSERVED. Consumed only as a fallback when
   * `limits[]` carries nothing usable, and converted with the same unit decision
   * the readings use — an assumption, stated as one.
   */
  bgHighLimit?: number;
  bgLowLimit?: number;
  pumpBannerState?: unknown[];
  systemStatusMessage?: string;

  lastAlarm?: CareLinkAlarm;
  /**
   * Retained pump notifications, roughly the last 24 hours.
   *
   * ⚠ This is the ONLY place the true alarm time survives. `lastAlarm.datetime`
   * is the clear moment; the moment the alarm fired is
   * `clearedNotifications[].triggeredDateTime` here, matched by `referenceGUID`.
   *
   * It also holds alarms that `lastAlarm` has already been overwritten past, and
   * the glucose reading (`sg`) captured at each one — neither of which is
   * available anywhere else in the payload.
   */
  notificationHistory?: {
    activeNotifications?: CareLinkNotification[];
    clearedNotifications?: CareLinkNotification[];
  };
  /**
   * The pump's own event stream: meals, boluses, fingersticks, calibration,
   * and SmartGuard's own activity. Present on the periodic connect-data
   * response. Mapped to Nightscout treatments by `src/transform/treatments.ts`.
   */
  markers?: CareLinkMarker[];
  /**
   * SmartGuard's auto-mode state. Two nested fields, two disjoint vocabularies:
   *
   *   autoModeShieldState : AUTO_BASAL | SAFE_BASAL | FEATURE_OFF
   *   plgmLgsState        : FEATURE_OFF | REFRACTORY_PERIOD | MONITORING |
   *                         SUSPEND_FIRED_PLGM | SUSPEND_FIRED_LGS
   *
   * `plgmLgsState` is the Predictive-Low-Glucose-Management / Low-Glucose-
   * Suspend state: SUSPEND_FIRED_* means the pump has stopped delivery. Both
   * vocabularies come from the vendor's own client parser
   * (carelink-api-research area DP §3), not from a captured payload — so a
   * value outside these sets is possible and is surfaced rather than dropped.
   */
  therapyAlgorithmState?: CareLinkTherapyAlgorithmState;
  bgUnits?: string;
  bgunits?: string;
  timeFormat?: string;
  [key: string]: unknown;
}

/**
 * One entry of the pump's BG target schedule (`limits[]`).
 *
 * Values are mg/dL regardless of the payload's `bgUnits` — see `CareLinkData.limits`.
 * `0` means "no limit configured" and is never a target.
 */
export interface CareLinkBgLimit {
  /** Slot in the rolling 288-slot window. MOVES between polls — do not publish. */
  index?: number;
  highLimit?: number;
  lowLimit?: number;
  kind?: string;
  version?: number;
}

/**
 * One entry of the pump's `markers[]` event stream.
 *
 * `index` is a SLOT, not a timestamp: the real time is
 * `anchor − (287 − index) × 300_000 ms`. See `src/transform/treatments.ts`.
 */
export interface CareLinkMarker {
  index?: number;
  type?: string;
  /** Carbs on a MEAL, units on an INSULIN, glucose on a BG reading. */
  amount?: number;
  value?: number;
  deliverySuspended?: boolean;
  dateTime?: string;

  // ---- INSULIN bolus detail (measured on a real 780G BLE payload) ----------
  //
  // CareLink does NOT put the dose in `amount`/`value` on this route. It
  // arrives as a pair of split amounts, and READING THE WRONG ONE CHANGES THE
  // TREATMENT RECORD. Measured 2026-11-27, index 228:
  //
  //   programmedFastAmount: 4.4   <- what was dialled in
  //   deliveredFastAmount:  1.85  <- what actually went in
  //
  // The pump had stopped delivering partway (the payload also carries
  // `BC_SID_ACTIVE_INSULIN_CLEARED_DUE_PUMP_ERROR`); the bolus was NOT cancelled
  // but 2.55 U never reached him. Recording 4.4 would have overstated IOB by
  // 2.55 U at a moment he was falling, and understated the shortfall afterwards.
  // `delivered*` is the only honest number for an IOB/COB calculation.
  programmedFastAmount?: number;
  deliveredFastAmount?: number;
  programmedExtendedAmount?: number;
  deliveredExtendedAmount?: number;
  /** `FAST`, `EXTENDED` or `COMBO`. Present on every INSULIN marker. */
  bolusType?: string;
  /** `RECOMMENDED` (Bolus Wizard suggested) vs `MANUAL` (user typed it). */
  activationType?: string;
  /** Minutes the extended (square-wave) portion was programmed to run. */
  programmedDuration?: number;
  /** De-duplicating id for the marker across the rolling re-send. */
  id?: number;
  /** Pump's own view: did the bolus run to completion. */
  completed?: boolean;

  // ---- other marker fields observed on the 780G ---------------------------

  /** TIME_CHANGE only: the wall-clock the pump held before the edit. */
  previousDateTime?: string;
  /** AUTO_MODE_STATUS only: SmartGuard's own on/off statement. */
  autoModeOn?: boolean;

  [key: string]: unknown;
}

/**
 * Pump identity, firmware and algorithm settings — ONE nested object on the
 * BLE route. Observed 2026-11-27 on a real 780G; none of it was being read.
 *
 * `softwareRevision` is the load-bearing field: FDA Class 2 recall
 * **Z-2698-2026** covers 780G software **6.62** paired with the Instinct
 * sensor, where the pump stops delivering (Error 53 then 23). The delivered
 * pump reports **6.63V**, i.e. the fix is present. That fact is only knowable
 * from this object, so not reading it means the recall status of the actual
 * hardware in use is invisible to the record.
 */
export interface CareLinkMedicalDeviceInformation {
  manufacturer?: string;
  modelNumber?: string;
  hardwareRevision?: string;
  firmwareRevision?: string;
  softwareRevision?: string;
  systemId?: string;
  pnpId?: string;
  [key: string]: unknown;
}

/**
 * The pump's currently active basal programme.
 *
 * `basalRate` is the programmed rate in U/hr. On a 780G in MANUAL mode this is
 * what is actually running; while SmartGuard is active the algorithm sets
 * delivery and this stays the underlying profile, so it must not be presented
 * as the delivered rate in auto mode — see `pump.autoMode` for which applies.
 */
export interface CareLinkActiveBasal {
  /** Profile name, e.g. `BASAL1`. */
  activeBasalPattern?: string;
  /** U/hr. */
  basalRate?: number;
  [key: string]: unknown;
}

/**
 * SmartGuard auto-mode state. Field names and both vocabularies are OBSERVED in
 * the vendor's own client parser; whether a given pump populates them is not.
 */
export interface CareLinkTherapyAlgorithmState {
  /** `AUTO_BASAL`, `SAFE_BASAL` or `FEATURE_OFF`. */
  autoModeShieldState?: string;
  /** `FEATURE_OFF`, `REFRACTORY_PERIOD`, `MONITORING`, `SUSPEND_FIRED_PLGM`, `SUSPEND_FIRED_LGS`. */
  plgmLgsState?: string;
  [key: string]: unknown;
}

export interface CareLinkUserInfo {
  id?: string;
  accountId?: number;
  username?: string;
  firstName?: string;
  lastName?: string;
  country?: string;
  language?: string;
  role: string;
  loginDateUTC?: string;
  cpRegistrationStatus?: string | null;
  accountSuspended?: string | null;
  needToReconsent?: boolean;
  mfaRequired?: boolean;
  mfaEnabled?: boolean;
}

export interface CareLinkPatientLink {
  username: string;
}

export interface CareLinkCountrySettings {
  blePereodicDataEndpoint?: string;
}

export interface LoginData {
  access_token: string;
  refresh_token: string;
  scope?: string;
  client_id: string;
  token_url: string;
  audience?: string;
}

export interface Auth0SSOConfig {
  server: {
    hostname: string;
    port?: number;
    prefix?: string;
  };
  client: {
    client_id: string;
    scope: string;
    audience: string;
    redirect_uri: string;
  };
  system_endpoints: {
    authorization_endpoint_path: string;
    token_endpoint_path: string;
  };
}

export interface DiscoverResponse {
  CP: Array<{
    region: string;
    UseSSOConfiguration?: string;
    Auth0SSOConfiguration?: string;
    /**
     * Which cumulus track this entry points at, as a full base URL, e.g.
     * 'https://clcloud.minimed.eu/connect/carepartner/v13'. Optional in the
     * live shape; the issue-#75 pin guard in src/login-errors.ts fails closed
     * when it is missing.
     */
    baseUrlCumulus?: string;
    [key: string]: unknown;
  }>;
  /**
   * Medtronic's pinned signer list: 8 `{ host, cert }` entries, `cert` being
   * base64 (no PEM armour). Watched by `checkDiscoveryCertificates` in
   * src/discovery.ts (issue #77) as a change tripwire only — it is not, and
   * cannot be, verification of the unknown `x-cum-signature` algorithm.
   */
  certificates?: Array<{ host: string; cert: string }>;
}

import type { CareLinkData } from '../../src/types/carelink.js';

/**
 * Synthetic fixture: the SHAPE of a real 780G + Instinct payload, rebased onto a
 * manufactured wall clock.
 *
 * PROVENANCE — so every number asserted in the tests is traceable and none of it
 * is invented:
 *
 *   - Captured read-only from a live 780G + Instinct on 2026-11-29 (two payloads
 *     ~5 min apart; the evidence for issues #147 and #148).
 *   - `relativeOffset`, marker `index` and the BG `limits[]` values are the
 *     MEASURED ones, unchanged.
 *   - Every wall-clock string is the measured one SHIFTED by one constant
 *     (−4,016,400,000 ms = −46.44 days). A constant shift preserves the only
 *     quantity the tests assert about time — `(anchor + relativeOffset) −
 *     dateTime` — exactly, while putting the fixture on a day nobody's data was
 *     recorded.
 *   - The shift is a whole number of 300 s slots, so the slot index stays
 *     consistent with the anchor after rebasing.
 *   - Glucose values and doses are NOT from the capture. They are PLACEHOLDERS
 *     chosen only to keep the shape (a `0` sentinel stays `0`, a reading above
 *     the mmol ceiling stays above it). No test here asserts on a glucose value;
 *     every assertion is about a TIME or a CONFIGURED LIMIT.
 *   - No serial numbers, account ids, patient ids or usernames exist in this
 *     file, and none were copied in.
 *
 * The anchor keeps the real payload's sub-second residue (`.021 s`) because the
 * +1.0 s residual the offset path produces is that residue plus one second; a
 * fixture with a round anchor would not exercise it.
 */
export const SYNTH_ANCHOR = 1_791_969_284_021;

/**
 * The `limits[]` pair exactly as the payload carried it — two entries, identical,
 * `highLimit: 0` meaning "no high target configured", `lowLimit: 68` in mg/dL on
 * an account that declares `bgUnits: "MMOL_L"`.
 */
export const SYNTH_LIMITS = [
  { index: 0, highLimit: 0, lowLimit: 68, kind: 'Limits', version: 1 },
  { index: 37, highLimit: 0, lowLimit: 68, kind: 'Limits', version: 1 },
];

/** Every marker the payload carried, with its measured slot and offset. */
export const SYNTH_MARKERS = [
  { type: 'CALIBRATION', index: 18, relativeOffset: -80_743, dateTime: '2026-10-13T10:49:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 146, relativeOffset: -42_523, dateTime: '2026-10-13T21:26:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 186, relativeOffset: -30_463, dateTime: '2026-10-14T00:47:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 244, relativeOffset: -12_943, dateTime: '2026-10-14T05:39:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 248, relativeOffset: -11_863, dateTime: '2026-10-14T05:57:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 255, relativeOffset: -9_883, dateTime: '2026-10-14T06:30:00.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'CALIBRATION', index: 280, relativeOffset: -2_322, dateTime: '2026-10-14T08:36:01.000-00:00', value: 150, calibrationSuccess: true },
  { type: 'MEAL', index: 20, relativeOffset: -80_347, dateTime: '2026-10-13T10:55:36.000-00:00', amount: 40 },
  { type: 'MEAL', index: 146, relativeOffset: -42_381, dateTime: '2026-10-13T21:28:22.000-00:00', amount: 40 },
  { type: 'MEAL', index: 186, relativeOffset: -30_431, dateTime: '2026-10-14T00:47:32.000-00:00', amount: 40 },
  { type: 'MEAL', index: 248, relativeOffset: -11_838, dateTime: '2026-10-14T05:57:25.000-00:00', amount: 40 },
  { type: 'MEAL', index: 255, relativeOffset: -9_886, dateTime: '2026-10-14T06:29:57.000-00:00', amount: 40 },
  { type: 'INSULIN', index: 20, relativeOffset: -80_347, dateTime: '2026-10-13T10:55:36.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 146, relativeOffset: -42_381, dateTime: '2026-10-13T21:28:22.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 186, relativeOffset: -30_431, dateTime: '2026-10-14T00:47:32.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 244, relativeOffset: -12_949, dateTime: '2026-10-14T05:38:54.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 248, relativeOffset: -11_838, dateTime: '2026-10-14T05:57:25.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 255, relativeOffset: -9_886, dateTime: '2026-10-14T06:29:57.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'INSULIN', index: 280, relativeOffset: -2_318, dateTime: '2026-10-14T08:36:05.000-00:00', bolusType: 'FAST', programmedFastAmount: 4, deliveredFastAmount: 4, completed: true },
  { type: 'AUTO_MODE_STATUS', index: -1, relativeOffset: -86_400, dateTime: '2026-10-13T09:14:43.000-00:00', autoModeOn: false },
  { type: 'LOW_GLUCOSE_SUSPENDED', index: -1, relativeOffset: -86_400, dateTime: '2026-10-13T09:14:43.000-00:00', deliverySuspended: false },
  { type: 'LOW_GLUCOSE_SUSPENDED', index: 176, relativeOffset: -33_419, dateTime: '2026-10-13T23:57:44.000-00:00', deliverySuspended: true },
  { type: 'LOW_GLUCOSE_SUSPENDED', index: 182, relativeOffset: -31_503, dateTime: '2026-10-14T00:29:40.000-00:00', deliverySuspended: true },
  { type: 'LOW_GLUCOSE_SUSPENDED', index: 197, relativeOffset: -27_002, dateTime: '2026-10-14T01:44:41.000-00:00', deliverySuspended: true },
  { type: 'LOW_GLUCOSE_SUSPENDED', index: 209, relativeOffset: -23_403, dateTime: '2026-10-14T02:44:40.000-00:00', deliverySuspended: true },
];

/**
 * Readings, including the two `sg: 0` / `NO_DATA_FROM_PUMP` sentinel pairs the
 * payload carried (it had ten; two are enough to exercise the census).
 */
export const SYNTH_SGS = [
  { sg: 249, datetime: '2026-10-13T09:15:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -86_383, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 253, datetime: '2026-10-13T09:20:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -86_083, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 251, datetime: '2026-10-13T09:25:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -85_783, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 0, datetime: '2026-10-13T10:07:13.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -83_250, sensorState: 'NO_DATA_FROM_PUMP' },
  { sg: 0, datetime: '2026-10-13T16:57:13.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -58_650, sensorState: 'NO_DATA_FROM_PUMP' },
  { sg: 297, datetime: '2026-10-14T08:35:01.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -2_382, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 290, datetime: '2026-10-14T08:40:01.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -2_082, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 299, datetime: '2026-10-14T08:45:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -1_783, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 310, datetime: '2026-10-14T08:50:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -1_483, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 298, datetime: '2026-10-14T08:55:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -1_183, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 300, datetime: '2026-10-14T09:00:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -883, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 296, datetime: '2026-10-14T09:05:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -583, sensorState: 'NO_ERROR_MESSAGE' },
  { sg: 283, datetime: '2026-10-14T09:10:00.000Z', version: 1, timeChange: false, kind: 'SG', relativeOffset: -283, sensorState: 'NO_ERROR_MESSAGE' },
];

/** Build a payload carrying the measured shape. Every override is optional. */
export function liveShapedPayload(overrides: Partial<CareLinkData> = {}): CareLinkData {
  const sgs = SYNTH_SGS as unknown as CareLinkData['sgs'];
  return {
    lastMedicalDeviceDataUpdateServerTime: SYNTH_ANCHOR,
    lastConduitUpdateServerTime: SYNTH_ANCHOR,
    // Declares mmol/L while carrying mg/dL throughout — the mislabelling
    // `isMmolL()` guards against, reproduced because it is what the live payload
    // does and the BG target path must not convert under it.
    bgUnits: 'MMOL_L',
    bgunits: 'MMOL_L',
    sgBelowLimit: 50,
    limits: SYNTH_LIMITS as unknown as CareLinkData['limits'],
    medicalDeviceFamily: 'NGP',
    sensorState: 'NO_ERROR_MESSAGE',
    calibStatus: 'NOT_DUE',
    conduitBatteryLevel: 80,
    conduitBatteryStatus: 'FULL',
    conduitInRange: true,
    conduitMedicalDeviceInRange: true,
    conduitSensorInRange: true,
    medicalDeviceBatteryLevelPercent: 90,
    sensorDurationHours: 100,
    timeToNextCalibHours: 6,
    lastSGTrend: 'NONE',
    lastSG: sgs[sgs.length - 1] as CareLinkData['lastSG'],
    sgs,
    markers: SYNTH_MARKERS as unknown as CareLinkData['markers'],
    ...overrides,
  } as CareLinkData;
}

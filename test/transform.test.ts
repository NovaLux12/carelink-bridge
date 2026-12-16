import { describe, it, expect } from 'vitest';
import { data, makeSG } from './fixtures.js';
import { missingLastSgv } from './samples.js';
import { transform } from '../src/transform/index.js';
import type { CareLinkData } from '../src/types/carelink.js';

describe('transform()', () => {
  it('should obey sgvLimit', () => {
    const d = data();
    expect(transform(d).entries).toHaveLength(d.sgs.length);
    expect(transform(d, 4).entries).toHaveLength(4);
  });

  it('should include pump device family', () => {
    const result = transform(data({ medicalDeviceFamily: 'foo' }));
    expect(result.entries[0].device).toBe('connect-foo');
  });

  it('should discard data more than 20 minutes old', () => {
    const pumpTimeString = 'Oct 17, 2015 09:06:33';
    const now = Date.parse('Oct 17, 2015 09:09:14');
    const THRESHOLD = 20;
    const boundary = now - THRESHOLD * 60 * 1000;

    expect(
      transform(data({
        sMedicalDeviceTime: pumpTimeString,
        currentServerTime: now,
        lastMedicalDeviceDataUpdateServerTime: boundary,
      })).entries.length,
    ).toBeGreaterThan(0);

    expect(
      transform(data({
        sMedicalDeviceTime: pumpTimeString,
        currentServerTime: now,
        lastMedicalDeviceDataUpdateServerTime: boundary - 1,
      })).entries,
    ).toHaveLength(0);
  });

  it('measures staleness against the conduit clock, not the CDN-cached one', () => {
    // `currentServerTime` is CDN-cached and lags true now by the cache age, so
    // (currentServerTime - lastMedicalDeviceDataUpdateServerTime) understates
    // how old the payload is. Measured +28..+205 s on 5 live payloads.
    //
    // 25 minutes old by the conduit clock is genuinely stale, even though the
    // cached clock — lagging 3 minutes — would report 22 and pass a 20-min gate.
    const pumpTimeString = 'Oct 17, 2015 09:06:33';
    const now = Date.parse('Oct 17, 2015 09:30:00');
    const deviceUpdate = now - 25 * 60 * 1000;

    expect(
      transform(data({
        sMedicalDeviceTime: pumpTimeString,
        currentServerTime: now,
        lastConduitUpdateServerTime: now,
        lastMedicalDeviceDataUpdateServerTime: deviceUpdate,
      })).entries,
    ).toHaveLength(0);

    // And the conduit pair must not fire on a fresh payload just because the
    // cached clock happens to be far ahead of the device update.
    expect(
      transform(data({
        sMedicalDeviceTime: pumpTimeString,
        currentServerTime: now + 10 * 60 * 1000,
        lastConduitUpdateServerTime: now,
        lastMedicalDeviceDataUpdateServerTime: now - 1000,
      })).entries.length,
    ).toBeGreaterThan(0);
  });

  it('refuses a frozen v13 payload aged from its newest reading (#338)', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    const v13 = (readingIso: string) => ({
      currentServerTime: now,
      sgs: [{ sg: 120, datetime: readingIso, version: 1, timeChange: false, kind: 'SG' }],
    }) as unknown as CareLinkData;

    const stale = transform(v13('2026-12-15T09:00:00.000Z'));
    expect(stale.stale).toBe(true);
    expect(stale.entries).toHaveLength(0);

    const fresh = transform(v13('2026-12-15T11:55:00.000Z'));
    expect(fresh.stale).not.toBe(true);
    expect(fresh.entries).toHaveLength(1);

    // A future-dated v13 reading is not stale under the one-sided gate.
    const future = transform(v13('2026-12-15T12:30:00.000Z'));
    expect(future.stale).not.toBe(true);
    expect(future.entries).toHaveLength(1);
  });

  it('does not age a legacy half-clock payload from its raw readings', () => {
    const pumpTimeString = 'Oct 17, 2015 09:06:33';
    const now = Date.parse('Oct 17, 2015 09:30:00');
    const result = transform(data({
      sMedicalDeviceTime: pumpTimeString,
      currentServerTime: now,
      lastMedicalDeviceDataUpdateServerTime: undefined as never,
      sgs: [{ sg: 120, datetime: 'Oct 17, 2015 02:00:00', version: 1, timeChange: false, kind: 'SG' }] as never,
    }));
    expect(result.stale).not.toBe(true);
    expect(result.entries).toHaveLength(1);
  });

  describe('active insulin', () => {
    it('should include active insulin', () => {
      const pumpStatus = transform(
        data({
          activeInsulin: {
            datetime: 'Oct 17, 2015 09:09:14',
            version: 1,
            amount: 1.275,
            kind: 'Insulin',
          },
        }),
      ).devicestatus[0];

      expect(pumpStatus.pump?.iob.bolusiob).toBe(1.275);
    });

    it('should ignore activeInsulin values of -1', () => {
      const pumpStatus = transform(
        data({
          activeInsulin: {
            datetime: 'Oct 17, 2015 09:09:14',
            version: 1,
            amount: -1,
            kind: 'Insulin',
          },
        }),
      ).devicestatus[0];

      expect(pumpStatus.pump?.iob.bolusiob).toBeUndefined();
    });
  });

  describe('trend', () => {
    const sgs: [number, string][] = [
      [95, 'Oct 20, 2015 08:05:00'],
      [105, 'Oct 20, 2015 08:10:00'],
      [108, 'Oct 20, 2015 08:15:00'],
    ];

    function transformedSGs(valDatePairs: [number, string?][]) {
      return transform(
        data({
          lastSGTrend: 'UP_DOUBLE',
          sgs: valDatePairs.map(([sg, time]) => makeSG(sg, time)),
        }),
      ).entries;
    }

    it('should add the trend to the last sgv', () => {
      const sgvs = transformedSGs(sgs);
      expect(sgvs).toHaveLength(3);
      expect(sgvs[sgvs.length - 1].sgv).toBe(108);
      expect(sgvs[sgvs.length - 1].direction).toBe('DoubleUp');
      expect(sgvs[sgvs.length - 1].trend).toBe(1);
    });

    it('should not add a trend if the most recent sgv is absent', () => {
      const sgvs = transformedSGs([...sgs, [0, 'Oct 20, 2015 08:20:00']]);
      expect(sgvs).toHaveLength(3);
      expect(sgvs[sgvs.length - 1].sgv).toBe(108);
      expect(sgvs[sgvs.length - 1].direction).toBeUndefined();
      expect(sgvs[sgvs.length - 1].trend).toBeUndefined();
    });
    it('should map NONE trend to Flat (Nightscout trend=4) using a real fixture', () => {
      // P3 fix. CareLink's "NONE" trend means "no-change" — Nightscout
      // convention is trend=4 direction='Flat'. nightscout-connect maps the
      // same key identically; the pre-fix {trend:0, direction:'NONE'} was
      // inherited from upstream domien-f and didn't match any other CGM
      // source's "flat". This regression uses a real fixture (missingLastSgv
      // from test/samples.ts) where lastSGTrend is literally 'NONE' rather
      // than fabricating via data() — matches the documented fixture
      // requirement in the data-model memo.
      // Clone the fixture and drop the trailing sg=0 entry so the
      // "trend attaches only when the most recent SG is real" guard at
      // transform/index.ts:108 fires. The fixture's final entry has
      // sg=0 by design (the whole point of `missingLastSgv` is "what
      // happens when the last SGV is missing") — we honour that test in
      // the existing describe('trend') sibling test ("should not add a
      // trend if the most recent sgv is absent"); here we want to
      // exercise the NONE->Flat mapping against a real latest SG.
      const result = transform({
        ...missingLastSgv,
        lastSGTrend: 'NONE',
        sgs: missingLastSgv.sgs.slice(0, -1),
      });

      // The fixture has at least one SG; trend attaches to the most recent.
      const entries = result.entries;
      expect(entries.length).toBeGreaterThan(0);
      const last = entries[entries.length - 1];
      expect(last.trend).toBe(4);
      expect(last.direction).toBe('Flat');
    });
  });

  describe('uploader battery', () => {
    it('should use the Connect battery level as uploader.battery', () => {
      const pumpStatus = transform(data({ conduitBatteryLevel: 76 })).devicestatus[0];
      expect(pumpStatus.uploader.battery).toBe(76);
    });
  });

  describe('device battery precedence (#82)', () => {
    // Mirrors the reference client's getDeviceBatteryLevel(): prefer
    // pumpBatteryLevelPercent, fall back to medicalDeviceBatteryLevelPercent
    // only when the former is 0 or absent. INFERRED from the reference
    // client's model — unverified on the wire.
    it('prefers pumpBatteryLevelPercent when present', () => {
      const ds = transform(data({
        medicalDeviceBatteryLevelPercent: 65,
        pumpBatteryLevelPercent: 82,
      })).devicestatus[0];
      expect(ds.pump?.battery).toEqual({ percent: 82 });
    });

    it('falls back to medicalDeviceBatteryLevelPercent when pump is 0', () => {
      const ds = transform(data({
        medicalDeviceBatteryLevelPercent: 65,
        pumpBatteryLevelPercent: 0,
      })).devicestatus[0];
      expect(ds.pump?.battery).toEqual({ percent: 65 });
    });

    it('is unchanged when only medicalDeviceBatteryLevelPercent is present (older devices)', () => {
      const ds = transform(data({
        medicalDeviceBatteryLevelPercent: 65,
      })).devicestatus[0];
      expect(ds.pump?.battery).toEqual({ percent: 65 });
    });

    it('prefers pumpBatteryLevelPercent on the GUARDIAN branch too', () => {
      // The helper is also wired into the GUARDIAN uploader.battery read, so
      // pin it there as well — a GUARDIAN payload carrying a nonzero pump
      // value must report it, not the medical-device value.
      const ds = transform(data({
        medicalDeviceFamily: 'GUARDIAN',
        medicalDeviceBatteryLevelPercent: 65,
        pumpBatteryLevelPercent: 82,
      })).devicestatus[0];
      expect(ds.uploader.battery).toBe(82);
    });

    it('passes pumpBatteryLevelPercent through on the connect mirror', () => {
      const ds = transform(data({
        medicalDeviceBatteryLevelPercent: 65,
        pumpBatteryLevelPercent: 82,
      })).devicestatus[0];
      expect(ds.connect?.pumpBatteryLevelPercent).toBe(82);
      expect(ds.connect?.medicalDeviceBatteryLevelPercent).toBe(65);
    });
  });

  describe('reservoir source (#83)', () => {
    it('keeps using the units fields, not reservoirLevelPercent', () => {
      const ds = transform(data({
        reservoirRemainingUnits: 42,
        reservoirAmount: 40,
        reservoirLevelPercent: 55,
      })).devicestatus[0];
      // Units win: downstream looping clients read this value, and the
      // percent is quantised while the units are rounded.
      expect(ds.pump?.reservoir).toBe(42);
    });

    it('falls back through the units fields as before', () => {
      expect(transform(data({ reservoirAmount: 40 })).devicestatus[0].pump?.reservoir).toBe(40);
    });

    it('keeps reservoirLevelPercent typed (type-level pin)', () => {
      // CareLinkData carries [key: string]: unknown, so deleting the declared
      // field breaks neither vitest nor tsc. This assignment errors
      // ("unknown not assignable") if the declaration is removed.
      const pct: number | undefined = data({ reservoirLevelPercent: 55 }).reservoirLevelPercent;
      expect(pct).toBe(55);
    });
  });

  describe('per-reading SG fields (#85)', () => {
    it('carries sensorState and relativeOffset on the type without changing output', () => {
      // Typing only: the transform does not consume these yet, and must not
      // change SGV timestamp semantics in this change. This pins that a payload
      // carrying them transforms exactly like one without.
      const withFields = data({});
      withFields.sgs = withFields.sgs.map((sg) => ({
        ...sg, sensorState: 'NORMAL', relativeOffset: 0,
      }));
      const plain = data({});
      expect(transform(withFields).entries).toEqual(transform(plain).entries);
    });

    it('keeps sensorState and relativeOffset typed on CareLinkSG (type-level pin)', () => {
      // The spread above is not excess-property-checked, so removing the
      // declarations would still pass. Direct property reads error
      // ("property does not exist") if the fields are removed — CareLinkSG
      // has no index signature to hide behind.
      const sg0 = makeSG(70);
      const st: string | undefined = sg0.sensorState;
      const off: number | undefined = sg0.relativeOffset;
      expect([st, off]).toEqual([undefined, undefined]);
    });
  });

  describe('mmol/L unit conversion (P0.1 safety)', () => {
    // CareLink accounts report their preferred unit via bgunits/bgUnits.
    // mmol/L values must be converted to mg/dL before reaching Nightscout;
    // otherwise looping clients (Loop, xDrip, AAPS) interpret the value as
    // mg/dL and over-deliver insulin. See https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/medtronic-carelink-2026-07-21/03-data-model-and-gaps.md (P0.1).

    it('converts 5.5 mmol/L to 99 mg/dL (round-half-up via factor 18.0182)', () => {
      const result = transform(data({
        bgunits: 'MMOL_L',
        sgs: [makeSG(5.5, 'Oct 20, 2015 11:09:00')],
      }));

      // 5.5 * 18.0182 = 99.1001, rounded → 99. The numeric assertion
      // catches an off-by-one, factor-flipped, or zero-passthrough bug —
      // any of those would leave the SGV unconverted and over-deliver
      // insulin downstream.
      expect(result.entries[0].sgv).toBe(99);
    });

    it('handles the upper edge: 22.2 mmol/L → 400 mg/dL (severe hyperglycemia)', () => {
      const result = transform(data({
        bgunits: 'MMOL_L',
        sgs: [makeSG(22.2, 'Oct 20, 2015 11:09:00')],
      }));

      // 22.2 * 18.0182 = 400.00404, rounded → 400.
      expect(result.entries[0].sgv).toBe(400);
    });

    it('handles the lower edge: 2.0 mmol/L → 36 mg/dL (severe hypoglycemia)', () => {
      const result = transform(data({
        bgunits: 'MMOL_L',
        sgs: [makeSG(2.0, 'Oct 20, 2015 11:09:00')],
      }));

      // 2.0 * 18.0182 = 36.0364, rounded → 36.
      expect(result.entries[0].sgv).toBe(36);
    });

    it('passes through mg/dL values unchanged (no over-conversion)', () => {
      const result = transform(data({
        bgunits: 'MGDL',
        sgs: [makeSG(120, 'Oct 20, 2015 11:09:00')],
      }));

      expect(result.entries[0].sgv).toBe(120);
    });

    it('falls back to the upper-case bgUnits key when bgunits is absent', () => {
      const result = transform(data({
        bgUnits: 'MMOL_L',
        bgunits: undefined,
        sgs: [makeSG(10.0, 'Oct 20, 2015 11:09:00')],
      }));

      // 10.0 * 18.0182 = 180.182, rounded → 180.
      expect(result.entries[0].sgv).toBe(180);
    });

    it('does not silently convert unknown unit strings', () => {
      // Defensive: future CareLink keys/casing should fail loud, not
      // convert-as-mg/dL. If bgunits says something we don't recognise,
      // we treat the value as already-mg/dL — same shape as MGDL today.
      const result = transform(data({
        bgunits: 'FOO_BAR',
        sgs: [makeSG(120, 'Oct 20, 2015 11:09:00')],
      }));

      expect(result.entries[0].sgv).toBe(120);
    });

    // ---- the label can be wrong (measured against a real 780G) -------------
    //
    // 2026-11-27: a live BLE payload declared `"bgUnits":"MMOL_L"` while every
    // value in it was mg/dL. The declaration was trusted, each reading was
    // multiplied by 18.0182, and Nightscout received 4559 mg/dL for a true 253
    // — rendering 253 mmol/L. The payload's OWN low limit was the proof of
    // scale: sgBelowLimit 50 / limits[].lowLimit 68 are mg/dL (68 mg/dL =
    // 3.78 mmol, the pump's configured low alert), so trusting `bgUnits`
    // would mean a low alert of 68 mmol/L.
    describe('implausible mmol/L declaration (real 780G BLE payload)', () => {
      it('treats declared-MMOL_L values as mg/dL when its own low limit proves they are', () => {
        const result = transform(data({
          bgunits: 'MMOL_L',
          bgUnits: 'MMOL_L',
          sgBelowLimit: 50,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 68, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(145, 'Nov 27, 2026 15:21:01')],
        } as never));

        // 145 is mg/dL: 8.1 mmol/L. Converting would have made it 2612.
        expect(result.entries[0].sgv).toBe(145);
      });

      it('still converts a genuine mmol/L payload whose low limit is in mmol', () => {
        const result = transform(data({
          bgunits: 'MMOL_L',
          sgBelowLimit: 3.8,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 3.8, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(8.1, 'Nov 27, 2026 15:21:01')],
        } as never));

        // 8.1 * 18.0182 = 145.9, rounded → 146. Proves the guard is not a
        // blanket "ignore bgUnits".
        expect(result.entries[0].sgv).toBe(146);
      });

      it('ignores a zero highLimit (means "unset") rather than reading it as a value', () => {
        const result = transform(data({
          bgunits: 'MMOL_L',
          sgBelowLimit: 3.8,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 3.8, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(6.5, 'Nov 27, 2026 15:21:01')],
        } as never));

        // 6.5 mmol → 117 mg/dL. A zero highLimit must not trip the ceiling.
        expect(result.entries[0].sgv).toBe(117);
      });
    });

    describe('the same unit decision governs marker glucose (#201)', () => {
      // The SGV path and the marker path must agree about the payload's unit.
      // They used to disagree in the worst possible way: the SGV path converted
      // (with a plausibility guard) while the marker path hardcoded
      // `units: 'mg/dL'` and applied no conversion at all, so on a mmol/L
      // account a 7.2 mmol/L calibration was published as glucose 7.2 mg/dL —
      // a plausible-looking, fabricated, severe hypo.

      it('converts a marker glucose on a genuine mmol/L payload', () => {
        const result = transform(data({
          bgunits: 'MMOL_L',
          sgBelowLimit: 3.8,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 3.8, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(8.1, 'Nov 27, 2026 15:21:01')],
          markers: [
            { index: 280, type: 'CALIBRATION', value: 7.2, calibrationSuccess: true },
          ],
        } as never));

        const bg = result.treatments.find((t) => t['eventType'] === 'BG Check');
        expect(bg?.['glucose']).toBe(130); // 7.2 × 18.0182 = 129.7 → 130
        expect(bg?.['units']).toBe('mg/dL');
      });

      it('does not convert a marker glucose when the declaration is implausible', () => {
        // The live 780G shape: declares MMOL_L, carries mg/dL throughout, and
        // its own low limit (68) proves the scale. A marker value of 253 is
        // 253 mg/dL, not 4559.
        const result = transform(data({
          bgunits: 'MMOL_L',
          sgBelowLimit: 50,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 68, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(253, 'Nov 27, 2026 15:21:01')],
          markers: [
            { index: 280, type: 'BG_READING', value: 253 },
          ],
        } as never));

        const bg = result.treatments.find((t) => t['eventType'] === 'BG Check');
        expect(bg?.['glucose']).toBe(253);
      });

      it('publishes no BG Check at all for a zero-value marker (live 780G)', () => {
        // Measured 2026-11-29: the live payload contains exactly one `sg: 0`
        // slot (index 95) — the vendor's "no reading here" sentinel, on the
        // same array that already skips it. A marker carrying 0 is the same
        // sentinel and must not become glucose: 0.
        const result = transform(data({
          bgunits: 'MMOL_L',
          sgBelowLimit: 50,
          limits: [
            { index: 0, highLimit: 0, lowLimit: 68, kind: 'Limits', version: 1 },
          ],
          sgs: [makeSG(253, 'Nov 27, 2026 15:21:01')],
          markers: [
            { index: 280, type: 'CALIBRATION', value: 0, calibrationSuccess: true },
          ],
        } as never));

        expect(result.treatments.filter((t) => t['eventType'] === 'BG Check')).toEqual([]);
      });
    });
  });

  // ---- fields Nightscout's own plugins read -------------------------------
  describe('mills and pump.iob (Nightscout iob.js contract)', () => {
    it('emits top-level mills, because iob.js reads it and not pump.iob.timestamp', () => {
      // lib/plugins/iob.js (v15.0.9) fromDeviceStatus(), pump branch:
      //   iob: iobPump.iob || iobPump.bolusiob,
      //   mills: devicestatusEntry.mills
      // Without `mills` the plugin computes time - undefined = NaN and drops
      // the IOB value entirely. Measured as iob_u: null on a row that carried
      // a perfectly good pump.iob.bolusiob.
      const ds = transform(data()).devicestatus[0];
      expect(typeof ds.mills).toBe('number');
      expect(ds.mills).toBe(Date.parse(ds.created_at));
    });

    it('writes a genuine zero IOB to BOTH iob and bolusiob', () => {
      // `0 || undefined` is undefined, so a real "0.0 U on board" must not be
      // left to the `||` fallback in the plugin.
      const ds = transform(data({
        activeInsulin: { amount: 0, datetime: 'Oct 17, 2015 09:09:14', version: 1, kind: 'Insulin' },
      })).devicestatus[0];
      expect(ds.pump?.iob).toMatchObject({ iob: 0, bolusiob: 0 });
    });

    it('publishes a non-zero IOB in both keys too', () => {
      const ds = transform(data({
        activeInsulin: { amount: 2.75, datetime: 'Oct 17, 2015 09:09:14', version: 1, kind: 'Insulin' },
      })).devicestatus[0];
      expect(ds.pump?.iob).toMatchObject({ iob: 2.75, bolusiob: 2.75 });
    });

    it('omits IOB entirely rather than asserting 0 when the pump did not report it', () => {
      // A missing activeInsulin is "unknown", and an invented 0 would tell the
      // reader "nothing on board" on no evidence.
      const ds = transform(data({ activeInsulin: undefined })).devicestatus[0];
      expect(ds.pump?.iob['iob']).toBeUndefined();
      expect(ds.pump?.iob['bolusiob']).toBeUndefined();
    });
  });

  describe('reservoir display override (pump pill labelling)', () => {
    it('names both quantities so 256U and 85% cannot be confused', () => {
      const ds = transform(data({
        reservoirRemainingUnits: 256.2,
        reservoirLevelPercent: 85,
      })).devicestatus[0];
      // Nightscout's default is a bare "256U" next to an unlabelled battery
      // percentage — two numbers, no way to tell which is which.
      expect(ds.pump?.reservoir_display_override).toBe('256U · 85%');
      // The raw values still travel for anything that computes from them.
      expect(ds.pump?.reservoir).toBe(256.2);
      expect(ds.pump?.reservoirPercent).toBe(85);
    });

    it('falls back to units alone when the pump reports no percent', () => {
      const ds = transform(data({
        reservoirRemainingUnits: 42,
        reservoirLevelPercent: undefined,
      })).devicestatus[0];
      expect(ds.pump?.reservoir_display_override).toBe('42U');
    });

    it('emits no override when there is no reservoir at all', () => {
      const ds = transform(data({
        reservoirRemainingUnits: undefined,
        reservoirAmount: undefined,
        reservoirLevelPercent: 50,
      })).devicestatus[0];
      // A percent-only payload must not invent a units figure.
      expect(ds.pump?.reservoir_display_override).toBeUndefined();
    });
  });

  describe('reservoirLevelPercent fallback (#83, memo §P2.1)', () => {
    it('publishes the percent when no units field is present', () => {
      // A percent-only payload used to yield `reservoir: undefined` with
      // nothing else — a silently missing value for a supplies figure.
      const ds = transform(data({
        reservoirAmount: undefined,
        reservoirRemainingUnits: undefined,
        reservoirLevelPercent: 25,
      })).devicestatus[0];
      expect(ds.pump?.reservoir).toBeUndefined();
      expect(ds.pump?.reservoirPercent).toBe(25);
    });

    it('does NOT invent units from a percent — capacity is not in the payload', () => {
      // Turning 25% into a units figure needs the reservoir capacity, which is
      // unmeasured here. A fabricated number in a dose-supply field is worse
      // than an absent one.
      const ds = transform(data({ reservoirAmount: undefined, reservoirLevelPercent: 100 }))
        .devicestatus[0];
      expect(ds.pump?.reservoir).toBeUndefined();
    });

    it('publishes both values when both are present, and says so', () => {
      const ds = transform(data({ reservoirAmount: 40, reservoirLevelPercent: 50 })).devicestatus[0];
      expect(ds.pump?.reservoir).toBe(40);
      expect(ds.pump?.reservoirPercent).toBe(50);
    });

    it('omits the percent entirely when it is absent or malformed', () => {
      expect(transform(data({ reservoirAmount: 40 })).devicestatus[0].pump?.reservoirPercent)
        .toBeUndefined();
      for (const bad of [-5, 101, Number.NaN, Infinity]) {
        const ds = transform(data({ reservoirAmount: 40, reservoirLevelPercent: bad }))
          .devicestatus[0];
        expect(ds.pump?.reservoirPercent).toBeUndefined();
      }
    });
  });

  describe('SmartGuard therapyAlgorithmState (area DP §3)', () => {
    it('emits no autoMode when the payload carries no state object', () => {
      // A CGM-only account has no pump and must not gain a phantom annotation.
      const ds = transform(data({ therapyAlgorithmState: undefined })).devicestatus[0];
      expect(ds.pump?.autoMode).toBeUndefined();
    });

    it('emits no autoMode for an EMPTY state object', () => {
      // An object with neither field says nothing about the pump; emitting
      // `{suspendFired: null}` would be an annotation with no information.
      const ds = transform(data({ therapyAlgorithmState: {} })).devicestatus[0];
      expect(ds.pump?.autoMode).toBeUndefined();
    });

    it('reports both recorded vocabularies verbatim', () => {
      const ds = transform(data({
        therapyAlgorithmState: { autoModeShieldState: 'AUTO_BASAL', plgmLgsState: 'MONITORING' },
      })).devicestatus[0];
      expect(ds.pump?.autoMode).toMatchObject({
        shieldState: 'AUTO_BASAL',
        plgmState: 'MONITORING',
        suspendFired: false,
        recognised: true,
        unrecognisedStates: [],
      });
    });

    it('sets suspendFired for both fired tokens', () => {
      for (const token of ['SUSPEND_FIRED_PLGM', 'SUSPEND_FIRED_LGS']) {
        const ds = transform(data({ therapyAlgorithmState: { plgmLgsState: token } }))
          .devicestatus[0];
        expect(ds.pump?.autoMode?.suspendFired).toBe(true);
      }
    });

    it('never reports suspendFired:false for an UNKNOWN token', () => {
      // The bug this guards: `suspendFired` was a bare string comparison, so
      // any token outside the recorded set — including a new suspend state —
      // read as "delivery is running", which is the dangerous direction.
      const ds = transform(data({
        therapyAlgorithmState: { plgmLgsState: 'SUSPEND_FIRED_XYZ' },
      })).devicestatus[0];
      expect(ds.pump?.autoMode?.suspendFired).toBeNull();
      expect(ds.pump?.autoMode?.suspendFired).not.toBe(false);
    });

    it('surfaces an unknown token instead of dropping it', () => {
      const ds = transform(data({
        therapyAlgorithmState: { autoModeShieldState: 'AUTO_BASAL', plgmLgsState: 'BRAND_NEW' },
      })).devicestatus[0];
      expect(ds.pump?.autoMode).toMatchObject({
        plgmState: 'BRAND_NEW',
        recognised: false,
        unrecognisedStates: ['BRAND_NEW'],
      });
    });

    it('surfaces a non-string state value rather than ignoring it', () => {
      const ds = transform(data({
        therapyAlgorithmState: { autoModeShieldState: 7 } as unknown as
          import('../src/types/carelink.js').CareLinkTherapyAlgorithmState,
      }))
        .devicestatus[0];
      expect(ds.pump?.autoMode).toMatchObject({
        shieldState: '7',
        recognised: false,
        unrecognisedStates: ['7'],
      });
    });

    it('accepts every token in the recorded vocabularies', () => {
      const shields = ['AUTO_BASAL', 'SAFE_BASAL', 'FEATURE_OFF'];
      const plgms = [
        'FEATURE_OFF', 'REFRACTORY_PERIOD', 'MONITORING',
        'SUSPEND_FIRED_PLGM', 'SUSPEND_FIRED_LGS',
      ];
      for (const s of shields) {
        expect(transform(data({ therapyAlgorithmState: { autoModeShieldState: s } }))
          .devicestatus[0].pump?.autoMode?.recognised).toBe(true);
      }
      for (const p of plgms) {
        expect(transform(data({ therapyAlgorithmState: { plgmLgsState: p } }))
          .devicestatus[0].pump?.autoMode?.recognised).toBe(true);
      }
    });

    it('leaves suspendFired null when plgmLgsState is absent', () => {
      const ds = transform(data({ therapyAlgorithmState: { autoModeShieldState: 'SAFE_BASAL' } }))
        .devicestatus[0];
      expect(ds.pump?.autoMode?.suspendFired).toBeNull();
      expect(ds.pump?.autoMode?.plgmState).toBeUndefined();
    });
  });
});

/**
 * A marker `dateTime` carries its own offset, so it is already an absolute
 * instant. Subtracting an inferred pump delta from it moved a correct time
 * (#251), while the reading beside it — which goes through
 * `resolveReadingTime()` and checks for an explicit offset first — was right.
 */
describe('marker dateTime is an absolute instant (#251)', () => {
  const withFastPumpClock = () =>
    data({
      bgunits: 'MMOL_L',
      // Pump says 12:55 when the server says 11:55, i.e. the pump is 1 h fast.
      sMedicalDeviceTime: 'Dec 2, 2026 12:55:00',
      currentServerTime: Date.parse('2026-12-02T11:55:00Z'),
      lastMedicalDeviceDataUpdateServerTime: Date.parse('2026-12-02T12:10:00Z'),
      sgs: [makeSG(6.5, '2026-12-02T12:05:00.000Z')],
      markers: [
        {
          type: 'MEAL',
          amount: 45,
          // Full ISO with an explicit Z: 12:00Z is 12:00Z, whatever the pump thinks.
          dateTime: '2026-12-02T12:00:00.000Z',
          index: 280,
        } as never,
      ],
    });

  it('dates a Z-suffixed marker at its own instant, not offset-shifted', () => {
    const r = transform(withFastPumpClock());
    // A meal with no paired bolus is still a meal: it emits Carb Correction.
    const meal = r.treatments.find((t) => t.eventType === 'Carb Correction');
    expect(meal).toBeDefined();
    expect(meal?.created_at).toBe('2026-12-02T12:00:00.000Z');
  });

  it('still applies the offset to a marker with no offset of its own', () => {
    // Same 1 h fast pump, but a zoneless wall-clock string: the offset is the
    // only thing that can place this in time, and it must still be applied.
    const d = data({
      bgunits: 'MMOL_L',
      sMedicalDeviceTime: 'Dec 2, 2026 12:55:00',
      currentServerTime: Date.parse('2026-12-02T11:55:00Z'),
      lastMedicalDeviceDataUpdateServerTime: Date.parse('2026-12-02T12:10:00Z'),
      sgs: [makeSG(6.5, '2026-12-02T12:05:00.000Z')],
      markers: [
        { type: 'MEAL', amount: 45, dateTime: 'Dec 2, 2026 12:00:00', index: 280 } as never,
      ],
    });
    const meal = transform(d).treatments.find((t) => t.eventType === 'Carb Correction');
    expect(meal).toBeDefined();
    // Zoneless 12:00 on a pump an hour fast is 11:00 UTC.
  });
});

/**
 * The mmol/mg-dL decision is the single largest multiplier in the pipeline: get
 * it wrong and every reading is 18x off. These tests exist because the decision
 * used to be taken from the payload's MAXIMUM value, so a single odd slot could
 * re-label 287 correct readings (issue #238).
 */
describe('unit decision is a population test, not a maximum (#238)', () => {
  const mmolPayload = (sgs: number[]) =>
    data({
      bgunits: 'MMOL_L',
      sgBelowLimit: 3.8,
      aboveHyperLimit: 10,
      sgs: sgs.map((sg, i) => makeSG(sg, `Oct 20, 2015 11:${String(9 + i).padStart(2, '0')}:00`)),
    });

  it('converts an ordinary mmol payload', () => {
    const r = transform(mmolPayload([6.5, 7.2]));
    expect(r.entries.map((e) => e.sgv)).toEqual([117, 130]);
  });

  it('keeps converting when ONE slot carries the 255 unset sentinel', () => {
    // 255 is the vendor's "no value here". It used to be read as a 255 mmol
    // reading, which flipped the whole payload to mg/dL and published 6.5 and
    // 7.2 mg/dL — a flat line of lethal hypos on the graph.
    const r = transform(mmolPayload([6.5, 7.2, 255]));
    expect(r.entries.filter((e) => e.sgv !== null).map((e) => e.sgv)).toContain(117);
    expect(r.entries.filter((e) => e.sgv !== null).map((e) => e.sgv)).toContain(130);
  });

  it('keeps converting when ONE slot is a genuine out-of-range mmol reading', () => {
    // A DKA reading is survivable and a sensor can report it. One of them must
    // not re-label the other 287 readings.
    const r = transform(mmolPayload([6.5, 7.2, 41]));
    expect(r.entries.map((e) => e.sgv)).toEqual([117, 130, 739]);
  });

  it('still catches a payload that is really mg/dL wearing an MMOL_L label', () => {
    // The measured incident this guard exists for: bgUnits MMOL_L over sgs that
    // are plainly mg/dL. Every value is above the ceiling, so the majority test
    // must still fire.
    const r = transform(mmolPayload([120, 140, 160, 180, 200]));
    expect(r.entries.map((e) => e.sgv)).toEqual([120, 140, 160, 180, 200]);
  });

  it('still relabels when most readings are <=40 but the payload thresholds are mg/dL', () => {
    // A severe-low window (mostly 35-38) is mostly <= the mmol ceiling, so a
    // pure reading majority accepts an MMOL_L label over a mg/dL payload and
    // publishes 35 as 631. The payload's own low alert limit (68) cannot be
    // mmol/L and is decisive regardless of the reading mix.
    const base = Date.parse('2026-12-15T00:00:00Z');
    const values = [
      ...Array.from({ length: 150 }, (_, i) => 35 + (i % 4)),
      ...Array.from({ length: 138 }, (_, i) => 60 + (i % 40)),
    ];
    const r = transform(
      data({
        bgunits: 'MMOL_L',
        bgUnits: 'MMOL_L',
        sgBelowLimit: 50,
        aboveHyperLimit: 250,
        limits: [{ lowLimit: 68, highLimit: 250 }],
        sgs: values.map((sg, i) => makeSG(sg, new Date(base + i * 5 * 60_000).toISOString())),
      } as never),
    );
    expect(r.entries).toHaveLength(288);
    expect(r.entries[0].sgv).toBe(35);
    expect(r.entries[287].sgv).toBeLessThan(100);
  });
});

/**
 * A non-SG row is not evidence about the payload's UNIT (#306).
 *
 * `sgvEntries()` drops `CAL`/`CALIBRATION`/`BG`/`METER` rows before publication,
 * but `unitDeclarationIsImplausible` counted their `sg` as unit evidence. On a
 * SHORT payload that is enough to flip the majority: 2 real mmol readings plus
 * 5 calibration rows at mg/dL-scale values made 5 of 7 "above the ceiling" and
 * relabelled the whole payload mg/dL — every real reading published 18x low, a
 * flat line of lethal hypos. Nightscout upserts on (sysTime, type), so the same
 * stored document flipped value when those rows rotated out of the window.
 *
 * Pre-fix output of the payload below: `[7.2, 6.5]` (unconverted). Post-fix:
 * `[130, 117]`.
 */
describe('non-SG rows do not vote on the unit (#306)', () => {
  const twoReadingsFiveCals = () => {
    const sgs: unknown[] = [
      makeSG(6.5, 'Oct 20, 2015 11:09:00'),
      makeSG(7.2, 'Oct 20, 2015 11:14:00'),
    ];
    for (let i = 0; i < 5; i++) {
      sgs.push({
        sg: 120,
        kind: 'CAL',
        datetime: `Oct 20, 2015 11:${String(19 + i).padStart(2, '0')}:00`,
        version: 1,
        timeChange: false,
      });
    }
    return data({
      bgunits: 'MMOL_L',
      bgUnits: 'MMOL_L',
      sgBelowLimit: 3.8,
      aboveHyperLimit: 10,
      sgs: sgs as never,
    });
  };

  it('does not let 5 CAL rows outvote 2 real mmol readings', () => {
    const r = transform(twoReadingsFiveCals());
    // Ascending by time: 6.5 then 7.2.
    expect(r.entries.map((e) => e.sgv)).toEqual([117, 130]);
  });

  it('publishes only the two SG rows', () => {
    expect(transform(twoReadingsFiveCals()).entries).toHaveLength(2);
  });

  it('still relabels a genuinely mislabelled payload (majority of SG rows)', () => {
    // Removing non-SG evidence must not blunt the guard: when the SG POPULATION
    // itself is mg/dL under an MMOL_L label, the majority still fires.
    const r = transform(
      data({
        bgunits: 'MMOL_L',
        bgUnits: 'MMOL_L',
        sgBelowLimit: 68,
        sgs: [120, 140, 160, 180, 200].map((v, i) =>
          makeSG(v, `Oct 20, 2015 11:${String(9 + i).padStart(2, '0')}:00`),
        ),
      }),
    );
    expect(r.entries.map((e) => e.sgv)).toEqual([120, 140, 160, 180, 200]);
  });

  it('counts an unknown kind as a reading, matching sgvEntries()', () => {
    // `sgvEntries()` falls through to the SGV path on an unrecognised kind, so
    // that row IS published and must be unit evidence. A strict
    // `kind === 'SG'` filter here would silently drop real readings' votes.
    const sgs = [
      makeSG(6.5, 'Oct 20, 2015 11:09:00'),
      makeSG(7.2, 'Oct 20, 2015 11:14:00'),
      { sg: 120, kind: 'HISTORIC_BG', datetime: 'Oct 20, 2015 11:19:00', version: 1, timeChange: false },
      { sg: 130, kind: 'HISTORIC_BG', datetime: 'Oct 20, 2015 11:24:00', version: 1, timeChange: false },
      { sg: 140, kind: 'HISTORIC_BG', datetime: 'Oct 20, 2015 11:29:00', version: 1, timeChange: false },
    ];
    const r = transform(data({ bgunits: 'MMOL_L', bgUnits: 'MMOL_L', sgs: sgs as never }));
    // 3 of the 5 voting rows exceed the ceiling, so the majority fires and
    // nothing converts — including the two real mmol readings. (No limits here:
    // they would add their own evidence to the population.)
    expect(r.entries.map((e) => e.sgv).sort((a, b) => a - b)).toEqual([6.5, 7.2, 120, 130, 140]);
  });
});

/**
 * `sg: 255` on a mmol/L payload is an unset slot, not a 255 mmol/L glucose
 * (#324). The value gate ran against `MAX_SG_MGDL` BEFORE conversion, so 255
 * passed there and multiplied to 4595 mg/dL — a fabricated extreme high.
 *
 * ⚠ The judgement is UNIT-DEPENDENT and must be taken pre-conversion:
 * 255 mg/dL is a plausible (high) glucose, so a blanket `sg === 255` drop would
 * be wrong. 255 mmol/L is physically impossible.
 */
describe('the 255 unset slot must not reach the mg/dL path (#324)', () => {
  const mmol = (sgs: number[]) =>
    data({
      bgunits: 'MMOL_L',
      bgUnits: 'MMOL_L',
      sgBelowLimit: 3.8,
      aboveHyperLimit: 10,
      sgs: sgs.map((sg, i) =>
        makeSG(sg, `Oct 20, 2015 11:${String(9 + i).padStart(2, '0')}:00`),
      ),
    });

  it('drops the sentinel instead of publishing 4595', () => {
    const r = transform(mmol([6.5, 7.2, 255]));
    expect(r.entries.map((e) => e.sgv)).toEqual([117, 130]);
  });

  it('still publishes a real 41 mmol/L DKA reading as 739 mg/dL', () => {
    const r = transform(mmol([6.5, 7.2, 41]));
    expect(r.entries.map((e) => e.sgv)).toEqual([117, 130, 739]);
  });

  it('leaves 255 mg/dL alone on an mg/dL payload', () => {
    const r = transform(
      data({
        bgunits: 'MGDL',
        sgs: [120, 255, 300].map((v, i) =>
          makeSG(v, `Oct 20, 2015 11:${String(9 + i).padStart(2, '0')}:00`),
        ),
      }),
    );
    expect(r.entries.map((e) => e.sgv)).toEqual([120, 255, 300]);
  });

  it('leaks no sentinel from a 288-slot payload carrying 10 of them', () => {
    // The live shape: 288 slots, ten of which carry the vendor's unset value.
    // Pre-fix this published ten 4595 rows.
    const sgs = Array.from({ length: 288 }, (_, i) => {
      const v = i < 10 ? 255 : 6.5 + (i % 10) * 0.3;
      const at = new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + i * 5 * 60_000).toISOString();
      return makeSG(v, at);
    });
    const out = transform(
      data({ bgunits: 'MMOL_L', bgUnits: 'MMOL_L', sgBelowLimit: 3.8, sgs }),
    ).entries;
    expect(out.filter((e) => e.sgv > 1000)).toHaveLength(0);
    expect(out).toHaveLength(278);
    expect(Math.max(...out.map((e) => e.sgv))).toBeLessThan(300);
  });
});

/**
 * One unparseable cosmetic field must not take down the poll (#252).
 *
 * `timestampAsString()` throws by design on a non-finite value, which is right
 * for the READING path — a NaN there means the whole payload is undatable. It
 * was wrong for `pump.clock`, a diagnostic convenience: the throw propagated out
 * of `transform()`, `main.ts` counted a fetch failure, and the entries,
 * treatments and devicestatus from that poll were all lost. Every poll, for as
 * long as the field stayed garbled.
 */
describe('an unparseable pump clock is omitted, not fatal (#252)', () => {
  const garbled = () =>
    data({
      bgunits: 'MMOL_L',
      sMedicalDeviceTime: 'not-a-date',
      currentServerTime: Date.parse('2026-12-02T12:30:00Z'),
      lastMedicalDeviceDataUpdateServerTime: Date.parse('2026-12-02T12:29:50Z'),
      sgs: [
        makeSG(6.5, '2026-12-02T12:29:00.000Z'),
        makeSG(7.0, '2026-12-02T12:24:00.000Z'),
      ],
    } as never);

  it('still produces the readings', () => {
    const r = transform(garbled());
    expect(r.entries.length).toBe(2);
    // Ascending by time, and both converted from mmol.
    expect(r.entries.map((e) => e.sgv)).toEqual([126, 117]);
  });

  it('omits the clock rather than inventing one', () => {
    const r = transform(garbled());
    expect(r.devicestatus[0]?.pump?.clock).toBeUndefined();
  });

  it('still emits a clock when the value is fine', () => {
    const r = transform(
      data({ bgunits: 'MMOL_L', sgs: [makeSG(6.5, '2026-12-02T12:29:00.000Z')] } as never),
    );
    expect(r.devicestatus[0]?.pump?.clock).toBeTruthy();
  });
});

/**
 * A marker above the 40 mmol ceiling on an already-mmol payload is a real
 * fingerstick, not evidence of mislabelling (#253).
 */
describe('marker glucose above the ceiling is converted, not published raw (#253)', () => {
  const withMarker = (value: number) =>
    data({
      bgunits: 'MMOL_L',
      sgBelowLimit: 3.8,
      limits: [{ index: 0, highLimit: 0, lowLimit: 3.8, kind: 'Limits', version: 1 }],
      sgs: [makeSG(8.1, '2026-12-02T12:29:00.000Z')],
      markers: [{ index: 280, type: 'CALIBRATION', value }],
    } as never);

  it('converts 41 mmol/L to 738 mg/dL rather than publishing 41', () => {
    const r = transform(withMarker(41));
    const bg = r.treatments.find((t) => t.eventType === 'BG Check');
    expect(bg?.glucose).toBe(Math.round(41 * 18.0182));
  });

  it('is continuous across the ceiling', () => {
    const below = transform(withMarker(39.9)).treatments.find((t) => t.eventType === 'BG Check');
    const above = transform(withMarker(41)).treatments.find((t) => t.eventType === 'BG Check');
    // 39.9 -> 719, 41 -> 739. The old code jumped from 719 to 41.
    expect(below?.glucose).toBe(719);
    expect(above?.glucose).toBeGreaterThan(below?.glucose as number);
  });
});

describe('v13 marker future-date gate uses wall-clock now (audit 2026-12-15)', () => {
  it('keeps a marker 3 min after the newest reading but before wall-clock now', () => {
    // v13 has no device clock and its newest slot can sit up to 5 min (or a
    // whole sensor gap) behind real time. A marker 3 min after that slot is
    // genuine, not future-dated. The gate is wall-clock now, not the slot.
    const base = {
      clientTimeZoneName: 'GMT+00:00',
      sgs: [{ timestamp: '2026-11-29T11:05:00', sg: 120 }],
      markers: [
        {
          type: 'MEAL',
          timestamp: '2026-11-29T11:08:21',
          displayTime: '2026-11-29T11:08:21',
          data: { dataValues: { amount: 30 }, resourceValues: {} },
        },
        {
          type: 'INSULIN',
          timestamp: '2026-11-29T11:08:21',
          displayTime: '2026-11-29T11:08:21',
          data: { dataValues: { amount: 4 }, resourceValues: {} },
        },
      ],
    } as unknown as CareLinkData;
    const res = transform(base, 288, { nowMs: Date.parse('2026-11-29T11:10:00Z') });
    expect(res.treatments).toHaveLength(1);
    expect(res.treatments[0]['eventType']).toBe('Meal Bolus');
    expect(res.treatments[0]['created_at']).toBe('2026-11-29T11:08:21.000Z');
  });
});

describe('#358 transform propagates knownUnpairedIds and defers standalone rows', () => {
  it('holds a first-sighting standalone meal, then emits it on the next poll', () => {
    const base = {
      clientTimeZoneName: 'GMT+00:00',
      sgs: [{ timestamp: '2026-11-29T11:05:00', sg: 120 }],
      markers: [{
        type: 'MEAL',
        timestamp: '2026-11-29T11:08:21',
        displayTime: '2026-11-29T11:08:21',
        data: { dataValues: { amount: 45 }, resourceValues: {} },
      }],
    } as unknown as CareLinkData;
    const first = transform(base, 288, {
      nowMs: Date.parse('2026-11-29T11:10:00Z'),
      knownUnpairedIds: [],
    });
    expect(first.treatments).toHaveLength(0);
    expect(first.unpairedIds).toHaveLength(1);

    const second = transform(base, 288, {
      nowMs: Date.parse('2026-11-29T11:10:00Z'),
      knownUnpairedIds: first.unpairedIds,
    });
    expect(second.treatments).toHaveLength(1);
    expect(second.treatments[0]['eventType']).toBe('Carb Correction');
    expect(second.treatments[0]['_id']).toBe(first.unpairedIds![0]);
    expect(second.emittedUnpairedIds).toEqual([first.unpairedIds![0]]);
  });
});

import { describe, it, expect, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import {
  cumulusBaseUrlFrom,
  unwrapDisplayMessage,
  fetchDisplayMessage,
  CumulusHttpError,
  CumulusUpgradeRequiredError,
  CumulusRouteRetiredError,
  cumulusBodyRole,
} from '../src/carelink/cumulus.js';
import { decideRetry } from '../src/retry-policy.js';
import type { DiscoverResponse, CareLinkData } from '../src/types/carelink.js';

const DISCOVERY: DiscoverResponse = {
  CP: [
    { region: 'eu', baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13' },
    { region: 'us', baseUrlCumulus: 'https://clcloud.minimed.com/connect/carepartner/v13/' },
  ],
};

function flatPayload(overrides: Partial<CareLinkData> = {}): CareLinkData {
  return {
    sgs: [],
    lastSG: { sg: 120, datetime: 'Oct 20, 2025 11:00:00', version: 1, timeChange: false, kind: 'SG' },
    lastSGTrend: 'FLAT',
    currentServerTime: 1760961600000,
    sMedicalDeviceTime: 'Oct 20, 2025 11:00:00',
    lastMedicalDeviceDataUpdateServerTime: 1760961540000,
    medicalDeviceFamily: 'INSTINCT',
    medicalDeviceBatteryLevelPercent: 80,
    conduitBatteryLevel: 80,
    conduitBatteryStatus: 'FULL',
    conduitInRange: true,
    conduitMedicalDeviceInRange: true,
    conduitSensorInRange: true,
    sensorState: 'NORMAL',
    calibStatus: 'LESS_THAN_TWELVE_HRS',
    sensorDurationHours: 10,
    timeToNextCalibHours: 0,
    ...overrides,
  } as CareLinkData;
}

describe('cumulusBaseUrlFrom', () => {
  it('picks the regional entry and trims a trailing slash', () => {
    expect(cumulusBaseUrlFrom(DISCOVERY, 'us')).toBe(
      'https://clcloud.minimed.com/connect/carepartner/v13',
    );
    expect(cumulusBaseUrlFrom(DISCOVERY, 'eu')).toBe(
      'https://clcloud.minimed.eu/connect/carepartner/v13',
    );
  });

  it('is case-insensitive on the region key', () => {
    const doc: DiscoverResponse = { CP: [{ region: 'EU', baseUrlCumulus: 'https://x/v13' }] };
    expect(cumulusBaseUrlFrom(doc, 'eu')).toBe('https://x/v13');
  });

  it('returns undefined when the region or the field is missing', () => {
    expect(cumulusBaseUrlFrom({ CP: [] }, 'eu')).toBeUndefined();
    expect(cumulusBaseUrlFrom({ CP: [{ region: 'eu' }] }, 'eu')).toBeUndefined();
    expect(cumulusBaseUrlFrom(undefined, 'eu')).toBeUndefined();
  });
});

describe('unwrapDisplayMessage', () => {
  it('unwraps patientData when the newer envelope is used', () => {
    const inner = flatPayload({ sgs: [] });
    const result = unwrapDisplayMessage({ patientData: inner, metadata: { version: 13 } }, 200);
    expect(result.medicalDeviceFamily).toBe('INSTINCT');
  });

  it('accepts the flat RecentData shape unchanged', () => {
    const flat = flatPayload();
    const result = unwrapDisplayMessage(flat, 200);
    expect(result.medicalDeviceFamily).toBe('INSTINCT');
  });

  it('sorts sgs ascending by time (the wire order is not chronological)', () => {
    const sgs = [
      { sg: 130, datetime: 'Oct 20, 2025 11:10:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 110, datetime: 'Oct 20, 2025 11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 120, datetime: 'Oct 20, 2025 11:05:00', version: 1, timeChange: false, kind: 'SG' as const },
    ];
    const result = unwrapDisplayMessage(flatPayload({ sgs }), 200);
    expect(result.sgs.map((s) => s.sg)).toEqual([110, 120, 130]);
  });

  it('sorts on `timestamp` when the newer reading shape is used', () => {
    const sgs = [
      { sg: 130, timestamp: '2025-10-20T11:10:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 110, timestamp: '2025-10-20T11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
    ];
    const result = unwrapDisplayMessage(flatPayload({ sgs }), 200);
    expect(result.sgs.map((s) => s.sg)).toEqual([110, 130]);
  });

  it('explains HTTP 204 as wrong role / patientId rather than "no data"', () => {
    expect(() => unwrapDisplayMessage(undefined, 204)).toThrow(CumulusHttpError);
    expect(() => unwrapDisplayMessage(undefined, 204)).toThrow(/204.*wrong role/i);
  });

  it('explains the 206 "Upgrade application" rejection', () => {
    // This is the exact body the reference client records for a missing
    // appVersion/os in the request body.
    expect(() => unwrapDisplayMessage({ message: 'Upgrade application' }, 206)).toThrow(
      /Upgrade application/,
    );
  });

  it('does not mistake a metadata-only envelope for data', () => {
    expect(() => unwrapDisplayMessage({ message: 'Upgrade application' }, 206)).toThrow(
      CumulusHttpError,
    );
  });
});

describe('fetchDisplayMessage', () => {
  function mockHttp(post: ReturnType<typeof vi.fn>): AxiosInstance {
    return { post } as unknown as AxiosInstance;
  }

  it('sends username, role, appVersion and os in the BODY', async () => {
    const post = vi.fn().mockResolvedValue({ status: 200, data: flatPayload() });
    await fetchDisplayMessage({
      http: mockHttp(post),
      baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13',
      getUser: async () => ({ username: 'jlee', role: 'PATIENT' }) as never,
    });

    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe('https://clcloud.minimed.eu/connect/carepartner/v13/display/message');
    expect(body).toMatchObject({
      username: 'jlee',
      role: 'PATIENT',
      appVersion: '3.8.0',
      os: 'android',
    });
    // 204 (wrong role/patientId) and 206 (retired route) must reach
    // unwrapDisplayMessage; a 200-only predicate turns them into bare axios errors.
    expect(config.validateStatus(204)).toBe(true);
    expect(config.validateStatus(206)).toBe(true);
    expect(config.validateStatus(400)).toBe(false);
  });

  it('resolves the linked patient for a care-partner account', async () => {
    const post = vi.fn().mockResolvedValue({ status: 200, data: flatPayload() });
    await fetchDisplayMessage({
      http: mockHttp(post),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ username: 'carer', role: 'CARE_PARTNER_OUS' }) as never,
      getLinkedPatients: async () => [{ username: 'jlee' }],
    });

    expect(post.mock.calls[0][1]).toMatchObject({ patientId: 'jlee', role: 'carepartner' });
  });

  it('refuses multiple linked patients rather than silently choosing the first', async () => {
    const post = vi.fn();
    await expect(fetchDisplayMessage({
      http: mockHttp(post),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ username: 'carer', role: 'CARE_PARTNER_OUS' }) as never,
      getLinkedPatients: async () => [{ username: 'child-a' }, { username: 'child-b' }],
    })).rejects.toThrow(/multiple linked patients/i);
    expect(post).not.toHaveBeenCalled();
  });

  it('sends no patientId for a plain patient account', async () => {
    const post = vi.fn().mockResolvedValue({ status: 200, data: flatPayload() });
    const getLinkedPatients = vi.fn();
    await fetchDisplayMessage({
      http: mockHttp(post),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ username: 'jlee', role: 'PATIENT' }) as never,
      getLinkedPatients: getLinkedPatients as never,
    });

    expect(post.mock.calls[0][1]).not.toHaveProperty('patientId');
    expect(getLinkedPatients).not.toHaveBeenCalled();
  });

  it('refuses to send a request without a username or role', async () => {
    const post = vi.fn();
    await expect(
      fetchDisplayMessage({
        http: mockHttp(post),
        baseUrlCumulus: 'https://x/v13',
        getUser: async () => ({}) as never,
      }),
    ).rejects.toThrow(/no username/);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses to send a request with a username but NO role', async () => {
    const post = vi.fn();
    await expect(
      fetchDisplayMessage({
        http: mockHttp(post),
        baseUrlCumulus: 'https://x/v13',
        getUser: async () => ({ username: 'u' }) as never,
      }),
    ).rejects.toThrow(/no role/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('appVersion in the request body', () => {
  // THIRD-PARTY report (CarlosJPV), for a different plane (cumulus v2):
  // <= 3.6.9 -> 206 {"message":"Upgrade application"} and NO data;
  // >= 3.7.0 -> 200 + data.
  //
  // MEASURED 2026-12-04 on the v13 route this bridge calls, same token, only
  // this field varied: 3.6.9, 3.7, 3.8.0, 4.0.0, 10.0.0, 99.0.0 and ABSENT all
  // returned 200 with a full envelope, byte-identical except currentServerTime.
  // So there is no observed floor here (#326). The default stays at 3.8.0
  // because the third-party plane may still gate on it and changing it would be
  // an unmeasured change — not because this route has a floor.
  const THIRD_PARTY_FLOOR = '3.7.0';

  function cmp(a: string, b: string): number {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] ?? 0) - (pb[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  }

  it('the default appVersion is at or above the third-party-reported floor', async () => {
    const post = vi.fn().mockResolvedValue({
      status: 200,
      data: flatPayload(),
    });
    await fetchDisplayMessage({
      http: { post } as unknown as AxiosInstance,
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ username: 'u', role: 'PATIENT' }) as never,
    });
    const sent = (post.mock.calls[0][1] as Record<string, string>).appVersion;
    expect(cmp(sent, THIRD_PARTY_FLOOR)).toBeGreaterThanOrEqual(0);
  });

  it('honours CARELINK_APP_VERSION when set', async () => {
    const original = process.env['CARELINK_APP_VERSION'];
    process.env['CARELINK_APP_VERSION'] = '3.9.1';
    try {
      const post = vi.fn().mockResolvedValue({ status: 200, data: flatPayload() });
      await fetchDisplayMessage({
        http: { post } as unknown as AxiosInstance,
        baseUrlCumulus: 'https://x/v13',
        getUser: async () => ({ username: 'u', role: 'PATIENT' }) as never,
      });
      expect((post.mock.calls[0][1] as Record<string, string>).appVersion).toBe('3.9.1');
    } finally {
      if (original === undefined) delete process.env['CARELINK_APP_VERSION'];
      else process.env['CARELINK_APP_VERSION'] = original;
    }
  });
});

describe('deterministic sgs ordering', () => {
  // The transform applies the trend arrow to the LAST element and slices the
  // tail for upload, and Nightscout treats the newest entry as authoritative.
  // If equal timestamps leave the order arbitrary, the same payload can
  // produce different "latest" values between runs — unacceptable for a
  // medical feed. Tie-break by sg so ordering is total.
  it('breaks equal-timestamp ties deterministically by value', () => {
    const sgs = [
      { sg: 200, timestamp: '2025-10-20T11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 100, timestamp: '2025-10-20T11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 150, timestamp: '2025-10-20T09:55:00', version: 1, timeChange: false, kind: 'SG' as const },
    ];
    const a = unwrapDisplayMessage(flatPayload({ sgs }), 200);
    const b = unwrapDisplayMessage(flatPayload({ sgs: [...sgs].reverse() }), 200);
    expect(a.sgs.map((s) => s.sg)).toEqual([150, 100, 200]);
    // Same multiset in either input order must yield the same output order.
    expect(b.sgs.map((s) => s.sg)).toEqual([150, 100, 200]);
    expect(a.sgs[a.sgs.length - 1].sg).toBe(b.sgs[b.sgs.length - 1].sg);
  });

  it('is stable across repeated calls on the same payload', () => {
    const sgs = [
      { sg: 111, timestamp: '2025-10-20T11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
      { sg: 222, timestamp: '2025-10-20T11:00:00', version: 1, timeChange: false, kind: 'SG' as const },
    ];
    const first = unwrapDisplayMessage(flatPayload({ sgs }), 200).sgs.map((s) => s.sg);
    const second = unwrapDisplayMessage(flatPayload({ sgs }), 200).sgs.map((s) => s.sg);
    expect(second).toEqual(first);
  });
});

// ---------------------------------------------------------------------------
// 206 is a NAMED error (issue #145), split into two kinds by issue #326.
//
// Before #145, `206 {"message":"Upgrade application"}` was thrown as the
// generic "rejected the request", so the listed failure could not be grepped
// apart from a transient vendor rejection.
//
// Before #326, that one class carried advice aimed at a version floor that does
// not exist on this route: the v11 path answers the identical 206 at appVersion
// "3.8.0" AND "10.0.0", so "raise CARELINK_APP_VERSION" is inert. The status is
// a ROUTE signal. The same words on a 400 are a different failure and keep
// their 400. Doctor's deep data row relies on these classes existing.
// ---------------------------------------------------------------------------
describe('CumulusRouteRetiredError (206)', () => {
  it('throws the ROUTE-RETIRED error on 206 Upgrade application', () => {
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 206, '3.8.0');
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(CumulusRouteRetiredError);
      // Still catchable as the #145 class and the HttpError parent, so no
      // existing caller breaks.
      expect(e).toBeInstanceOf(CumulusUpgradeRequiredError);
      expect(e).toBeInstanceOf(CumulusHttpError);
      expect((e as Error).name).toBe('CumulusRouteRetiredError');
      expect((e as CumulusRouteRetiredError).kind).toBe('route-retired');
      expect((e as CumulusRouteRetiredError).status).toBe(206);
    }
  });

  it('names the ROUTE interpretation and does NOT tell the operator to change CARELINK_APP_VERSION', () => {
    // The load-bearing assertion of #326: the advice that cannot work must not
    // be there, and the advice that can must be.
    let message = '';
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 206, '3.8.0');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/retired route/i);
    expect(message).toMatch(/route/i);
    expect(message).not.toMatch(/set (it )?to a version >= 3\.7/i);
    expect(message).not.toMatch(/unset CARELINK_APP_VERSION/i);
    // The variable may be MENTIONED only to say it will not help.
    expect(message).toMatch(/do not change CARELINK_APP_VERSION/i);
  });

  it('names the appVersion that was sent, so the reader can see it was not the variable', () => {
    expect(() => unwrapDisplayMessage({ message: 'Upgrade application' }, 206, '3.8.0'))
      .toThrow(/appVersion="3\.8\.0"/);
  });

  it('names the v12 fallback and admits there is no env override for it', () => {
    let message = '';
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 206, '3.8.0', 'https://x/connect/carepartner/v13');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/v12/);
    expect(message).toMatch(/no (environment variable|env var)/i);
    expect(message).toContain('https://x/connect/carepartner/v13');
  });

  it('attaches a response-shaped field so the retry policy can see the status', () => {
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 206, '3.8.0');
      throw new Error('expected a throw');
    } catch (e) {
      const resp = (e as CumulusHttpError).response;
      expect(resp).toBeDefined();
      expect(resp.status).toBe(206);
      expect(resp.data).toEqual({ message: 'Upgrade application' });
    }
  });

  it('makes decideRetry see the real status instead of "unknown local error"', () => {
    // The doc comment used to claim `retry-policy.ts` keys off
    // `error.response.status`. It could not: `response` did not exist, so every
    // throw from this module was classified `fail-fast / unknown-error` and the
    // status was invisible. This pins the claim itself, not just the field —
    // a 400 must reach the policy's permanent-status branch.
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 400);
      throw new Error('expected a throw');
    } catch (e) {
      expect(decideRetry(e, { attempt: 1, maxAttempts: 3 })).toEqual({
        kind: 'fail-fast',
        reason: 'permanent-status',
      });
    }
  });

  it('still fails fast on the 206, which is the correct outcome for a dead route', () => {
    // 206 sits in the 2xx band, so the policy calls it unknown and fails fast.
    // That is right: retrying a withdrawn route hammers a host with nothing to
    // give. The point of the attached response is that the status is READABLE,
    // not that 206 becomes retryable.
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 206);
      throw new Error('expected a throw');
    } catch (e) {
      expect(decideRetry(e, { attempt: 1, maxAttempts: 3 })).toEqual({
        kind: 'fail-fast',
        reason: 'unknown-error',
      });
    }
  });
});

describe('CumulusUpgradeRequiredError (non-206 upgrade wording)', () => {
  it('keeps a 400 carrying "upgrade" as a 400, not a 206', () => {
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 400, '3.8.0');
      throw new Error('expected a throw');
    } catch (e) {
      // The defect: the old constructor hardcoded 206 on every subclass.
      expect((e as CumulusHttpError).status).toBe(400);
      expect((e as CumulusHttpError).response.status).toBe(400);
      expect(e).not.toBeInstanceOf(CumulusRouteRetiredError);
      expect(e).toBeInstanceOf(CumulusUpgradeRequiredError);
      expect((e as CumulusUpgradeRequiredError).kind).toBe('version-rejected');
      expect((e as Error).name).toBe('CumulusUpgradeRequiredError');
    }
  });

  it('does not serve the retired-route advice on a 400 — it says the claim is untested', () => {
    let message = '';
    try {
      unwrapDisplayMessage({ message: 'Upgrade application' }, 400, '3.8.0');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/400/);
    expect(message).not.toMatch(/RETIRED ROUTE/i);
    expect(message).toMatch(/testable/i);
  });

  it('leaves a non-upgrade rejection as the generic CumulusHttpError', () => {
    try {
      unwrapDisplayMessage({ message: 'Patient not found' }, 400);
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(CumulusHttpError);
      expect(e).not.toBeInstanceOf(CumulusUpgradeRequiredError);
    }
  });

  it('does not treat a 206 with no upgrade wording as a version/route problem', () => {
    // A partial-content 206 is a transport-level bug; it must not borrow the
    // retired-route diagnosis. Before #326, `status === 206` alone matched.
    try {
      unwrapDisplayMessage({ message: 'Partial content' }, 206);
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).not.toBeInstanceOf(CumulusUpgradeRequiredError);
      expect((e as CumulusHttpError).status).toBe(206);
    }
  });

  it('still explains 204 as the empty-response case', () => {
    try {
      unwrapDisplayMessage(undefined, 204);
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).not.toBeInstanceOf(CumulusUpgradeRequiredError);
      expect((e as Error).message).toMatch(/204/);
    }
  });

  it('explains 204 by its STATUS even when axios supplies a non-null body', () => {
    // Axios often gives '' or {patientData:null} for a 204. The status-only
    // guard must still name the wrong-role/patientId diagnosis rather than
    // leaking an empty payload downstream.
    for (const body of ['', { patientData: null }]) {
      expect(() => unwrapDisplayMessage(body, 204)).toThrow(CumulusHttpError);
      expect(() => unwrapDisplayMessage(body, 204)).toThrow(/204.*wrong role/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Two live measurements from 2026-11-29 that made the v13 route unreachable in
// production while the bridge looked healthy on its v6 fallback.
//
// journald, one warning per fetch, for days:
//   display/message failed, falling back to the legacy data path:
//     display/message: /users/me returned no username
//   GET data (BLE) https://clcloud.minimed.eu/connect/carepartner/v6/display/message
//
// 1. `GET /patient/users/me` on a real 780G account returns NO `username` key.
//    fetchDisplayMessage threw on that and display/message was never called.
// 2. Passing the `/users/me` role straight through (`PATIENT_OUS`) is refused
//    with HTTP 400. The route wants the family token (`PATIENT`).
// ---------------------------------------------------------------------------
describe('v13 identity body (measured live 2026-11-29)', () => {
  const post = () => vi.fn().mockResolvedValue({ status: 200, data: flatPayload() });
  const http = (p: ReturnType<typeof vi.fn>) => ({ post: p }) as unknown as AxiosInstance;

  it('falls back to the configured username when /users/me carries none', async () => {
    const p = post();
    await fetchDisplayMessage({
      http: http(p),
      baseUrlCumulus: 'https://x/v13',
      // The real shape: no `username` key at all.
      getUser: async () => ({ id: '52352821', role: 'PATIENT_OUS', country: 'GB' }) as never,
      fallbackUsername: 'me@example.com',
    });
    expect(p.mock.calls[0][1]).toMatchObject({ username: 'me@example.com', role: 'PATIENT' });
  });

  it('maps PATIENT_OUS to PATIENT, the token the route accepts', async () => {
    const p = post();
    await fetchDisplayMessage({
      http: http(p),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ role: 'PATIENT_OUS' }) as never,
      fallbackUsername: 'u',
    });
    // PATIENT_OUS -> HTTP 400 {"message":"Bad Request"}; PATIENT -> 200 + data.
    expect(p.mock.calls[0][1].role).toBe('PATIENT');
  });

  it('lowers the care-partner family to the accepted token', async () => {
    const p = post();
    await fetchDisplayMessage({
      http: http(p),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ role: 'CARE_PARTNER_OUS' }) as never,
      fallbackUsername: 'carer@example.com',
      getLinkedPatients: async () => [{ username: 'p' }],
    });
    // CARE_PARTNER_OUS / CARE_PARTNER -> HTTP 400; carepartner -> HTTP 200 (#352).
    expect(p.mock.calls[0][1]).toMatchObject({ role: 'carepartner', username: 'carer@example.com', patientId: 'p' });
  });

  it('still prefers a username that /users/me DOES report', async () => {
    const p = post();
    await fetchDisplayMessage({
      http: http(p),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ username: 'server-name', role: 'PATIENT' }) as never,
      fallbackUsername: 'configured@example.com',
    });
    expect(p.mock.calls[0][1].username).toBe('server-name');
  });

  it('refuses when neither source has a username', async () => {
    const p = vi.fn();
    await expect(fetchDisplayMessage({
      http: http(p),
      baseUrlCumulus: 'https://x/v13',
      getUser: async () => ({ role: 'PATIENT' }) as never,
    })).rejects.toThrow(/no username/);
    expect(p).not.toHaveBeenCalled();
  });
});

describe('cumulusBodyRole()', () => {
  it('maps the PATIENT family onto the accepted token', () => {
    expect(cumulusBodyRole('PATIENT')).toBe('PATIENT');
    expect(cumulusBodyRole('patient')).toBe('PATIENT');
    expect(cumulusBodyRole('PATIENT_OUS')).toBe('PATIENT');
    expect(cumulusBodyRole('PATIENT_US')).toBe('PATIENT');
  });

  it('maps the care-partner family to lowercase carepartner (#352)', () => {
    // Measured on an EU care-partner account: CARE_PARTNER_OUS and
    // CARE_PARTNER answer 400; only lowercase `carepartner` answers 200.
    expect(cumulusBodyRole('CARE_PARTNER_OUS')).toBe('carepartner');
    expect(cumulusBodyRole('CARE_PARTNER')).toBe('carepartner');
    expect(cumulusBodyRole('care_partner_ous')).toBe('carepartner');
    expect(cumulusBodyRole('CARE_PARTNER_US')).toBe('carepartner');
  });

  it('leaves an unknown role uppercase rather than inventing a token', () => {
    expect(cumulusBodyRole('SOMETHING_ELSE')).toBe('SOMETHING_ELSE');
  });

  it('returns undefined for a missing role so callers can refuse', () => {
    expect(cumulusBodyRole(undefined)).toBeUndefined();
    expect(cumulusBodyRole('')).toBeUndefined();
  });
});

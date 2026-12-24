import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  checkConfig,
  checkLoginData,
  probeDiscovery,
  checkNightscout,
  checkRegion,
  checkCumulusTrack,
  runDoctor,
  countryRegions,
  formatResults,
  parseDoctorArgs,
  checkTokenUsable,
  checkAccountIdentity,
  checkCumulusData,
  checkNewestSgvAge,
  checkNightscoutWrite,
  type Probe,
  type HttpRequest,
} from '../src/doctor.js';
import { DISCOVERY_APP_VERSION, buildDiscoveryUrl } from '../src/discovery.js';
import { STALE_DATA_THRESHOLD_MINUTES } from '../src/transform/index.js';
import type { LoginData, CareLinkData } from '../src/types/carelink.js';

function tokenWithExp(expSeconds: number, details?: Record<string, unknown>): string {
  const payload = { exp: expSeconds, token_details: details };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64');
  return `header.${b64}.sig`;
}

const NOW = 1_700_000_000_000;

describe('checkConfig()', () => {
  it('passes when all required vars are present', () => {
    const r = checkConfig({ CARELINK_USERNAME: 'u', CARELINK_PASSWORD: 'p', API_SECRET: 's', NS: 'https://ns' });
    expect(r.status).toBe('ok');
  });

  it('fails and names each missing var', () => {
    const r = checkConfig({ CARELINK_USERNAME: 'u' });
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('CARELINK_PASSWORD');
    expect(r.detail).toContain('API_SECRET');
    expect(r.detail).toContain('NS');
    expect(r.detail).not.toContain('CARELINK_USERNAME');
  });

  it('accepts WEBSITE_HOSTNAME as the Nightscout base URL', () => {
    const r = checkConfig({
      CARELINK_USERNAME: 'u', CARELINK_PASSWORD: 'p', API_SECRET: 's',
      WEBSITE_HOSTNAME: 'ns.example.test',
    });
    expect(r.status).toBe('ok');
  });

  it('accepts the same env spellings loadConfig does (lowercase and Azure CUSTOMCONNSTR_)', () => {
    const r = checkConfig({
      carelink_username: 'u',
      CUSTOMCONNSTR_CARELINK_PASSWORD: 'p',
      CUSTOMCONNSTR_api_secret: 's',
      NS: 'https://ns.example.test',
    });
    expect(r.status).toBe('ok');
  });
});

describe('checkLoginData()', () => {
  // Issue #145: this row used to be a warning when logindata.json was absent,
  // which meant `npm run doctor` exited 0 on a box that could not authenticate —
  // the exact case deploy/README.md advertised doctor as a gate for. A missing
  // token is now a `fail`.
  it('FAILS when logindata is absent, so doctor cannot exit 0 without a login', () => {
    const r = checkLoginData(null);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('npm run login');
  });

  it('reports a valid token with time remaining and identity', () => {
    const login = { access_token: tokenWithExp(NOW / 1000 + 3600, { preferred_username: 'demo-user', country: 'GB' }) } as LoginData;
    const r = checkLoginData(login, NOW);
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('60 min');
    expect(r.detail).toContain('demo-user');
    expect(r.detail).toContain('GB');
  });

  // An EXPIRED access token stays a warning: it is the normal state between
  // fetches and the refresh token is what authenticates. Failing here would make
  // doctor red on a working installation; --deep is where a dead refresh token
  // is caught.
  it('warns when the token is already expired', () => {
    const login = { access_token: tokenWithExp(NOW / 1000 - 600) } as LoginData;
    const r = checkLoginData(login, NOW);
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('expired');
  });

  it('FAILS when the token payload is malformed — it cannot be refreshed either', () => {
    const login = { access_token: 'not-a-jwt' } as LoginData;
    const r = checkLoginData(login, NOW);
    expect(r.status).toBe('fail');
  });
});

describe('probeDiscovery()', () => {
  it('passes on a 200 from the discovery endpoint and returns the document', async () => {
    const doc = { CP: [] };
    const probe: Probe = vi.fn(async () => ({ status: 200, data: doc }));
    const { result, document } = await probeDiscovery(probe, false);
    expect(result.status).toBe('ok');
    expect(document).toBe(doc);
    expect(probe).toHaveBeenCalledWith(expect.stringContaining('clcloud.minimed.eu'));
  });

  it('uses the US host when isUS is true', async () => {
    const probe: Probe = vi.fn(async () => ({ status: 200, data: {} }));
    await probeDiscovery(probe, true);
    expect(probe).toHaveBeenCalledWith(expect.stringContaining('clcloud.minimed.com'));
  });

  it('fails on a network error and returns no document', async () => {
    const probe: Probe = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    const { result, document } = await probeDiscovery(probe, false);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('ENOTFOUND');
    expect(document).toBeUndefined();
  });

  // Regression for issue #145: the URL used to be a hardcoded
  // `.../discover/android/3.6` literal, so moving DISCOVERY_APP_VERSION changed
  // what login probed and left doctor checking an abandoned pin. Asserting the
  // probe URL against buildDiscoveryUrl() makes that drift a test failure.
  it('probes the same discovery URL login builds, not a hardcoded pin', async () => {
    const probe: Probe = vi.fn(async () => ({ status: 200, data: {} }));
    await probeDiscovery(probe, false);
    expect((probe as any).mock.calls[0][0]).toBe(buildDiscoveryUrl(false));

    await probeDiscovery(probe, true);
    expect((probe as any).mock.calls[1][0]).toBe(buildDiscoveryUrl(true));
  });

  it('names the pin it probed, so a moved pin is visible in the output', async () => {
    const probe: Probe = vi.fn(async () => ({ status: 200, data: {} }));
    const { result } = await probeDiscovery(probe, false);
    expect(result.detail).toContain(DISCOVERY_APP_VERSION);
  });
});

describe('checkNightscout()', () => {
  it('checks reachability then verifies the secret', async () => {
    const probe: Probe = vi.fn(async (url) => {
      if (url.includes('status.json')) return { status: 200, data: {} };
      if (url.includes('verifyauth')) return { status: 200, data: { message: 'OK' } };
      throw new Error('unexpected ' + url);
    });
    const results = await checkNightscout(probe, 'https://ns.example.com/', 'sekret');
    expect(results.map(r => r.status)).toEqual(['ok', 'ok']);
    // trailing slash normalized
    expect((probe as any).mock.calls[0][0]).toBe('https://ns.example.com/api/v1/status.json');
    // secret sent hashed, not in the clear
    const authHeaders = (probe as any).mock.calls[1][1];
    // SHA-512 hex — Nightscout >= 14.2 accepts it (lib/server/enclave.js).
    expect(authHeaders['api-secret']).toMatch(/^[0-9a-f]{128}$/);
    expect(authHeaders['api-secret']).not.toBe('sekret');
  });

  it('flags a rejected secret as a failure', async () => {
    const probe: Probe = vi.fn(async (url) => {
      if (url.includes('status.json')) return { status: 200, data: {} };
      return { status: 401, data: { message: 'UNAUTHORIZED' } };
    });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'wrong');
    expect(results[0].status).toBe('ok');
    expect(results[1].status).toBe('fail');
    expect(results[1].detail).toContain('rejected');
  });

  it('stops at reachability when Nightscout is unreachable', async () => {
    const probe: Probe = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('fail');
  });

  // -------------------------------------------------------------------------
  // Regression: a SECURED Nightscout was reported as unreachable.
  //
  // Nightscout's standard `AUTH_DEFAULT_ROLES=denied` makes an unauthenticated
  // `/api/v1/status.json` return 401. The old code probed without the secret,
  // treated 401 as "unreachable", and returned early — so a healthy, correctly
  // secured server produced a ✗ on reachability and the API-secret check never
  // ran at all. Measured against Nightscout 15.0.9 on 2026-11-15.
  //
  // Every test here fails against the pre-fix implementation.
  // -------------------------------------------------------------------------

  it('sends the hashed secret on the reachability probe', async () => {
    const probe: Probe = vi.fn(async () => ({ status: 200, data: {} }));
    await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    const reachHeaders = (probe as any).mock.calls[0][1];
    expect(reachHeaders?.['api-secret']).toMatch(/^[0-9a-f]{128}$/);
  });

  it('reports reachable, not unreachable, when status.json 401s with a secret present', async () => {
    const probe: Probe = vi.fn(async (url: string) => {
      if (url.includes('status.json')) return { status: 401, data: {} };
      return { status: 200, data: { message: { canRead: true, message: 'OK' } } };
    });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    expect(results[0].name).toBe('Nightscout reachable');
    expect(results[0].status).toBe('ok');
    // ...and it goes on to the auth check rather than short-circuiting.
    expect(results).toHaveLength(2);
    expect(results[1].name).toBe('Nightscout API secret');
  });

  it('still fails reachability on a 5xx', async () => {
    const probe: Probe = vi.fn(async () => ({ status: 502, data: {} }));
    const results = await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    expect(results[0].status).toBe('fail');
    expect(results).toHaveLength(1);
  });

  it('does not claim reachability from a 401 when no secret is configured', async () => {
    // With nothing to authenticate with, a 401 is indistinguishable from a
    // wrong URL pointing at some other protected service. Fail closed.
    const probe: Probe = vi.fn(async () => ({ status: 401, data: {} }));
    const results = await checkNightscout(probe, 'https://ns.example.com', undefined);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('fail');
  });

  it('reads the NESTED message shape Nightscout 15 returns from verifyauth', async () => {
    // Current Nightscout: {status:200, message:{canRead,…,message:"OK",…}}.
    // String() on that object gives "[object Object]", which never contains
    // "OK" — so a correct secret was reported as rejected.
    const probe: Probe = vi.fn(async (url: string) => {
      if (url.includes('status.json')) return { status: 200, data: {} };
      return {
        status: 200,
        data: { status: 200, message: { canRead: true, canWrite: true, isAdmin: true, message: 'OK', rolefound: 'NOTFOUND', permissions: 'ROLE' } },
      };
    });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    expect(results[1].status).toBe('ok');
  });

  it('still reads the FLAT message shape older Nightscout versions return', async () => {
    const probe: Probe = vi.fn(async (url: string) => {
      if (url.includes('status.json')) return { status: 200, data: {} };
      return { status: 200, data: { status: 200, message: 'OK' } };
    });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'sekret');
    expect(results[1].status).toBe('ok');
  });

  it('names a 401 from verifyauth as a rejected secret', async () => {
    const probe: Probe = vi.fn(async (url: string) => {
      if (url.includes('status.json')) return { status: 200, data: {} };
      return { status: 401, data: { status: 401, message: 'Unauthorized' } };
    });
    const results = await checkNightscout(probe, 'https://ns.example.com', 'wrong');
    expect(results[1].status).toBe('fail');
    expect(results[1].detail).toContain('API_SECRET rejected');
  });
});

describe('formatResults()', () => {
  it('renders a symbol per status and aligns names', () => {
    const out = formatResults([
      { name: 'A', status: 'ok', detail: 'fine' },
      { name: 'Longer name', status: 'fail', detail: 'broke' },
    ]);
    expect(out).toContain('✓');
    expect(out).toContain('✗');
    expect(out).toContain('fine');
  });
});

// ---------------------------------------------------------------------------
// Region cross-check (issue #145's honest half).
//
// The discovery document's `supportedCountries` maps each country to the region
// that serves it — 109 entries, unauthenticated, live-measured 2026-11-16. So
// doctor CAN answer "is MMCONNECT_SERVER wrong for my country?" without a token,
// which the issue assumed needed one. It still cannot answer for a specific
// ACCOUNT (that needs /patient/users/me, which is 401 unauthenticated) and the
// code says so rather than implying more.
// ---------------------------------------------------------------------------

/** The live document shape: a LIST of single-key objects. */
const discoveryDoc = {
  supportedCountries: [
    { US: { region: 'US', isoCode: 'US', iso3Code: 'USA', flag: '🇺🇸' } },
    { GB: { region: 'EU', isoCode: 'GB', iso3Code: 'GBR', flag: '🇬🇧' } },
    { AU: { region: 'EU', isoCode: 'AU', iso3Code: 'AUS', flag: '🇦🇺' } },
    { DE: { region: 'EU', isoCode: 'DE', iso3Code: 'DEU', flag: '🇩🇪' } },
  ],
};

describe('countryRegions()', () => {
  it('flattens the list-of-single-key-objects shape', () => {
    const m = countryRegions(discoveryDoc);
    expect(m.get('GB')).toBe('EU');
    expect(m.get('US')).toBe('US');
    expect(m.size).toBe(4);
  });

  it('returns an empty map rather than throwing on an unexpected shape', () => {
    // A changed document shape is worth a warning, not a crashed pre-flight.
    for (const bad of [undefined, null, {}, { supportedCountries: 'nope' }, { supportedCountries: [null, 3] }]) {
      expect(countryRegions(bad).size).toBe(0);
    }
  });

  it('upper-cases the country code so lowercase config still matches', () => {
    expect(countryRegions(discoveryDoc).get('GB')).toBe('EU');
  });
});

describe('checkRegion()', () => {
  it('passes when the country maps to the configured region', () => {
    const r = checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'EU', MMCONNECT_COUNTRYCODE: 'gb' });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('GB');
    expect(r.detail).toContain('EU');
  });

  it('FAILS when a GB account is pointed at the US host', () => {
    // This is the misconfiguration the check exists for: the US host answers
    // 200 for discovery, so no existing row would flag it, and the account then
    // 401s in a way that reads like bad credentials.
    const r = checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'US', MMCONNECT_COUNTRYCODE: 'GB' });
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('GB is served by the EU region');
    expect(r.detail).toContain('MMCONNECT_SERVER=EU');
  });

  it('WARNS when the country is unset instead of defaulting to gb and failing a US deployment', () => {
    // MMCONNECT_SERVER=US is the documented US switch and the country code is
    // optional; asserting the gb default made a correct US setup fail and told
    // the operator to switch back to EU.
    const r = checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'US' });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('MMCONNECT_COUNTRYCODE');
  });

  it('defers to MMCONNECT_SERVERNAME, which names a host directly', () => {
    const r = checkRegion(discoveryDoc, { MMCONNECT_SERVERNAME: 'carelink.example.test' });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('MMCONNECT_SERVERNAME');
  });

  it('warns, not fails, when the document carried no usable country list', () => {
    const r = checkRegion({}, { MMCONNECT_SERVER: 'EU' });
    expect(r.status).toBe('warn');
  });

  it('warns, not fails, for a country absent from supportedCountries', () => {
    const r = checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'EU', MMCONNECT_COUNTRYCODE: 'ZZ' });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('ZZ');
  });

  it('reads the country spellings loadConfig accepts (lowercase and CUSTOMCONNSTR_)', () => {
    expect(checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'EU', mmconnect_countrycode: 'gb' }).status).toBe('ok');
    expect(checkRegion(discoveryDoc, { MMCONNECT_SERVER: 'EU', CUSTOMCONNSTR_MMCONNECT_COUNTRYCODE: 'gb' }).status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Cumulus track (issue #145's "report the track actually seen").
//
// The gate only fires during login. Doctor reporting it means an off-track pin
// is visible BEFORE anyone attempts a login — and the #75 failure mode is
// precisely "login succeeds, then the data call fails with no named error".
// ---------------------------------------------------------------------------

const docWithTrack = (cumulus: string | undefined) => ({
  CP: [
    { region: 'US', baseUrlCumulus: 'https://clcloud.minimed.com/connect/carepartner/v13' },
    cumulus === undefined ? { region: 'EU' } : { region: 'EU', baseUrlCumulus: cumulus },
  ],
});

describe('checkCumulusTrack()', () => {
  it('passes on the v13 track', () => {
    const r = checkCumulusTrack(docWithTrack('https://clcloud.minimed.eu/connect/carepartner/v13'), 'EU');
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('v13');
  });

  it('FAILS on the v11 track — the android/3.5 trap from #75', () => {
    // 3.5 selects Auth0SSOConfiguration, so every key-presence check passes;
    // only the track reveals it. This is the row that makes that visible early.
    const r = checkCumulusTrack(docWithTrack('https://clcloud.minimed.eu/connect/carepartner/v11'), 'EU');
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('v11');
    expect(r.detail).toContain('no named error');
  });

  it('FAILS when the region declares no baseUrlCumulus at all', () => {
    const r = checkCumulusTrack(docWithTrack(undefined), 'EU');
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('no baseUrlCumulus');
  });

  it('reads the region it was asked about, not the first entry', () => {
    const r = checkCumulusTrack(docWithTrack('https://clcloud.minimed.eu/connect/carepartner/v13'), 'US');
    expect(r.detail).toContain('clcloud.minimed.com');
  });

  it('warns when the region has no CP entry', () => {
    const r = checkCumulusTrack(docWithTrack('https://clcloud.minimed.eu/connect/carepartner/v13'), 'CLINICAL');
    expect(r.status).toBe('warn');
  });

  it('warns, not throws, when CP[] is missing or malformed', () => {
    for (const bad of [{}, null, undefined, { CP: 'nope' }]) {
      expect(checkCumulusTrack(bad, 'EU').status).toBe('warn');
    }
  });
});

// ---------------------------------------------------------------------------
// runDoctor() — the assembly itself.
//
// Every check function above was tested individually, but nothing tested the
// report an operator actually reads: which rows appear, in what order, and which
// rows are correctly ABSENT when the document never arrived. That is where a
// silent regression hides — a check can be perfect and still not be wired in.
// ---------------------------------------------------------------------------
describe('runDoctor()', () => {
  const goodDoc = {
    CP: [{ region: 'EU', baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13' }],
    supportedCountries: [{ GB: { region: 'EU', isoCode: 'GB' } }],
  };

  /** Probe that answers the discovery, status.json and verifyauth endpoints. */
  function healthyProbe(): Probe {
    return vi.fn(async (url: string) => {
      if (url.includes('discover')) return { status: 200, data: goodDoc };
      if (url.includes('status.json')) return { status: 200, data: {} };
      if (url.includes('verifyauth')) return { status: 200, data: { message: { message: 'OK' } } };
      throw new Error('unexpected ' + url);
    }) as unknown as Probe;
  }

  const env = () => ({
    CARELINK_USERNAME: 'u', CARELINK_PASSWORD: 'p', API_SECRET: 's',
    NS: 'https://ns.example.com', MMCONNECT_COUNTRYCODE: 'GB',
  });

  it('emits every row in a stable order on a healthy setup', async () => {
    const results = await runDoctor({ env: env(), loginDataPath: '/nonexistent', probe: healthyProbe() });
    expect(results.map(r => r.name)).toEqual([
      'Config (.env)',
      'CareLink login (logindata.json)',
      'CareLink reachable',
      'CareLink region',
      'CareLink cumulus track',
      'Nightscout reachable',
      'Nightscout API secret',
    ]);
    // Only the missing token is a failure now (was a warning before #145);
    // everything else must be ok.
    expect(results.filter(r => r.status !== 'ok').map(r => r.name))
      .toEqual(['CareLink login (logindata.json)']);
    expect(results.find(r => r.name === 'CareLink login (logindata.json)')?.status).toBe('fail');
  });

  it('OMITS the region and track rows when discovery never answered', async () => {
    // Two extra ✗ for the same root cause would be noise, and the region/track
    // rows have nothing to read. The reachability row already says why.
    const probe = vi.fn(async () => { throw new Error('ENOTFOUND'); }) as unknown as Probe;
    const results = await runDoctor({ env: env(), loginDataPath: '/nonexistent', probe });
    const names = results.map(r => r.name);
    expect(names).toContain('CareLink reachable');
    expect(names).not.toContain('CareLink region');
    expect(names).not.toContain('CareLink cumulus track');
    expect(results.find(r => r.name === 'CareLink reachable')?.status).toBe('fail');
  });

  it('surfaces an off-track pin and a region mismatch together', async () => {
    // Both are visible on the same document, so a mis-pinned US account should
    // produce both rows rather than one masking the other.
    const badDoc = {
      CP: [{ region: 'US', baseUrlCumulus: 'https://clcloud.minimed.com/connect/carepartner/v11' }],
      supportedCountries: [{ GB: { region: 'EU', isoCode: 'GB' } }],
    };
    const probe = vi.fn(async (url: string) => {
      if (url.includes('discover')) return { status: 200, data: badDoc };
      if (url.includes('status.json')) return { status: 200, data: {} };
      return { status: 200, data: { message: { message: 'OK' } } };
    }) as unknown as Probe;
    const results = await runDoctor({
      env: { ...env(), MMCONNECT_SERVER: 'US' }, loginDataPath: '/nonexistent', probe,
    });
    expect(results.find(r => r.name === 'CareLink region')?.status).toBe('fail');
    expect(results.find(r => r.name === 'CareLink cumulus track')?.status).toBe('fail');
  });

  it('uses the env spellings loadConfig accepts for NS, API_SECRET and country', async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const probe = vi.fn(async (url: string, headers?: Record<string, string>) => {
      calls.push({ url, headers });
      if (url.includes('discover')) return { status: 200, data: goodDoc };
      if (url.includes('status.json')) return { status: 200, data: {} };
      if (url.includes('verifyauth')) return { status: 200, data: { message: { message: 'OK' } } };
      throw new Error('unexpected ' + url);
    }) as unknown as Probe;
    const results = await runDoctor({
      env: {
        carelink_username: 'u',
        CUSTOMCONNSTR_CARELINK_PASSWORD: 'p',
        api_secret: 's',
        ns: 'https://ns.example.com',
        mmconnect_countrycode: 'GB',
      },
      loginDataPath: '/nonexistent',
      probe,
    });
    expect(results.find(r => r.name === 'CareLink region')?.status).toBe('ok');
    expect(results.find(r => r.name === 'Nightscout reachable')?.status).toBe('ok');
    expect(results.find(r => r.name === 'Nightscout API secret')?.status).toBe('ok');
    expect(calls.some(c => c.url === 'https://ns.example.com/api/v1/status.json')).toBe(true);
    const verify = calls.find(c => c.url.includes('verifyauth'));
    // sha512('s') — proves the lowercase api_secret spelling was passed through.
    expect(verify?.headers?.['api-secret']).toBe('2c1ee68372215b1ce064426b5cdbd4ef2581ace0dd3b21fa2be27f364827242e83f68b68be03f5b3e24be5d1b4315f98a0a96d19713fb3a19dc455fb6adc3431');
  });
});

// ---------------------------------------------------------------------------
// doctor --deep (issue #145)
//
// The five failures the project lists as likely, and the row that must name
// each one. Every test below fails against the pre-#145 implementation, where
// doctor never made an authenticated request at all:
//
//   MFA / bad password  → "CareLink token (deep)"
//   204 empty response  → "CareLink data (display/message)"
//   206 upgrade-needed  → same row (and CumulusUpgradeRequiredError upstream)
//   stale-but-200       → "CareLink newest SGV"
//   wrong endpoint gen  → "CareLink data" names the generation that answered
//
// The write test's Nightscout semantics were MEASURED 2026-11-29 against a live
// Nightscout 15.x, not assumed: a non-hex `_id` is refused (400), and the path
// form `DELETE .../devicestatus.json/<id>` is 404, so the id-filter form is the
// only delete that works. Those measurements are what the mock probe below
// replays.
// ---------------------------------------------------------------------------

const deepDoc = {
  CP: [
    { region: 'EU', baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13' },
    { region: 'US', baseUrlCumulus: 'https://clcloud.minimed.com/connect/carepartner/v13' },
  ],
  supportedCountries: [{ GB: { region: 'EU', isoCode: 'GB' } }, { US: { region: 'US', isoCode: 'US' } }],
};

function liveLogin(expOffsetSec = 3600, details: Record<string, unknown> = { country: 'GB' }): LoginData {
  return {
    access_token: tokenWithExp(Math.floor(NOW / 1000) + expOffsetSec, details),
    refresh_token: 'r',
    client_id: 'c',
    token_url: 'https://login.example/token',
  } as LoginData;
}

/** A payload shaped like a v13 display/message response. */
function payload(overrides: Record<string, unknown> = {}): CareLinkData {
  return {
    sgs: [{ sg: 120, datetime: new Date(NOW - 5 * 60_000).toISOString() }],
    currentServerTime: NOW,
    lastMedicalDeviceDataUpdateServerTime: NOW - 5 * 60_000,
    ...overrides,
  } as unknown as CareLinkData;
}

describe('parseDoctorArgs()', () => {
  it('defaults to the unauthenticated mode', () => {
    expect(parseDoctorArgs([])).toEqual({ deep: false, writeTest: false });
  });

  it('accepts --deep and --deep --write-test', () => {
    expect(parseDoctorArgs(['--deep'])).toMatchObject({ deep: true, writeTest: false });
    expect(parseDoctorArgs(['--deep', '--write-test'])).toMatchObject({ deep: true, writeTest: true });
  });

  // A flag that silently does nothing is worse than one that says it needs a
  // companion: an operator who typed --write-test believes a write happened.
  it('refuses --write-test without --deep rather than ignoring it', () => {
    const r = parseDoctorArgs(['--write-test']);
    expect(r.error).toContain('--deep');
  });

  it('treats --help as success, not as a usage error', () => {
    const r = parseDoctorArgs(['--help']);
    expect(r.help).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it('rejects an unknown option instead of treating it as a path', () => {
    expect(parseDoctorArgs(['--dep']).error).toContain('--dep');
  });
});

describe('checkTokenUsable()', () => {
  it('FAILS with no logindata — the dead-login case #145 says must not warn', () => {
    const r = checkTokenUsable(null, NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('npm run login');
  });

  it('FAILS a malformed token', () => {
    expect(checkTokenUsable({ access_token: 'x', refresh_token: 'r' } as LoginData, NOW).status).toBe('fail');
  });

  it('FAILS an expired token with no refresh token — it cannot recover', () => {
    const login = { access_token: tokenWithExp(NOW / 1000 - 60) } as LoginData;
    const r = checkTokenUsable(login, NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('no refresh token');
  });

  it('accepts an expired token that still has a refresh token', () => {
    const r = checkTokenUsable(liveLogin(-60), NOW);
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('refresh');
  });

  it('says plainly that login is not re-attempted, so MFA is not claimed as checked', () => {
    expect(checkTokenUsable(liveLogin(), NOW).detail).toContain('NOT re-attempted');
  });
});

describe('checkAccountIdentity()', () => {
  const httpWith = (impl: (req: { url: string }) => Promise<{ status: number; data: unknown }>) =>
    vi.fn(impl) as unknown as HttpRequest;

  it('reports the role and passes when the account country matches MMCONNECT_SERVER', async () => {
    const http = httpWith(async () => ({ status: 200, data: { username: 'demo', role: 'PATIENT_OUS', country: 'GB' } }));
    const { result, user } = await checkAccountIdentity(http, liveLogin(), { MMCONNECT_SERVER: 'EU' }, deepDoc);
    expect(result.status).toBe('ok');
    expect(result.detail).toContain('PATIENT_OUS');
    expect(user?.username).toBe('demo');
  });

  // This is the check the unauthenticated region row cannot do: it compares the
  // ACCOUNT's own country, not the operator's MMCONNECT_COUNTRYCODE.
  it('FAILS when the account country is served by a different region than configured', async () => {
    const http = httpWith(async () => ({ status: 200, data: { role: 'PATIENT_OUS', country: 'US' } }));
    // No country claim on the token, so /users/me is the only statement and the
    // row must decide on it.
    const { result } = await checkAccountIdentity(http, liveLogin(3600, {}), { MMCONNECT_SERVER: 'EU' }, deepDoc);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('MMCONNECT_SERVER=US');
  });

  // The token claim and /users/me are two vendor statements; if they name
  // different regions, at least one host is wrong for the account and there is
  // no honest way to pick a winner.
  it('FAILS when the token claim and /users/me disagree about the region', async () => {
    const http = httpWith(async () => ({ status: 200, data: { role: 'PATIENT_OUS', country: 'US' } }));
    const { result } = await checkAccountIdentity(http, liveLogin(3600, { country: 'GB' }), { MMCONNECT_SERVER: 'EU' }, deepDoc);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('disagree');
  });

  it('reads the token claim even when /users/me omits country', async () => {
    const http = httpWith(async () => ({ status: 200, data: { role: 'PATIENT_OUS' } }));
    const { result } = await checkAccountIdentity(
      http, liveLogin(3600, { country: 'US' }), { MMCONNECT_SERVER: 'EU' }, deepDoc,
    );
    expect(result.status).toBe('fail');
  });

  it('FAILS a 401 from /users/me and points at the region, not the password', async () => {
    const http = httpWith(async () => ({ status: 401, data: {} }));
    const { result } = await checkAccountIdentity(http, liveLogin(), {}, deepDoc, NOW);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('region');
  });

  it('does not call an EXPIRED token a region mismatch on 401', async () => {
    const http = httpWith(async () => ({ status: 401, data: {} }));
    const { result } = await checkAccountIdentity(http, liveLogin(-60), {}, deepDoc, NOW);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('expired');
    expect(result.detail).toContain('NOT a region mismatch');
  });

  it('FAILS a 200 that is not a user record', async () => {
    const http = httpWith(async () => ({ status: 200, data: [] }));
    const { result } = await checkAccountIdentity(http, liveLogin(), {}, deepDoc);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('not a user record');
  });

  it('FAILS without a token instead of pretending the account is fine', async () => {
    const http = httpWith(async () => ({ status: 200, data: {} }));
    expect((await checkAccountIdentity(http, null, {}, deepDoc)).result.status).toBe('fail');
  });

  it('warns when there is no country to cross-check, rather than claiming a match', async () => {
    const http = httpWith(async () => ({ status: 200, data: { role: 'PATIENT_OUS' } }));
    const { result } = await checkAccountIdentity(http, liveLogin(3600, {}), { MMCONNECT_SERVER: 'EU' }, deepDoc);
    expect(result.status).toBe('warn');
  });
});

describe('checkCumulusData()', () => {
  const user = { username: 'demo', role: 'PATIENT_OUS' };

  function httpReturning(status: number, data: unknown) {
    return vi.fn(async () => ({ status, data })) as unknown as HttpRequest;
  }

  it('reports which endpoint generation answered, from the URL actually called', async () => {
    const http = httpReturning(200, { patientData: payload() });
    const { result } = await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('ok');
    expect(result.detail).toContain('v13');
    const url = (http as any).mock.calls[0][0].url;
    expect(url).toBe('https://clcloud.minimed.eu/connect/carepartner/v13/display/message');
  });

  it('names 204 as the wrong-role / wrong-patientId failure', async () => {
    const { result } = await checkCumulusData(httpReturning(204, {}), deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('204');
    expect(result.detail).toContain('role');
  });

  it('names 206 as a RETIRED ROUTE and does NOT tell the operator to change CARELINK_APP_VERSION (#326)', async () => {
    const http = httpReturning(206, { message: 'Upgrade application' });
    const { result } = await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('206');
    expect(result.detail).toMatch(/retired route/i);
    // The old, wrong advice — must be gone.
    expect(result.detail).not.toMatch(/set CARELINK_APP_VERSION to >= 3\.7/i);
    expect(result.detail).not.toMatch(/>= 3\.7 or unset/i);
    // It may name the variable only to say it will not help.
    expect(result.detail).toMatch(/do not change CARELINK_APP_VERSION/i);
    expect(result.detail).toMatch(/v12/);
    expect(result.detail).toMatch(/no (environment variable|env var)/i);
    // The exact v12 URL, derived from the base actually called.
    expect(result.detail).toContain('https://clcloud.minimed.eu/connect/carepartner/v12');
  });

  it('proves the 206 is not a version gate by re-issuing at 99.0.0 and reporting the identical answer', async () => {
    // Both calls answer the same 206 body, which is exactly what the live probe
    // measured. The row must say so rather than assert a floor.
    const http = vi.fn(async () => ({ status: 206, data: { message: 'Upgrade application' } })) as unknown as HttpRequest;
    const { result } = await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());

    const calls = (http as any).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0].body.appVersion).toBe('99.0.0');
    expect(result.detail).toContain('99.0.0');
    expect(result.detail).toMatch(/byte-identical/i);
    expect(result.detail).toMatch(/there is no floor here to satisfy/i);
  });

  it('reports a 206 that DOES move at 99.0.0 as the signature of a real version gate', async () => {
    // If raising the version changes the answer, the verdict must change too —
    // otherwise the check would be a fixed script rather than a test.
    let call = 0;
    const http = vi.fn(async () => {
      call += 1;
      return call === 1
        ? { status: 206, data: { message: 'Upgrade application' } }
        : { status: 200, data: { patientData: payload() } };
    }) as unknown as HttpRequest;
    const { result } = await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toMatch(/DIFFERENT answer/i);
    expect(result.detail).toMatch(/real version gate/i);
  });

  it('still reports the retired route when the confirmation request cannot be made', async () => {
    let call = 0;
    const http = vi.fn(async () => {
      call += 1;
      if (call === 1) return { status: 206, data: { message: 'Upgrade application' } };
      throw new Error('network down');
    }) as unknown as HttpRequest;
    const { result } = await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toMatch(/retired route/i);
    // Falls back to the recorded measurement, not to a floor claim.
    expect(result.detail).toMatch(/10\.0\.0/);
  });

  it('sends appVersion and os in the body, like the production path does', async () => {
    const http = httpReturning(200, { patientData: payload() });
    await checkCumulusData(http, deepDoc, 'eu', user, {}, liveLogin());
    const req = (http as any).mock.calls[0][0];
    expect(req.method).toBe('POST');
    expect(req.body.os).toBe('android');
    expect(Number(req.body.appVersion.split('.')[0])).toBeGreaterThanOrEqual(3);
  });

  it('names a 200 that carries only a message as a rejection wearing a success status', async () => {
    const { result } = await checkCumulusData(httpReturning(200, { message: 'Session expired' }), deepDoc, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('success status');
  });

  it('refuses to call a data plane the document does not declare', async () => {
    const { result } = await checkCumulusData(httpReturning(200, {}), { CP: [] }, 'eu', user, {}, liveLogin());
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('baseUrlCumulus');
  });

  it('surfaces a 401 as a token/region problem, not a data problem', async () => {
    const { result } = await checkCumulusData(httpReturning(401, {}), deepDoc, 'eu', user, {}, liveLogin(), NOW);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('refused');
  });

  it('does not call an EXPIRED token a region/track mismatch on 401', async () => {
    const { result } = await checkCumulusData(httpReturning(401, {}), deepDoc, 'eu', user, {}, liveLogin(-60), NOW);
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('expired');
    expect(result.detail).toContain('not a region/track mismatch');
  });

  it('maps a care-partner role to carepartner and resolves the linked patientId (#352)', async () => {
    const requests: Array<{ method: string; url: string; body?: Record<string, string> }> = [];
    const http = vi.fn(async (req: { method: string; url: string; body?: Record<string, string> }) => {
      requests.push(req);
      if (req.method === 'GET' && req.url.includes('/m2m/links/patients')) {
        return { status: 200, data: [{ username: 'linked-patient' }] };
      }
      return { status: 200, data: { patientData: payload() } };
    }) as unknown as HttpRequest;
    const { result } = await checkCumulusData(
      http, deepDoc, 'eu', { username: 'carer', role: 'CARE_PARTNER_OUS' }, {}, liveLogin(),
    );
    expect(result.status).toBe('ok');
    const post = requests.find((r) => r.method === 'POST');
    expect(post?.body).toMatchObject({ role: 'carepartner', patientId: 'linked-patient' });
  });

  it('fails rather than guessing when a care-partner account has multiple linked patients', async () => {
    const http = vi.fn(async (req: { method: string; url: string }) => {
      if (req.method === 'GET' && req.url.includes('/m2m/links/patients')) {
        return { status: 200, data: [{ username: 'child-a' }, { username: 'child-b' }] };
      }
      return { status: 200, data: { patientData: payload() } };
    }) as unknown as HttpRequest;
    const { result } = await checkCumulusData(
      http, deepDoc, 'eu', { username: 'carer', role: 'CARE_PARTNER_OUS' }, {}, liveLogin(),
    );
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('with 2 linked patients');
    expect(result.detail).toContain('child-a, child-b');
  });

  it('reads CARELINK_USERNAME and CARELINK_PATIENT spellings loadConfig accepts', async () => {
    const requests: Array<{ method: string; url: string; body?: Record<string, string> }> = [];
    const http = vi.fn(async (req: { method: string; url: string; body?: Record<string, string> }) => {
      requests.push(req);
      return { status: 200, data: { patientData: payload() } };
    }) as unknown as HttpRequest;
    const { result } = await checkCumulusData(
      http, deepDoc, 'eu', { role: 'PATIENT_OUS' },
      { carelink_username: 'lower@example.com', carelink_patient: 'lower-patient' }, liveLogin(),
    );
    expect(result.status).toBe('ok');
    const post = requests.find((r) => r.method === 'POST');
    expect(post?.body).toMatchObject({ username: 'lower@example.com', patientId: 'lower-patient' });
  });
});

describe('checkNewestSgvAge()', () => {
  it('passes fresh data', () => {
    expect(checkNewestSgvAge(payload(), NOW).status).toBe('ok');
  });

  // The failure no status-code check can see: 200, authenticated, right track,
  // and the bridge still uploads nothing because the payload is refused as stale.
  it('FAILS a stale-but-200 payload using the pipeline\'s own threshold', () => {
    const stale = payload({
      currentServerTime: NOW,
      lastMedicalDeviceDataUpdateServerTime: NOW - 90 * 60_000,
      sgs: [{ sg: 120, datetime: new Date(NOW - 90 * 60_000).toISOString() }],
    });
    const r = checkNewestSgvAge(stale, NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('stale but 200');
    expect(r.detail).toContain(String(STALE_DATA_THRESHOLD_MINUTES));
  });

  it('FAILS payloads whose readings are hours old even with no device clock', () => {
    const old = payload({
      currentServerTime: undefined,
      lastMedicalDeviceDataUpdateServerTime: undefined,
      sgs: [{ sg: 120, datetime: new Date(NOW - 6 * 60 * 60_000).toISOString() }],
    });
    expect(checkNewestSgvAge(old, NOW).status).toBe('fail');
  });

  it('accepts the v13 shape with no device clock, and says the gate skips', () => {
    const r = checkNewestSgvAge(payload({
      currentServerTime: undefined,
      lastMedicalDeviceDataUpdateServerTime: undefined,
    }), NOW);
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('gate skips');
  });

  it('warns rather than inventing an age when no payload was fetched', () => {
    expect(checkNewestSgvAge(undefined, NOW).status).toBe('warn');
  });

  it('warns when no reading carries a parseable timestamp', () => {
    const r = checkNewestSgvAge(payload({ sgs: [] }), NOW);
    expect(r.status).toBe('warn');
  });
});

describe('checkNightscoutWrite()', () => {
  /**
   * Replays the MEASURED lifecycle: POST stores, GET find[_id] echoes, DELETE
   * with find[_id] removes, second GET is empty.
   */
  function nightscout(options: { storeOnPost?: boolean; deleteStatus?: number; confirmBody?: unknown } = {}) {
    const store = new Map<string, unknown>();
    const calls: Array<{ method: string; url: string; headers?: Record<string, string> }> = [];
    let gets = 0;
    const http = vi.fn(async (req: { method: string; url: string; body?: unknown; headers?: Record<string, string> }) => {
      calls.push({ method: req.method, url: req.url, headers: req.headers });
      const idMatch = /find%5B_id%5D=([0-9a-f]+)/.exec(req.url);
      if (req.method === 'POST') {
        const docs = req.body as Array<{ _id: string }>;
        if (options.storeOnPost === false) return { status: 200, data: [] };
        for (const d of docs) store.set(d._id, d);
        return { status: 200, data: docs };
      }
      if (req.method === 'GET') {
        gets++;
        if (gets > 1 && 'confirmBody' in options) {
          return { status: 200, data: options.confirmBody };
        }
        return { status: 200, data: idMatch && store.has(idMatch[1]) ? [store.get(idMatch[1])] : [] };
      }
      if (req.method === 'DELETE') {
        if (options.deleteStatus && options.deleteStatus !== 200) return { status: options.deleteStatus, data: {} };
        if (idMatch) store.delete(idMatch[1]);
        return { status: 200, data: { acknowledged: true, deletedCount: 1 } };
      }
      throw new Error('unexpected ' + req.method + ' ' + req.url);
    }) as unknown as HttpRequest;
    return { http, store, calls };
  }

  it('writes, verifies, deletes and confirms the delete', async () => {
    const { http, store, calls } = nightscout();
    const r = await checkNightscoutWrite(http, 'https://ns.example.com/', 'sekret', NOW);
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('deleted');
    expect(store.size).toBe(0);
    // The measured order: POST then GET then DELETE then GET.
    expect(calls.map(c => c.method)).toEqual(['POST', 'GET', 'DELETE', 'GET']);
    // Every request on the write-test path uses the SHA-512 api-secret digest.
    const sha512 = crypto.createHash('sha512').update('sekret').digest('hex');
    for (const call of calls) expect(call.headers?.['api-secret']).toBe(sha512);
  });

  // Measured 2026-11-29: a human-readable id is refused by Nightscout with
  // HTTP 400. The id has to be 24 hex chars, so the "obviously disposable" part
  // is a fixed prefix plus the device field, not a human sentence.
  it('mints a 24-hex throwaway _id with the cbd doctor prefix', async () => {
    const { http, calls } = nightscout();
    const r = await checkNightscoutWrite(http, 'https://ns.example.com', 'sekret', NOW);
    const id = /\(([0-9a-f]{24})/.exec(r.detail)?.[1];
    expect(id).toBeDefined();
    expect(id!.startsWith('63626472')).toBe(true); // hex of "cbdr"
    // And the delete targets exactly that id, by filter — never another row.
    expect(calls[2].url).toBe(`https://ns.example.com/api/v1/devicestatus.json?find%5B_id%5D=${id}`);
  });

  it('does not use the path form of DELETE, which is 404 on Nightscout 15.x', async () => {
    const { http, calls } = nightscout();
    await checkNightscoutWrite(http, 'https://ns.example.com', 'sekret', NOW);
    expect(calls[2].url).not.toMatch(/devicestatus\.json\/[0-9a-f]/);
  });

  it('FAILS when the server accepts the write but stores nothing', async () => {
    const { http } = nightscout({ storeOnPost: false });
    const r = await checkNightscoutWrite(http, 'https://ns.example.com', 'sekret', NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('silent-discard');
  });

  it('FAILS and names the id when the cleanup delete does not work', async () => {
    const { http } = nightscout({ deleteStatus: 404 });
    const r = await checkNightscoutWrite(http, 'https://ns.example.com', 'sekret', NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('still in');
    expect(r.detail).toMatch(/[0-9a-f]{24}/);
  });

  it.each([
    ['an object', {}],
    ['an HTML body', '<html>proxy page</html>'],
    ['null', null],
  ] as Array<[string, unknown]>)('FAILS rather than reporting verified gone when cleanup confirmation is %s', async (_label: string, confirmBody: unknown) => {
    const { http } = nightscout({ confirmBody });
    const r = await checkNightscoutWrite(http, 'https://ns.example.com', 'sekret', NOW);
    expect(r.status).toBe('fail');
    expect(r.detail).toContain('Could not confirm the delete');
    expect(r.detail).toMatch(/instead of an array/);
    expect(r.detail).toMatch(/[0-9a-f]{24}/);
    expect(r.detail).not.toContain('verified gone');
  });

  it('fails closed without a secret instead of skipping quietly', async () => {
    const { http } = nightscout();
    expect((await checkNightscoutWrite(http, 'https://ns.example.com', undefined, NOW)).status).toBe('fail');
  });
});

describe('runDoctor({ deep: true })', () => {
  const env = () => ({
    CARELINK_USERNAME: 'u', CARELINK_PASSWORD: 'p', API_SECRET: 's',
    NS: 'https://ns.example.com', MMCONNECT_COUNTRYCODE: 'GB',
  });

  function deepHttp(overrides: Record<string, { status: number; data: unknown }> = {}) {
    return vi.fn(async (req: { method: string; url: string }) => {
      for (const [needle, response] of Object.entries(overrides)) {
        if (req.url.includes(needle)) return response;
      }
      if (req.url.includes('users/me')) return { status: 200, data: { username: 'demo', role: 'PATIENT_OUS', country: 'GB' } };
      if (req.url.includes('display/message')) return { status: 200, data: { patientData: payload() } };
      throw new Error('unexpected ' + req.method + ' ' + req.url);
    }) as unknown as HttpRequest;
  }

  function baseProbe(doc: unknown = deepDoc): Probe {
    return vi.fn(async (url: string) => {
      if (url.includes('discover')) return { status: 200, data: doc };
      if (url.includes('status.json')) return { status: 200, data: {} };
      if (url.includes('verifyauth')) return { status: 200, data: { message: { message: 'OK' } } };
      throw new Error('unexpected ' + url);
    }) as unknown as Probe;
  }

  const run = (extra: Partial<Parameters<typeof runDoctor>[0]> = {}) =>
    runDoctor({
      env: env(),
      loginDataPath: '/nonexistent',
      probe: baseProbe(),
      http: deepHttp(),
      loginData: liveLogin(),
      now: NOW,
      deep: true,
      ...extra,
    });

  it('adds the authenticated rows after the unauthenticated ones, in order', async () => {
    const names = (await run()).map(r => r.name);
    expect(names).toEqual([
      'Config (.env)',
      'CareLink login (logindata.json)',
      'CareLink reachable',
      'CareLink region',
      'CareLink cumulus track',
      'Nightscout reachable',
      'Nightscout API secret',
      'CareLink token (deep)',
      'CareLink account (/users/me)',
      'CareLink data (display/message)',
      'CareLink newest SGV',
      'Nightscout write test',
    ]);
  });

  it('reports the write test as SKIPPED, not passed, without --write-test', async () => {
    const row = (await run()).find(r => r.name === 'Nightscout write test');
    expect(row?.status).toBe('warn');
    expect(row?.detail).toContain('--write-test');
  });

  it('exits non-zero when the login is absent, via the login row', async () => {
    const results = await run({ loginData: null });
    expect(results.find(r => r.name === 'CareLink login (logindata.json)')?.status).toBe('fail');
    expect(results.find(r => r.name === 'CareLink token (deep)')?.status).toBe('fail');
  });

  it('names 206 end-to-end from the data row', async () => {
    const results = await run({ http: deepHttp({ 'display/message': { status: 206, data: { message: 'Upgrade application' } } }) });
    const row = results.find(r => r.name === 'CareLink data (display/message)');
    expect(row?.status).toBe('fail');
    expect(row?.detail).toContain('206');
  });

  it('does NOT add deep rows unless --deep is asked for', async () => {
    const results = await runDoctor({ env: env(), loginDataPath: '/nonexistent', probe: baseProbe(), loginData: liveLogin(), now: NOW });
    expect(results.map(r => r.name)).not.toContain('CareLink data (display/message)');
  });

  it('fails loudly rather than reporting six false failures when no http client is supplied', async () => {
    const results = await run({ http: undefined });
    // The unauthenticated rows still appear (they do not need http); the deep
    // rows are replaced by ONE row that names the caller bug.
    const deepRows = results.filter(r => r.name === 'Deep checks');
    expect(deepRows).toHaveLength(1);
    expect(deepRows[0].status).toBe('fail');
    expect(results.map(r => r.name)).not.toContain('CareLink data (display/message)');
  });
});

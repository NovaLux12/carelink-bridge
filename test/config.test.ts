import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig } from '../src/config.js';
import { checkConfig } from '../src/doctor.js';

/**
 * src/config.ts had zero direct coverage (#89). It turns operator env vars
 * into runtime behaviour, including safety-relevant defaults — and the
 * CARELINK_QUIET coercion table below, which is undocumented anywhere else.
 */
const SAVED = { ...process.env };

const REQUIRED = {
  CARELINK_USERNAME: 'user@example.com',
  CARELINK_PASSWORD: 's3cret',
  API_SECRET: 'nightscout-secret',
};

function cleanEnv() {
  for (const k of Object.keys(process.env)) {
    // Must cover every spelling loadConfig() actually reads, not just the
    // documented uppercase ones: readEnv() also looks up
    // CUSTOMCONNSTR_<key> and the LOWERCASE key (`process.env[key.toLowerCase()]`
    // in src/config.ts), and the country/language vars are MMCONNECT_*.
    // An ambient MMCONNECT_COUNTRYCODE leaked in and broke two of the
    // safety-default assertions below.
    if (
      /^(CARELINK_|MMCONNECT_|API_SECRET$|NS$|WEBSITE_HOSTNAME|LOG_FORMAT$|STALE_|CUSTOMCONNSTR_)/i.test(
        k,
      )
    ) {
      delete process.env[k];
    }
  }
  Object.assign(process.env, REQUIRED);
}

beforeEach(cleanEnv);
afterEach(() => {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, SAVED);
});

describe('loadConfig() required vars', () => {
  it.each(['CARELINK_USERNAME', 'CARELINK_PASSWORD', 'API_SECRET'])(
    'throws when %s is missing',
    (key) => {
      delete process.env[key];
      expect(() => loadConfig()).toThrow(key);
    },
  );
});

describe('loadConfig() safety-relevant defaults', () => {
  it('resolves documented defaults with a bare-minimum env', () => {
    const c = loadConfig();
    expect(c.interval).toBe(300 * 1000);
    // 288 is a full 24 h of 5-minute slots — CareLink's whole rolling window.
    // Anything the limit discards is unrecoverable, so the default must cover
    // the window rather than a couple of hours (#247).
    expect(c.sgvLimit).toBe(288);
    expect(c.staleThresholdMs).toBe(15 * 60 * 1000);
    expect(c.circuitThreshold).toBe(5);
    expect(c.circuitCooldownMs).toBe(60 * 1000);
    expect(c.countryCode).toBe('gb');
    expect(c.language).toBe('en');
    expect(c.logFormat).toBe('pretty');
    expect(c.metricsPort).toBe(0);
  });

  it('accepts json LOG_FORMAT and falls back to pretty for anything else', () => {
    process.env['LOG_FORMAT'] = 'json';
    expect(loadConfig().logFormat).toBe('json');
    process.env['LOG_FORMAT'] = 'xml';
    expect(loadConfig().logFormat).toBe('pretty');
  });
});

describe('CARELINK_QUIET truthiness (#89)', () => {
  // Pinned current behaviour, not endorsed behaviour: readEnv() coerces only
  // the literal strings 'true'/'false'/'null', and readEnvBool() falls back
  // to Boolean(val) for anything else. So '0' and 'no' mean quiet while an
  // empty value means NOT quiet. If this ever changes, update USER-GUIDE too.
  it.each([
    ['true', false],
    ['false', true],
    ['0', false],
    ['no', false],
    ['yes', false],
    // '' is falsy, so the `||` chain in readEnv() skips it and it behaves
    // as unset (quiet) — verified, not assumed.
    ['', false],
  ] as Array<[string, boolean]>)('CARELINK_QUIET=%j -> verbose=%j', (val, verbose) => {
    process.env['CARELINK_QUIET'] = val;
    expect(loadConfig().verbose).toBe(verbose);
  });

  it('defaults to quiet when unset', () => {
    delete process.env['CARELINK_QUIET'];
    expect(loadConfig().verbose).toBe(false);
  });
});

describe('numeric env parsing is strict and bounded', () => {
  it.each([
    ['CARELINK_INTERVAL', '5m'],
    ['CARELINK_INTERVAL', '300s'],
    ['CARELINK_INTERVAL', '300.5'],
    ['CARELINK_INTERVAL', 'not-a-number'],
    ['CARELINK_INTERVAL', '-5'],
    ['CARELINK_INTERVAL', '0'],
    ['CARELINK_STALE_THRESHOLD_MINUTES', '0'],
    ['CARELINK_STALE_THRESHOLD_MINUTES', '-15'],
    ['CARELINK_SGV_LIMIT', '0'],
    ['CARELINK_CIRCUIT_THRESHOLD', '0'],
    ['CARELINK_CIRCUIT_COOLDOWN_S', '0'],
    ['CARELINK_METRICS_PORT', '-1'],
    ['CARELINK_METRICS_PORT', '70000'],
  ] as Array<[string, string]>)('rejects %s=%j instead of defaulting or truncating', (key: string, val: string) => {
    process.env[key] = val;
    expect(() => loadConfig()).toThrow(new RegExp(`Invalid ${key}`));
  });

  it('accepts valid whole-number values at and above their bounds', () => {
    process.env['CARELINK_INTERVAL'] = '60';
    process.env['CARELINK_SGV_LIMIT'] = '288';
    process.env['CARELINK_STALE_THRESHOLD_MINUTES'] = '1';
    process.env['CARELINK_CIRCUIT_THRESHOLD'] = '1';
    process.env['CARELINK_CIRCUIT_COOLDOWN_S'] = '1';
    process.env['CARELINK_METRICS_PORT'] = '8081';
    const c = loadConfig();
    expect(c.interval).toBe(60_000);
    expect(c.sgvLimit).toBe(288);
    expect(c.staleThresholdMs).toBe(60_000);
    expect(c.circuitThreshold).toBe(1);
    expect(c.circuitCooldownMs).toBe(1000);
    expect(c.metricsPort).toBe(8081);
  });

  it('preserves a positive short interval such as the live 20 s tuning', () => {
    process.env['CARELINK_INTERVAL'] = '20';
    expect(loadConfig().interval).toBe(20_000);
  });
});

describe('CUSTOMCONNSTR_ fallback', () => {
  it('reads Azure-style connection-string vars', () => {
    delete process.env['CARELINK_USERNAME'];
    process.env['CUSTOMCONNSTR_CARELINK_USERNAME'] = 'azure-user';
    expect(loadConfig().username).toBe('azure-user');
  });

  it('doctor checkConfig agrees with loadConfig on accepted env spellings', () => {
    delete process.env['CARELINK_USERNAME'];
    delete process.env['CARELINK_PASSWORD'];
    delete process.env['API_SECRET'];
    process.env['CUSTOMCONNSTR_CARELINK_USERNAME'] = 'azure-user';
    process.env['carelink_password'] = 'pw';
    process.env['CUSTOMCONNSTR_API_SECRET'] = 'secret';
    process.env['NS'] = 'https://ns.example.test';
    expect(checkConfig(process.env).status).toBe('ok');
    expect(() => loadConfig()).not.toThrow();
  });

  it('doctor checkConfig accepts WEBSITE_HOSTNAME without NS, as runDoctor does', () => {
    delete process.env['NS'];
    process.env['WEBSITE_HOSTNAME'] = 'ns.example.test';
    expect(checkConfig(process.env).status).toBe('ok');
  });
});

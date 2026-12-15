import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs, { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOGINDATA_PATH_ENV, resolveLoginDataFile } from '../src/data-paths.js';
import {
  PENDING_LOGIN_MAX_AGE_MS,
  clearPendingLogin,
  codeChallengeFor,
  loadPendingLogin,
  pendingLoginFile,
  savePendingLogin,
} from '../src/login-pending.js';
import {
  CALLBACK_URL_ENV,
  LINUX_BROWSER_PATHS,
  LoginRequiresHumanError,
  extractCallbackCode,
  findBrowserPath,
  login,
  loginDataFile,
  resolveTerminalAuthCode,
} from '../src/login.js';

const { axiosGetMock, axiosPostMock } = vi.hoisted(() => ({
  axiosGetMock: vi.fn(),
  axiosPostMock: vi.fn(),
}));
vi.mock('axios', () => ({
  default: { get: axiosGetMock, post: axiosPostMock, create: vi.fn() },
}));

/**
 * Login was the last interactive step (#341).
 *
 * Three separate defects made a restart unable to recover a lost credential,
 * measured on the live deployment 2026-12-04
 * (`findings-log/2026-12-04-recovery-path-is-interactive`):
 *
 *   1. The token path was fixed inside the image, so a rebuild/recreate
 *      destroyed it and cost a re-login.
 *   2. `findBrowserPath()` used `which` only, and the systemd unit's PATH
 *      excluded `/snap/bin` — so strategy 2 aborted under the unit while
 *      working from a login shell.
 *   3. Strategy 3 blocked on `readline` with stdin not a TTY: the unit reported
 *      `active (running)` forever, holding no credential and issuing no requests.
 *
 * Auth0's Universal Login is JavaScript-rendered with no `<form>`, so there is
 * no HTTP-only way to log in (`findings-log/2026-11-14-first-authenticated-login`
 * §4). The honest fix is therefore not a cleverer scrape: it is to make the
 * non-interactive paths explicit and to fail loudly when there is no human.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');

function metaUrlFor(absolutePath: string): string {
  return new URL(`file://${absolutePath}`).href;
}

/** Package-root finder that treats `root` as the only root. */
const fakeRoot = (root: string) => (from: string) => (from.startsWith(root) ? root : undefined);

describe('CARELINK_LOGINDATA_FILE puts the token in a volume (#341)', () => {
  const root = '/srv/app';
  const base = { bundled: false, findRoot: fakeRoot(root) };
  const loginJs = metaUrlFor(`${root}/dist/login.js`);

  it('falls back to the sibling path when the override is unset', () => {
    expect(resolveLoginDataFile(loginJs, { ...base, env: {} }))
      .toBe(path.join(root, 'logindata.json'));
  });

  it('honours the override — the case a container volume needs', () => {
    // A DIRECTORY volume survives `rename`, which is what writeLoginDataAtomic
    // does; a bind-mounted single FILE cannot (EBUSY). So the token has to be
    // pointed inside the volume, and that is only possible via this env var.
    expect(resolveLoginDataFile(loginJs, {
      ...base,
      env: { [LOGINDATA_PATH_ENV]: '/data/logindata.json' },
    })).toBe('/data/logindata.json');
  });

  it('treats an empty or whitespace override as unset, not as "/"', () => {
    // `CARELINK_LOGINDATA_FILE=` in a .env must not resolve to the cwd.
    expect(resolveLoginDataFile(loginJs, { ...base, env: { [LOGINDATA_PATH_ENV]: '' } }))
      .toBe(path.join(root, 'logindata.json'));
    expect(resolveLoginDataFile(loginJs, { ...base, env: { [LOGINDATA_PATH_ENV]: '   ' } }))
      .toBe(path.join(root, 'logindata.json'));
  });

  it('resolves a relative override against the working directory', () => {
    // One path for every entrypoint, rather than one per caller's cwd depth.
    expect(resolveLoginDataFile(loginJs, {
      ...base,
      env: { [LOGINDATA_PATH_ENV]: 'config/logindata.json' },
    })).toBe(path.resolve('config/logindata.json'));
  });

  it('loginDataFile() reads the environment when CALLED, not at import', () => {
    // The trap this guards: main.ts calls dotenv.config() in its module body,
    // and ESM evaluates imports first — so a module-level constant would read
    // process.env BEFORE .env was loaded and silently ignore the override.
    const before = loginDataFile();
    process.env[LOGINDATA_PATH_ENV] = '/data/logindata.json';
    try {
      expect(loginDataFile()).toBe('/data/logindata.json');
    } finally {
      delete process.env[LOGINDATA_PATH_ENV];
    }
    expect(loginDataFile()).toBe(before);
  });
});

describe('browser discovery does not depend on the caller PATH (#341)', () => {
  const whichNever = vi.fn(() => undefined);

  it('finds /snap/bin/chromium — the PATH the unit did not have', () => {
    // The exact live failure: Chromium is a snap; the unit's PATH excluded
    // /snap/bin; `which chromium` returned nothing; strategy 2 aborted.
    expect(findBrowserPath({
      platform: 'linux',
      exists: (p) => p === '/snap/bin/chromium',
      which: whichNever,
    })).toBe('/snap/bin/chromium');
    expect(whichNever).not.toHaveBeenCalled();
  });

  it('checks every well-known absolute path the old lookup missed', () => {
    for (const candidate of [
      '/snap/bin/chromium',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
    ]) {
      expect(LINUX_BROWSER_PATHS).toContain(candidate);
    }
  });

  it('prefers an absolute path over a PATH hit', () => {
    expect(findBrowserPath({
      platform: 'linux',
      exists: (p) => p === '/usr/bin/google-chrome',
      which: () => '/opt/other/chromium',
    })).toBe('/usr/bin/google-chrome');
  });

  it('still falls back to PATH, so an unusual install keeps working', () => {
    expect(findBrowserPath({
      platform: 'linux',
      exists: () => false,
      which: (name) => (name === 'google-chrome-stable' ? '/opt/google/chrome' : undefined),
    })).toBe('/opt/google/chrome');
  });

  it('returns undefined when neither source has a browser', () => {
    expect(findBrowserPath({ platform: 'linux', exists: () => false, which: () => undefined }))
      .toBeUndefined();
  });
});

describe('a supplied callback URL replaces the prompt, and a non-TTY fails fast (#341)', () => {
  /**
   * The real redirect is a custom scheme, so this must not require http(s).
   */
  it('extracts the code from the custom-scheme redirect', () => {
    expect(extractCallbackCode('com.medtronic.carelink://login?code=abc123&state=xyz')).toBe('abc123');
  });

  it('extracts and decodes the code from an https callback too', () => {
    expect(extractCallbackCode('https://example.test/callback?state=s&code=a%2Fb')).toBe('a/b');
  });

  it('returns undefined when the URL carries no code', () => {
    expect(extractCallbackCode('https://example.test/callback?error=access_denied')).toBeUndefined();
    expect(extractCallbackCode('')).toBeUndefined();
    expect(extractCallbackCode('   ')).toBeUndefined();
  });

  it('uses CARELINK_LOGIN_CALLBACK_URL without asking anybody', async () => {
    const ask = vi.fn();
    await expect(resolveTerminalAuthCode(
      { [CALLBACK_URL_ENV]: 'com.medtronic.carelink://login?code=abc123' },
      false,
      ask,
    )).resolves.toBe('abc123');
    expect(ask).not.toHaveBeenCalled();
  });

  it('names the env var when it is set but has no code in it', async () => {
    await expect(resolveTerminalAuthCode(
      { [CALLBACK_URL_ENV]: 'https://example.test/cb?error=access_denied' },
      false,
      vi.fn(),
    )).rejects.toThrow(new RegExp(`${CALLBACK_URL_ENV} is set but contains no`));
  });

  it('FAILS FAST when stdin is not a TTY instead of waiting at readline', async () => {
    // The live defect in one assertion: the old code asked anyway, and under
    // systemd that promise never settled — `active (running)` forever.
    const ask = vi.fn();
    await expect(resolveTerminalAuthCode({}, false, ask)).rejects.toThrow(/stdin is not a terminal/);
    expect(ask).not.toHaveBeenCalled();
  });

  it('names both supported non-interactive routes in that error', async () => {
    const err = await resolveTerminalAuthCode({}, false, vi.fn()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    // A bare "not a TTY" is not actionable; the operator needs both routes.
    expect((err as Error).message).toMatch(/npm run login/);
    expect((err as Error).message).toMatch(new RegExp(CALLBACK_URL_ENV));
    expect((err as Error).message).toMatch(/CARELINK_LOGINDATA_FILE/);
  });

  it('rejects a callback URL from a DIFFERENT attempt by comparing state', async () => {
    // PKCE: a code is bound to the challenge that requested it, so a code from
    // another attempt cannot be redeemed with this attempt's verifier. Detecting
    // it here beats an opaque `invalid_grant` from the token endpoint.
    await expect(resolveTerminalAuthCode(
      { [CALLBACK_URL_ENV]: 'com.medtronic.carelink://login?code=abc&state=other' },
      false,
      vi.fn(),
      'this-attempt',
    )).rejects.toThrow(/DIFFERENT login attempt/);
  });

  it('rejects a callback URL with NO state when an attempt is parked', async () => {
    // Omitting `state` must not bypass the check: a URL with no state cannot be
    // shown to belong to this attempt, so it is rejected like a mismatched one.
    await expect(resolveTerminalAuthCode(
      { [CALLBACK_URL_ENV]: 'com.medtronic.carelink://login?code=abc' },
      false,
      vi.fn(),
      'this-attempt',
    )).rejects.toThrow(/DIFFERENT login attempt/);
  });

  it('throws LoginRequiresHumanError from the no-TTY path (so main exits 78)', async () => {
    const err = await resolveTerminalAuthCode({}, false, vi.fn()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(LoginRequiresHumanError);
  });

  it('accepts a callback URL whose state matches the attempt', async () => {
    await expect(resolveTerminalAuthCode(
      { [CALLBACK_URL_ENV]: 'com.medtronic.carelink://login?code=abc&state=this-attempt' },
      false,
      vi.fn(),
      'this-attempt',
    )).resolves.toBe('abc');
  });

  it('still asks when stdin IS a TTY — the interactive path is unchanged', async () => {
    const asked: string[] = [];
    await expect(resolveTerminalAuthCode({}, true, async (q) => {
      asked.push(q);
      return 'com.medtronic.carelink://login?code=typed';
    })).resolves.toBe('typed');
    expect(asked).toHaveLength(1);
  });

  it('rejects a paste that contains no code', async () => {
    await expect(resolveTerminalAuthCode({}, true, async () => 'https://example.test/?error=1'))
      .rejects.toThrow(/No code=/);
  });
});

describe('a supplied callback URL is used before any other strategy (#341)', () => {
  it('login() checks CARELINK_LOGIN_CALLBACK_URL before the automated POST', () => {
    // Assertion on source order, because login() itself is a network flow.
    // The reason to care: strategy 1 POSTs the username and password to Auth0,
    // and an operator who supplies a code is doing so to avoid that.
    const src = readFileSync(path.join(SRC, 'login.ts'), 'utf8');
    const supplied = src.indexOf('const callbackUrlSupplied');
    expect(supplied).toBeGreaterThan(-1);
    expect(supplied).toBeLessThan(src.indexOf('await loginAutomated('));
    expect(supplied).toBeLessThan(src.indexOf('await loginViaBrowser('));
    // And every later strategy is guarded, so none of them runs afterwards.
    expect(src).toMatch(/if \(!authCode && username && password\)/);
    expect(src).toMatch(/if \(!authCode\) \{\s+try \{\s+authCode = await loginViaBrowser/);
  });
});

describe('the PKCE verifier is carried between the two runs a headless login needs (#341)', () => {
  let dir: string;
  let tokenPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'carelink-pending-'));
    tokenPath = path.join(dir, 'logindata.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips the verifier and state beside the token, mode 0600', () => {
    savePendingLogin(tokenPath, { verifier: 'v-1', state: 's-1', createdAt: 1_000 });
    expect(pendingLoginFile(tokenPath)).toBe(tokenPath + '.pending-login.json');
    // A verifier plus a code is a credential pair, so it gets the token's posture.
    expect(fs.statSync(pendingLoginFile(tokenPath)).mode & 0o777).toBe(0o600);
    expect(loadPendingLogin(tokenPath, 1_100)).toEqual({ verifier: 'v-1', state: 's-1', createdAt: 1_000 });
  });

  it('reports "no pending attempt" for a missing file, and after it is cleared', () => {
    expect(loadPendingLogin(tokenPath)).toBeUndefined();
    savePendingLogin(tokenPath, { verifier: 'v', state: 's', createdAt: Date.now() });
    clearPendingLogin(tokenPath);
    expect(loadPendingLogin(tokenPath)).toBeUndefined();
    // Clearing twice is fine: the success path must never fail on cleanup.
    expect(() => clearPendingLogin(tokenPath)).not.toThrow();
  });

  it('ignores an expired record rather than attempting a doomed exchange', () => {
    // A verifier older than the login session can only produce `invalid_grant`,
    // which reads like a client bug. "Start a fresh login" is the useful answer.
    const now = Date.now();
    savePendingLogin(tokenPath, { verifier: 'v', state: 's', createdAt: now - PENDING_LOGIN_MAX_AGE_MS - 1 });
    expect(loadPendingLogin(tokenPath, now)).toBeUndefined();
  });

  it('ignores a corrupt or incomplete record instead of throwing', () => {
    fs.writeFileSync(pendingLoginFile(tokenPath), 'not json');
    expect(loadPendingLogin(tokenPath)).toBeUndefined();
    fs.writeFileSync(pendingLoginFile(tokenPath), JSON.stringify({ verifier: 'v' }));
    expect(loadPendingLogin(tokenPath)).toBeUndefined();
  });

  it('survives a leftover temp file from an earlier crash', () => {
    // open(..., O_EXCL) would fail with EEXIST forever if a crash left the
    // sidecar behind; the save clears it first.
    fs.writeFileSync(pendingLoginFile(tokenPath) + '.tmp', 'stale');
    savePendingLogin(tokenPath, { verifier: 'v-2', state: 's-2', createdAt: 2_000 });
    expect(loadPendingLogin(tokenPath, 2_100)).toEqual({
      verifier: 'v-2', state: 's-2', createdAt: 2_000,
    });
  });

  it('computes the S256 challenge the authorize URL must carry', () => {
    // Guards the arithmetic the two runs have to agree on: a mismatch here is a
    // token exchange that fails after the human step has already been done.
    // RFC 7636 Appendix B vector — independent of our own hash call.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(codeChallengeFor(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('the unit and main.ts make the failure finite (#341)', () => {
  const unit = readFileSync(
    path.resolve(here, '..', 'deploy', 'systemd', 'carelink-bridge.service'),
    'utf8',
  );

  it('does not restart-loop on exit 78', () => {
    // Restart=on-failure + StartLimitBurst=5 would relaunch it five times, and
    // EVERY attempt POSTs credentials to Auth0 (findings-log/2026-12-04 §5).
    expect(unit).toMatch(/^RestartPreventExitStatus=78$/m);
  });

  it('puts /snap/bin on the service PATH', () => {
    const match = /^Environment=PATH=(.+)$/m.exec(unit);
    expect(match, 'the unit must declare Environment=PATH').not.toBeNull();
    expect(match![1].split(':')).toContain('/snap/bin');
  });

  it('main.ts exits 78 when the login cannot be obtained', () => {
    // main.ts is unimportable (importing it starts the poll loop), so this is a
    // source assertion — the same technique test/shutdown.test.ts uses.
    const main = readFileSync(path.join(SRC, 'main.ts'), 'utf8');
    expect(main).toMatch(/const EXIT_CONFIG_ERROR = 78;/);
    // And it must be the login path that exits, not a bare top-level rethrow.
    const ensureLogin = main.slice(
      main.indexOf('async function ensureLogin'),
      main.indexOf('// Start'),
    );
    expect(ensureLogin).toMatch(/await login\(/);
    expect(ensureLogin).toMatch(/if \(!\(err instanceof LoginRequiresHumanError\)\) throw err;/);
    expect(ensureLogin).toMatch(/catch[\s\S]*process\.exit\(EXIT_CONFIG_ERROR\)/);
  });
});

describe('login() redeems the parked verifier for a supplied callback URL (#341)', () => {
  let dir: string;
  let tokenPath: string;
  let prevTokenEnv: string | undefined;
  let prevCallbackEnv: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'carelink-login-exchange-'));
    tokenPath = path.join(dir, 'logindata.json');
    prevTokenEnv = process.env[LOGINDATA_PATH_ENV];
    prevCallbackEnv = process.env[CALLBACK_URL_ENV];
    process.env[LOGINDATA_PATH_ENV] = tokenPath;
    process.env[CALLBACK_URL_ENV] = 'com.medtronic.carelink://login?code=abc%2F123&state=st-42';
    savePendingLogin(tokenPath, {
      verifier: 'parked-verifier-xyz',
      state: 'st-42',
      createdAt: Date.now(),
    });

    axiosGetMock.mockReset();
    axiosPostMock.mockReset();
    axiosGetMock.mockImplementation(async (url: string) => {
      if (url.includes('/discover/')) {
        return {
          status: 200,
          data: {
            CP: [{
              region: 'EU',
              UseSSOConfiguration: 'Auth0SSOConfiguration',
              Auth0SSOConfiguration: 'https://carelink.minimed.eu/configs/v1/sso.json',
              baseUrlCumulus: 'https://clcloud.minimed.eu/connect/carepartner/v13',
            }],
            certificates: [],
          },
        };
      }
      if (url.includes('/configs/')) {
        return {
          status: 200,
          data: {
            client: {
              client_id: 'cid',
              scope: 'openid profile offline_access',
              audience: 'aud',
              redirect_uri: 'com.medtronic.carelink://login',
            },
            server: { hostname: 'carelink-login.minimed.eu', port: 443, prefix: '' },
            system_endpoints: {
              authorization_endpoint_path: '/authorize',
              token_endpoint_path: '/oauth/token',
            },
          },
        };
      }
      throw new Error('unexpected GET ' + url);
    });
    axiosPostMock.mockResolvedValue({
      status: 200,
      data: { access_token: 'at', refresh_token: 'rt', scope: 'openid profile offline_access' },
    });
  });

  afterEach(() => {
    if (prevTokenEnv === undefined) delete process.env[LOGINDATA_PATH_ENV];
    else process.env[LOGINDATA_PATH_ENV] = prevTokenEnv;
    if (prevCallbackEnv === undefined) delete process.env[CALLBACK_URL_ENV];
    else process.env[CALLBACK_URL_ENV] = prevCallbackEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends the parked verifier to the token endpoint and clears the pending record', async () => {
    await login(false);

    expect(axiosPostMock).toHaveBeenCalledTimes(1);
    const [tokenUrl, body] = axiosPostMock.mock.calls[0];
    expect(tokenUrl).toContain('/oauth/token');
    const params = new URLSearchParams(String(body));
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('abc/123');
    expect(params.get('code_verifier')).toBe('parked-verifier-xyz');
    expect(fs.existsSync(pendingLoginFile(tokenPath))).toBe(false);
    expect(fs.existsSync(tokenPath)).toBe(true);
  });

  it('throws LoginRequiresHumanError when no attempt is parked', async () => {
    fs.rmSync(pendingLoginFile(tokenPath), { force: true });
    await expect(login(false)).rejects.toBeInstanceOf(LoginRequiresHumanError);
    expect(axiosPostMock).not.toHaveBeenCalled();
  });
});

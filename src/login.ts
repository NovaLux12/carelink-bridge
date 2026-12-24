import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import axios, { type AxiosInstance } from 'axios';
import qs from 'qs';
import type { Browser, Page } from 'puppeteer-core';
import type { LoginData, Auth0SSOConfig, DiscoverResponse } from './types/carelink.js';
import { writeLoginDataAtomic } from './carelink/token.js';
import { clearPendingLogin, codeChallengeFor, loadPendingLogin, savePendingLogin, type PendingLogin } from './login-pending.js';
import { resolveLoginDataFile, isBundledBuild } from './data-paths.js';
import { selectAuth0ConfigUrl } from './login-errors.js';
import { DISCOVERY_APP_VERSION, buildDiscoveryUrl } from './discovery.js';
import { assertVendorHost } from './vendor-hosts.js';
import * as logger from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Where `logindata.json` lives.
 *
 * Resolved on call through `resolveLoginDataFile` so three things stay true at
 * once: the compiled layout and the single-file bundle agree (see
 * `src/data-paths.ts`), `CARELINK_LOGINDATA_FILE` can move the token into a
 * container volume, and the environment is read after `dotenv.config()` has run
 * (ESM evaluates imports before any module body, so a constant here would miss
 * a value set in `.env`).
 *
 * Exported as a function rather than a constant for that last reason — every
 * consumer must resolve it at the moment it reads or writes the token, not at
 * import time.
 */
export function loginDataFile(): string {
  return resolveLoginDataFile(import.meta.url);
}

/**
 * Env var that supplies the OAuth callback URL instead of a prompt (#341).
 *
 * The point is that the last interactive step becomes an environment variable,
 * so a container can be given one and never needs a TTY.
 */
export const CALLBACK_URL_ENV = 'CARELINK_LOGIN_CALLBACK_URL';

/**
 * A login failure that needs a human/configuration decision, not a retry.
 *
 * `main.ts` maps this class to exit 78 (with `RestartPreventExitStatus=78` in
 * the unit) so systemd stops instead of relaunching in a loop. A transient
 * failure — discovery unreachable, DNS, Auth0 5xx — is NOT this class and keeps
 * the normal `Restart=on-failure` retry path.
 */
export class LoginRequiresHumanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoginRequiresHumanError';
  }
}


function toBase64Url(buf: Buffer): string {
  return buf.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

/**
 * Ask one question on the terminal.
 *
 * ⚠ THE CLOSE HANDLER IS NOT OPTIONAL (#341).
 *
 * `rl.question()` only invokes its callback when an answer arrives. Under
 * systemd stdin is `/dev/null`, so it never does: the process sat at
 * `readline` at `ActiveState=active / SubState=running` — looking healthy,
 * holding no credential, and issuing no requests (measured 2026-12-04,
 * `findings-log/2026-12-04-recovery-path-is-interactive`). Node eventually
 * printed `Detected unsettled top-level await` and exited 13 with nothing
 * naming the login.
 *
 * Rejecting on `close` means an EOF can never become an unanswered promise.
 */
function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      rl.close();
      settle();
    };
    rl.on('close', () => finish(() => reject(new Error(
      'The login prompt was closed before a callback URL was entered (stdin reached EOF). ' +
        'Run `npm run login` on a machine with a browser, or set ' + CALLBACK_URL_ENV + '.',
    ))));
    rl.question(question, answer => finish(() => resolve(answer.trim())));
  });
}

/**
 * The argv for opening `url` in the operator's default browser.
 *
 * ⚠ AN ARGV ARRAY AND NO SHELL — CodeQL alert 11, `js/command-line-injection`.
 *
 * The old form was one shell string through `exec`: `` exec(`${cmd} "${url}"`) ``.
 * The URL is rebuilt from the vendor's Auth0 SSO response (`ssoConfig.server.*`,
 * plus the PKCE query), so a poisoned discovery document could put `" ; …` into
 * a command line. The hostname allowlist keeps that hard to reach, not
 * impossible to shape — and a shell is not needed to open a URL at all.
 *
 * `execFile(file, args)` passes argv straight to the process: no shell runs, so
 * metacharacters in `url` cannot change the meaning of the command.
 *
 * WINDOWS IS NOT `cmd start`. `start` is a cmd.exe builtin, so cmd.exe would
 * re-parse the URL — and cmd.exe splits on `&` (every OAuth authorize URL has
 * `?a=1&b=2`) and expands `%VAR%` inside quotes. `rundll32 url.dll,FileProtocolHandler`
 * hands the URL to ShellExecute as one opaque argument: no shell, no expansion.
 *
 * The URL is normalised through the WHATWG parser first and passed as its
 * canonical `href`, which percent-encodes quotes and whitespace; any URL whose
 * scheme is not http(s) is refused rather than opened.
 *
 * Exported so a test can assert the argv shape instead of trusting it.
 */
export interface BrowserOpenCommand {
  /** Executable to run. */
  file: string;
  /** Arguments, one array element per argument — never a joined command line. */
  args: string[];
}

/** Characters that could split or escape a single argv element on any platform. */
const UNSAFE_IN_ONE_ARG = /[\s"'`\\\u0000-\u001f\u007f]/;

export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): BrowserOpenCommand | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const href = parsed.href;
  // WHATWG-normalised http(s) URLs percent-encode quotes and whitespace, so
  // this asserts a property rather than guessing — but assert it anyway: one
  // argv element that splits in two is the failure this function prevents.
  if (UNSAFE_IN_ONE_ARG.test(href)) return undefined;

  if (platform === 'win32') {
    const root = env['SystemRoot'] ?? env['windir'];
    return {
      file: root ? path.win32.join(root, 'System32', 'rundll32.exe') : 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', href],
    };
  }
  return {
    file: platform === 'darwin' ? 'open' : 'xdg-open',
    args: [href],
  };
}

function openBrowser(url: string): void {
  const cmd = browserOpenCommand(url);
  if (!cmd) {
    logger.warn('Refusing to open a browser for a URL that is not http(s)', { component: 'login' });
    return;
  }
  execFile(cmd.file, cmd.args, (err) => {
    if (err) {
      // Opening a window is a courtesy; failing it must never abort a login —
      // the URL is already printed to the terminal.
      logger.warn('Could not open a browser window — open the URL printed above by hand', {
        component: 'login',
        error: err.message,
      });
    }
  });
}

/**
 * Absolute locations a Linux browser is installed at, in preference order.
 *
 * ⚠ CHECKED BEFORE THE `PATH` LOOKUP, AND THAT IS THE FIX (#341).
 *
 * `findBrowserPath()` used to shell out to `which` and nothing else. The systemd
 * unit sets a deliberately narrow `PATH`, and Chromium on this host is
 * `/snap/bin/chromium`, which was not on it — so strategy 2 aborted with
 * "No Chrome, Edge, or Chromium browser found" under systemd while working from
 * a login shell. A strategy that works when a human runs it and cannot work when
 * the unit runs it is the wiring defect this repo keeps finding (measured
 * 2026-12-04, `findings-log/2026-12-04-recovery-path-is-interactive` §2).
 *
 * The unit now also carries `/snap/bin` in its `PATH`; this list is the belt to
 * that pair of braces, and it is what makes the lookup independent of whoever
 * started the process.
 */
export const LINUX_BROWSER_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/microsoft-edge',
  '/snap/bin/chromium',
] as const;

/** Browser names worth asking `PATH` about, in preference order. */
const LINUX_PATH_BROWSERS = [
  'google-chrome',
  'google-chrome-stable',
  'chromium-browser',
  'chromium',
  'microsoft-edge',
] as const;

export interface BrowserDiscoveryOptions {
  /** Override the platform (tests). */
  platform?: NodeJS.Platform;
  /** Override the existence check (tests). */
  exists?: (candidate: string) => boolean;
  /** Override the `PATH` lookup (tests). Return `undefined` for "not found". */
  which?: (name: string) => string | undefined;
}

/** `which`, without throwing. Only ever a fallback now — see LINUX_BROWSER_PATHS. */
function whichSync(name: string): string | undefined {
  try {
    // `which` itself, not a shell string: the name comes from the fixed
    // LINUX_PATH_BROWSERS list, but argv form removes the shell from the path
    // regardless (CodeQL js/command-line-injection, same class as openBrowser).
    const result = execFileSync('which', [name], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    return result === '' ? undefined : result;
  } catch {
    return undefined;
  }
}

export function findBrowserPath(options: BrowserDiscoveryOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? ((candidate: string) => fs.existsSync(candidate));
  const which = options.which ?? whichSync;

  if (platform === 'win32') {
    const prefixes = [
      process.env['LOCALAPPDATA'],
      process.env['PROGRAMFILES'],
      process.env['PROGRAMFILES(X86)'],
    ].filter(Boolean) as string[];
    const browsers = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ];
    for (const prefix of prefixes) {
      for (const browser of browsers) {
        const p = path.join(prefix, browser);
        if (exists(p)) return p;
      }
    }
    return undefined;
  }

  if (platform === 'darwin') {
    const browsers = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    return browsers.find(p => exists(p));
  }

  // Linux: absolute paths first — the unit's PATH is narrower than a shell's.
  for (const candidate of LINUX_BROWSER_PATHS) {
    if (exists(candidate)) return candidate;
  }
  for (const name of LINUX_PATH_BROWSERS) {
    const found = which(name);
    if (found) return found;
  }
  return undefined;
}

async function resolveAuth0Config(isUS: boolean): Promise<{ ssoConfig: Auth0SSOConfig; baseUrl: string }> {
  const discoveryUrl = buildDiscoveryUrl(isUS);

  logger.info('Fetching discovery config...', { component: 'login' });
  const discoverResp = await axios.get<DiscoverResponse>(discoveryUrl);
  const discoverData = discoverResp.data;

  const region = isUS ? 'us' : 'eu';
  const cpEntry = discoverData.CP.find(c => c.region.toLowerCase() === region);
  if (!cpEntry) {
    throw new Error('Could not find config for region: ' + region);
  }
  const ssoUrl = selectAuth0ConfigUrl(cpEntry, { region, appVersion: DISCOVERY_APP_VERSION });

  logger.info('Fetching Auth0 SSO config...', { component: 'login' });
  const ssoResp = await axios.get<Auth0SSOConfig>(ssoUrl);
  const ssoConfig = ssoResp.data;

  // ⚠ A credential is about to be POSTed to this host (#259).
  //
  // `ssoConfig` came from a vendor RESPONSE, so this hostname is not ours to
  // trust. Without this check a poisoned discovery document could name any host
  // and receive the CareLink username and password. See vendor-hosts.ts for why
  // an allowlist, not the certificate pin.
  assertVendorHost(ssoConfig.server.hostname, 'Auth0 SSO config (src/login.ts)');

  let baseUrl = 'https://' + ssoConfig.server.hostname;
  if (ssoConfig.server.port && ssoConfig.server.port !== 443) {
    baseUrl += ':' + ssoConfig.server.port;
  }
  if (ssoConfig.server.prefix) {
    baseUrl += '/' + ssoConfig.server.prefix;
  }

  return { ssoConfig, baseUrl };
}

// ---------------------------------------------------------------------------
// Strategy 1: Automated login — POST credentials directly to Auth0
// ---------------------------------------------------------------------------
async function loginAutomated(
  username: string,
  password: string,
  ssoConfig: Auth0SSOConfig,
  baseUrl: string,
  codeVerifier: string,
  codeChallenge: string,
): Promise<string> {
  const httpClient: AxiosInstance = axios.create({
    maxRedirects: 0,
    timeout: 20_000,
    validateStatus: () => true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  const cookies = new Map<string, string>();
  httpClient.interceptors.request.use(config => {
    if (cookies.size > 0) {
      config.headers['Cookie'] = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return config;
  });
  httpClient.interceptors.response.use(resp => {
    const sc = resp.headers['set-cookie'];
    if (sc) {
      for (const c of sc) {
        const m = c.match(/^([^=]+)=([^;]*)/);
        if (m) cookies.set(m[1], m[2]);
      }
    }
    return resp;
  });

  const client = ssoConfig.client;
  const authorizeUrl = baseUrl + ssoConfig.system_endpoints.authorization_endpoint_path;
  const authorizeParams = {
    client_id: client.client_id,
    response_type: 'code',
    scope: client.scope,
    audience: client.audience,
    redirect_uri: client.redirect_uri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: toBase64Url(crypto.randomBytes(16)),
  };

  logger.info('Starting automated login...', { component: 'login' });
  let resp = await httpClient.get(authorizeUrl + '?' + qs.stringify(authorizeParams));

  // Follow redirects to the login page
  let auth0Origin = new URL(authorizeUrl).origin;
  let loginPageUrl = '';
  for (let i = 0; i < 10 && resp.status >= 300 && resp.status < 400; i++) {
    const location = resp.headers['location'];
    if (!location) break;
    const nextUrl = location.startsWith('/') ? auth0Origin + location : location;
    auth0Origin = new URL(nextUrl).origin;
    loginPageUrl = nextUrl;
    resp = await httpClient.get(nextUrl);
  }

  if (resp.status !== 200 || typeof resp.data !== 'string') {
    throw new Error('Could not reach Auth0 login page (HTTP ' + resp.status + ')');
  }

  const html: string = resp.data;

  // Extract hidden form fields
  const hiddenFields: Record<string, string> = {};
  const hiddenRegex = /<input[^>]+type=["']hidden["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = hiddenRegex.exec(html)) !== null) {
    const nameMatch = match[0].match(/name=["']([^"']*)["']/i);
    const valueMatch = match[0].match(/value=["']([^"']*)["']/i);
    if (nameMatch) {
      hiddenFields[nameMatch[1]] = valueMatch ? valueMatch[1] : '';
    }
  }

  const formActionMatch = html.match(/<form[^>]*action=["']([^"']*)["']/i);
  const postUrl = formActionMatch
    ? (formActionMatch[1].startsWith('/') ? auth0Origin + formActionMatch[1] : formActionMatch[1])
    : loginPageUrl;

  // POST credentials
  logger.info('Submitting credentials...', { component: 'login' });
  resp = await httpClient.post(postUrl, qs.stringify({
    ...hiddenFields,
    username,
    password,
    action: 'default',
  }), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  if (resp.status === 200 && typeof resp.data === 'string') {
    if (resp.data.includes('Wrong username or password') || resp.data.includes('wrong-credentials')) {
      throw new Error('Invalid username or password');
    }
    if (resp.data.includes('captcha') || resp.data.includes('CAPTCHA') || resp.data.includes('arkose')) {
      throw new Error('CAPTCHA required');
    }
  }
  if (resp.status === 401 || resp.status === 403) {
    throw new Error('Login rejected (HTTP ' + resp.status + ')');
  }

  // Follow redirect chain to extract auth code
  let code: string | undefined;
  for (let i = 0; i < 15; i++) {
    const location = resp.headers['location'] || '';
    const codeMatch = location.match(/[?&]code=([^&]+)/);
    if (codeMatch) { code = codeMatch[1]; break; }

    if (resp.status >= 300 && resp.status < 400 && location) {
      const nextUrl = location.startsWith('/') ? auth0Origin + location : location;
      if (nextUrl.match(/^[a-z]+:\/\//) && !nextUrl.startsWith('http')) {
        const m = nextUrl.match(/code=([^&]+)/);
        if (m) { code = m[1]; break; }
      }
      resp = await httpClient.get(nextUrl);
    } else {
      break;
    }
  }

  if (!code) {
    throw new Error('Could not extract authorization code from redirect chain');
  }

  logger.info('Got authorization code', { component: 'login' });
  return code;
}

// ---------------------------------------------------------------------------
// Strategy 2: Browser window — puppeteer-core intercepts the redirect
// ---------------------------------------------------------------------------
async function loginViaBrowser(
  ssoConfig: Auth0SSOConfig,
  baseUrl: string,
  codeChallenge: string,
): Promise<string> {
  const browserPath = findBrowserPath();
  if (!browserPath) {
    throw new Error('No Chrome, Edge, or Chromium browser found on this system');
  }

  const client = ssoConfig.client;
  const auth0Host = new URL(baseUrl).hostname;

  const authorizeUrl = baseUrl + ssoConfig.system_endpoints.authorization_endpoint_path;
  const params = {
    client_id: client.client_id,
    response_type: 'code',
    scope: client.scope,
    audience: client.audience,
    redirect_uri: client.redirect_uri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: toBase64Url(crypto.randomBytes(16)),
  };
  const fullUrl = authorizeUrl + '?' + qs.stringify(params);

  logger.info('Opening browser window...', { component: 'login' });
  /**
   * ⚠ LOADED LAZILY ON PURPOSE.
   *
   * `puppeteer-core` is 8.7 MB of a 173 MB install and is needed by exactly one
   * of three login strategies. Strategy 3 (paste a URL into the terminal) does
   * not need a browser at all, and that is the strategy a headless box, a
   * container, or anyone without Chrome will end up on.
   *
   * A static `import puppeteer from 'puppeteer-core'` made the module a HARD
   * requirement for every install and every `npm ci` — including the Docker
   * image, which ships no Chrome and can therefore never use this path.
   *
   * Now the module is `optionalDependencies`: present for most npm users, absent
   * in the slim image, and the await below is the single point that notices.
   * Throwing here is correct — the caller already wraps this call in a try/catch
   * that falls through to the terminal strategy, so a missing module degrades to
   * a working login rather than a crash.
   */
  let puppeteer: typeof import('puppeteer-core').default;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch {
    throw new Error(
      'The browser login needs `puppeteer-core`, which is not installed. ' +
        'Falling back to the terminal URL-paste method — run `npm install puppeteer-core` ' +
        'if you would rather use a browser window.',
    );
  }
  const browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: false,
    defaultViewport: null,
    // Use the user's OWN browser profile, not a throwaway one.
    //
    // Without `userDataDir`, puppeteer-core creates a fresh temporary profile
    // on every launch: no saved passwords, no password-manager extension, no
    // autofill. The operator then has to copy a 25-character password out of
    // 1Password by hand, every single time — reported in the field 2026-11-14
    // as the worst part of the login flow.
    //
    // Pointing at the real profile means the password manager's browser
    // integration works, and a session already established in that profile is
    // reused.
    //
    // CAVEAT, deliberate: a reused session means this strategy may complete
    // WITHOUT authenticating, so a successful run is not proof that the
    // credential step works. That distinction matters when debugging — test
    // with a clean profile if you need to prove authentication itself.
    //
    // `userDataDir` is opt-in via env so the old behaviour stays available
    // (and so a shared/CI box can opt out); it is not automatic, because
    // writing into a live browser profile is something an operator should be
    // able to decline.
    ...(process.env['CARELINK_BROWSER_PROFILE']
      ? { userDataDir: process.env['CARELINK_BROWSER_PROFILE'] }
      : {}),
    args: ['--no-first-run', '--no-default-browser-check', '--window-size=500,700'],
  });
  logger.info(
    process.env['CARELINK_BROWSER_PROFILE']
      ? 'Browser profile: ' + process.env['CARELINK_BROWSER_PROFILE']
      : 'Browser profile: temporary (no saved passwords — set CARELINK_BROWSER_PROFILE to reuse yours)',
    { component: 'login' },
  );

  const page = (await browser.pages())[0] || await browser.newPage();

  // Use CDP directly — puppeteer's high-level events don't reliably fire
  // for redirects to custom URL schemes (com.medtronic.carelink://...)
  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');

  return new Promise<string>((resolve, reject) => {
    let resolved = false;

    function extractCode(url: string): string | undefined {
      // Skip Auth0's own URLs (they have code_challenge= not code=)
      try { if (new URL(url).hostname === auth0Host) return undefined; } catch { /* custom scheme */ }
      const m = url.match(/[?&]code=([^&]+)/);
      return m?.[1];
    }

    function done(code: string): void {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      logger.info('Got authorization code', { component: 'login' });
      browser.close().catch(() => {});
      resolve(code);
    }

    function fail(err: Error): void {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      browser.close().catch(() => {});
      reject(err);
    }

    const timeout = setTimeout(
      () => fail(new Error('Login timed out after 5 minutes')),
      5 * 60 * 1000,
    );

    browser.on('disconnected', () => {
      fail(new Error('Browser was closed before login completed'));
    });

    // CDP: catch 302 responses with Location header containing the code
    cdp.on('Network.responseReceived', (event) => {
      if (resolved) return;
      const { status, headers } = event.response;
      if (status >= 300 && status < 400 && headers) {
        const location = headers['Location'] || headers['location'] || '';
        const code = extractCode(location);
        if (code) done(code);
      }
    });

    // CDP: catch requests triggered by redirects (redirect to custom scheme)
    cdp.on('Network.requestWillBeSent', (event) => {
      if (resolved) return;
      // Check the request URL itself (might be the custom scheme)
      const code = extractCode(event.request.url);
      if (code) { done(code); return; }
      // Check the redirect response that triggered this request
      if (event.redirectResponse) {
        const headers = event.redirectResponse.headers;
        const location = headers['Location'] || headers['location'] || '';
        const code = extractCode(location);
        if (code) done(code);
      }
    });

    // Fallback: puppeteer high-level events
    page.on('framenavigated', (frame) => {
      if (resolved || frame !== page.mainFrame()) return;
      const code = extractCode(frame.url());
      if (code) done(code);
    });

    browser.on('targetchanged', (target) => {
      if (resolved) return;
      const code = extractCode(target.url());
      if (code) done(code);
    });

    logger.info('Log in to CareLink in the browser window...', { component: 'login' });
    page.goto(fullUrl, { waitUntil: 'domcontentloaded' }).catch(() => {
      // Navigation error is expected if there's an immediate redirect
    });
  });
}

// ---------------------------------------------------------------------------
// Strategy 3: Terminal paste fallback (or a supplied callback URL)
// ---------------------------------------------------------------------------

/**
 * Pull the `code` parameter out of an OAuth callback URL.
 *
 * Pure, so it can be tested without a terminal or a network. Both shapes occur
 * in practice: the real redirect is the custom scheme named by `redirect_uri`
 * (`com.medtronic.carepartner:/sso?code=…`, note the single slash), and people
 * paste an `https://…/callback` URL when their browser rewrote it. That is why
 * this matches a query fragment rather than parsing an http URL.
 */
export function extractCallbackCode(raw: string): string | undefined {
  const text = raw.trim();
  if (text === '') return undefined;
  const match = text.match(/[?&#]code=([^&?#\s]+)/);
  if (!match) return undefined;
  let code = match[1];
  try {
    code = decodeURIComponent(code);
  } catch {
    // An OAuth code is opaque; a malformed percent-escape is still usable raw.
  }
  return code === '' ? undefined : code;
}

/**
 * Decide how strategy 3 gets its authorization code, without touching a
 * terminal — the terminal is passed in as `ask`.
 *
 * Three cases, and the third is the one that used to hang:
 *
 * 1. Config: `CARELINK_LOGIN_CALLBACK_URL` is set → take the code from it. No
 *    prompt, no URL printed, no browser opened. This is the only way to
 *    complete a login with no human at all.
 * 2. stdin is a TTY → ask, as before.
 * 3. stdin is NOT a TTY and no URL was supplied → throw immediately. The old
 *    code asked anyway, and under systemd that promise never settled: the unit
 *    reported `active (running)` at a readline prompt forever while holding no
 *    credential (measured 2026-12-04,
 *    `findings-log/2026-12-04-recovery-path-is-interactive` §1).
 *
 * `expectedState` is the `state` of the authorize URL this attempt issued. When
 * the supplied URL carries a different one it came from another attempt, and its
 * code cannot be redeemed with this attempt's verifier — so that is rejected
 * here rather than as an opaque `invalid_grant` from the token endpoint.
 */
export async function resolveTerminalAuthCode(
  env: NodeJS.ProcessEnv,
  isTTY: boolean,
  ask: (question: string) => Promise<string>,
  expectedState?: string,
): Promise<string> {
  const supplied = (env[CALLBACK_URL_ENV] ?? '').trim();
  if (supplied !== '') {
    const code = extractCallbackCode(supplied);
    if (!code) {
      throw new LoginRequiresHumanError(
        CALLBACK_URL_ENV + ' is set but contains no `code=` parameter. ' +
          'Paste the full URL the browser was redirected to, e.g. ' +
          "'<redirect-url>?code=…' — the address the browser actually landed on.",
      );
    }
    const suppliedState = (supplied.match(/[?&#]state=([^&?#\s]+)/) ?? [])[1];
    if (expectedState && suppliedState !== expectedState) {
      throw new LoginRequiresHumanError(
        CALLBACK_URL_ENV + ' holds the result of a DIFFERENT login attempt ' +
          "(its `state` is missing or does not match this attempt's). An authorization code is bound " +
          'to the PKCE challenge that requested it, so it cannot be redeemed here. Open the ' +
          'authorize URL the bridge logged for THIS attempt and supply that redirect URL, or ' +
          'start a fresh login.',
      );
    }
    logger.info('Using the callback URL from ' + CALLBACK_URL_ENV, { component: 'login' });
    return code;
  }

  if (!isTTY) {
    throw new LoginRequiresHumanError(
      'The login needs a human and stdin is not a terminal. Auth0\'s Universal Login ' +
        'page is JavaScript-rendered, so there is no HTTP-only way to log in ' +
        '(findings-log/2026-11-14-first-authenticated-login §4). Two supported ' +
        'non-interactive options: run `npm run login` on a machine with a browser ' +
        '(it writes logindata.json — copy it here, or point ' +
        'CARELINK_LOGINDATA_FILE at it), or open the authorize URL logged above, log in, ' +
        'and start again with ' + CALLBACK_URL_ENV + ' set to the redirect URL.',
    );
  }

  const pastedUrl = await ask('Paste the URL here: ');
  const code = extractCallbackCode(pastedUrl);
  if (!code) {
    throw new LoginRequiresHumanError('No code= found in that URL.');
  }
  return code;
}

interface TerminalStrategyOptions {
  /** The code is coming from `CARELINK_LOGIN_CALLBACK_URL`: print nothing, open nothing. */
  suppliedCallbackUrl?: boolean;
  /** The `state` from the authorize URL an earlier run issued, if any. */
  expectedState?: string;
  /** Where to park the PKCE verifier so a later run can redeem the code. */
  tokenPath: string;
}

async function loginViaTerminal(
  ssoConfig: Auth0SSOConfig,
  baseUrl: string,
  codeVerifier: string,
  options: TerminalStrategyOptions,
): Promise<string> {
  const client = ssoConfig.client;
  const authorizeUrl = baseUrl + ssoConfig.system_endpoints.authorization_endpoint_path;
  const state = options.expectedState ?? toBase64Url(crypto.randomBytes(16));
  const params = {
    client_id: client.client_id,
    response_type: 'code',
    scope: client.scope,
    audience: client.audience,
    redirect_uri: client.redirect_uri,
    code_challenge: codeChallengeFor(codeVerifier),
    code_challenge_method: 'S256',
    state,
  };
  const fullUrl = authorizeUrl + '?' + qs.stringify(params);

  if (!options.suppliedCallbackUrl) {
    console.log('');
    console.log('Open this URL and log in:');
    console.log(fullUrl);
    console.log('');
    console.log('After login the page will error — that\'s expected.');
    console.log('Open DevTools (F12) > Network tab, filter for "code=".');
    console.log('Right-click the request > Copy > Copy URL, then paste below.');
    console.log('');
    console.log('No terminal? Open that URL from the log, log in, then restart with');
    console.log(CALLBACK_URL_ENV + '=<the redirect URL> set.');
    console.log('');

    // Park the verifier BEFORE waiting, so the no-terminal route above works even
    // when this run ends at a prompt that is never answered (#341). A new
    // verifier is issued each run, so a stale record is worthless — which is why
    // the two documents replace each other rather than accumulating.
    try {
      savePendingLogin(options.tokenPath, { verifier: codeVerifier, state, createdAt: Date.now() });
    } catch (err) {
      logger.warn('Could not save the pending PKCE verifier — the callback-URL route will not work for this attempt', {
        component: 'login',
        error: (err as Error).message,
      });
    }

    // Only try to open a window when there IS a terminal session to show it in.
    // On a headless box `xdg-open` fails silently and the URL is what matters.
    if (process.stdin.isTTY) openBrowser(fullUrl);
  }

  return resolveTerminalAuthCode(
    process.env,
    Boolean(process.stdin.isTTY),
    prompt,
    options.expectedState,
  );
}

// ---------------------------------------------------------------------------
// Main login entry point
// ---------------------------------------------------------------------------
export async function login(isUS: boolean, username?: string, password?: string): Promise<LoginData> {
  const { ssoConfig, baseUrl } = await resolveAuth0Config(isUS);
  const client = ssoConfig.client;
  const tokenPath = loginDataFile();

  // A supplied callback URL is a COMPLETE answer to the login, so take strategy
  // 3 directly. Attempting the other two first would be pointless — and strategy
  // 1 in particular POSTs the username and password to Auth0, which is the exact
  // request an operator supplying a code is trying to avoid (#341).
  //
  // ⚠ It also decides the PKCE verifier, and this is not an optimisation. A code
  // is bound to the challenge in the authorize URL that requested it, so a code
  // obtained from a URL an EARLIER run printed can only be redeemed with that
  // run's verifier — which is why it was parked beside the token. Generating a
  // fresh one here would fail the exchange with `invalid_grant`, which reads like
  // a client bug rather than a two-run problem.
  const callbackUrlSupplied = (process.env[CALLBACK_URL_ENV] ?? '').trim() !== '';
  let pending: PendingLogin | undefined;
  if (callbackUrlSupplied) {
    pending = loadPendingLogin(tokenPath);
    if (!pending) {
      throw new LoginRequiresHumanError(
        CALLBACK_URL_ENV + ' is set, but no pending login attempt was found beside the ' +
          'token (or it has expired). An authorization code is bound to the PKCE challenge ' +
          'of the run that issued it, so the authorize URL has to come from a login attempt ' +
          'this installation started. Start one — `npm run login`, or let the service start ' +
          'and read the authorize URL from its log — then retry with the redirect URL.',
      );
    }
  }

  const codeVerifier = pending?.verifier ?? toBase64Url(crypto.randomBytes(32));
  const codeChallenge = codeChallengeFor(codeVerifier);

  let authCode: string | undefined;

  if (callbackUrlSupplied) {
    logger.info('Using ' + CALLBACK_URL_ENV + ' — skipping the automated and browser strategies', {
      component: 'login',
    });
    authCode = await loginViaTerminal(ssoConfig, baseUrl, codeVerifier, {
      suppliedCallbackUrl: true,
      expectedState: pending?.state,
      tokenPath,
    });
  }

  // Strategy 1: Automated login (no browser)
  if (!authCode && username && password) {
    try {
      authCode = await loginAutomated(username, password, ssoConfig, baseUrl, codeVerifier, codeChallenge);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('Invalid username or password')) throw new LoginRequiresHumanError(msg);
      if (msg.includes('CAPTCHA')) {
        logger.warn('CAPTCHA detected — opening browser', { component: 'login' });
      } else {
        logger.warn('Automated login failed', { component: 'login', error: msg });
        logger.info('Falling back to browser...', { component: 'login' });
      }
    }
  }

  // Strategy 2: Browser window (puppeteer-core)
  if (!authCode) {
    try {
      authCode = await loginViaBrowser(ssoConfig, baseUrl, codeChallenge);
    } catch (err) {
      const msg = (err as Error).message;
      logger.warn('Browser login failed', { component: 'login', error: msg });
      logger.info('Falling back to terminal...', { component: 'login' });
      authCode = await loginViaTerminal(ssoConfig, baseUrl, codeVerifier, { tokenPath });
    }
  }

  // Exchange authorization code for tokens
  logger.info('Exchanging code for tokens...', { component: 'login' });
  const tokenUrl = baseUrl + ssoConfig.system_endpoints.token_endpoint_path;
  const tokenResp = await axios.post(tokenUrl, qs.stringify({
    grant_type: 'authorization_code',
    client_id: client.client_id,
    code: authCode,
    redirect_uri: client.redirect_uri,
    code_verifier: codeVerifier,
  }), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  if (tokenResp.status !== 200) {
    throw new Error('Token exchange failed: ' + JSON.stringify(tokenResp.data));
  }

  logger.info('Got tokens', { component: 'login' });

  const loginData: LoginData = {
    access_token: tokenResp.data.access_token,
    refresh_token: tokenResp.data.refresh_token,
    scope: tokenResp.data.scope || client.scope,
    client_id: client.client_id,
    token_url: tokenUrl,
    audience: client.audience,
  };

  writeLoginDataAtomic(tokenPath, loginData);
  logger.info('Saved to ' + tokenPath, { component: 'login', path: tokenPath });
  // The login succeeded with this verifier, so the parked copy is spent. Left
  // behind, it would silently become the verifier for a LATER attempt's code and
  // fail the exchange with an opaque `invalid_grant`.
  clearPendingLogin(tokenPath);
  return loginData;
}

// ---------------------------------------------------------------------------
// Standalone CLI mode
// ---------------------------------------------------------------------------
/**
 * Should this module self-execute its CLI?
 *
 * ⚠ FALSE IN THE BUNDLE, always — see the identical note in `doctor.ts`. A
 * bundle is one file, so `import.meta.url` equals `process.argv[1]` and this is
 * true for every bundled CLI module simultaneously. Left unguarded, `login`
 * runs twice in the bundle, which for an INTERACTIVE prompt means the user is
 * asked to paste the OAuth redirect URL a second time.
 */
const isMainModule = !isBundledBuild() && process.argv[1] &&
  (path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) ||
   path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url).replace(/\.ts$/, '.js')));

/**
 * Run the interactive login CLI and return its exit code.
 *
 * Extracted from the `isMainModule` block for the same reason as `doctorCli`:
 * in a single-file bundle `import.meta.url` IS `process.argv[1]`, so the
 * `isMainModule` guard is true for every bundled module simultaneously and
 * cannot be used to pick a subcommand.
 */
export async function loginCli(): Promise<number> {
  // Interactive one-shot CLI: progress lines are the UX, so always show info.
  // (When login() runs inside the daemon, the daemon's verbose flag governs.)
  logger.setVerbose(true);

  const isUS = (process.env['MMCONNECT_SERVER'] || 'EU').toUpperCase() !== 'EU';
  logger.info(`Region: ${isUS ? 'US' : 'EU'}`, { component: 'login', region: isUS ? 'US' : 'EU' });

  if (fs.existsSync(loginDataFile())) {
    logger.info('logindata.json already exists.', { component: 'login', path: loginDataFile() });
    logger.info('Delete it first if you want to re-login.', { component: 'login' });
    return 0;
  }

  const username = process.env['CARELINK_USERNAME'];
  const password = process.env['CARELINK_PASSWORD'];

  if (username && password) {
    logger.info('Found credentials in .env, trying automated login first...', { component: 'login' });
  }

  try {
    await login(isUS, username, password);
    console.log('');
    console.log('Login successful! You can now run: npm start');
  } catch (err) {
    logger.error('Login failed', { component: 'login', error: (err as Error).message });
    return 1;
  }
  return 0;
}

if (isMainModule) {
  const dotenv = await import('dotenv');
  dotenv.config();
  process.exit(await loginCli());
}

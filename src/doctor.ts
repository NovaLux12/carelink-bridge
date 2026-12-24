import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import { loadLoginData, decodeTokenPayload } from './carelink/token.js';
import {
  DISCOVERY_APP_VERSION,
  buildDiscoveryUrl,
  CUMULUS_V13_PATH_SUFFIX,
  VERIFIED_AUTH0_V13_FAMILY,
} from './discovery.js';
import { configuredEnvRaw } from './config.js';
import { cumulusBaseUrlFrom, cumulusAppVersion, cumulusBodyRole, isCarePartnerRole, CumulusHttpError, cumulusRouteRetiredAdvice } from './carelink/cumulus.js';
import { resolveServerName, buildUrls, cumulusSiblingGeneration } from './carelink/urls.js';
import { newestReadingTimeMs, STALE_DATA_THRESHOLD_MINUTES } from './transform/index.js';
import { resolveLoginDataFile, isBundledBuild } from './data-paths.js';
import { apiSecretDigest } from './nightscout/upload.js';
import type { LoginData, CareLinkData } from './types/carelink.js';

/**
 * `npm run doctor` — a pre-flight check you can run the moment the pump pairs.
 * It validates local config and confirms CareLink and Nightscout are reachable
 * and that the Nightscout secret is right, without polling pump data. One
 * request each to two hosts (CareLink discovery is unauthenticated; Nightscout
 * is your own server), so it's safe to run repeatedly while debugging.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

export type Probe = (
  url: string,
  headers?: Record<string, string>,
) => Promise<{ status: number; data: unknown }>;

export function checkConfig(env: NodeJS.ProcessEnv): CheckResult {
  const required = ['CARELINK_USERNAME', 'CARELINK_PASSWORD', 'API_SECRET'] as const;
  const missing: string[] = required.filter(v => !configuredEnvRaw(env, v));
  // Nightscout needs a base URL in one of the two documented forms. Requiring
  // NS alone called a valid WEBSITE_HOSTNAME-only deployment "misconfigured".
  if (!configuredEnvRaw(env, 'NS') && !configuredEnvRaw(env, 'WEBSITE_HOSTNAME')) {
    missing.push('NS (or WEBSITE_HOSTNAME)');
  }
  if (missing.length > 0) {
    return {
      name: 'Config (.env)',
      status: 'fail',
      detail: `Missing required setting(s): ${missing.join(', ')}. See .env.example.`,
    };
  }
  return {
    name: 'Config (.env)',
    status: 'ok',
    detail: `All ${required.length + 1} required settings present (including a Nightscout base URL).`,
  };
}

/**
 * True when the access token's own `exp` claim is at or before `nowMs`.
 * doctor --deep never refreshes, so a 401 from an expired token must not be
 * reported as a region mismatch while the token row says a refresh is available.
 */
function isExpiredAccessToken(loginData: LoginData, nowMs: number): boolean {
  const payload = decodeTokenPayload(loginData.access_token);
  return !!payload && typeof payload.exp === 'number' && payload.exp * 1000 <= nowMs;
}

export function checkLoginData(loginData: LoginData | null, now = Date.now()): CheckResult {
  const name = 'CareLink login (logindata.json)';
  // FAIL, not warn, when nothing is there — issue #145's exit-code ask.
  //
  // It used to be a `!`, which meant exit 0, which meant `npm run doctor &&`
  // proceeded on a box that could not authenticate at all. `deploy/README.md`
  // advertised exactly that pattern as a pre-start gate. A gate whose most
  // likely failure mode reports "ready" is worse than no gate: the operator
  // reads a zero exit as proof and starts the service into a login loop.
  //
  // The first-run story is unchanged in substance (you still log in before
  // starting), only in honesty: doctor now says so with a non-zero exit instead
  // of a warning that scrolls past.
  if (!loginData) {
    return {
      name,
      status: 'fail',
      detail: 'Not found or incomplete — the bridge cannot authenticate. Run "npm run login" first.',
    };
  }

  const payload = decodeTokenPayload(loginData.access_token);
  if (!payload || typeof payload.exp !== 'number') {
    return { name, status: 'fail', detail: 'Token present but its claims could not be decoded — run "npm run login" again.' };
  }

  const details = (payload.token_details ?? {}) as Record<string, unknown>;
  const who = typeof details.preferred_username === 'string' ? details.preferred_username : undefined;
  const country = typeof details.country === 'string' ? details.country : undefined;
  const minsLeft = Math.round((payload.exp * 1000 - now) / 60000);

  const idParts = [who && `user ${who}`, country && `country ${country}`].filter(Boolean).join(', ');
  const idSuffix = idParts ? ` (${idParts})` : '';

  // An EXPIRED access token stays a warning on purpose: it is the normal state
  // between fetches, the refresh token is what actually authenticates, and
  // failing here would make doctor red on a perfectly working installation.
  // Whether that refresh still works is `--deep`'s question ("CareLink token
  // (deep)" + the data row), which is where a dead refresh token shows up.
  if (minsLeft <= 0) {
    return { name, status: 'warn', detail: `Access token expired ${-minsLeft} min ago${idSuffix} — will refresh on next fetch, or re-login if that fails.` };
  }
  return { name, status: 'ok', detail: `Token valid, ~${minsLeft} min until refresh${idSuffix}.` };
}

/**
 * Fetch the discovery document, returning both the reachability verdict and the
 * body (for the region cross-check).
 *
 * One probe rather than two: the region check needs the same document the
 * reachability check already fetched, and re-requesting it would double the
 * requests this pre-flight makes to Medtronic — which the research repo's
 * probing budget treats as a real cost.
 */
export async function probeDiscovery(
  probe: Probe,
  isUS: boolean,
): Promise<{ result: CheckResult; document: unknown }> {
  const name = 'CareLink reachable';
  const host = isUS ? 'clcloud.minimed.com' : 'clcloud.minimed.eu';
  // Built from the same constant login uses. This used to be a hardcoded
  // `.../discover/android/3.6` literal (issue #145): moving DISCOVERY_APP_VERSION
  // changed what login probed and left doctor checking a URL the bridge no
  // longer used, so doctor could report a green reachability check for a pin
  // that login had already abandoned.
  const url = buildDiscoveryUrl(isUS);
  try {
    const { status, data } = await probe(url);
    if (status === 200) {
      return {
        result: { name, status: 'ok', detail: `Discovery endpoint reachable (${isUS ? 'US' : 'EU'} region, pin ${DISCOVERY_APP_VERSION}).` },
        document: data,
      };
    }
    return {
      result: { name, status: 'fail', detail: `Discovery endpoint returned HTTP ${status} (expected 200) for pin ${DISCOVERY_APP_VERSION}.` },
      document: undefined,
    };
  } catch (e) {
    return {
      result: { name, status: 'fail', detail: `Could not reach ${host}: ${(e as Error).message}` },
      document: undefined,
    };
  }
}

/**
 * Report the cumulus track the discovery document declares for this region.
 *
 * The gate itself lives in `login-errors.ts` (`assertSupportedCumulusTrack`) and
 * only fires during login. Doctor's job is to *say what it saw* before anyone
 * attempts a login, because "login works, then the data call fails with no named
 * error" is the #75 failure mode — an off-track pin that passes every
 * key-presence check.
 *
 * Deliberately reports rather than gates: a non-v13 track is a `fail` here
 * because the bridge cannot use it, but the message names the observed URL so
 * the fix is obvious. An entry with no `baseUrlCumulus` at all is also a `fail`
 * for the same reason — the data plane is unknown, and guessing it is what
 * issue #75 exists to prevent.
 */
export function checkCumulusTrack(document: unknown, region: string): CheckResult {
  const name = 'CareLink cumulus track';
  const cp = (document as { CP?: unknown } | null)?.CP;
  if (!Array.isArray(cp)) {
    return { name, status: 'warn', detail: 'Discovery document carried no readable CP[] entries, so the track could not be read.' };
  }

  const entry = cp.find(
    (e): e is { region?: unknown; baseUrlCumulus?: unknown } =>
      !!e && typeof e === 'object' && String((e as { region?: unknown }).region).toUpperCase() === region.toUpperCase(),
  );
  if (!entry) {
    return { name, status: 'warn', detail: `Discovery document has no CP entry for region ${region}, so the track could not be read.` };
  }

  const cumulus = entry.baseUrlCumulus;
  if (typeof cumulus !== 'string') {
    return {
      name,
      status: 'fail',
      detail: `Region ${region} declares no baseUrlCumulus, so the data plane is unknown. ` +
        `This bridge requires "${CUMULUS_V13_PATH_SUFFIX}" (issue #75).`,
    };
  }

  if (cumulus.endsWith(CUMULUS_V13_PATH_SUFFIX)) {
    return { name, status: 'ok', detail: `Region ${region} declares ${cumulus} — the v13 track this bridge requires.` };
  }

  return {
    name,
    status: 'fail',
    detail: `Region ${region} declares ${cumulus}, which is NOT the "${CUMULUS_V13_PATH_SUFFIX}" track this bridge requires. ` +
      `Login would succeed and the data call would then fail with no named error — the #75 failure. ` +
      `Keep DISCOVERY_APP_VERSION on ${VERIFIED_AUTH0_V13_FAMILY.join(', ')}.`,
  };
}

/**
 * Flatten the discovery document's `supportedCountries` into `CODE -> region`.
 *
 * The live shape is a LIST of single-key objects:
 *   `[{ "US": { region: "US", isoCode, iso3Code, flag } }, { "IT": { region: "EU", … } }, …]`
 * 109 entries, regions `US` / `EU` / `CLINICAL`. Returns an empty map on any
 * other shape rather than throwing — a changed document shape is worth a
 * warning, not a crashed pre-flight.
 */
export function countryRegions(document: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const list = (document as { supportedCountries?: unknown } | null)?.supportedCountries;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    for (const [code, value] of Object.entries(entry as Record<string, unknown>)) {
      const region = (value as { region?: unknown } | null)?.region;
      if (typeof region === 'string') out.set(code.toUpperCase(), region);
    }
  }
  return out;
}

/**
 * Does the configured region agree with the country the account is in?
 *
 * This is the honest half of "is my region wrong?" that issue #145 asks for. It
 * does NOT read the account (that needs a token — `/patient/users/me` is 401
 * unauthenticated), so it cannot answer for a specific account. What it CAN do
 * without a token is catch the configuration that is wrong for *any* account in
 * the operator's country: `supportedCountries` maps every country to the region
 * that serves it, and nothing in the bridge currently checks that against
 * `MMCONNECT_SERVER`.
 *
 * `MMCONNECT_COUNTRYCODE` is optional and defaults to `gb` in the client, so the
 * check is a warn — silence here would be wrong (a US account pointed at the EU
 * host gets 401s that read like invalid credentials), but failing hard would
 * break the common case where the operator simply never set the country and the
 * default happens to be right.
 */
export function checkRegion(document: unknown, env: NodeJS.ProcessEnv): CheckResult {
  const name = 'CareLink region';
  const configuredIsUS = (env['MMCONNECT_SERVER'] || 'EU').toUpperCase() !== 'EU';
  const configuredRegion = configuredIsUS ? 'US' : 'EU';

  // `MMCONNECT_SERVERNAME` overrides the host entirely, which makes the
  // EU/US question moot — the operator has named a host directly.
  if (env['MMCONNECT_SERVERNAME']?.trim()) {
    return {
      name,
      status: 'ok',
      detail: `Host set explicitly via MMCONNECT_SERVERNAME (${env['MMCONNECT_SERVERNAME'].trim()}); the EU/US switch does not apply.`,
    };
  }

  if (configuredEnvRaw(env, 'MMCONNECT_COUNTRYCODE')?.trim() === undefined || configuredEnvRaw(env, 'MMCONNECT_COUNTRYCODE')?.trim() === '') {
    return {
      name,
      status: 'warn',
      detail:
        `MMCONNECT_COUNTRYCODE is unset, so the account country could not be cross-checked ` +
        `against MMCONNECT_SERVER selecting ${configuredRegion}. Set MMCONNECT_COUNTRYCODE to your ` +
        `country code to run the check.`,
    };
  }
  const code = (configuredEnvRaw(env, 'MMCONNECT_COUNTRYCODE')?.trim() ?? '').toUpperCase();
  const regions = countryRegions(document);
  if (regions.size === 0) {
    return {
      name,
      status: 'warn',
      detail: 'Discovery document carried no readable supportedCountries, so the region could not be cross-checked.',
    };
  }

  const expected = regions.get(code);
  if (!expected) {
    return {
      name,
      status: 'warn',
      detail: `Country "${code}" is not in the discovery document's 109 supportedCountries — region not cross-checked.`,
    };
  }

  if (expected === configuredRegion) {
    return { name, status: 'ok', detail: `${code} is served by the ${expected} region, matching MMCONNECT_SERVER.` };
  }
  return {
    name,
    status: 'fail',
    detail: `${code} is served by the ${expected} region but MMCONNECT_SERVER selects ${configuredRegion}. ` +
      `Set MMCONNECT_SERVER=${expected === 'US' ? 'US' : 'EU'} (or unset it for the EU default), or set ` +
      `MMCONNECT_COUNTRYCODE if you are not in ${code}.`,
  };
}

/**
 * Read the `message` field of a `/api/v1/verifyauth` body, upper-cased.
 *
 * Nightscout answers `{status:200, message:{canRead,canWrite,isAdmin,message:"OK",…}}`
 * on current versions — a NESTED object — but older versions answered
 * `{status:200, message:"OK"}`. Both shapes are live, so this flattens either.
 * Getting this wrong is how a working secret gets reported as rejected: the
 * old `String(message)` on the nested object yields "[object Object]", which
 * contains no "OK".
 */
function verifyAuthMessage(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const outer = data as { message?: unknown };
  const inner =
    outer.message && typeof outer.message === 'object'
      ? (outer.message as { message?: unknown }).message
      : outer.message;
  return typeof inner === 'string' ? inner.toUpperCase() : '';
}

export async function checkNightscout(probe: Probe, baseUrl: string | undefined, secret: string | undefined): Promise<CheckResult[]> {
  const reachName = 'Nightscout reachable';
  const authName = 'Nightscout API secret';

  if (!baseUrl) {
    return [{ name: reachName, status: 'fail', detail: 'No NS URL configured.' }];
  }
  const base = baseUrl.replace(/\/+$/, '');
  // SHA-512 hex, from the sender-shared helper (see apiSecretDigest in
  // src/nightscout/upload.ts for the Nightscout-version evidence). CodeQL
  // js/weak-cryptographic-algorithm alert 6.
  const hashed = secret ? apiSecretDigest(secret) : undefined;

  // ⚠ `/api/v1/status.json` is NOT public on a default-install Nightscout.
  // With `AUTH_DEFAULT_ROLES` at its standard `denied`, an unauthenticated
  // status.json returns **401** — measured against Nightscout 15.0.9,
  // 2026-11-15. Probing it without the secret therefore reports a perfectly
  // healthy, correctly-secured server as "unreachable", and — because the old
  // code returned early on `!reachOk` — it never went on to check the secret
  // that would have proved the server was fine. A false ✗ on the single check
  // most likely to be read before a first start.
  //
  // So the reachability probe carries the secret when one is configured. A 401
  // WITH a secret present is no longer a reachability failure — the host
  // answered, which is what reachability means — it is an auth failure, and
  // verifyauth below is what names it.
  let reachStatus: number | undefined;
  const results: CheckResult[] = [];
  try {
    const { status } = await probe(
      `${base}/api/v1/status.json`,
      hashed ? { 'api-secret': hashed } : undefined,
    );
    reachStatus = status;
  } catch (e) {
    results.push({ name: reachName, status: 'fail', detail: `Could not reach ${base}: ${(e as Error).message}` });
    return results;
  }

  if (reachStatus === 200) {
    results.push({ name: reachName, status: 'ok', detail: `${base} responded 200.` });
  } else if ((reachStatus === 401 || reachStatus === 403) && hashed) {
    // The server answered and refused us: reachable, and the reason is auth.
    // Report reachability as OK and let the secret check carry the failure, so
    // one root cause produces one ✗ rather than two.
    results.push({
      name: reachName,
      status: 'ok',
      detail: `${base} answered HTTP ${reachStatus} — reachable, but it rejected the API secret (see the next check).`,
    });
  } else {
    results.push({
      name: reachName,
      status: 'fail',
      detail: `${base}/api/v1/status.json returned HTTP ${reachStatus}.`,
    });
    return results;
  }

  if (!secret) {
    return results;
  }

  // /api/v1/verifyauth reports whether the api-secret is accepted, without writing.
  try {
    const { status, data } = await probe(`${base}/api/v1/verifyauth`, { 'api-secret': hashed! });
    const message = verifyAuthMessage(data);
    if (status === 200 && message.includes('OK')) {
      results.push({ name: authName, status: 'ok', detail: 'API_SECRET accepted by Nightscout.' });
    } else if (status === 401 || status === 403) {
      results.push({ name: authName, status: 'fail', detail: `API_SECRET rejected (HTTP ${status}). Check it matches your Nightscout site.` });
    } else {
      results.push({ name: authName, status: 'fail', detail: `API_SECRET rejected (verifyauth said "${message || 'HTTP ' + status}"). Check it matches your Nightscout site.` });
    }
  } catch (e) {
    results.push({ name: authName, status: 'warn', detail: `Could not verify API_SECRET: ${(e as Error).message}` });
  }
  return results;
}

// ---------------------------------------------------------------------------
// `--deep`: the authenticated half (issue #145)
//
// Everything above this line is unauthenticated and must stay that way: the
// plain `npm run doctor` has to work on a box with no account, no token and no
// network, because it is the first thing a new operator runs. `--deep` is the
// only mode allowed to need credentials, and every check below either performs
// a real request or reports why it could not.
//
// The five failures the project lists as likely, and which check names each:
//
//   MFA / bad password  → "CareLink login attempt"   (attempts a token refresh)
//   204 empty response  → "CareLink data (display/message)"  (CumulusHttpError)
//   206 upgrade-needed  → same row: a RETIRED ROUTE, not a version floor (#326).
//                         The row re-issues the request once at a high
//                         appVersion and reports whether the answer moved.
//   stale-but-200       → "CareLink newest SGV"
//   wrong endpoint gen  → "CareLink cumulus track" (declared) + the data row
//                         (which generation actually answered)
// ---------------------------------------------------------------------------

/**
 * One HTTP request, method included.
 *
 * `Probe` above is GET-only and is used by every existing check, so it is left
 * alone. The deep checks need POST (`display/message`, the Nightscout write
 * test) and DELETE (cleanup), and threading a method through the old signature
 * would have meant touching every existing test stub for no benefit.
 */
export type HttpRequest = (req: {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}) => Promise<{ status: number; data: unknown }>;

/** Resolve the region the account's `country` claim belongs to, if known. */
function regionForCountry(country: string | undefined, document: unknown): string | undefined {
  if (!country) return undefined;
  const mapped = countryRegions(document).get(country.toUpperCase());
  // `supportedCountries` is the only authority the project has for this
  // mapping; when the document did not arrive, say nothing rather than guess
  // from the EU/US host pair.
  return mapped;
}

/**
 * `/users/me` — the account's role, and whether its `country` claim agrees with
 * the region `MMCONNECT_SERVER` selects.
 *
 * This is the answer to "is my region wrong FOR THIS ACCOUNT", which the
 * unauthenticated region row above deliberately cannot give: that one compares
 * the operator's `MMCONNECT_COUNTRYCODE` against the discovery document, so it
 * is blind to an account whose own country differs from the configured one
 * (a UK resident on a US-hosted account, say). The token's
 * `token_details.country` is the vendor's own statement about the account, so
 * it is the honest second opinion.
 *
 * A role of `PATIENT_*` is reported, not failed: a patient account is a valid
 * configuration (measured live 2026-11-14 — a patient account reports
 * `PATIENT_OUS`). It only becomes the explanation for a 204 further down, and
 * that row names it there.
 */
export async function checkAccountIdentity(
  http: HttpRequest,
  loginData: LoginData | null,
  env: NodeJS.ProcessEnv,
  document: unknown,
  now = Date.now(),
): Promise<{ result: CheckResult; user?: Record<string, unknown>; region?: string }> {
  const name = 'CareLink account (/users/me)';

  if (!loginData?.access_token) {
    return {
      result: {
        name,
        status: 'fail',
        detail: 'No access token, so the account could not be read. Run "npm run login" first.',
      },
    };
  }

  const serverName = resolveServerName(env['MMCONNECT_SERVER'], env['MMCONNECT_SERVERNAME']);
  const urls = buildUrls(serverName, configuredEnvRaw(env, 'MMCONNECT_COUNTRYCODE') || 'gb', configuredEnvRaw(env, 'MMCONNECT_LANGCODE') || 'en');

  let body: unknown;
  let status: number;
  try {
    ({ status, data: body } = await http({
      method: 'GET',
      url: urls.me,
      headers: { Authorization: 'Bearer ' + loginData.access_token, Accept: 'application/json' },
    }));
  } catch (e) {
    return { result: { name, status: 'fail', detail: `Could not reach ${urls.me}: ${(e as Error).message}` } };
  }

  if (status === 401 || status === 403) {
    const expired = isExpiredAccessToken(loginData, now);
    return {
      result: {
        name,
        status: 'fail',
        detail: expired
          ? `${urls.me} answered HTTP ${status}. The access token in logindata.json is expired and ` +
            `doctor --deep does not refresh it, so this call could not authenticate. This is NOT a ` +
            `region mismatch: the token row above reports the refresh token, and the daemon will ` +
            `refresh on its next fetch. Re-run doctor after a fetch or "npm run login".`
          : `${urls.me} answered HTTP ${status}. The token is not valid for this host — the usual ` +
            `cause is a region mismatch (login went to a different server than the data calls). ` +
            `Check MMCONNECT_SERVER/MMCONNECT_SERVERNAME against the "CareLink region" row.`,
      },
    };
  }
  if (status !== 200) {
    return { result: { name, status: 'fail', detail: `${urls.me} answered HTTP ${status} (expected 200).` } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    // A 200 that is not an object is the UnexpectedUserInfoError case in
    // src/login-errors.ts; doctor's job is only to see it coming.
    return {
      result: {
        name,
        status: 'fail',
        detail: `${urls.me} answered 200 with ${Array.isArray(body) ? 'an array' : typeof body}, not a user record — ` +
          `every data call downstream would be addressed to an empty identity.`,
      },
    };
  }

  const user = body as Record<string, unknown>;
  const role = typeof user['role'] === 'string' ? user['role'] : '(absent)';
  const payload = decodeTokenPayload(loginData.access_token);
  const details = (payload?.['token_details'] ?? {}) as Record<string, unknown>;
  const claimCountry = typeof details['country'] === 'string' ? details['country'] : undefined;
  const userCountry = typeof user['country'] === 'string' ? user['country'] : undefined;

  const configuredIsUS = (env['MMCONNECT_SERVER'] || 'EU').toUpperCase() !== 'EU';
  const configuredRegion = env['MMCONNECT_SERVERNAME']?.trim()
    ? undefined
    : configuredIsUS ? 'US' : 'EU';

  // BOTH sources are checked when they disagree. `token_details.country` is what
  // the issue names and is the vendor's statement at login time; `/users/me`
  // is the vendor's statement right now. If they disagree they describe
  // different servers, which is itself the region bug — so a mismatch between
  // them is never resolved by preferring one.
  const claimRegion = regionForCountry(claimCountry, document);
  const userRegion = regionForCountry(userCountry, document);
  const observedRegion = claimRegion ?? userRegion;

  const parts = [
    `role ${role}`,
    userCountry && `account country ${userCountry}`,
    claimCountry && claimCountry !== userCountry && `token claim ${claimCountry}`,
  ]
    .filter(Boolean)
    .join(', ');

  if (!configuredRegion) {
    return {
      result: {
        name,
        status: 'ok',
        detail: `${parts || 'account read'}. Host pinned by MMCONNECT_SERVERNAME, so the region cross-check does not apply.`,
      },
    };
  }
  if (!observedRegion) {
    return {
      result: {
        name,
        status: 'warn',
        detail: `${parts || 'account read'}. No country claim to compare, or the discovery document's ` +
          `supportedCountries did not arrive, so the region was not cross-checked.`,
      },
    };
  }
  if (claimRegion && userRegion && claimRegion !== userRegion) {
    return {
      result: {
        name,
        status: 'fail',
        detail: `${parts}. The token's country maps to the ${claimRegion} region but /users/me reports a ` +
          `country served by ${userRegion} — the two statements disagree, so at least one host is wrong ` +
          `for this account. Re-login with MMCONNECT_SERVER set to ${userRegion}.`,
      },
      user,
      region: userRegion,
    };
  }
  if (observedRegion === configuredRegion) {
    return {
      result: { name, status: 'ok', detail: `${parts}. ${claimCountry ?? userCountry} is served by ${observedRegion}, matching MMCONNECT_SERVER.` },
      user,
      region: observedRegion,
    };
  }
  return {
    result: {
      name,
      status: 'fail',
      detail: `${parts}. The account's country is served by the ${observedRegion} region but ` +
        `MMCONNECT_SERVER selects ${configuredRegion}. Data calls will be refused in a way that ` +
        `reads like bad credentials. Set MMCONNECT_SERVER=${observedRegion}.`,
    },
    user,
    region: observedRegion,
  };
}

/**
 * The stored token, judged as an authenticated pre-flight rather than as a note.
 *
 * Why this is a separate row from `CareLink login (logindata.json)` above: that
 * row is deliberately a *warning* when nothing is there, because the plain
 * `npm run doctor` must not fail on a box that has not logged in yet (the
 * documented first-run flow). `--deep` is a different question — "can this
 * installation authenticate right now" — and there the honest answer to a
 * missing or expired-and-unrefreshable token is `fail`, which is the issue's
 * explicit ask.
 *
 * What it deliberately does NOT do: post credentials. Doing so would either
 * need a browser (the MFA/CAPTCHA path login.ts falls back to) or would trip
 * CAPTCHA and lock the operator out of their own account. So the MFA failure is
 * reported as "not attemptable here" rather than claimed as either pass or
 * fail — silently passing would be the worse of the two lies.
 */
export function checkTokenUsable(loginData: LoginData | null, now: number): CheckResult {
  const name = 'CareLink token (deep)';

  if (!loginData) {
    return {
      name,
      status: 'fail',
      detail:
        'No logindata.json — this installation cannot authenticate. Run "npm run login". ' +
        '(Plain `npm run doctor` reports this as a warning so it stays usable before first login.)',
    };
  }

  const payload = decodeTokenPayload(loginData.access_token);
  if (!payload || typeof payload.exp !== 'number') {
    return {
      name,
      status: 'fail',
      detail: 'The access token\'s claims cannot be decoded, so its expiry is unknown. Re-run "npm run login".',
    };
  }

  const minsLeft = Math.round((payload.exp * 1000 - now) / 60000);
  const hasRefresh = typeof loginData.refresh_token === 'string' && loginData.refresh_token !== '';

  if (minsLeft > 0) {
    return {
      name,
      status: 'ok',
      detail:
        `Access token valid for ~${minsLeft} min. Login itself is NOT re-attempted: an MFA/CAPTCHA ` +
        `wall can only be seen by an interactive login ("npm run login"), not by a pre-flight.`,
    };
  }
  if (!hasRefresh) {
    return {
      name,
      status: 'fail',
      detail:
        `Access token expired ${-minsLeft} min ago and the file carries no refresh token, so it cannot ` +
        `recover. Run "npm run login".`,
    };
  }
  return {
    name,
    status: 'ok',
    detail:
      `Access token expired ${-minsLeft} min ago; a refresh token is present, so the next fetch will ` +
      `refresh it. If the refresh token is dead, the data row below will fail with a 401/403.`,
  };
}

/** 24 hex chars. The only `_id` shape Nightscout accepts — see the write test. */
function disposableId(now: number): string {
  // Measured 2026-11-29 against a live Nightscout 15.x: a human-readable
  // `carelink-bridge-doctor-<epoch>` id is REFUSED with HTTP 400 "Invalid _id
  // format — must be 24-character hex string". So the id cannot literally
  // spell what it is in the database; it is made self-describing in the
  // DECODED way instead — a fixed `cbdr` prefix (hex "63626472") on every id
  // this test has ever written, then 8 hex digits of seconds and 8 of random,
  // so a row that leaks past a crash is still attributable by its `device`
  // field and its `_id` prefix.
  const prefix = Buffer.from('cbdr', 'ascii').toString('hex');
  const seconds = Math.floor(now / 1000).toString(16).padStart(8, '0').slice(-8);
  const random = crypto.randomBytes(4).toString('hex');
  return `${prefix}${seconds}${random}`;
}

/**
 * Nightscout write-then-verify against a throwaway record.
 *
 * WHY A WRITE AT ALL. Reading is not the thing that breaks. The failures this
 * project actually sees on the write path are: a proxy that answers `200
 * text/html` with a login page (upload() refuses a non-array body for exactly
 * that reason), a `_id` shape the server rejects, and a secret that can read
 * but not write. `verifyauth` proves the secret is *recognised*; only a real
 * insert proves the write path — and only reading it back proves it landed.
 *
 * SAFETY, in order of importance:
 *   - It only ever writes ONE devicestatus document, with an `_id` minted here
 *     and nowhere else (`disposableId`), and `device: carelink-bridge-doctor`.
 *   - The delete is `DELETE /api/v1/devicestatus.json?find[_id]=<that id>` —
 *     an exact match on the id it just minted. Measured 2026-11-29: the
 *     path form `DELETE .../devicestatus.json/<id>` is 404 on Nightscout 15.x,
 *     so the id-filter form is the only one that can work; a filter on a
 *     24-hex random id cannot select a row this run did not create.
 *   - It confirms the delete by reading the id back and requiring an empty
 *     array. A failed delete is reported as a `fail` naming the id, so an
 *     operator can remove it by hand — never silently left behind.
 *   - It is skipped unless `writeTest` is set. `--deep` alone never writes.
 */
export async function checkNightscoutWrite(
  http: HttpRequest,
  baseUrl: string | undefined,
  secret: string | undefined,
  now: number,
): Promise<CheckResult> {
  const name = 'Nightscout write test';

  if (!baseUrl) return { name, status: 'fail', detail: 'No NS URL configured.' };
  if (!secret) return { name, status: 'fail', detail: 'No API_SECRET configured, so no write can be attempted.' };

  const base = baseUrl.replace(/\/+$/, '');
  // SHA-512 hex (CodeQL js/weak-cryptographic-algorithm alert 5), same helper
  // the uploader uses.
  const headers = { 'api-secret': apiSecretDigest(secret) };
  const id = disposableId(now);
  const doc = {
    _id: id,
    created_at: new Date(now).toISOString(),
    device: 'carelink-bridge-doctor',
    notes: 'carelink-bridge doctor --write-test — safe to delete',
    uploader: { battery: 100 },
  };

  const fail = (detail: string): CheckResult => ({ name, status: 'fail', detail });

  // 1. Write.
  let written: unknown;
  try {
    const { status, data } = await http({
      method: 'POST',
      url: `${base}/api/v1/devicestatus.json`,
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: [doc],
    });
    written = data;
    if (status !== 200) {
      return fail(
        `POST devicestatus.json answered HTTP ${status}${typeof data === 'string' ? ` (${data.slice(0, 120)})` : ''}. ` +
          `A proxy/SSO login page in front of Nightscout looks like this — it answers HTML, not JSON.`,
      );
    }
  } catch (e) {
    return fail(`Could not POST to ${base}: ${(e as Error).message}`);
  }

  // 2. Read it back. A 200 that stored nothing is the silent-discard case.
  let readBack: unknown;
  try {
    const { status, data } = await http({
      method: 'GET',
      url: `${base}/api/v1/devicestatus.json?find%5B_id%5D=${id}`,
      headers,
    });
    readBack = data;
    if (status !== 200) return fail(`Read-back answered HTTP ${status}. Wrote ${id}; it may need removing by hand.`);
  } catch (e) {
    return fail(`Could not read ${id} back: ${(e as Error).message}`);
  }
  if (!Array.isArray(readBack) || readBack.length === 0) {
    return fail(
      `Nightscout accepted the write but the record is not there (read-back returned ` +
        `${Array.isArray(readBack) ? 'an empty array' : typeof readBack}). That is the silent-discard ` +
        `failure upload() exists to catch, seen here before any real data is at risk.`,
    );
  }

  // 3. Delete, by exact id only.
  try {
    const { status } = await http({
      method: 'DELETE',
      url: `${base}/api/v1/devicestatus.json?find%5B_id%5D=${id}`,
      headers,
    });
    if (status !== 200) {
      return fail(
        `Write and read-back worked, but the cleanup DELETE answered HTTP ${status}. ` +
          `One throwaway devicestatus row (${id}, device "carelink-bridge-doctor") is still in ` +
          `Nightscout — delete it by id before it shows on any report.`,
      );
    }
  } catch (e) {
    return fail(
      `Write and read-back worked, but cleanup failed (${(e as Error).message}). One throwaway ` +
        `devicestatus row (${id}, device "carelink-bridge-doctor") is still in Nightscout — delete it by id.`,
    );
  }

  // 4. Confirm the delete actually removed THAT row. An unreadable 200 (proxy
  // object, HTML page, null body) is NOT evidence the row is gone: report it
  // as unconfirmed and name the id, exactly as the read-back step does.
  try {
    const { data } = await http({
      method: 'GET',
      url: `${base}/api/v1/devicestatus.json?find%5B_id%5D=${id}`,
      headers,
    });
    if (!Array.isArray(data)) {
      const shape = data === null ? 'null' : typeof data === 'object' ? 'an object' : typeof data;
      return fail(
        `Could not confirm the delete of ${id}: the confirmation GET returned ${shape} instead of an array. ` +
          `A throwaway devicestatus row (${id}, device "carelink-bridge-doctor") may still be in Nightscout — ` +
          `check and delete it by id.`,
      );
    }
    if (data.length > 0) {
      return fail(
        `DELETE reported success but ${id} is still readable — the row was not removed. ` +
          `Delete it by id in Nightscout.`,
      );
    }
  } catch (e) {
    return fail(`Could not confirm the delete of ${id}: ${(e as Error).message}. Check it is gone.`);
  }

  const echoedId = Array.isArray(written) && written[0] && typeof written[0] === 'object'
    ? (written[0] as { _id?: unknown })._id
    : undefined;
  return {
    name,
    status: 'ok',
    detail:
      `Wrote, read back and deleted a throwaway devicestatus record (${id}` +
      `${echoedId === id ? ', echoed by the server' : ''}). The write path works and the cleanup is verified gone.`,
  };
}

/**
 * The newest SGV's age — the only check that can see "stale but 200".
 *
 * A legacy backend answering 200 with the last records it ever held passes
 * every other check in this file: reachable, authenticated, right track, right
 * region. The pipeline then refuses the payload (`transform()` returns
 * `stale: true` above `STALE_DATA_THRESHOLD_MINUTES`), so the bridge reports
 * success while writing nothing — the failure #194/#196 chased through three
 * separate fixes. Doctor reporting the age, against the SAME constant the gate
 * uses, makes it visible before a deploy rather than via a flat graph.
 *
 * Two independent clocks are used, deliberately, and the detail names both:
 *   - `currentServerTime` vs `lastMedicalDeviceDataUpdateServerTime` — the
 *     pipeline's own gate, and the number that decides if the payload is
 *     refused. Absent on the v13 display/message shape (the gate then skips).
 *   - newest `sgs[]` timestamp vs wall clock — available on every shape, and
 *     the only age signal when the device clock is missing. Bounded by a
 *     generous tolerance because pump and host clocks are not synchronised.
 */
export function checkNewestSgvAge(
  payload: CareLinkData | undefined,
  now: number,
): CheckResult {
  const name = 'CareLink newest SGV';

  if (!payload) {
    return { name, status: 'warn', detail: 'No payload was fetched, so no reading age could be measured.' };
  }

  const newest = newestReadingTimeMs(payload);
  const readingCount = Array.isArray(payload.sgs) ? payload.sgs.length : 0;

  // No readings at all is its own state: the endpoint answered 200 and carried
  // nothing to age. Reporting `ok` there would call an empty feed healthy.
  if (readingCount === 0) {
    return {
      name,
      status: 'warn',
      detail: 'The payload carried no readings (sgs[] empty), so there was nothing to date. A 200 with no ' +
        'readings is normal on an account with no sensor paired.',
    };
  }
  const serverNow =
    typeof payload.currentServerTime === 'number' && Number.isFinite(payload.currentServerTime)
      ? payload.currentServerTime
      : undefined;
  const deviceUpdate =
    typeof payload.lastMedicalDeviceDataUpdateServerTime === 'number' &&
    Number.isFinite(payload.lastMedicalDeviceDataUpdateServerTime)
      ? payload.lastMedicalDeviceDataUpdateServerTime
      : undefined;

  const parts: string[] = [];

  // Gate clock: exactly the comparison transform() makes.
  let gateStale = false;
  if (serverNow !== undefined && deviceUpdate !== undefined) {
    const recency = (serverNow - deviceUpdate) / 60000;
    gateStale = recency > STALE_DATA_THRESHOLD_MINUTES;
    parts.push(
      `payload is ${recency.toFixed(1)} min old by the device clock ` +
        `(refused above ${STALE_DATA_THRESHOLD_MINUTES} min)`,
    );
  } else {
    parts.push('no device clock in the payload, so the pipeline\'s staleness gate skips');
  }

  // Wall clock: measurable on every shape.
  let readingAgeMin: number | undefined;
  if (Number.isFinite(newest)) {
    readingAgeMin = (now - newest) / 60000;
    parts.push(`newest reading is ${readingAgeMin.toFixed(1)} min old`);
  } else {
    parts.push('no reading carried a parseable timestamp');
  }

  if (!Number.isFinite(newest) && serverNow === undefined && deviceUpdate === undefined) {
    // Nothing measurable at all: no reading timestamp and no device clock. Say
    // that rather than reporting an `ok` built from an empty `parts` join.
    return {
      name,
      status: 'warn',
      detail: 'The payload carried neither a parseable reading timestamp nor a device clock, so no age could be measured.',
    };
  }

  // The wall-clock tolerance is 3x the gate threshold: this is a sanity bound
  // on "did anything arrive at all", not a second staleness policy. Anything
  // inside it is `ok` — the gate clock above is what decides refusal, and two
  // thresholds disagreeing would make this row lie about a payload the
  // pipeline accepted.
  const wallClockStale = readingAgeMin !== undefined && readingAgeMin > STALE_DATA_THRESHOLD_MINUTES * 3;

  if (gateStale) {
    return {
      name,
      status: 'fail',
      detail: `${parts.join('; ')}. The bridge would REFUSE this payload as stale and upload nothing, ` +
        `while every reachability check stays green — the "stale but 200" failure.`,
    };
  }
  if (wallClockStale) {
    return {
      name,
      status: 'fail',
      detail: `${parts.join('; ')}. Nothing recent arrived: the endpoint answered, but the data is old ` +
        `enough that a legacy backend serving its last stored records is the likely cause.`,
    };
  }
  return { name, status: 'ok', detail: `${parts.join('; ')}.` };
}

/**
 * Fetch `display/message` and name which of the listed failures, if any, it hits.
 *
 * This is the request that answers 204 (wrong role / wrong patientId) and 206
 * (app version below the floor). Both are named errors in `cumulus.ts`, so this
 * row reports the message the *production* path would produce rather than
 * re-deriving one — the whole point of #145 is that doctor and the daemon must
 * not disagree.
 */
export async function checkCumulusData(
  http: HttpRequest,
  discoveryDocument: unknown,
  region: 'us' | 'eu',
  user: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
  loginData: LoginData | null,
  now = Date.now(),
): Promise<{ result: CheckResult; payload?: CareLinkData }> {
  const name = 'CareLink data (display/message)';

  if (!loginData?.access_token) {
    return { result: { name, status: 'fail', detail: 'No access token, so no data call could be made.' } };
  }

  const base = cumulusBaseUrlFrom(discoveryDocument as never, region);
  if (!base) {
    return {
      result: {
        name,
        status: 'fail',
        detail: `The discovery document declares no baseUrlCumulus for ${region.toUpperCase()}, so there is no data plane to call.`,
      },
    };
  }

  // Username: `/users/me` carried none on a live account (measured 2026-11-29),
  // so the configured value is the fallback — same rule as
  // fetchDisplayMessage's `fallbackUsername`. Role goes through the same
  // mapping function the daemon uses, so a 400 caused by the role token cannot
  // appear here but not in production.
  const username = typeof user?.['username'] === 'string' ? user['username'] : configuredEnvRaw(env, 'CARELINK_USERNAME');
  const role = cumulusBodyRole(typeof user?.['role'] === 'string' ? user['role'] : undefined);
  if (!username || !role) {
    return {
      result: {
        name,
        status: 'fail',
        detail: `Could not resolve a username/role from /users/me, and display/message needs both in its body.`,
      },
    };
  }

  const body: Record<string, string> = { username, role, appVersion: cumulusAppVersion(), os: 'android' };
  let patientId = configuredEnvRaw(env, 'CARELINK_PATIENT')?.trim();
  if (!patientId && isCarePartnerRole(role)) {
    // A care-partner body also needs the linked patient's username; the
    // daemon resolves it via the same endpoint. Without it display/message
    // answers 400 (issue #352).
    const serverName = resolveServerName(env['MMCONNECT_SERVER'], env['MMCONNECT_SERVERNAME']);
    const urls = buildUrls(
      serverName,
      configuredEnvRaw(env, 'MMCONNECT_COUNTRYCODE') || 'gb',
      configuredEnvRaw(env, 'MMCONNECT_LANGCODE') || 'en',
    );
    try {
      const linked = await http({
        method: 'GET',
        url: urls.linkedPatients,
        headers: { Authorization: 'Bearer ' + loginData.access_token, Accept: 'application/json' },
      });
      if (linked.status === 200 && Array.isArray(linked.data)) {
        const usernames = linked.data
          .map((p) => (p as { username?: unknown } | undefined)?.username)
          .filter((u): u is string => typeof u === 'string' && u.trim() !== '');
        if (usernames.length > 1) {
          return {
            result: {
              name,
              status: 'fail',
              detail:
                `This is a care-partner account (role ${role}) with ${usernames.length} linked patients; ` +
                `the daemon refuses to guess which one to fetch. Set CARELINK_PATIENT to one of: ${usernames.join(', ')}`,
            },
          };
        }
        if (usernames.length === 1) {
          patientId = usernames[0].trim();
        }
      }
    } catch {
      // Fall through — the POST below reports the real status; the detail
      // explains the missing patientId.
    }
    if (!patientId) {
      return {
        result: {
          name,
          status: 'fail',
          detail:
            `This is a care-partner account (role ${role}) but no linked patient username could be ` +
            `resolved from ${urls.linkedPatients}, and display/message needs it as patientId. ` +
            `Set CARELINK_PATIENT or check the account's linked patients.`,
        },
      };
    }
  }
  if (patientId) body['patientId'] = patientId;

  const url = `${base}/display/message`;
  let status: number;
  let data: unknown;
  try {
    ({ status, data } = await http({
      method: 'POST',
      url,
      headers: {
        Authorization: 'Bearer ' + loginData.access_token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
    }));
  } catch (e) {
    return { result: { name, status: 'fail', detail: `Could not POST ${url}: ${(e as Error).message}` } };
  }

  // Which endpoint generation answered, stated from the URL that was actually
  // called rather than from the pin that was meant to select it.
  const generation = /\/v(\d+)$/.exec(base)?.[1];
  const answeredOn = generation ? `endpoint generation v${generation}` : `endpoint ${base}`;
  const sentVersion = `appVersion "${body['appVersion']}"`;

  if (status === 204) {
    return {
      result: {
        name,
        status: 'fail',
        detail:
          `HTTP 204 from ${answeredOn} — authenticated, and the server had nothing to send. The named ` +
          `error is CumulusHttpError: normally the wrong role (a patient account where a care-partner ` +
          `account is expected) or a wrong patientId. Role seen: ${role}.`,
      },
    };
  }
  if (status === 206) {
    // #326: 206 "Upgrade application" is a RETIRED ROUTE, not a version floor.
    //
    // This row is the operator's FIRST diagnostic, so asserting the diagnosis
    // here would put the wrong advice in the place it is most likely to be
    // read — which is exactly what happened before (the same "set
    // CARELINK_APP_VERSION >= 3.7" line as the thrown error). Instead, run the
    // distinguishing test the issue asks for: a version floor is a testable
    // claim, so re-issue the SAME request once at a high appVersion and see
    // whether the answer moves.
    //
    // Cost: one extra POST, and only when the call has already failed. It can
    // never run on a healthy fetch, so it adds no traffic in normal operation.
    const probeVersion = '99.0.0';
    let probe: { appVersion: string; status: number; identical: boolean } | undefined;
    try {
      const again = await http({
        method: 'POST',
        url,
        headers: {
          Authorization: 'Bearer ' + loginData.access_token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: { ...body, appVersion: probeVersion },
      });
      probe = {
        appVersion: probeVersion,
        status: again.status,
        identical:
          again.status === status &&
          JSON.stringify(again.data) === JSON.stringify(data),
      };
    } catch {
      // The probe is a diagnosis aid, not a check. If it cannot be made, say
      // the structural thing that is already known and do not fail twice.
      probe = undefined;
    }

    return {
      result: {
        name,
        status: 'fail',
        detail:
          `From ${answeredOn}, ${sentVersion}: ` +
          cumulusRouteRetiredAdvice({
            sentAppVersion: body['appVersion'] as string,
            baseUrl: base,
            fallbackUrl: cumulusSiblingGeneration(base, 12),
            probe,
          }),
      },
    };
  }
  if (status === 401 || status === 403) {
    const expired = loginData ? isExpiredAccessToken(loginData, now) : false;
    return {
      result: {
        name,
        status: 'fail',
        detail: expired
          ? `${answeredOn} answered HTTP ${status} — the access token in logindata.json is expired ` +
            `and doctor --deep does not refresh it, so the call was refused before reaching the data ` +
            `plane. This is not a region/track mismatch; the token row above reports the refresh ` +
            `token. The daemon refreshes on its next fetch — re-run doctor after a fetch or "npm run login".`
          : `${answeredOn} answered HTTP ${status} — the token was refused on the data plane. This is the ` +
            `region/track mismatch shape, not a data problem.`,
      },
    };
  }
  if (status !== 200) {
    return { result: { name, status: 'fail', detail: `${answeredOn} answered HTTP ${status} (expected 200).` } };
  }

  // 200 — the only remaining question is whether a payload is actually in it.
  const envelope = (data ?? {}) as { patientData?: unknown; message?: string };
  if (envelope.message && !envelope.patientData) {
    return {
      result: {
        name,
        status: 'fail',
        detail: `HTTP 200 from ${answeredOn} carried only {"message":"${envelope.message}"} and no patientData — ` +
          `a rejection wearing a success status.`,
      },
    };
  }
  const payload = (envelope.patientData ?? data) as CareLinkData;
  const sgvCount = Array.isArray(payload?.sgs) ? payload.sgs.length : 0;

  return {
    result: {
      name,
      status: 'ok',
      detail: `HTTP 200 from ${answeredOn} (${sentVersion}), ${sgvCount} reading(s) in the payload.`,
    },
    payload,
  };
}

export interface DoctorDeps {
  env: NodeJS.ProcessEnv;
  loginDataPath: string;
  probe: Probe;
  /**
   * Which mode this run is in. Absent/`false` keeps the historical behaviour
   * exactly: unauthenticated, no credentials needed, safe on an account-less
   * box. `--deep` is the ONLY mode allowed to require them (issue #145).
   */
  deep?: boolean;
  /** Separate opt-in for the Nightscout write test (`--deep --write-test`). */
  writeTest?: boolean;
  /** `loginData.json` contents, when the caller already has them. */
  loginData?: LoginData | null;
  /** Method-aware request function; required only by `deep`. */
  http?: HttpRequest;
  now?: number;
}

export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const { env, loginDataPath, probe } = deps;
  const isUS = (env['MMCONNECT_SERVER'] || 'EU').toUpperCase() !== 'EU';
  const nsRaw = configuredEnvRaw(env, 'NS');
  const hostRaw = configuredEnvRaw(env, 'WEBSITE_HOSTNAME');
  const nsUrl = nsRaw || (hostRaw ? 'https://' + hostRaw : undefined);
  // Kept in the pre-existing spelling form: Nightscout's api-secret protocol
  // takes digest(API_SECRET) and the two spellings are read here without
  // routing through configuredEnvRaw.
  const secret = env['API_SECRET'] || env['api_secret'];
  const now = deps.now ?? Date.now();
  const loginData = deps.loginData !== undefined ? deps.loginData : loadLoginData(loginDataPath);

  // One discovery fetch feeds both the reachability row and the region row.
  const discovery = await probeDiscovery(probe, isUS);

  const results: CheckResult[] = [
    checkConfig(env),
    checkLoginData(loginData),
    discovery.result,
    // Only meaningful when the document actually arrived; a failed reachability
    // check already says why, and a second ✗ for the same cause is noise.
    ...(discovery.document !== undefined
      ? [checkRegion(discovery.document, env), checkCumulusTrack(discovery.document, isUS ? 'US' : 'EU')]
      : []),
    ...(await checkNightscout(probe, nsUrl, secret)),
  ];

  if (deps.deep) {
    results.push(...(await runDeepChecks({
      http: deps.http,
      loginData,
      discoveryDocument: discovery.document,
      env,
      nsUrl,
      secret,
      writeTest: deps.writeTest === true,
      now,
      region: isUS ? 'us' : 'eu',
    })));
  }

  return results;
}

/**
 * The authenticated rows, assembled in the order an operator reads them:
 * who am I → can I reach the data plane → is the data fresh → does writing work.
 *
 * Every row is emitted even when an earlier one failed, because the rows answer
 * different questions and a missing row is indistinguishable from a passing one
 * in `formatResults` output. Each check is individually defensive: none of them
 * throws, so one broken endpoint cannot hide the state of the rest.
 */
async function runDeepChecks(opts: {
  http: HttpRequest | undefined;
  loginData: LoginData | null;
  discoveryDocument: unknown;
  env: NodeJS.ProcessEnv;
  nsUrl: string | undefined;
  secret: string | undefined;
  writeTest: boolean;
  now: number;
  region: 'us' | 'eu';
}): Promise<CheckResult[]> {
  if (!opts.http) {
    // Caller error rather than an operator problem: `--deep` without a request
    // function cannot run a single check. Say so instead of reporting six false
    // failures.
    return [{
      name: 'Deep checks',
      status: 'fail',
      detail: 'No HTTP client was supplied, so --deep could not run. This is a bug in the caller, not your config.',
    }];
  }

  const results: CheckResult[] = [];

  // The token itself: present, unexpired, and refreshable. A dead refresh token
  // is the "absent/dead login" the issue asks to fail rather than warn on —
  // reported here for deep mode, where the operator has explicitly asked for an
  // authenticated answer.
  const token = checkTokenUsable(opts.loginData, opts.now);
  results.push(token);

  const identity = await checkAccountIdentity(opts.http, opts.loginData, opts.env, opts.discoveryDocument, opts.now);
  results.push(identity.result);

  const data = await checkCumulusData(
    opts.http,
    opts.discoveryDocument,
    opts.region,
    identity.user,
    opts.env,
    opts.loginData,
    opts.now,
  );
  results.push(data.result);
  results.push(checkNewestSgvAge(data.payload, opts.now));

  if (opts.writeTest) {
    results.push(await checkNightscoutWrite(opts.http, opts.nsUrl, opts.secret, opts.now));
  } else {
    results.push({
      name: 'Nightscout write test',
      status: 'warn',
      detail: 'Skipped — add --write-test to write, read back and delete one throwaway record.',
    });
  }

  return results;
}

const SYMBOL: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗' };

export function formatResults(results: CheckResult[]): string {
  const width = Math.max(...results.map(r => r.name.length));
  return results
    .map(r => `  ${SYMBOL[r.status]}  ${r.name.padEnd(width)}  ${r.detail}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
/**
 * Should this module self-execute its CLI?
 *
 * ⚠ FALSE IN THE BUNDLE, always. A bundle is one file, so `import.meta.url`
 * equals `process.argv[1]` and this comparison is true for EVERY bundled CLI
 * module at once — which is why the bundle has an explicit dispatcher
 * (`src/bundle-main.ts`). Without the `!isBundledBuild()` term the guard fires
 * inside the bundle too, and doctor runs twice: once via the dispatcher, once
 * via this block. The only visible symptom was a doubled "injected env" line,
 * but the second run re-fetches discovery and re-runs every check.
 */
const isMainModule = !isBundledBuild() && process.argv[1] &&
  (path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) ||
   path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url).replace(/\.ts$/, '.js')));

/**
 * Parse doctor's arguments.
 *
 * `--deep` is opt-in and is the only mode that may require credentials.
 * `--write-test` implies nothing on its own: it is refused without `--deep`
 * rather than silently ignored, because a flag that does nothing is worse than
 * a flag that says it needs a companion (an operator who typed it believes a
 * write happened).
 */
export function parseDoctorArgs(argv: string[]): { deep: boolean; writeTest: boolean; help?: boolean; error?: string } {
  let deep = false;
  let writeTest = false;
  for (const arg of argv) {
    if (arg === '--deep') deep = true;
    else if (arg === '--write-test') writeTest = true;
    // `--help` is a successful request for usage, not a usage error: it exits 0
    // so `doctor --help && ...` does not look like a failed pre-flight.
    else if (arg === '--help' || arg === '-h') return { deep, writeTest, help: true };
    else if (arg.trim() !== '') return { deep, writeTest, error: `unknown option: ${arg}` };
  }
  if (writeTest && !deep) {
    return { deep, writeTest, error: '--write-test only applies with --deep (it needs an authenticated run).' };
  }
  return { deep, writeTest };
}

export const HELP = `carelink-bridge doctor [--deep] [--write-test]
  (no flags)      config, reachability, region, declared cumulus track, Nightscout secret.
                  Needs no account and no token — safe before the first login.
  --deep          adds the authenticated checks: token, /users/me role + account country,
                  a real display/message call (names 204 / 206), and newest-SGV age.
                  Requires logindata.json.
  --write-test    with --deep, also writes ONE throwaway Nightscout devicestatus record,
                  reads it back, deletes it, and verifies the delete. Off unless asked.`;

/**
 * Run the doctor CLI and return its exit code.
 *
 * Extracted from the `isMainModule` block so the single-file bundle can call it
 * too. `isMainModule` cannot work in a bundle: the bundle's `import.meta.url`
 * IS `process.argv[1]`, so every bundled CLI module would see `isMainModule`
 * true at once. That made `npm run bundle` produce an artefact with no doctor
 * in it at all — the same gap #146 fixed for Docker, reintroduced in a new
 * distribution path.
 *
 * Returns the exit code rather than calling `process.exit`, so the caller
 * decides (a subcommand dispatcher should not be killed by its own callee).
 *
 * EXIT SEMANTICS, and the behaviour change in issue #145: a missing or dead
 * login is now a `fail` (exit 1) and not a `warn` (exit 0). `deploy/README.md`
 * advertised doctor as something you could gate a deploy on, and it could not
 * be: the check most likely to be wrong before a first start — no token at all
 * — reported `!` and exited 0. A gate that passes when the bridge cannot
 * authenticate is worse than no gate, because it is read as proof.
 */
export async function doctorCli(argv: string[] = []): Promise<number> {
  // Resolved on call, so CARELINK_LOGINDATA_FILE is honoured (and read after
  // dotenv has loaded .env) — see `src/data-paths.ts`.
  const loginDataPath = resolveLoginDataFile(import.meta.url);

  const args = parseDoctorArgs(argv);
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.error) {
    console.log(`\n${args.error}\n\n${HELP}`);
    return 2;
  }

  const probe: Probe = async (url, headers) => {
    const resp = await axios.get(url, { headers, timeout: 15_000, validateStatus: () => true });
    return { status: resp.status, data: resp.data };
  };

  const http: HttpRequest = async ({ method, url, headers, body }) => {
    const resp = await axios.request({
      method,
      url,
      headers,
      data: body,
      timeout: 20_000,
      validateStatus: () => true,
    });
    return { status: resp.status, data: resp.data };
  };

  console.log(args.deep ? '\ncarelink-bridge doctor --deep\n' : '\ncarelink-bridge doctor\n');
  const results = await runDoctor({
    env: process.env,
    loginDataPath,
    probe,
    http,
    deep: args.deep,
    writeTest: args.writeTest,
  });
  console.log(formatResults(results));

  const failed = results.filter(r => r.status === 'fail').length;
  const warned = results.filter(r => r.status === 'warn').length;
  console.log('');
  if (failed > 0) {
    console.log(`${failed} check(s) failed. Fix the above before running "npm start".`);
    return 1;
  }
  console.log(warned > 0 ? `Ready, with ${warned} warning(s) to note.` : 'All checks passed — ready to run "npm start".');
  return 0;
}

if (isMainModule) {
  const dotenv = await import('dotenv');
  dotenv.config();
  process.exit(await doctorCli(process.argv.slice(2)));
}

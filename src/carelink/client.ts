import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import axios, { type AxiosInstance } from 'axios';
import * as logger from '../logger.js';
import { loadLoginData, writeLoginDataAtomic, isTokenExpired, refreshToken, decodeTokenPayload,
  reconcilePendingRefresh, writePendingRefresh, clearPendingRefresh } from './token.js';
import type { LoginData } from '../types/carelink.js';
import { CircuitBreaker, DEFAULT_CIRCUIT_THRESHOLD, DEFAULT_CIRCUIT_COOLDOWN_MS } from '../circuit-breaker.js';
import { UpstreamStaleTracker, type FreezeState } from '../upstream-stale.js';
import { isPermanentRefreshFailure, refreshOutcomeUnknown } from '../refresh-failure.js';
import { decideRetry } from '../retry-policy.js';
import { resolveServerName, buildUrls, type CareLinkUrls } from './urls.js';
import { classifyPayloadShape } from '../payload-shape.js';
import { cumulusBaseUrlFrom, fetchDisplayMessage, isCarePartnerRole } from './cumulus.js';
import { buildDiscoveryUrl, DISCOVERY_APP_VERSION } from '../discovery.js';
import { incTokenRefresh } from '../metrics.js';
import { logPayloadCensus } from '../payload-census.js';
import { assertUserInfoShape } from '../login-errors.js';
import { payloadAge, fresherPayload } from './freshness.js';
import { assertVendorUrl } from '../vendor-hosts.js';
import { resolveLoginDataFile } from '../data-paths.js';
import type { CareLinkData, CareLinkUserInfo, CareLinkPatientLink, CareLinkCountrySettings, DiscoverResponse } from '../types/carelink.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REQUESTS_PER_FETCH = 30;

export interface CareLinkClientOptions {
  username: string;
  password: string;
  server?: string;
  serverName?: string;
  countryCode?: string;
  lang?: string;
  patientId?: string;
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  /**
   * Which data route to use. `auto` (default) tries `display/message` then
   * falls back to the legacy chain; `cumulus` uses only display/message;
   * `legacy` never calls it. Env: `CARELINK_DATA_PATH`.
   */
  dataPath?: string;
}

export class CareLinkClient {
  private axiosInstance: AxiosInstance;
  private urls: CareLinkUrls;
  private loginDataPath: string;
  private serverName: string;
  private options: CareLinkClientOptions;
  private requestCount = 0;
  private circuitBreaker: CircuitBreaker;
  /** Frozen-but-reachable upstream accounting (#370) — deliberately NOT the breaker. */
  private upstreamStale = new UpstreamStaleTracker();
  private lastRefreshAt: number | null = null;
  /**
   * A token set this process obtained by refreshing but could not write to
   * disk (#243).
   *
   * Deliberately memory-only: the whole point is that the file on disk is
   * STALE, and reading it back would re-send a refresh token Auth0 has already
   * consumed. Cleared as soon as a write succeeds.
   */
  private unpersistedLoginData: LoginData | null = null;
  private tokenNotPersisted = false;
  /**
   * Whether the #327 pending-refresh guard has already run for this process.
   *
   * The record is a RESTART guard: it answers "did a previous process send this
   * refresh token without saving the replacement?". Inside one process the
   * in-memory state is authoritative, and a recoverable refresh failure (5xx,
   * timeout) legitimately leaves an `intent` record behind while the retry loop
   * re-attempts. Consulting the record on every call would turn one network blip
   * into a permanent refusal in a process that is still healthy.
   */
  private pendingRefreshChecked = false;
  private nextScheduledRefresh: number | null = null;
  private lastReportedLinkedPatient: string | null = null;

  constructor(options: CareLinkClientOptions) {
    this.options = options;

    const countryCode = options.countryCode || process.env['MMCONNECT_COUNTRYCODE'] || 'gb';
    const lang = options.lang || process.env['MMCONNECT_LANGCODE'] || 'en';

    this.serverName = resolveServerName(
      options.server || process.env['MMCONNECT_SERVER'],
      options.serverName || process.env['MMCONNECT_SERVERNAME'],
    );
    this.urls = buildUrls(this.serverName, countryCode, lang);
    // Resolved through the shared helper, which walks up to the package root
    // rather than assuming a fixed number of levels. The hand-rolled
    // `'..', '..'` here put the token at `/logindata.json` for a bundle in
    // `/tmp/bundletest` — the filesystem root — which cannot be the file login
    // wrote.
    //
    // Resolved here, in the constructor, rather than at import time, so
    // `CARELINK_LOGINDATA_FILE` (which can put the token in a container volume)
    // is read after `dotenv.config()` has run — see `src/data-paths.ts`.
    this.loginDataPath = resolveLoginDataFile(import.meta.url);
    this.circuitBreaker = new CircuitBreaker(
      options.circuitThreshold ?? DEFAULT_CIRCUIT_THRESHOLD,
      options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS,
    );

    // Set up axios
    this.axiosInstance = axios.create({
      maxRedirects: 0,
      timeout: 15_000,
    });

    // Response interceptor: treat 2xx/3xx as success
    this.axiosInstance.interceptors.response.use(
      response => response,
      error => {
        if (error.response?.status >= 200 && error.response?.status < 400) {
          return error.response;
        }
        return Promise.reject(error);
      },
    );

    // Request interceptor: count requests and set headers
    this.axiosInstance.interceptors.request.use(config => {
      this.requestCount++;
      if (this.requestCount > MAX_REQUESTS_PER_FETCH) {
        throw new Error('Request count exceeds the maximum in one fetch!');
      }

      config.headers['User-Agent'] = USER_AGENT;
      config.headers['Accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';
      config.headers['Accept-Language'] = 'en-US,en;q=0.9';
      config.headers['Accept-Encoding'] = 'gzip, deflate';
      config.headers['Connection'] = 'keep-alive';
      return config;
    });
  }

  /** Circuit-breaker + refresh introspection for main.ts persistence and tests. */
  isCircuitOpen(now = Date.now()): boolean {
    return this.circuitBreaker.isOpen(now);
  }

  getConsecutiveFailures(): number {
    return this.circuitBreaker.getConsecutiveFailures();
  }

  getCircuitOpenUntil(): number {
    return this.circuitBreaker.getOpenUntil();
  }

  /** Upstream-freeze accounting (#370): consecutive stale polls, episode count, worst age. */
  getFreezeState(): FreezeState {
    return this.upstreamStale.getState();
  }

  /** True while CareLink is answering 200 with a frozen payload (#370). */
  isUpstreamStale(): boolean {
    return this.upstreamStale.isFrozen();
  }

  getLastRefreshAt(): number | null {
    return this.lastRefreshAt;
  }

  getNextScheduledRefresh(): number | null {
    return this.nextScheduledRefresh;
  }

  restoreCircuitState(state: { consecutiveFailures?: number; circuitOpenUntil?: number }): void {
    this.circuitBreaker.restore(state);
  }

  setRefreshTracking(lastRefreshAt: number | null, nextScheduledRefresh: number | null): void {
    this.lastRefreshAt = lastRefreshAt;
    this.nextScheduledRefresh = nextScheduledRefresh;
  }

  private updateNextScheduledRefresh(accessToken: string): void {
    try {
      const payload = decodeTokenPayload(accessToken);
      const exp = payload?.['exp'];
      if (typeof exp === 'number') {
        // Proactive refresh target: exp minus the same 600s margin
        // isTokenExpired() uses, so the next refresh fires before failure.
        this.nextScheduledRefresh = exp * 1000 - 600 * 1000;
      }
    } catch {
      // Malformed token — leave nextScheduledRefresh as-is.
    }
  }

  // Returns `true` if this iteration actually performed a refresh, `false`
  // if it just loaded existing tokens. The fetch() loop uses the return
  // value to keep the `forceRefresh` flag set across successive 401s — a
  // 401 immediately after a successful refresh+401 must still trigger
  // another refresh.
  private async authenticate(forceRefresh = false): Promise<boolean> {
    // Prefer a token this process refreshed but could not persist (#243).
    // Reading the file here would hand back the OLD refresh token — the one the
    // successful refresh already consumed — and re-sending it is what turns a
    // disk error into a revoked credential family.
    let loginData = this.tokenNotPersisted ? this.unpersistedLoginData : null;
    if (!loginData) {
      loginData = loadLoginData(this.loginDataPath);
      if (loginData && !this.pendingRefreshChecked) {
        // #327: a refresh in a previous process may have consumed the refresh
        // token this file holds. The pending-refresh sidecar is the durable
        // record of that; consult it BEFORE anything can send the token. Its
        // absence means the file is the newest state (the successful primary
        // write removes the record).
        const reconciled = reconcilePendingRefresh(this.loginDataPath, loginData);
        if (reconciled.kind === 'refuse') {
          // Do NOT delete logindata.json and do NOT send the token. The
          // operator's one action is `npm run login`, which writes a fresh
          // token and clears the record. `pendingRefreshChecked` stays false on
          // purpose: every later authenticate() must refuse again, not fall
          // through to "the guard already ran".
          logger.error(reconciled.message, { component: 'token', path: this.loginDataPath });
          throw new Error(reconciled.message);
        }
        this.pendingRefreshChecked = true;
        loginData = reconciled.loginData;
        if (reconciled.adopted) {
          // The sidecar held the tokens the last refresh obtained but could not
          // save. Use them from memory (they are the newest)…
          this.tokenNotPersisted = true;
          this.unpersistedLoginData = loginData;
          // …and try to re-arm the primary file now. If the disk is still
          // broken this fails harmlessly (the sidecar keeps the record); when
          // it has recovered, the file catches up immediately instead of
          // waiting for the next rotation.
          try {
            writeLoginDataAtomic(this.loginDataPath, loginData);
            this.tokenNotPersisted = false;
          } catch {
            // Still not writable — the sidecar remains the durable copy.
          }
        }
      }
    }
    if (!loginData) {
      throw new Error(
        'No logindata.json found. Run "npm run login" first to authenticate with CareLink.',
      );
    }

    if (forceRefresh || isTokenExpired(loginData.access_token)) {
      // The token this refresh is about to spend. Captured before the POST
      // because after it returns, `loginData` is the NEW token set.
      const sentRefreshToken = loginData.refresh_token;
      // #327: record the refresh INTENT before the POST. If the process dies
      // after Auth0 has consumed this token but before the replacement is
      // durable, the next process can see that this exact token was sent and
      // must not send it again. Best-effort in one direction only: if the record
      // cannot be written the disk is already failing, the primary write below
      // will fail too, and refusing to refresh would stop data delivery — which
      // is the outcome #243 deliberately accepted. Log it loudly instead.
      try {
        writePendingRefresh(this.loginDataPath, 'intent', sentRefreshToken);
      } catch (e) {
        logger.error(
          'Could not record the refresh intent (#327) — a restart between the token request ' +
            'and its save could replay a consumed refresh token. Fix the disk problem.',
          { component: 'token', error: (e as Error).message, path: this.loginDataPath },
        );
      }
      try {
        loginData = await refreshToken(loginData);
        this.lastRefreshAt = Date.now();
        this.updateNextScheduledRefresh(loginData.access_token);
        // Wired here because this was the one counter with no call site in the
        // whole of src/ while still being documented in USER-GUIDE.md and
        // rendered in the exposition — a dashboard panel that could never move
        // (issue #134). Counted on the refresh itself, not on the write below:
        // a succeeded refresh that fails to persist is still a refresh.
        incTokenRefresh('success');
      } catch (e) {
        // Counted BEFORE the permanent branch. This counter is the one signal
        // built for a token outage, and it used to sit only on the recoverable
        // path — so the permanent branch, the one that deletes the credential
        // and stops the feed, incremented nothing (found while fixing #319).
        incTokenRefresh('failure');
        // Permanent auth failure: an Auth0 400/422 naming `invalid_grant` /
        // `invalid_client`, or an observed 401/403 revocation (#65) — see
        // src/refresh-failure.ts for the exact rule. The refresh token is dead
        // and the operator must re-login. Everything else (transport, 5xx,
        // throttling, 4xx that says nothing about the credential, local
        // exceptions) keeps the file and is rethrown for the retry loop.
        if (isPermanentRefreshFailure(e)) {
          try { fs.unlinkSync(this.loginDataPath); } catch { /* ignore */ }
          // The sidecar's `sentRefreshTokenSha256` refers to a token that is
          // gone with the file; leaving it would make a later start refuse for
          // no reason once `npm run login` has not yet run.
          clearPendingRefresh(this.loginDataPath);
          logger.error('Deleted logindata.json — refresh token rejected. Run "npm run login" to re-authenticate.', { component: 'token' });
          throw new Error('Refresh token rejected. Run "npm run login" to log in again.');
        }
        // Recoverable — rethrow the original error verbatim so the retry
        // loop in fetch() can apply its own backoff policy.
        //
        // #327: the intent record may be cleared only when the failure proves
        // the token was not spent — the endpoint answered (even with a 5xx), or
        // the connection was never established. A timeout or mid-flight reset
        // leaves it in place: the request may have been processed, and a restart
        // must not re-send a token that may already be consumed.
        if (!refreshOutcomeUnknown(e)) clearPendingRefresh(this.loginDataPath);
        throw e;
      }

      // #327: the refresh succeeded, so the token just sent is consumed. Make
      // the replacement durable in the sidecar BEFORE the primary write, which
      // is the one that can fail. Recording is best-effort here — the in-memory
      // copy below keeps the CURRENT process correct either way — but if the
      // primary write then fails too, a restart is only safe because of this
      // record, so a failure to write it is logged at error level.
      try {
        writePendingRefresh(this.loginDataPath, 'replacement', sentRefreshToken, loginData);
      } catch (e) {
        logger.error(
          'Refreshed tokens could not be recorded in the pending-refresh sidecar either — ' +
            'a restart before the next successful write could replay a consumed refresh token.',
          { component: 'token', error: (e as Error).message, path: this.loginDataPath },
        );
      }
      try {
        writeLoginDataAtomic(this.loginDataPath, loginData);
        // The write landed: this copy is now on disk, so stop preferring it.
        // `writeLoginDataAtomic` has also cleared the pending-refresh sidecar —
        // the successful write is what makes it redundant.
        this.tokenNotPersisted = false;
      } catch (e) {
        // ⚠ A REFRESH THAT SUCCEEDED BUT COULD NOT BE SAVED MUST NOT BE RETRIED
        // WITH THE OLD TOKEN (#243).
        //
        // The old code rethrew the raw error, whose `EACCES`/`ENOSPC`/`ENOENT`
        // code `decideRetry` classifies as "transport" — i.e. retryable. The
        // retry re-reads `logindata.json` from disk, gets the OLD tokens, and
        // re-sends the refresh token that Auth0 has ALREADY consumed. Auth0
        // rotates refresh tokens and revokes the whole family on reuse, so that
        // second attempt is answered `invalid_grant`, `isPermanentRefreshFailure`
        // says permanent, and the bridge DELETES logindata.json.
        //
        // A transient disk condition therefore escalated into a revoked
        // credential and a manual re-login.
        //
        // Keep the refreshed tokens in memory and carry on: the access token is
        // valid for its full `expires_in`, so the bridge keeps delivering data
        // while the disk problem persists. The next successful write re-arms the
        // file. Deleting the file here would be far worse — it is the only copy
        // of a refresh token this one already replaced.
        this.tokenNotPersisted = true;
        this.unpersistedLoginData = loginData;
        logger.error(
          'Refreshed token could not be written to logindata.json — continuing on the ' +
            'in-memory token. The pending-refresh sidecar keeps the new refresh token for a ' +
            'restart, but fix the disk problem so the primary file is re-armed.',
          { component: 'token', error: (e as Error).message, path: this.loginDataPath },
        );
      }
      this.axiosInstance.defaults.headers.common['Authorization'] = 'Bearer ' + loginData.access_token;
      logger.info('Using token-based auth from logindata.json', { component: 'token' });
      return true;
    }

    this.axiosInstance.defaults.headers.common['Authorization'] = 'Bearer ' + loginData.access_token;
    this.updateNextScheduledRefresh(loginData.access_token);
    logger.info('Using token-based auth from logindata.json', { component: 'token' });
    return false;
  }

  // The username CareLink knows the account by. CARELINK_USERNAME in .env
  // may be an email while the actual CareLink username differs, and the
  // data endpoints expect the latter — so prefer what /users/me reports
  // (the same source nightscout-connect and carelink-python-client use).
  private currentUser?: CareLinkUserInfo;

  private accountUsername(): string {
    return this.currentUser?.username || this.options.username;
  }

  private async getConnectData(): Promise<CareLinkData> {
    const resp = await this.axiosInstance.get<CareLinkUserInfo>(this.urls.me);
    // A 200 that is not a user record is a real failure mode, not a payload:
    // the official app reads identity from /api/carepartner/v2, so a token that
    // cannot read /patient/users/me may still answer 200 with an HTML page or a
    // JSON error envelope. Without this guard the empty role fell through the
    // legacy chain and the fetch "succeeded" with `{}` — a silent zero-data
    // upload (see UnexpectedUserInfoError in src/login-errors.ts).
    this.currentUser = assertUserInfoShape(resp.data, {
      url: this.urls.me,
      region: this.serverName,
    }) as unknown as CareLinkUserInfo;
    const role = resp.data?.role?.toUpperCase() ?? '';
    // INFO, not log. The role decides which data path is taken below
    // (carepartner vs patient), and it is the first thing anyone debugging a
    // 204-vs-200 discrepancy needs. At the default CARELINK_QUIET=true a
    // `logger.log` here is invisible, so an operator could not tell which
    // branch the bridge chose. Verified live 2026-11-14: a patient account
    // reports `PATIENT_OUS` from /patient/users/me.
    logger.info('Account role: ' + (role || '(absent)'), { component: 'bridge', role });
    if (this.currentUser?.username && this.currentUser.username !== this.options.username) {
      logger.log(
        'CareLink reports username "' + this.currentUser.username +
        '" (differs from CARELINK_USERNAME) — using the server-reported one',
      );
    }

    // Cumulus first when enabled. `display/message` is the route the current
    // CareLink Connect app uses and the only one community evidence says
    // serves Instinct-era sensors; the older paths below are kept as the
    // fallback so enabling this cannot regress a working Guardian/780G setup.
    const cumulus = await this.tryDisplayMessage();
    if (cumulus) return cumulus;

    try {
      if (isCarePartnerRole(role)) {
        return await this.fetchAsCarepartner(role);
      }
      return await this.fetchAsPatient();
    } catch (legacyError) {
      // In `auto` both routes have now failed. Reporting only the legacy error
      // hides the Cumulus reason — which is exactly the diagnostic an operator
      // needs on validation day, because display/message failing is the new
      // and interesting fact.
      //
      // Do NOT wrap it in a new Error: the retry policy and circuit breaker
      // key off `error.response.status` (401/403/429 decide the retry), and a
      // plain wrapper silently strips that. Annotate the SAME object instead.
      if (this.lastCumulusError && legacyError instanceof Error) {
        legacyError.message +=
          '\n  (display/message also failed first: ' +
          (this.lastCumulusError as Error).message +
          ')\n  Set CARELINK_DATA_PATH=cumulus to surface that route alone.';
      }
      throw legacyError;
    }
  }

  /** Why the last display/message attempt failed, if it did. */
  private lastCumulusError: unknown = undefined;

  /**
   * `POST {baseUrlCumulus}/display/message`.
   *
   * Enabled by `CARELINK_DATA_PATH` (`auto` | `cumulus` | `legacy`, default
   * `auto`).
   *
   *   auto    — try display/message, fall back to the legacy chain on any
   *             failure. Default: cannot regress a working setup.
   *   cumulus — use ONLY display/message; a failure surfaces as a failure.
   *   legacy  — never call it (pre-v0.3 behaviour).
   *
   * Returns undefined only in `auto` mode, meaning "fall through".
   */
  private async tryDisplayMessage(): Promise<CareLinkData | undefined> {
    const mode = (this.options.dataPath ?? process.env['CARELINK_DATA_PATH'] ?? 'auto')
      .trim()
      .toLowerCase();
    if (mode === 'legacy') return undefined;

    try {
      const baseUrlCumulus = await this.resolveCumulusBase();
      if (!baseUrlCumulus) {
        throw new Error('discovery document carries no baseUrlCumulus for this region');
      }

      const data = await fetchDisplayMessage({
        http: this.axiosInstance,
        baseUrlCumulus,
        // The route needs the SAME identity getConnectData() already resolved.
        getUser: async () => this.currentUser as CareLinkUserInfo,
        // `/users/me` carries no `username` on a live 780G account (measured
        // 2026-11-29), so this fallback is the normal path. Without it every
        // fetch threw here and the bridge quietly used the v6 BLE endpoint
        // instead — see CumulusTransportDeps.fallbackUsername.
        fallbackUsername: this.options.username,
        getLinkedPatients: async () => {
          const resp = await this.axiosInstance.get<CareLinkPatientLink[]>(this.urls.linkedPatients);
          const patients = Array.isArray(resp.data) ? resp.data : [];
          // The patient list carries `lastDeviceFamily`, which is reported to
          // be the family that actually says "INSTINCT" (while display/message
          // says "CC"). Log it: it is the cheapest real signal about which
          // device the account is bound to, and it is the field the bridge has
          // never read.
          for (const patient of patients) {
            logDeviceIdentity(
              'links/patients',
              patient as unknown as CareLinkData,
              false,
            );
          }
          return patients;
        },
        patientId: this.options.patientId,
      });

      const { family, model } = deviceIdentity(data);
      logDeviceIdentity('display/message', data, this.isBleDevice(family, model));
      // What actually arrived, by field name and enum token. Validation day has
      // one chance to record this before the session gets busy, and the
      // research corpus could only predict the schema, never confirm a pump
      // populates it. See src/payload-census.ts.
      logPayloadCensus('display/message', data, m => logger.log(m));
      logger.log('GET data (display/message)');
      return data;
    } catch (e) {
      if (mode === 'cumulus') throw e;
      // auto: log loudly so a broken Cumulus path is visible in journald,
      // then let the legacy chain try. Retain the reason so getConnectData()
      // can report BOTH routes if the fallback fails too.
      this.lastCumulusError = e;
      logger.warn(
        'display/message failed, falling back to the legacy data path: ' +
          (e as Error).message,
        { component: 'fetch' },
      );
      return undefined;
    }
  }

  /**
   * Regional `baseUrlCumulus`, fetched from the discovery document and cached
   * for the process lifetime. The document is public and unauthenticated, so
   * this costs one request per run, not per fetch.
   */
  private cumulusBase: string | undefined | null = null;

  private async resolveCumulusBase(): Promise<string | undefined> {
    if (this.cumulusBase !== null) return this.cumulusBase;

    const isUS = this.serverName.endsWith('.com');
    const url = buildDiscoveryUrl(isUS);
    const resp = await this.axiosInstance.get<DiscoverResponse>(url);
    const base = cumulusBaseUrlFrom(resp.data, isUS ? 'us' : 'eu');
    if (base) {
      // ⚠ The Bearer token is POSTed to whatever host this names (#259).
      // It came from a vendor RESPONSE, so it is not ours to trust.
      // Validate BEFORE caching: a refused URL left in `cumulusBase` is
      // returned by the cache short-circuit on every later fetch without the
      // guard ever running again.
      assertVendorUrl(
        base,
        'discovery document cumulus URL (src/carelink/client.ts)',
      );
      logger.log('Cumulus base URL:', base);
    }
    this.cumulusBase = base;
    return base;
  }

  private async fetchAsCarepartner(_role: string): Promise<CareLinkData> {
    let patientId = this.options.patientId;

    if (!patientId) {
      const patientsResp = await this.axiosInstance.get<CareLinkPatientLink[]>(this.urls.linkedPatients);
      const usernames = (Array.isArray(patientsResp.data) ? patientsResp.data : [])
        .map((p: CareLinkPatientLink) => p?.username)
        .filter((u: unknown): u is string => typeof u === 'string' && u.trim() !== '');
      if (usernames.length === 0) {
        throw new Error('No linked patients found for care partner account');
      }
      if (usernames.length > 1) {
        throw new Error(
          `Multiple linked patients found (${usernames.length}) for this care-partner account — ` +
            `refusing to guess which patient to fetch. Set CARELINK_PATIENT to one of: ${usernames.join(', ')}`,
        );
      }
      patientId = usernames[0]!;
      if (this.lastReportedLinkedPatient !== patientId) {
        this.lastReportedLinkedPatient = patientId;
        logger.warn('Using linked patient: ' + patientId, { component: 'fetch' });
      }
    }

    // Check if patient has a BLE device by fetching monitor data first
    try {
      const monitorResp = await this.axiosInstance.get<CareLinkData>(this.urls.monitorData);
      const { family, model } = deviceIdentity(monitorResp.data);
      const bleMatch = monitorResp.data ? this.isBleDevice(family, model) : false;
      logDeviceIdentity('monitor/data (carepartner)', monitorResp.data, bleMatch);
      logPayloadCensus('monitor/data (carepartner)', monitorResp.data, m => logger.log(m));

      if (monitorResp.data && bleMatch) {
        logger.log('BLE device detected for carepartner, using BLE endpoint');
        return this.fetchBleDeviceData(patientId, 'carepartner');
      }
    } catch {
      // Fall through to standard carepartner flow
    }

    // The newest STALE payload seen, kept as a floor so this change can only
    // improve on first-200-wins (see payloadAge()).
    let staleFallback: CareLinkData | undefined;

    // Standard carepartner flow: BLE endpoint with multi-version fallback
    logger.log('Fetching country settings from:', this.urls.countrySettings);
    const settingsResp = await this.axiosInstance.get<CareLinkCountrySettings>(this.urls.countrySettings);
    const dataRetrievalUrl = settingsResp.data?.blePereodicDataEndpoint;

    if (!dataRetrievalUrl) {
      throw new Error('Unable to retrieve data retrieval URL for care partner account');
    }

    assertEndpointHost(dataRetrievalUrl);

    logger.log('Data retrieval URL:', dataRetrievalUrl);

    const endpoints = buildEndpointCandidates(dataRetrievalUrl);

    const body: Record<string, string> = {
      username: this.accountUsername(),
      role: 'carepartner',
      patientId,
    };

    let lastError: unknown;
    for (const endpoint of endpoints) {
      try {
        logger.log('Trying carepartner endpoint:', endpoint);
        const resp = await this.axiosInstance.post<CareLinkData>(endpoint, body, {
          headers: { 'Content-Type': 'application/json' },
        });
        if (resp.status === 200) {
          // ⚠ A 200 DOES NOT MEAN THIS ENDPOINT SERVES THIS DEVICE.
          //
          // The version the country-settings config hands out is legacy (v6).
          // For a device family that backend has not been taught about, it
          // answers 200 with the last records it ever held — frozen at the day
          // the pump was paired. Returning it immediately meant the newer
          // endpoints the app itself uses were never reached, and the bridge
          // logged "Success!" every interval while uploading nothing.
          //
          // Same failure class as the 2026-12-02 incident: a successful request
          // mistaken for useful data. Gate on the payload's OWN clock, which
          // needs no sync and no local time.
          const age = payloadAge(resp.data);
          if (age.fresh) {
            logger.log('GET data (as carepartner)', endpoint);
            return resp.data;
          }
          logger.warn(
            `carepartner endpoint answered 200 with a ${Math.round(age.ageMinutes ?? 0)}-min-old payload — ` +
              `treating as frozen, trying the next version`,
            { component: 'fetch', endpoint, ageMinutes: age.ageMinutes },
          );
          // Keep it as a FLOOR. If no endpoint has current data, returning the
          // newest stale payload is exactly what the old first-200-wins code
          // did, so this change can only improve on it, never regress.
          staleFallback = fresherPayload(staleFallback, resp.data);
        }
      } catch (e) {
        lastError = e;
        logger.log('Endpoint failed:', endpoint);
      }
    }

    if (staleFallback) {
      // Every endpoint answered 200 with frozen data. Returning the newest of
      // them preserves the old behaviour while the warning above records that
      // the data is not current — the transform layer's own staleness gate will
      // refuse it, which is the correct outcome.
      //
      // Accounting happens in fetch() (the single caller): it checks
      // payloadAge() on every accepted payload and records the freeze in the
      // upstream-stale tracker when the payload is frozen (#370, formerly a
      // breaker failure under #338), so fetch()'s recordSuccess() cannot
      // cancel it. Recording here as well would double-count one fetch.
      logger.warn(
        'All carepartner endpoints returned stale payloads — returning the freshest and letting the ' +
          'staleness gate refuse it',
        { component: 'fetch' },
      );
      return staleFallback;
    }

    throw lastError ?? new Error('All carepartner data endpoints failed');
  }

  private isBleDevice(deviceFamily: string | undefined, deviceModel?: string): boolean {
    return isBleDevice(deviceFamily, deviceModel);
  }

  private async fetchBleDeviceData(patientId?: string, role: string = 'patient'): Promise<CareLinkData> {
    logger.log('Fetching BLE device data');

    const settingsResp = await this.axiosInstance.get<CareLinkCountrySettings>(this.urls.countrySettings);
    const bleEndpoint = settingsResp.data?.blePereodicDataEndpoint;

    if (!bleEndpoint) {
      throw new Error('No BLE endpoint found in country settings');
    }

    // Same vendor-supplied field as fetchAsCarepartner() guards above, and the
    // BLE branch is the primary route for a 780G/Instinct patient account —
    // it must not skip the #259 host check.
    assertEndpointHost(bleEndpoint);

    if (!patientId) {
      const userResp = await this.axiosInstance.get<CareLinkUserInfo>(this.urls.me);
      patientId = userResp.data?.id;
    }

    const body: Record<string, string> = {
      username: this.accountUsername(),
      role,
    };

    if (patientId) {
      body.patientId = patientId;
    }

    const resp = await this.axiosInstance.post<CareLinkData>(bleEndpoint, body, {
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/plain, */*',
      },
    });

    if (resp.data && resp.status === 200) {
      logger.log('GET data (BLE)', bleEndpoint);
      return resp.data;
    }

    throw new Error('BLE endpoint returned empty data');
  }

  private async fetchAsPatient(): Promise<CareLinkData> {
    // Try the monitor endpoint first (works for 7xxG pumps)
    try {
      const resp = await this.axiosInstance.get<CareLinkData>(this.urls.monitorData);
      const { family, model } = deviceIdentity(resp.data);
      const bleMatch = resp.data ? this.isBleDevice(family, model) : false;
      logDeviceIdentity('monitor/data (patient)', resp.data, bleMatch);
      logPayloadCensus('monitor/data (patient)', resp.data, m => logger.log(m));

      if (resp.data && bleMatch) {
        logger.log('BLE device detected, using BLE endpoint');
        return this.fetchBleDeviceData(this.accountUsername());
      }

      if (resp.status === 200 && resp.data && Object.keys(resp.data).length > 1) {
        logger.log('GET data', this.urls.monitorData);
        return resp.data;
      }
    } catch {
      // Fall through to legacy endpoint
    }

    // Fall back to the legacy connect endpoint
    return this.fetchConnectData();
  }

  /**
   * Legacy `patient/connect/data` fetch, with both CareLink data hosts tried
   * in turn (issue #74).
   *
   * The carelink host and the clcloud host both serve this path — only the
   * carelink host was ever tried. See the host-split note on
   * `dataHostCandidates()` in carelink/urls.ts for the probe table and for
   * how much of the "non-US accounts need clcloud" claim is verified.
   *
   * Mirrors buildEndpointCandidates()' version fallback in
   * fetchAsCarepartner(): first candidate that yields data wins, everything
   * else is logged and stepped over. Two deliberate differences:
   *
   * - An empty body does NOT count as success. A host that no longer serves
   *   the endpoint answers 200 (or 204) with nothing in it, which is
   *   indistinguishable from a working fetch unless you look — the very
   *   failure mode this is meant to catch. Measured 2026-12-15 on a BLE_X
   *   account: `GET /patient/connect/data` answered **204,
   *   application/json, 0 bytes**, while `monitor/data` answered the 24-byte
   *   identity probe `{"deviceFamily":"BLE_X"}` (research area DV). On that
   *   account the GET fallback is provably empty, so a data outage is on the
   *   POST `display/message` side, not the legacy chain.
   * - A candidate that errors does not abort the loop. The error from the
   *   configured host is re-thrown if every candidate fails, so fetch()'s
   *   retry policy sees the same failure it always did.
   *
   * If every candidate comes back empty, the first empty body is returned
   * rather than an error: that is what the single-host version did, and a
   * genuinely empty CareLink payload is a real (if useless) answer, not a
   * transport failure. (The degenerate case — a 200 whose body parses to
   * `undefined` — is NOT preserved as-is: it used to return undefined and
   * blow up downstream, now it gets a named error.)
   */
  private async fetchConnectData(): Promise<CareLinkData> {
    const candidates = this.urls.connectDataCandidates(Date.now());

    let emptyBody: CareLinkData | undefined;
    let emptyFromSibling = false;
    let firstError: unknown;

    for (const url of candidates) {
      const isConfiguredHost = url === candidates[0];
      try {
        const resp = await this.axiosInstance.get<CareLinkData>(url);
        if (resp.status === 200 && hasPayload(resp.data)) {
          logger.log('GET data', url);
          return resp.data;
        }
        logger.log(
          candidates.length > 1
            ? 'connect/data returned no payload — trying the other data host'
            : 'connect/data returned no payload',
          url,
        );
        // Remember WHERE the empty body came from. Pre-#74 behaviour was: one
        // candidate, whatever it returned was the answer. We may only fall
        // back to an empty body when doing so preserves that. If the
        // configured host errored and only the *sibling* answered empty,
        // returning that body would convert a recorded failure into a false
        // success — fetch() would record a success, skip forceRefresh on a
        // 401, and report "no data" while CareLink was in fact erroring.
        if (emptyBody === undefined) {
          emptyBody = resp.data;
          emptyFromSibling = !isConfiguredHost;
        }
      } catch (e) {
        firstError ??= e;
        logger.log('connect/data failed:', url);
      }
    }

    if (emptyBody !== undefined && (firstError === undefined || !emptyFromSibling)) {
      return emptyBody;
    }
    throw firstError ?? new Error('All connect/data endpoints failed');
  }

  private throwAndRecord(e: unknown): never {
    // A thrown failure ends any open freeze episode (#370): the host stopped
    // answering with a frozen payload and started failing, which is the
    // breaker's condition, not the tracker's.
    this.upstreamStale.recordFreshOrFailed();
    const justOpened = this.circuitBreaker.recordFailure();
    if (justOpened) {
      const until = new Date(this.circuitBreaker.getOpenUntil()).toISOString();
      logger.warn('Circuit breaker open — pausing CareLink retries', {
        consecutiveFailures: this.circuitBreaker.getConsecutiveFailures(),
        openUntil: until,
      });
    }
    throw e;
  }

  async fetch(): Promise<CareLinkData> {
    // Circuit breaker (issue #9 item 3): after N consecutive failed fetch()
    // calls, short-circuit without touching the network for the cooldown.
    // The per-attempt backoff inside this method still applies when closed.
    if (this.circuitBreaker.isOpen()) {
      const until = new Date(this.circuitBreaker.getOpenUntil()).toISOString();
      throw new Error(
        `Circuit breaker open — skipping CareLink fetch until ${until} ` +
        `after ${this.circuitBreaker.getConsecutiveFailures()} consecutive failures`,
      );
    }

    this.requestCount = 0;

    // Up to 3 attempts total. The retry decision per attempt is
    // status-aware (see src/retry-policy.ts): 401 triggers an
    // authenticated re-attempt; 403 (route not served) fails fast without
    // rotating the token; 429 honours Retry-After; permanent 4xx fails
    // fast; 5xx and transport errors retry with capped exponential + jitter.
    const maxRetry = 3;
    logger.info('Starting fetch', { component: 'fetch', maxAttempts: maxRetry });

    // CareLink can invalidate a token before its exp claim — most commonly
    // when the CareLink phone app logs into the same account. On 401,
    // force a refresh on the next attempt instead of retrying a dead token.
    // A 403 is route-not-served (urls.ts probe table) and must not rotate
    // the refresh token.
    let forceRefresh = false;

    for (let i = 1; i <= maxRetry; i++) {
      try {
        this.requestCount = 0;
        await this.authenticate(forceRefresh);
        // The refresh flag is consumed by this attempt. Clear it after
        // authenticating: a 401 from THIS attempt sets it again in the catch
        // below, but an unrelated 5xx must not trigger a second refresh-token
        // rotation on the next attempt.
        forceRefresh = false;
        const data = await this.getConnectData();
        // ⚠ AN UNUSABLE PAYLOAD MUST NOT BE RECORDED AS A SUCCESS (#255).
        //
        // `getConnectData()` legitimately returns an empty body rather than
        // throwing when a vendor host answers 200 with nothing useful — the
        // caller's `isUsablePayload` gate handles that, and the host-fallback
        // tests depend on the value being RETURNED rather than thrown. So the
        // return contract stays exactly as it was.
        //
        // What changes is the accounting. Recording that as a success reset
        // `consecutiveFailures` to 0 and closed the breaker, so a host that
        // answered `{}` forever produced:
        //
        //   consecutiveFailures = 0
        //   circuitOpen         = false
        //   /healthz            {"consecutiveFailures": 0}
        //
        // during a total data outage, with polling continuing at full rate and
        // no backoff. "HTTP succeeded" is not "the fetch achieved anything".
        const shape = classifyPayloadShape(data);
        if (shape !== 'ok') {
          // An unusable body ends any freeze episode: this host is not
          // answering with a frozen payload, it is answering with nothing
          // (#370 — a failure is not this condition).
          this.upstreamStale.recordFreshOrFailed();
          const opened = this.circuitBreaker.recordFailure();
          if (opened) {
            logger.warn('Circuit breaker opened — CareLink is answering 200 with no usable data');
          }
          // A wrapped {metadata, patientData} envelope is valid JSON that this
          // route did not unwrap, not an empty response. Naming it here is the
          // difference between "vendor outage" and "one unwrap missing" (#260).
          if (shape === 'wrapped-envelope') {
            logger.info(
              'CareLink answered 200 with an unrecognised {metadata, patientData} envelope — no unwrap on this route; counted as a failure',
              { component: 'fetch', shape },
            );
          } else {
            logger.info('CareLink answered 200 with an unusable payload — counted as a failure', {
              component: 'fetch',
            });
          }
          return data;
        }
        // A frozen-but-reachable payload (#338, reclassified #370). Every route
        // (carepartner search, BLE patient route, legacy) can receive a 200
        // whose own clock says it stopped moving; accounting here is the one
        // place that sees every route and runs before recordSuccess().
        //
        // #338 counted it as a fetch failure so a frozen payload could never
        // read as success. That was correct against the false-success defect
        // it fixed — and wrong against a live freeze: the breaker opened
        // within five polls, throttled real fetches to ~1/min against a host
        // answering 200 every minute, and /healthz reported a network-style
        // `degraded` with consecutiveFailures past 130 (measured 2026-12-19,
        // research #400). The refusal itself is unchanged and still correct —
        // publishing a hours-old payload as current would be worse; what
        // changes is only the accounting: a freeze is its own state
        // (UpstreamStaleTracker), the breaker is not fed, consecutiveFailures
        // is not incremented, and polling continues at the normal interval so
        // recovery is caught within one poll, not one cooldown.
        const age = payloadAge(data);
        if (!age.fresh) {
          const started = this.upstreamStale.recordStale(age.ageMinutes);
          const freeze = this.upstreamStale.getState();
          if (started) {
            logger.warn(
              `CareLink upstream freeze started — answering 200 with a ${Math.round(age.ageMinutes ?? 0)}-min-old payload; ` +
                'not counted as a fetch failure, polling continues at the normal interval (#370)',
              { component: 'fetch', ageMinutes: age.ageMinutes },
            );
          } else {
            logger.warn(
              `CareLink still frozen — ${Math.round(age.ageMinutes ?? 0)}-min-old payload, ` +
                `${freeze.consecutiveStale} consecutive stale polls this episode`,
              { component: 'fetch', ageMinutes: age.ageMinutes, consecutiveStale: freeze.consecutiveStale },
            );
          }
          return data;
        }
        if (this.upstreamStale.recordFreshOrFailed()) {
          const freeze = this.upstreamStale.getState();
          logger.info(
            `CareLink upstream freeze ended — fresh payload again (${freeze.episodes} episode(s) this process, ` +
              `worst age ${Math.round(freeze.maxAgeMinutes)} min)`,
            { component: 'fetch', episodes: freeze.episodes, maxAgeMinutes: freeze.maxAgeMinutes },
          );
        }
        const closedCircuit = this.circuitBreaker.recordSuccess();
        if (closedCircuit) {
          logger.warn('Circuit breaker closed — CareLink reachable again');
        }
        logger.info('Success!', { component: 'fetch' });
        return data;
      } catch (e: unknown) {
        const err = e as { response?: { status: number; headers?: Record<string, unknown> }; code?: string; cause?: { code?: string }; message?: string };
        const httpStatus = err.response?.status;
        const errorCode = err.code || err.cause?.code || '';
        logger.info(`Attempt ${i} failed: ${httpStatus ? 'HTTP ' + httpStatus : errorCode || (err as Error).message}`, { component: 'fetch', attempt: i });

        // 401 is the auth path: the token may simply need a refresh,
        // not a permanent backoff. Short-circuit decideRetry here because
        // the retry policy treats 401 as fail-fast (the auth path's own
        // job, not the retry policy's). Skipping decideRetry lets the next
        // iteration run authenticate(forceRefresh = true) before another
        // data call. A 403 is route-not-served and goes to decideRetry to
        // fail fast with its status preserved and no token rotation. On
        // the last attempt, give up — the refresh-and-retry cycle has
        // already exhausted itself.
        if (httpStatus === 401) {
          // 401 means the token itself was refused; refresh and retry. A 403
          // is what a Medtronic host answers for a route it does not serve
          // (urls.ts probe table), so rotating the refresh token there burns
          // two rotations per poll for an answer about the path, not the
          // credential. Let decideRetry fail fast on it with the status intact.
          forceRefresh = true;
          if (i === maxRetry) this.throwAndRecord(e);
          continue;
        }

        // Status-aware retry decision for everything else. Permanent 4xx
        // (other than 401/403) fail fast — no point hammering a host that
        // has nothing to give. 429 honours Retry-After (numeric or
        // HTTP-date). 5xx and transport errors retry with capped
        // exponential + jitter. On the last attempt, decideRetry always
        // returns fail-fast.
        const decision = decideRetry(e, { attempt: i, maxAttempts: maxRetry });
        if (decision.kind === 'fail-fast') {
          this.throwAndRecord(e);
        }
        await sleep(decision.delayMs);
      }
    }

    this.throwAndRecord(new Error('Fetch failed after all retries'));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Refuse a credential-bearing endpoint host taken from a vendor response.
 *
 * Shared by the care-partner and BLE routes so one cannot be guarded without
 * the other (#259).
 */
function assertEndpointHost(endpoint: string): void {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(
      `Refusing to POST credentials to an unparseable data endpoint "${String(endpoint)}" (country settings).`,
    );
  }
  assertVendorUrl(
    parsed.toString(),
    'country settings blePereodicDataEndpoint (src/carelink/client.ts)',
  );
}

/**
 * Pulls the device-identity fields out of a CareLink data response, in the
 * order Medtronic's own portal resolves them.
 *
 * The response shape varies by endpoint generation: `monitor/data` returns
 * the family as `deviceFamily`, older endpoints as `medicalDeviceFamily`;
 * the model number arrives as `deviceModel` or `sensorModel` (the portal
 * resolver prefers `deviceModel`, then falls back to `sensorModel`).
 *
 * ⚠ **2026-12-15: the live patient payload carries neither of those model
 * fields.** A recursive key scan of an authenticated `display/message` payload
 * on a 780G + Instinct account (64 top-level keys) found `deviceModel` absent
 * and `sensorModel` absent. What it does carry is:
 *
 *     sensorProductModel: "SKU-"      (bare, no comma; stable over 30.5 s)
 *     modelNumber:        "MMT-1885"
 *     medicalDeviceFamily:"NGP"
 *     sensorType:         "OEM"
 *
 * So the two-field chain above describes the *portal's* resolver, not this
 * payload. Three further keys are therefore tried, in order, after
 * `deviceModel` and `sensorModel`: `modelNumber`, `sensorProductModel`,
 * `pumpModelNumber`. `modelNumber` is the one that matters here — `MMT-1885`
 * hits `BLE_DEVICE_MODELS`' existing `MMT1885` prefix, so the live shape
 * classifies BLE correctly without a new table row. `sensorProductModel` is
 * `SKU-` today (a truncated-looking product code, not a model prefix) and
 * `pumpModelNumber` is read by the vendor's own portal under that qualified
 * name rather than bare `modelNumber`; both are carried so an unseen value can
 * be logged rather than silently ignored.
 * [source: findings-log/2026-12-15-area-cq-sensormodel-payload,
 *  findings-log/2026-12-15-area-cz-devicemodel-live,
 *  findings-log/2026-12-15-area-dn-sensorproductmodel-reader,
 *  findings-log/2026-12-15-area-do-pumpmodelnumber-reader]
 *
 * Exported for tests. The model-resolution fallbacks are only observable
 * through a real payload, and the vendor's live shape has already changed once
 * (the 2026-12-15 finding above), so `test/ble-payload-shape.test.ts` pins the
 * chain directly rather than through a mocked fetch.
 *
 * `CareLinkData` declares only the two family fields — the model fields fall
 * through to its index signature as `unknown`, and a partial payload can
 * carry `null` or a number where a string belongs. Narrowing in one place
 * keeps the call sites cast-free and sends isBleDevice() either a non-empty
 * string or `undefined`, both of which it already handles.
 */
export function deviceIdentity(
  data: CareLinkData | undefined,
): { family: string | undefined; model: string | undefined } {
  const raw = (data ?? {}) as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  };
  return {
    family: pick('deviceFamily') ?? pick('medicalDeviceFamily'),
    model:
      pick('deviceModel') ??
      pick('sensorModel') ??
      // Live patient payload, 2026-12-15: the model is here, not in
      // deviceModel/sensorModel. `MMT-1885` classifies BLE via the existing
      // MMT1885 prefix.
      pick('modelNumber') ??
      pick('sensorProductModel') ??
      pick('pumpModelNumber'),
  };
}

/**
 * Which keys in a CareLink payload carry device identity (#111).
 *
 * Validation day needs the answer to "what family string did the cloud
 * actually send?" — and **part of that is now answered.** Measured 2026-11-15
 * on a live account with a paired 780G and NO sensor and NO data:
 *
 *     GET /patient/monitor/data → 200, 24 bytes
 *     {"deviceFamily":"BLE_X"}
 *
 * So the field exists, the casing is lowerCamel, the value is `BLE_X`, and it
 * is populated by the PAIRING rather than by readings. `BLE_X` is one of
 * `isBleDevice()`'s own comparison strings, so the BLE branch is taken
 * correctly even before any data exists — the silent-zero-data failure that
 * #81 and upstream PR #2 were about does not occur on this path.
 *
 * `deviceModel` was ABSENT in the same response, so only the family branch is
 * exercised there.
 *
 * **2026-12-15, a live patient payload: neither model field is there either.**
 * `monitor/data` gave `deviceFamily`; the `display/message` payload (64
 * top-level keys) carried **no** `deviceModel` and **no** `sensorModel`, but
 * did carry `modelNumber: "MMT-1885"`, `sensorProductModel: "SKU-"` and
 * `medicalDeviceFamily: "NGP"`. `sensorProductModel` held `SKU-` on two
 * samples 30.5 s apart, so that value is stable rather than a per-request
 * flake — but it was not tested across a sensor change, and the vendor's own
 * portal never reads that key at all (it reads `deviceDetails.sensorModel`,
 * guarded against `"NO_SENSOR"`, and falls back to `deviceDetails.deviceModel`).
 * `pumpModelNumber` is the qualified name the portal's lazy chunk reads where
 * a bare `modelNumber` appears nowhere, so both spellings are listed. The three
 * keys are added so the log shows the fields the live shape actually uses;
 * `modelNumber` is also now a model-resolution input (see `deviceIdentity()`).
 * [source: findings-log/2026-12-15-area-cq-sensormodel-payload,
 *  findings-log/2026-12-15-area-dn-sensorproductmodel-reader,
 *  findings-log/2026-12-15-area-do-pumpmodelnumber-reader]
 *
 * Still genuinely unknown: whether the vocabulary (`GUARDIAN` / `NGP` / `CGM` /
 * `CC`) and `isBleDevice()`'s spellings (`BLE…`, `SIMPLERA…`) overlap for OTHER
 * devices. Two vocabularies were suspected to be disjoint; `BLE_X` confirms the
 * BLE one is what arrives at least for this pump. Do not generalise from one
 * device — keep logging the keys so a widening can be made on evidence.
 *
 * ⚠ This output is NOT redacted. A family/model string is harmless, but
 * `deviceSerialNumber` sits in the same key list and is written to the log
 * verbatim whenever the payload carries it. Anyone pasting this line into a
 * public issue must strip that key first — the validation-day doc says so.
 *
 * Deliberately enumerates a fixed key list instead of dumping the payload:
 * the response also carries glucose readings and alarm history, which have no
 * business in a log file.
 */
const DEVICE_IDENTITY_KEYS = [
  'deviceFamily',
  'medicalDeviceFamily',
  // Third, distinct family field: `GET /patient/m2m/links/patients` returns
  // `lastDeviceFamily`, and for an Instinct-era device it is reported to carry
  // "INSTINCT" while `display/message` carries "CC" in the same session. The
  // bridge treats all three as one family today, which is the trap: they are
  // three fields with three values, from three endpoints.
  'lastDeviceFamily',
  'deviceModel',
  'sensorModel',
  // The model fields a LIVE patient payload actually carries (2026-12-15):
  // `deviceModel`/`sensorModel` were both absent, `modelNumber` held
  // "MMT-1885" and `sensorProductModel` held "SKU-". `pumpModelNumber` is the
  // qualified spelling the vendor's portal reads. Logged so an unseen value
  // shows up in journald instead of vanishing.
  'modelNumber',
  'sensorProductModel',
  'pumpModelNumber',
  'medicalDeviceModel',
  'deviceModelMapping',
  'deviceToFamilyMapping',
  'deviceSerialNumber',
] as const;

export function deviceIdentitySnapshot(
  data: CareLinkData | undefined,
): Record<string, unknown> {
  const raw = (data ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of DEVICE_IDENTITY_KEYS) {
    const value = raw[key];
    if (value !== undefined && value !== null && value !== '') {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Log the device identity a response carried, at most once per distinct shape.
 *
 * The failure this exists to prevent is silent: an unrecognised family means
 * `isBleDevice()` returns false, the BLE branch is skipped, and the legacy
 * endpoint answers with an empty or useless body — "Fetch Success" with zero
 * glucose data, the exact class of bug upstream PR #2 fixed. Journald should
 * say so out loud (issue #81 step 3).
 */
let lastIdentityLogged: string | undefined;

export function logDeviceIdentity(
  endpoint: string,
  data: CareLinkData | undefined,
  bleMatch: boolean,
): void {
  const snapshot = deviceIdentitySnapshot(data);
  const signature = `${endpoint}|${JSON.stringify(snapshot)}|${bleMatch}`;
  if (signature === lastIdentityLogged) return;
  lastIdentityLogged = signature;

  logger.log(
    `Device identity from ${endpoint}: ${JSON.stringify(snapshot)} ` +
      `(BLE match: ${bleMatch ? 'yes' : 'NO'})`,
  );
}

/**
 * Whether a data response actually carries a payload.
 *
 * A host that no longer serves an endpoint answers `200` with an empty body
 * — axios surfaces that as `{}` or `""`, not as an error. Without this check
 * the legacy fallback could "succeed" with nothing in it, which is the exact
 * silent-empty-fetch failure issue #74 is about.
 *
 * Only a non-empty object counts. A sibling host answering 200 with an
 * HTML/plain-text body or a JSON scalar is not CareLink data, and accepting
 * it would hand a non-object to `transform()` — so non-object bodies are
 * payload-less here, not just empty ones.
 *
 * Deliberately shallow, and it stays that way: a wrapped v12/v13
 * `{metadata, patientData}` envelope IS a non-empty object, so this passes it
 * and the shape gate downstream names it (#260). Teaching this function to
 * understand envelope shapes would duplicate `classifyPayloadShape` and start
 * silently accepting bodies the fallback loop was built to reject.
 */
function hasPayload(data: unknown): boolean {
  if (typeof data === 'object' && data !== null) return Object.keys(data).length > 0;
  return false;
}

/**
 * Determines whether a CareLink device identifies as a BLE / standalone-CGM
 * device (780G, Guardian 4, Simplera, Instinct, Guardian Connect…). Exported
 * at module level so the helper can be unit-tested without spinning up a
 * CareLinkClient.
 *
 * The patient `monitor/data` endpoint returns the family under `deviceFamily`,
 * while older endpoints use `medicalDeviceFamily`. The fix from upstream
 * PR #2 (https://github.com/domien-f/carelink-bridge/pull/2) made the call
 * sites pass `deviceFamily || medicalDeviceFamily` so BLE detection works
 * for both shapes.
 *
 * ---
 *
 * Two additional inputs matter, found during the 2026-10-08 reverse-engineering
 * pass (research notes: https://github.com/NovaLux12/carelink-api-research/blob/main/findings-log/probe-2026-10-08/APP-EMULATION-RESEARCH.md):
 *
 * 1. **Medtronic's own portal defines its device-family value as
 *    `SIMPLERA_SYSTEM = "Simplera™ system"` — mixed case.** JavaScript's
 *    `String.includes()` is case-sensitive, so the previous
 *    `includes('SIMPLERA')` returned `false` for that exact string and BLE
 *    detection silently failed. Matching is now normalised (uppercased,
 *    non-alphanumerics stripped) so `"Simplera™ system"`, `"SIMPLERA_SYSTEM"`
 *    and `"simplera"` all match. See issue #73.
 *
 * 2. **Medtronic's portal resolver prefers `deviceModel`, then `sensorModel`,
 *    and treats `"NO_SENSOR"` as a sentinel.** The API returns those fields
 *    alongside the family strings, and the bridge previously ignored both.
 *    They are accepted as an optional second argument.
 *
 * 3. **A family or model value may be a COMMA-SEPARATED LIST.** Medtronic's own
 *    clinic portal passes `sensorModel.split(",")` into its name resolver and
 *    resolves the items one at a time (area BQ, 2026-12-06), so the vendor
 *    treats these fields as lists. It applies **no** per-item `.trim()`, which
 *    means a space after the comma drops the second code in *their* client — a
 *    hazard in the vendor's code path, not an observed wire value: no committed
 *    capture carries a comma-bearing `sensorModel` (area BZ, 2026-12-15,
 *    negative). This bridge splits and trims, and matches if **any** item
 *    matches, which is the vendor's intent without the vendor's bug. A value
 *    with no comma is handled exactly as before.
 *
 * The model prefixes below are an *offline heuristic*, transcribed from
 * Medtronic's published device table. Medtronic also serves a live
 * `deviceModelMapping` / `deviceToFamilyMapping` config to their own client,
 * so the authoritative source is server-side; treat this table as a fallback
 * for when only the family/model string is available. Whether the wire value
 * actually arrives as a display string or an enum key is unverified (needs a
 * real CareLink token), which is exactly why the match is deliberately lenient.
 */

/** Device-model prefixes known to be BLE / standalone-CGM families. */
const BLE_DEVICE_MODELS: readonly string[] = [
  // --- Pumps that pair to the CareLink app over BLE ---
  'MMT1884', // 780G (incl. MMT-1884XCU / XCE / XCF)
  'MMT1885', // 780G
  'MMT1886', // 780G (incl. MMT-1886XCE / XCF)

  // --- Minimed Flex (INFERRED from Medtronic's portal bundle, NOT a wire
  //     observation — issue #91). The Flex (MMT-8062/8063/8082-8085,
  //     "Minimed Flex", minValue 50) is already shipping: upstream
  //     domien-f/carelink-bridge#3 reports silent zero-data fetch after a
  //     780G-to-Flex upgrade, the exact failure mode of undetected BLE.
  'MMT8062', // Minimed Flex
  'MMT8063', // Minimed Flex
  'MMT8082', // Minimed Flex
  'MMT8083', // Minimed Flex
  'MMT8084', // Minimed Flex
  'MMT8085', // Minimed Flex

  // --- Standalone CGM sensors ---
  'MMT7841',  // Guardian 4 Sensor
  'MMT5120',  // Simplera Sync
  'MMT5420',  // Instinct Sensor
  'CSS7200',  // Guardian Connect
  'CSS7201',  // Guardian Connect

  // --- Standalone CGM *systems* (INFERRED from Medtronic's portal bundle,
  //     NOT a wire observation). Issue #73 asked for these. The Guardian 4
  //     System and Simplera System rows are unambiguously BLE-paired devices,
  //     so treating the Sensor but not the System would be internally
  //     inconsistent. Verified only as entries in Medtronic's published
  //     device table; which shape the CareLink API actually returns is
  //     UNVERIFIED without a token.
  'GM4SNAPSHOT', // guardian-4 snapshot sentinel, as published
  'MMT8200',     // Guardian 4 system
  'MMT8201',     // Guardian 4 system
  'MMT6500',     // Simplera system
  'MMT6501',     // Simplera system
  'MMT8400',     // Simplera system
  'MMT8401',     // Simplera system

  // --- Instinct sensor / Go SKU family ---
  'SKU78893', 'SKU78953', 'SKU78955', 'SKU78957', 'SKU78959', 'SKU78960',
  'SKU78954', 'SKU78956', 'SKU78958',
];

/**
 * Published device-family tokens that are BLE-paired but do not carry the
 * `BLE` or `SIMPLERA` prefix (#95).
 *
 * Source: Medtronic's own unauthenticated configuration document at
 * `GET /patient/v2/configuration/public`, key
 * `personal.device.family.to.model.mapping`, corroborated by
 * `system.settings.transfer.feature.config.device.mapping`, which maps
 * `"CC880": "MiniMed™ Flex"`.
 *
 * `CC880` is the only entry: it is the one the vendor names as the Flex, which
 * is the family behind issue #91's silent zero-data fetch.
 */
const BLE_FAMILY_TOKENS: ReadonlySet<string> = new Set(['CC880']);

/** Sentinel the API uses for "no sensor attached". */
const NO_SENSOR = 'NOSENSOR';

/** Uppercase and strip non-alphanumerics, so "Simplera™ system" -> "SIMPLERASYSTEM". */
function normalise(value: string | undefined): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Normalise a value that may be a comma-separated list into its items.
 *
 * The vendor's clinic portal treats `sensorModel` (and the family fields) as
 * lists — it passes `.split(",")` into its resolver (area BQ). This bridge does
 * the same, except it trims each item first: the vendor applies no per-item
 * trim, so `"A, B"` drops `" B"` in their client. Trimming costs nothing and
 * removes a failure mode; `normalise()` would strip the whitespace anyway, but
 * the explicit trim documents the intent and keeps the two steps separable.
 *
 * Items that normalise to the empty string are dropped, so `""`, `"   "`,
 * `"a,,b"` and a missing value all behave like the single-value form did.
 */
function normaliseItems(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => normalise(item.trim()))
    .filter((item) => item !== '');
}

export function isBleDevice(deviceFamily?: string, deviceModel?: string): boolean {
  for (const family of normaliseItems(deviceFamily)) {
    if (family === NO_SENSOR) continue;
    // Prefix match, not a substring. Deliberate: after normalising, a plain
    // includes('BLE') would also match 'ENABLE', 'DOUBLE' and 'TABLE'.
    // Every family value Medtronic has been observed to send — 'BLE_MINIMED',
    // 'BLE_PUMP', 'SIMPLERA', 'SIMPLERA_SYSTEM', "Simplera™ system" — and all
    // of them start with the token, so prefix covers them without that risk.
    // Residual risk, stated not fixed: the matcher's input is UNVERIFIED (see
    // above), so a future spelling with the BLE token anywhere but leading
    // position is a silent false-negative — the price of the prefix form,
    // accepted because every observed spelling leads with the token.
    if (family.startsWith('BLE') || family.startsWith('SIMPLERA')) return true;
    // Exact published family tokens that are NOT BLE-prefixed (#95). Medtronic
    // publishes the complete vocabulary at
    // GET /patient/v2/configuration/public (unauthenticated), and the same
    // document's `system.settings.transfer.feature.config.device.mapping` maps
    // "CC880" to the display name "MiniMed™ Flex" — so CC880 is the Flex family
    // #91 reported.
    //
    // Matched EXACTLY after normalisation rather than by substring. Because
    // the set is closed and small (all 16 are enumerated in
    // test/device-family-vocabulary.test.ts), an exact match cannot produce a
    // false positive by construction. What it can do is MISS an unseen
    // spelling — and normalisation above is what buys the leniency for that,
    // by folding case and separators into one token.
    //
    // Only CC880 is claimed: it is the one the vendor names as the Flex.
    // CC840, EAGLE, GST, NMX7, NMX8, GM and INSTINCT are deliberately NOT
    // matched — nothing confirms they are BLE-paired, and routing a
    // non-BLE device down the BLE endpoint is its own silent failure.
    if (BLE_FAMILY_TOKENS.has(family)) return true;
    // Fallback for the DISPLAY-name spelling, which the vendor also publishes
    // ("MiniMed™ Flex") and which some responses use in place of the token —
    // the same way `SIMPLERA_SYSTEM` arrives as "Simplera™ system".
    //
    // This is the loosest thing in the matcher, deliberately, and the residual
    // risk is stated rather than eliminated: a substring match also accepts
    // nonsense like "REFLEX". Audited against all 16 published families and no
    // real device is misrouted today, because none of the 16 contains "FLEX" —
    // CC880 included, which is why CC880 is matched above by exact token
    // instead. If Medtronic ever publishes a non-Flex family whose name
    // contains "FLEX", tighten this to /MINIMED.*FLEX/ or similar; the
    // reasoning for keeping it loose is that a missed Flex is a silent
    // zero-data fetch, which is worse than a false positive on a name that
    // does not exist.
    if (family.includes('FLEX')) return true;
  }

  for (const model of normaliseItems(deviceModel)) {
    if (model === NO_SENSOR) continue;
    if (BLE_DEVICE_MODELS.some((prefix) => model.startsWith(prefix))) return true;
  }

  return false;
}

/**
 * API versions of the carepartner data endpoint, newest-first.
 *
 * Ordering is load-bearing, not cosmetic. `blePereodicDataEndpoint` from
 * `/patient/countries/settings` returns **v6** for every country probed
 * (GB/US/NL/DE/IE/AU/CA, 2026-11-08) — two generations behind the v13 the
 * discovery document advertises — while xDrip+ ignores that field entirely and
 * hardcodes v13 ("use new v13 endpoint in every region"). A legacy backend
 * answers 200 with **the last records it ever held**, so trying the
 * config-supplied URL first means a stale-but-successful response wins the
 * loop and the correct backend is never reached. That is why v13 leads and the
 * config's own version is tried later rather than first.
 *
 * Membership, with the evidence for each, because a fallback list is a claim
 * about which routes exist:
 *
 *  - **13** — the route the current app uses; live on all three hosts (200 on
 *    discovery, and the endpoint this bridge's primary path calls).
 *  - **12** — **live and token-gated**: `GET v12/display/message` answers
 *    `401 UnauthorizedException` + `x-ca-err: 990` on `clcloud.minimed.eu`,
 *    `.com` and `-trials` (0 of 3 hosts missing), and its `OPTIONS` returns
 *    `200` with `access-control-allow-origin: *` exactly like v11 and v13
 *    [source: findings-log/2026-10-12-area-b-v12-routing/FINDINGS.md §Finding
 *    1–2; pinned in regression/hurl/04-deep-surface.hurl]. Added because the
 *    live GET set is `{11, 12, 13}` and this list used to omit 12
 *    [source: docs/03 §6]. ⚠ Corrected: a live probe on 2026-12-04 measured
 *    `v12/display/message` returning HTTP 200 with the identical 138,849 B,
 *    64-key `patientData` envelope (288 slots, 282 populated) — so v12 is a
 *    verified live fallback, not just a candidate
 *    [source: findings-log/2026-12-04-release-readiness-live-probe/FINDINGS.md
 *    §3]. v12 is already a live candidate in this list (the POST loop uses
 *    `buildEndpointCandidates`); only the separate cumulus route-retired
 *    advice path that would substitute a v12 URL is unwired (see
 *    `CumulusRouteRetiredError` in `cumulus.ts`).
 *  - **11** — live, token-gated, and the version the trials-tenant discovery
 *    document advertises; kept as a candidate for the same reason.
 *  - **6** — **POST-only**, not dead: `GET v6/display/message` is 403 but
 *    `OPTIONS` answers 200 with CORS on all three hosts, i.e. a route
 *    registered without a GET method. This bridge **POSTs**, so v6 is a real
 *    target; it is last because it is the version the config hands out and the
 *    one that can answer with stale data.
 *  - **5** — dropped, and must not come back: `/connect/carepartner/v5/...`
 *    returns 403 at the router's no-route body (not an auth gate), so it can
 *    only ever cost a request [source: docs/03 §6].
 *
 * Exported for tests.
 */
const BLE_API_VERSIONS = [13, 12, 11, 6] as const;

export function buildEndpointCandidates(url: string): string[] {
  if (!/\/v\d+\//.test(url)) return [url];
  // Newest-first regardless of which version the config handed us; a config
  // URL that is already one of these ends up first by construction.
  const candidates = BLE_API_VERSIONS.map(v => url.replace(/\/v\d+\//, `/v${v}/`));
  return [...new Set(candidates)];
}

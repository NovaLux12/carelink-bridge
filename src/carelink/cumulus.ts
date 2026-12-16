import type { AxiosInstance } from 'axios';
import * as logger from '../logger.js';
import { cumulusSiblingGeneration } from './urls.js';
import type {
  CareLinkData,
  CareLinkPatientLink,
  CareLinkUserInfo,
  DiscoverResponse,
} from '../types/carelink.js';

/**
 * CareLink "Cumulus" data transport — `POST {baseUrlCumulus}/display/message`.
 *
 * ## Why this exists
 *
 * The bridge's original data paths are `patient/monitor/data`, a POST to the
 * country-settings `blePereodicDataEndpoint`, and the legacy
 * `patient/connect/data?msgType=last24hours`. None of them is the endpoint the
 * current CareLink Connect app actually uses, and community evidence says the
 * newer sensors (Instinct, MiniMed Go) are served only by this one:
 *
 *   - xDrip+ `CareLinkClient.java` hardcodes
 *     `connect/carepartner/v13/display/message` for its "7xxG" branch and
 *     sends `appVersion` in the body (`useNewEndpoint = true` in every region).
 *   - CarlosJPV/carelink-cumulus-bridge documents the same route and records
 *     that without `appVersion` + `os` in the BODY the server answers
 *     `206 {"message":"Upgrade application"}` and never returns data. Header
 *     variants were tried and rejected there. THIRD-PARTY and plane-specific:
 *     a live probe on 2026-12-04 sent the same body at appVersion 3.6.9 through
 *     99.0.0 and with the field absent, and got 200 + a full envelope every
 *     time (see DEFAULT_APP_VERSION). The 206 is a route signal here — see
 *     CumulusRouteRetiredError.
 *   - The same source reports `HTTP 204` = authenticated but nothing to send
 *     (wrong role or wrong patientId), which is the classic "login works, zero
 *     data" symptom on an Instinct.
 *
 * Those are statements about *other clients*, not about Medtronic. This module
 * copies the observed contract and states its confidence per field.
 *
 * ## Response shape
 *
 * Newer responses nest everything under `patientData`; older ones return the
 * flat `RecentData` shape the rest of this bridge already transforms. Both are
 * accepted. `sgs[]` arrives **unsorted** on this route — sorting here is
 * load-bearing, because `transform()` applies the trend arrow to the LAST
 * element of the array and takes `.slice(-limit)`.
 */

/**
 * App version declared to the server.
 *
 * Two version fields, two different constraints — do not conflate them:
 *
 *   - discovery PATH segment (`/discover/android/{X}`): `3.6`–`3.8` → cumulus
 *     v13; `3.9`+ → legacy v2 config with NO Auth0. Bumping this to "be
 *     current" silently downgrades the API. Pinned separately in discovery.ts.
 *   - request BODY `appVersion`: **no gate was observed on the v13 route.**
 *     Measured 2026-12-04 against a live GB 780G account: `3.6.9`, `3.7`,
 *     `3.8.0`, `4.0.0`, `10.0.0`, `99.0.0` and an ABSENT field all returned
 *     200 with a full 64-key `patientData` envelope, byte-identical except
 *     `currentServerTime`. The earlier "must be >= 3.7 or you get 206" claim
 *     came from a third-party client (CarlosJPV/carelink-cumulus-bridge) and
 *     named a different plane (cumulus v2); it is not refuted in general, but
 *     it does NOT hold here. It is recorded as third-party-reported, not as
 *     measured truth for this route.
 *
 * xDrip sends `3.8.0`; CarlosJPV sends `3.8`. Both are reported working, so
 * the minor form is not load-bearing. The field stays in the body because the
 * route is documented to want it and removing it would be an unmeasured change
 * — not because a floor has been observed.
 *
 * See {@link CumulusRouteRetiredError} for what a 206 actually means.
 */
const DEFAULT_APP_VERSION = '3.8.0';

function appVersion(): string {
  const configured = process.env['CARELINK_APP_VERSION']?.trim();
  return configured || DEFAULT_APP_VERSION;
}

/**
 * The `appVersion` this process would send in the request body.
 *
 * Exported for `doctor --deep` (issue #145). Before #326 this was justified as
 * "the 206 is a body floor, so report which value was sent" — that premise is
 * now known to be false on this route (no floor was observed; see the
 * DEFAULT_APP_VERSION comment). It is still exported, for a narrower reason: the
 * retired-route message quotes the value that was sent, so a reader can see for
 * themselves that it was not the variable. Reporting it is the difference
 * between a named error and a named error that pre-empts the wrong fix.
 */
export function cumulusAppVersion(): string {
  return appVersion();
}

/** Android UA the CareLink API expects. Copied from the reference client. */
const ANDROID_UA =
  'Dalvik/2.1.0 (Linux; U; Android 10; Nexus 5X Build/QQ3A.200805.001)';

/** `display/message` envelope (newer shape). */
export interface CumulusResponse {
  metadata?: { kind?: string; version?: number; clientDateTime?: string };
  patientData?: Record<string, unknown>;
}

export class CumulusHttpError extends Error {
  /**
   * Axios-SHAPED response, attached deliberately.
   *
   * `retry-policy.ts` (`decideRetry`) and the fetch loop in `client.ts` read
   * `error.response.status` to classify an attempt. Before this field existed,
   * errors thrown by this module were not axios rejections, so the policy saw
   * `response === undefined` and treated every one of them as an unknown local
   * exception. Attaching the shape makes the status READABLE to that code —
   * which is all the old class comment ever promised. It does not make a 206
   * retryable: 206 sits in the 2xx band, so `decideRetry` still returns
   * `fail-fast / unknown-error`, and that is the correct outcome for a
   * withdrawn route. The field is there so the status is not invisible, not
   * so that policy changes its mind.
   */
  readonly response: {
    status: number;
    data: unknown;
    headers: Record<string, string>;
  };

  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'CumulusHttpError';
    this.response = { status, data: body, headers };
  }
}

/**
 * Which of the two DIFFERENT failures the word "upgrade" is being used for.
 *
 * `route-retired`     — a 206. Measured 2026-12-04: the v11 path answers
 *                       `206 {"message":"Upgrade application"}` identically at
 *                       `appVersion` 3.8.0 AND 10.0.0, byte for byte. A version
 *                       gate clears when the declared version is raised; this
 *                       does not move, so the status is about the ROUTE being
 *                       withdrawn, not about the version being too low.
 * `version-rejected`  — the same words on any other status (measured shapes:
 *                       400). A genuine version floor is a testable claim and
 *                       this branch has NOT been tested against it, so it must
 *                       not borrow the retired-route diagnosis, and it must
 *                       not report itself as a 206.
 */
export type CumulusUpgradeKind = 'route-retired' | 'version-rejected';

/**
 * The server said "upgrade application".
 *
 * Two subclasses, because the two cases need opposite operator actions and the
 * old single class could only give the version advice — which is inert for a
 * retired route (issue #326). This class is the VERSION-REJECTED case; it
 * keeps whatever status the server actually sent, so a 400 stays a 400.
 */
export class CumulusUpgradeRequiredError extends CumulusHttpError {
  constructor(
    message: string,
    readonly sentAppVersion: string,
    body: unknown,
    status = 400,
    readonly kind: CumulusUpgradeKind = 'version-rejected',
  ) {
    super(message, status, body);
    this.name = 'CumulusUpgradeRequiredError';
  }
}

/**
 * The route this client called has been retired — the words say "upgrade", the
 * status says 206, and no appVersion will change it.
 *
 * Subclass of `CumulusUpgradeRequiredError` on purpose: every caller that
 * catches the named class (doctor, and any operator muscle memory from #145)
 * still catches this one, and `instanceof CumulusHttpError` still holds. What
 * changes is the NAME and the advice: this one tells the operator not to touch
 * `CARELINK_APP_VERSION`, and says the base URL has moved instead.
 */
export class CumulusRouteRetiredError extends CumulusUpgradeRequiredError {
  constructor(message: string, sentAppVersion: string, body: unknown, status = 206) {
    super(message, sentAppVersion, body, status, 'route-retired');
    this.name = 'CumulusRouteRetiredError';
  }
}

/**
 * Operator-facing advice for the RETIRED-ROUTE case, in one place so the
 * thrown error and doctor's data row cannot drift apart (the drift is what
 * produced the duplicated wrong advice this issue is about).
 *
 * `probe` is doctor's distinguishing test: the same request re-issued at a high
 * `appVersion`. When present the advice stops being a claim and states what
 * that test measured.
 */
export function cumulusRouteRetiredAdvice(args: {
  sentAppVersion: string;
  baseUrl?: string;
  /** The v12 URL the same base would become, when computable. */
  fallbackUrl?: string;
  probe?: { appVersion: string; status: number; identical: boolean };
}): string {
  const { sentAppVersion, baseUrl, fallbackUrl, probe } = args;
  const where = baseUrl ? ` from ${baseUrl}` : '';
  let probeLine: string;
  if (!probe) {
    probeLine =
      `A version floor is a testable claim, and it has already been tested: v11 answers this exact ` +
      `33-byte body at appVersion "3.8.0" AND at "10.0.0", byte for byte (measured 2026-12-04). ` +
      `Raising the declared version does not clear it, so there is no floor here to satisfy.`;
  } else if (probe.identical) {
    probeLine =
      `This run tested that claim: the same request at appVersion "${probe.appVersion}" answered ` +
      `HTTP ${probe.status} with a byte-identical body, so raising the declared version does not ` +
      `clear it. There is no floor here to satisfy.`;
  } else {
    probeLine =
      `This run tested that claim: the same request at appVersion "${probe.appVersion}" answered ` +
      `HTTP ${probe.status} — a DIFFERENT answer. That is the signature of a real version gate, ` +
      `not of a withdrawn route; read the change before acting on it.`;
  }
  const fallbackLine = fallbackUrl
    ? `The v12 equivalent of that URL is ${fallbackUrl} — the same {metadata, patientData} ` +
      `envelope (measured HTTP 200, 64-key patientData, 288 slots, 2026-12-04), so it needs no ` +
      `transform change. `
    : `v12 serves the identical {metadata, patientData} envelope (measured HTTP 200, 64-key ` +
      `patientData, 288 slots, 2026-12-04) and would need no transform change. `;
  return (
    `display/message answered HTTP 206 "Upgrade application"${where} — this is a RETIRED ROUTE, ` +
    `not a rejected appVersion (request body appVersion="${sentAppVersion}"). ` +
    `The path this process called has been withdrawn. ` +
    probeLine +
    ` Do not change CARELINK_APP_VERSION: it cannot affect this answer, and changing it burns the ` +
    `one obvious action on a restart that returns the same 206. ` +
    `Remedy: the route has moved, so a code or config change to the data base URL is needed. ` +
    fallbackLine +
    `But there is NO environment variable to point this process at it: the base URL is taken from ` +
    `baseUrlCumulus in the VENDOR's discovery document, which is not ours to edit and is cached for ` +
    `the process lifetime. Switching to v12 therefore needs a code change in ` +
    `CareLinkClient.resolveCumulusBase() — not an env var, and not a restart.`
  );
}

/**
 * Operator-facing advice for the VERSION-REJECTED case: the same words on a
 * non-206 status. Honest about the fact that this branch has not been measured,
 * and gives the operator the test that distinguishes it from a retired route.
 */
export function cumulusVersionRejectedAdvice(args: {
  status: number;
  sentAppVersion: string;
}): string {
  return (
    `display/message answered HTTP ${args.status} "Upgrade application" — the server asked for an ` +
    `upgraded client, but NOT with the 206 that a withdrawn route produces; this error keeps the ` +
    `status the server actually sent (${args.status}), not 206. ` +
    `A 400 carrying these words may be a genuine version rejection on another plane, and it is a ` +
    `testable claim: raise CARELINK_APP_VERSION (e.g. 99.0.0), re-run the failing call, and see ` +
    `whether the status or body changes. If it clears, this IS a version gate and the raised value ` +
    `is the remedy. If the answer is byte-identical, the version is not the variable — the route ` +
    `or the request body is — and no CARELINK_APP_VERSION change will help. ` +
    `Sent appVersion="${args.sentAppVersion}".`
  );
}

/**
 * Does this rejection say "upgrade your client"?
 *
 * The BODY is the signal, on any status. The 206 status alone is NOT: a 206
 * without these words is a partial-content answer, which is a transport-level
 * bug and must not be diagnosed as a version or route problem. And a status of
 * 206 alone must never be assumed, because a 400 can carry the same words.
 */
function isUpgradeRequired(_status: number, message: string): boolean {
  return /upgrade/i.test(message);
}

/**
 * Classify a rejection that carries upgrade language. The STATUS decides which
 * kind of failure it is — 206 is the retired route, anything else is a
 * version-rejection claim that has to be proved.
 */
export function cumulusUpgradeKind(status: number): CumulusUpgradeKind {
  return status === 206 ? 'route-retired' : 'version-rejected';
}

/**
 * Read the regional `baseUrlCumulus` out of a discovery document.
 *
 * Pure so it can be tested without a network call. Returns undefined when the
 * document has no entry for the region or the entry omits the field — the
 * caller decides whether that is fatal (it is: without it there is no route).
 */
export function cumulusBaseUrlFrom(
  discovery: DiscoverResponse | undefined,
  region: 'us' | 'eu',
): string | undefined {
  const entry = discovery?.CP?.find(
    (c) => typeof c.region === 'string' && c.region.toLowerCase() === region,
  );
  const base = entry?.['baseUrlCumulus'];
  return typeof base === 'string' && base.trim() !== ''
    ? base.trim().replace(/\/+$/, '')
    : undefined;
}

/**
 * A reading's timestamp, for ORDERING only.
 *
 * `datetime` before `timestamp`, matching xDrip's SensorGlucose.getDate()
 * (SensorGlucose.java:31-36). Both are zoneless wall-clock strings; this is
 * used purely to sort, so a host-zone binding is acceptable here — the dating
 * that matters happens in resolveReadingTime(), which is zone-aware.
 */
function readingTime(sg: { timestamp?: string; datetime?: string }): number {
  const raw = sg.datetime || sg.timestamp;
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Normalise a `display/message` response into the flat `CareLinkData` shape.
 *
 * - unwraps `patientData` when present
 * - sorts `sgs` ascending by time (the wire order is not chronological)
 *
 * Throws on the two server-side rejections that are otherwise indistinguishable
 * from an empty account:
 *   - `206 {"message": "…"}` without `patientData` → the server refused
 *   - `204` / empty body → authenticated, nothing to send
 *
 * `baseUrlHint` is optional and only used to name the route in the
 * retired-route message. It is a hint rather than a dependency because the
 * classification must not change if a caller omits it — the 206 means the same
 * thing whether or not the URL is known.
 */
export function unwrapDisplayMessage(
  raw: unknown,
  status: number,
  sentAppVersion: string = appVersion(),
  baseUrlHint?: string,
): CareLinkData {
  const envelope = (raw ?? {}) as CumulusResponse & { message?: string };

  if (status === 204 || raw === undefined || raw === null) {
    throw new CumulusHttpError(
      'HTTP 204 / empty body from display/message — authenticated but no data. ' +
        'Usually the wrong role (a patient account where a care-partner account is expected) ' +
        'or a wrong patientId.',
      status,
      raw,
    );
  }

  if (envelope.message && !envelope.patientData) {
    const message = String(envelope.message);
    if (isUpgradeRequired(status, message)) {
      // Named separately from the generic rejection (issue #145). Ordered
      // before it because "Upgrade application" IS also "a message with no
      // patientData", and the generic branch would swallow the one detail that
      // identifies the cause.
      //
      // Split again in #326: a 206 is a withdrawn ROUTE (proof in
      // CumulusRouteRetiredError), anything else is a version-rejection CLAIM
      // that keeps its own status. Collapsing them was how a 400 grew a
      // hardcoded 206 and how the version advice reached an operator whose
      // route had simply moved.
      if (cumulusUpgradeKind(status) === 'route-retired') {
        throw new CumulusRouteRetiredError(
          cumulusRouteRetiredAdvice({
            sentAppVersion,
            baseUrl: baseUrlHint,
            fallbackUrl: cumulusSiblingGeneration(baseUrlHint, 12),
          }),
          sentAppVersion,
          raw,
          status,
        );
      }
      throw new CumulusUpgradeRequiredError(
        cumulusVersionRejectedAdvice({ status, sentAppVersion }),
        sentAppVersion,
        raw,
        status,
      );
    }
    throw new CumulusHttpError(
      `display/message rejected the request: "${message}"`,
      status,
      raw,
    );
  }

  const data = (envelope.patientData ?? envelope) as unknown as CareLinkData;

  if (Array.isArray(data.sgs)) {
    // Sort ascending by time. This is load-bearing: transform() applies the
    // trend arrow to the LAST element and takes `.slice(-limit)` from the tail,
    // and Nightscout treats the newest entry as authoritative.
    //
    // Ties are broken by value, deliberately. Two readings can share a
    // timestamp on this route (observed shape, and `sg` is not unique per
    // stamp), and `Array.prototype.sort` is only stable as of ES2019 — the
    // ORDER OF EQUAL ELEMENTS is otherwise implementation-defined. Without a
    // tie-break the last element is arbitrary, so the trend arrow and the
    // "latest" value can land on a different reading between two runs of the
    // same payload. A deterministic order makes the same input always produce
    // the same output, which is the minimum bar for a medical feed.
    data.sgs = [...data.sgs].sort((a, b) => {
      const dt = readingTime(a) - readingTime(b);
      if (dt !== 0) return dt;
      return a.sg - b.sg;
    });
  }
  return data;
}

export interface CumulusTransportDeps {
  /** Axios instance already carrying the bearer token. */
  http: AxiosInstance;
  /** Resolved regional cumulus base, e.g. `https://clcloud.minimed.eu/connect/carepartner/v13`. */
  baseUrlCumulus: string;
  /** Resolves the account identity; the route needs username + role in the body. */
  getUser: () => Promise<CareLinkUserInfo>;
  /**
   * Username to send when `/users/me` does not carry one.
   *
   * MEASURED 2026-11-29 against a live 780G account: `GET
   * /patient/users/me` returns **no `username` field at all** — the keys are
   * accountId, accountSuspended, country, cpRegistrationStatus, firstName, id,
   * language, lastName, loginDateUTC, mfaEnabled, mfaRequired, needToReconsent,
   * role. Before this fallback existed, `fetchDisplayMessage` threw
   * "returned no username" on every single fetch, `display/message` was never
   * actually called, and the bridge silently fell back to the v6 BLE endpoint
   * every minute (journald, one warning per fetch). The v13 route — the one
   * Instinct-era sensors are served by — was dead code on a real account.
   *
   * Callers pass `CARELINK_USERNAME` here. `display/message` accepts the e-mail
   * form the operator configures (verified live: 200 with the account's own
   * e-mail as `username`), so the fallback is the configured value, not the
   * numeric account id.
   */
  fallbackUsername?: string;
  /** Linked patients, for care-partner accounts. */
  getLinkedPatients?: () => Promise<CareLinkPatientLink[]>;
  /** Override the care-partner patient id (config). */
  patientId?: string;
}

/**
 * Map an account role onto the token `display/message` actually accepts.
 *
 * MEASURED 2026-11-29, live, same account, same token, body varied only in
 * `role`:
 *
 *     role=PATIENT        → HTTP 200, patientData with 288 readings
 *     role=patient        → HTTP 200
 *     role=PATIENT_OUS    → HTTP 400 {"message":"Bad Request"}
 *     role=patient_ous    → HTTP 400 {"message":"Bad Request"}
 *
 * `/patient/users/me` returns `PATIENT_OUS` for this account, so passing the
 * `/users/me` value straight through (what this code used to do) produced a 400
 * — a rejection that reads like a malformed request and names nothing. The
 * route wants the family token, not the regional variant.
 *
 * Both the PATIENT family (`PATIENT`, `PATIENT_OUS`, `PATIENT_US` → `PATIENT`)
 * and the CARE_PARTNER family (→ lowercase `carepartner`) are mapped.
 *
 * ⚠ 2026-12-15 — MEASURED by a care-partner account (EU 780G, issue #352):
 *   CARE_PARTNER_OUS → HTTP 400 {"message":"Bad Request"}
 *   CARE_PARTNER     → HTTP 400
 *   carepartner      → HTTP 200, 288 sgs
 * So the care-partner family maps to the lowercase `carepartner` token. The US
 * spelling (`CARE_PARTNER_US`) was not measured; mapping the whole family to
 * the same token is the conservative case-insensitive match, not a guess at a
 * different value. `isCarePartnerRole` below recognises both the raw role and
 * the mapped token so the linked-patient lookup still runs.
 */
export function cumulusBodyRole(role: string | undefined): string | undefined {
  if (!role) return undefined;
  const upper = role.toUpperCase();
  if (upper === 'PATIENT' || upper === 'PATIENT_OUS' || upper === 'PATIENT_US') return 'PATIENT';
  if (isCarePartnerRole(upper)) return 'carepartner';
  return upper;
}

/**
 * Is this account role a care-partner role (`CARE_PARTNER_OUS`, `CARE_PARTNER`,
 * `CARE_PARTNER_US`, or any spelling containing `CAREPARTNER`)?
 *
 * Kept separate from `cumulusBodyRole` because the role is ALSO used to decide
 * whether the linked-patient lookup is needed. `cumulusBodyRole` returns the
 * lowercase wire token (`carepartner`), so a case-sensitive `includes('CARE_PARTNER')`
 * test on its output silently failed — skipping `links/patients` and sending no
 * `patientId` (also a 400).
 */
export function isCarePartnerRole(role: string | undefined): boolean {
  if (!role) return false;
  const upper = role.toUpperCase();
  return upper.includes('CARE_PARTNER') || upper.includes('CAREPARTNER');
}

/** Last linked patient id reported, so the selection warning logs once. */
let lastReportedLinkedPatientId: string | null = null;

/**
 * Fetch one `display/message` payload.
 *
 * Role is taken from `/users/me`, because the body field must match what
 * CareLink assigned to the account, not a guess from config.
 */
export async function fetchDisplayMessage(
  deps: CumulusTransportDeps,
): Promise<CareLinkData> {
  const user = await deps.getUser();
  // `/users/me` carries no `username` on a live account (measured 2026-11-29 —
  // see `fallbackUsername`), so the configured value is the normal path, not an
  // edge case. Throwing here is what made the v13 route unreachable in
  // production while the bridge looked healthy on the v6 fallback.
  const username = user?.username || deps.fallbackUsername;
  const role = cumulusBodyRole(user?.role);

  if (!username) {
    throw new Error(
      'display/message: no username — /users/me carried none and no configured ' +
        'CARELINK_USERNAME was supplied to fall back to',
    );
  }
  if (!role) {
    throw new Error('display/message: /users/me returned no role');
  }

  const isCarePartner = isCarePartnerRole(role);

  let patientId = deps.patientId;
  if (isCarePartner && !patientId && deps.getLinkedPatients) {
    const patients = await deps.getLinkedPatients();
    const usernames = (patients ?? [])
      .map((p) => p?.username)
      .filter((u: unknown): u is string => typeof u === 'string' && u.trim() !== '');
    if (usernames.length > 1) {
      throw new Error(
        `display/message: multiple linked patients found (${usernames.length}) — refusing to guess ` +
          `which patient to fetch. Set CARELINK_PATIENT to one of: ${usernames.join(', ')}`,
      );
    }
    patientId = usernames[0];
    if (patientId && lastReportedLinkedPatientId !== patientId) {
      lastReportedLinkedPatientId = patientId;
      logger.warn('display/message using linked patient: ' + patientId, { component: 'fetch' });
    }
  }

  const body: Record<string, string> = {
    username,
    role,
    appVersion: appVersion(),
    os: 'android',
  };
  if (patientId) body.patientId = patientId;

  const url = `${deps.baseUrlCumulus}/display/message`;
  logger.log('POST display/message', url);

  const resp = await deps.http.post<CumulusResponse>(url, body, {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': ANDROID_UA,
    },
    // 204/206 are legitimate answers here, not transport failures — the
    // axios default would throw on neither, but the status must reach
    // unwrapDisplayMessage() to be explained properly.
    validateStatus: (s) => s >= 200 && s < 300,
  });

  return unwrapDisplayMessage(resp.data, resp.status, appVersion(), deps.baseUrlCumulus);
}

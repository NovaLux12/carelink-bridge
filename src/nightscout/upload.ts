import crypto from 'node:crypto';
import axios from 'axios';
import * as logger from '../logger.js';

/**
 * The `api-secret` header value Nightscout expects: a hex digest of API_SECRET.
 *
 * ⚠ SHA-512, NOT SHA-1 (CodeQL js/weak-cryptographic-algorithm alerts 4–7).
 *
 * Nightscout hashed API_SECRET with SHA-1 only until **14.2.0** (2021-02-16),
 * whose release notes say "Clients can now send the api_secret using SHA512".
 * `lib/server/enclave.js` in 14.2.0 and 15.0.9 holds both digests and
 * `isApiKey()` accepts `sha1(key)` or `sha512(key)` — so SHA-512 is a supported
 * credential form on every Nightscout that has shipped in five years, and it is
 * the one that does not use a broken hash on a real secret.
 *
 * Measured against the live Nightscout 15.0.9 on 2026-12-24: SHA-512 hex in
 * `api-secret` returned HTTP 200 on `/api/v1/status.json`, `/api/v1/verifyauth`,
 * `/api/v1/entries.json`, `/api/v1/treatments.json` and
 * `/api/v1/devicestatus.json`; uppercase hex was rejected (401), and
 * `.digest('hex')` is lowercase. SHA-1 is still accepted upstream, so this
 * value stays a valid credential for any other client still sending it.
 *
 * The digest is an ordinary hex digest: no salt, no iteration count, because
 * the server recomputes exactly `sha512(API_SECRET)` and compares it. This is
 * Nightscout's protocol, not password storage — do not "upgrade" it to bcrypt
 * or scrypt, the server would reject the result.
 */
export function apiSecretDigest(secret: string): string {
  return crypto.createHash('sha512').update(secret).digest('hex');
}

/**
 * Upload entries and return HOW MANY Nightscout actually stored.
 *
 * Nightscout answers HTTP 200 even when it discards the payload. From
 * `cgm-remote-monitor` (v15.0.9):
 *
 *   - `lib/api/entries/index.js:296-299` replaces a SINGLE-OBJECT payload that
 *     has no `date` with `[]` — HTTP 200, nothing stored, no error.
 *   - Entries are deduplicated on `(sysTime, type)` by upsert
 *     (`lib/server/entries.js:301-316`), and `sysTime` is derived from
 *     `dateString` first. A re-POST therefore UPDATES an existing row rather
 *     than inserting, and the response contains the stored `_id`.
 *   - devicestatus dedups on `_id` only and silently drops duplicates.
 *
 * So `status === 200` is not evidence of a successful upload, and the count in
 * the response is the only honest signal. Returning it lets the caller log and
 * metric the truth instead of claiming success for a payload that vanished.
 */
export interface UploadResult {
  /** How many documents the response body carried. */
  stored: number;
  /**
   * The response body itself — the documents Nightscout echoed back.
   *
   * This is the request echoed, not the stored set, and it is the only way the
   * caller can tell WHICH rows were accepted (#316). The count alone answered
   * "how many", so a 2-of-3 echo was logged and the whole batch committed as
   * delivered; the dropped row was then marked forwarded and never re-offered.
   */
  echoed: unknown[];
}

export async function uploadWithEcho(
  entries: unknown[],
  endpoint: string,
  secret: string,
): Promise<UploadResult> {
  // Verbose-only (#90): this logs the FULL upload payload, i.e. every glucose
  // value. Deliberate debug facility, silent by default — do not move this to
  // info/warn/error or it lands in every operator's journal.
  logger.log('POST ' + endpoint + ' ' + JSON.stringify(entries));

  const hashedSecret = apiSecretDigest(secret);

  const response = await axios.post(endpoint, entries, {
    headers: { 'api-secret': hashedSecret },
    // Without this axios defaults to NO timeout (measured: axios.defaults.timeout
    // === 0), so a Nightscout that accepts the connection and then stalls blocks
    // the fetch loop indefinitely — and SIGTERM then hits the shutdown backstop.
    // That backstop is 60 s (src/shutdown.ts) precisely so it exceeds this
    // 30 s timeout: at the old 10 s it cut a healthy POST in half (#317).
    timeout: 30_000,
  });

  if (response.status !== 200) {
    throw new Error('Error uploading to Nightscout: HTTP ' + response.status);
  }

  // The response echoes the stored documents. A non-array body means an
  // unexpected shape — refuse to claim a count we cannot read.
  const stored = response.data;
  if (Array.isArray(stored)) {
    if (stored.length === 0 && entries.length > 0) {
      // This is the silent-discard case, and it must be loud: nothing was
      // written, and without this the caller would log "Upload succeeded".
      throw new Error(
        'Nightscout accepted the request but stored 0 of ' + entries.length +
          ' item(s) — the payload was silently discarded',
      );
    }
    // The DOCUMENTS as well as the count: the caller commits exactly the rows
    // the server echoed, not the whole batch it sent (#316).
    return { stored: stored.length, echoed: stored };
  }

  // A non-array body is an unexpected shape — refuse to claim a count we cannot
  // read. Returning `entries.length` here reported SUCCESS for a payload that
  // was never stored: measured against a Nightscout behind a proxy/SSO that
  // answers `200 text/html` with a login page, the old code reported
  // `stored = 2` while nothing was written. That is precisely the class of
  // silent failure this function's header exists to prevent.
  throw new Error(
    'Nightscout returned a non-array body (' + typeof stored + ') — cannot ' +
      'verify what was stored; treating as a failed upload',
  );
}

/**
 * Count-only wrapper, kept for callers that need nothing but the number.
 *
 * The documents are the load-bearing return now (#316) — a count cannot say
 * which rows to commit — but the public surface (`src/index.ts`) and the
 * response-verification test speak in counts, and that is still a true
 * statement about the echo.
 */
export async function upload(
  entries: unknown[],
  endpoint: string,
  secret: string,
): Promise<number> {
  const { stored } = await uploadWithEcho(entries, endpoint, secret);
  return stored;
}

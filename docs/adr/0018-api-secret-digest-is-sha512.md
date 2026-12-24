# 0018 — The Nightscout `api-secret` header carries a SHA-512 digest

## Status

Accepted (2026-12-24).

## Context

Nightscout authenticates API clients with an `api-secret` header holding a hex
digest of the shared `API_SECRET`. Until **14.2.0** that digest was SHA-1 only:
`lib/server/enclave.js` computed `sha1(API_SECRET)` at startup and compared it
with a plain string equality. The 14.2.0 release notes (2021-02-16) say
"Clients can now send the api_secret using SHA512": `setApiKey()` now stores both
`secrets[apiKeySHA1]` and `secrets[apiKeySHA512]`, and `isApiKey()` accepts
either. 15.0.9 still does, in the same function.

The bridge has sent SHA-1 since it was written. CodeQL's
`js/weak-cryptographic-algorithm` flags four sites (`src/nightscout/upload.ts`,
`src/doctor.ts` twice, `scripts/find-duplicate-treatments.mjs`) because the
value hashed is the operator's Nightscout API secret — a sensitive string for
the CodeQL taint model — put through a broken algorithm.

SHA-1 was broken for collision resistance (SHAttered, 2017); using it on a
secret is the kind of finding a scanner is right to raise even when the
protocol asks for it, if a supported alternative exists.

## Decision

`apiSecretDigest(secret)` in `src/nightscout/upload.ts` returns
`sha512(secret)` hex, and every sender uses it: the uploader, both doctor checks,
and the duplicate-detection script. The value is lowercase (the server's
`isApiKey()` compares against a lowercase digest; uppercase hex was measured
rejected with 401 on the live 15.0.9).

It is an ordinary hex digest with no salt or iteration count, because the server
recomputes exactly `sha512(API_SECRET)` and compares it. This is an authentication
protocol, not password storage, and hash-strength advice aimed at password
storage would break the credential.

**Consequence for supported Nightscout versions:** a Nightscout older than
14.2.0 (2021-02-16) accepts only SHA-1 and would reject the bridge's header.
That is the one compatibility cost, and it is bounded to releases more than
five years old. SHA-1 is still accepted upstream, so another client still
sending it (e.g. an older uploader) keeps working against the same server.

## Consequences

- **Easier:** the bridge does not put the operator's API secret through SHA-1,
  and the four CodeQL alerts are fixed at source rather than dismissed.
- **Harder:** no Nightscout older than 14.2.0 can authenticate the bridge. The
  repo does not claim to support one, and 14.2.0 is the oldest release that
  accepts SHA-512.
- **Reversing this** (back to SHA-1) would reintroduce the weak-hash alerts and
  can only be justified by a user on a pre-14.2.0 Nightscout; the fix for them
  is to upgrade Nightscout, not to move the bridge back to SHA-1.

## Notes

- Verified against the live Nightscout 15.0.9 on 2026-12-24: SHA-512 hex in
  `api-secret` returned HTTP 200 on `/api/v1/status.json`,
  `/api/v1/verifyauth`, `/api/v1/entries.json`, `/api/v1/treatments.json` and
  `/api/v1/devicestatus.json`; no header → 401; uppercase SHA-512 → 401.
- `apiSecretDigest` is exported from `src/nightscout/upload.ts` and pinned by a
  vector in `test/codeql-alert-fixes.test.ts` and the updated assertions in
  `test/doctor.test.ts` / `test/upload-response.test.ts`.
- Separately, the treatment `identifier`'s `sha1(...)[:24]` in
  `src/transform/treatments.ts` stays SHA-1 on purpose — it is a dedupe key
  stored in Nightscout, and changing it re-inserts the history (ADR 0014,
  ADR 0015). That CodeQL alert is dismissed, not fixed.

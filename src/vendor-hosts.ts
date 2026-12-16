/**
 * Is this hostname a Medtronic CareLink host? (issue #259)
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────
 *
 * The bridge takes request targets from vendor RESPONSES, not from its own
 * constants, in three places:
 *
 *   src/login.ts        `'https://' + ssoConfig.server.hostname`   ← username + PASSWORD
 *   src/carelink/client.ts  `cumulusBaseUrlFrom(resp.data, …)`     ← Bearer token
 *   src/carelink/client.ts  `blePereodicDataEndpoint` from country  ← username in body
 *
 * A poisoned discovery document, a hijacked TLS session, or a compromised CDN
 * edge can therefore point the bridge at an arbitrary host and receive a
 * credential. Nothing checked that the hostname was a Medtronic one.
 *
 * The repo already has `checkDiscoveryCertificates()` — a certificate
 * fingerprint pin — and it is called by NOTHING in `src/`. Wiring THAT in is
 * the wrong first move: a wrong or rotated pin breaks every user's login, and
 * its currency cannot be established without live TLS to Medtronic. A pin that
 * cannot be verified offline must never become a login gate.
 *
 * A hostname allowlist has none of those properties. It is derivable from the
 * repo's own constants, needs no network, cannot go stale when a certificate
 * rotates, and fails LOUDLY and comprehensibly. It is strictly weaker than a
 * pin (it does not stop a DNS/TLS compromise of a genuine Medtronic host), and
 * strictly better than nothing (it stops credentials leaving for any host the
 * vendor's own responses name).
 *
 * ── THE PATTERN IS ANCHORED AND END-ANCHORED ON PURPOSE ──────────────────
 *
 * `carelink.minimed.eu.evil.com` and `carelink.minimed.com@evil.com` are the
 * two shapes a naive `endsWith`/`includes` check accepts and a browser does
 * not. Verified rejected by the tests.
 */

/** The vendor's domains. `.eu` is the EU tenant, `.com` the US one. */
const VENDOR_HOST =
  /^(?:carelink|clcloud|carelink-login|carelink-trials|clcloud-trials)\.minimed\.(?:eu|com)$/i;

/**
 * True when `hostname` is a known Medtronic CareLink host.
 *
 * Case-insensitive because DNS is, and a vendor response is free to shout.
 * A trailing dot (`carelink.minimed.eu.`) is the DNS root form and is rejected
 * rather than silently accepted — no vendor field has been observed to send it,
 * and accepting it widens the pattern for no measured reason. If one ever does,
 * this is the single place to widen, with a test.
 */
export function isVendorHost(hostname: string): boolean {
  if (typeof hostname !== 'string' || hostname === '') return false;
  return VENDOR_HOST.test(hostname);
}

/**
 * Throw unless `urlString` is a parseable `https://` URL on a vendor host.
 *
 * @param urlString the URL a credential is about to be sent to
 * @param where     the call site, so the message names the defect rather than
 *                  the symptom. A credential is about to leave; say which path.
 *
 * Deliberately fatal rather than a warning: silently continuing would send the
 * password/token over cleartext or to the host that was just judged
 * untrustworthy, which is the exact outcome this check exists to prevent.
 */
export function assertVendorUrl(urlString: string, where: string): void {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new Error(
      `Refusing to send CareLink credentials to unparseable URL "${String(urlString)}" (from ${where}). ` +
        `This response was not trusted.`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new Error(
      `Refusing to send CareLink credentials over ${url.protocol} to "${url.hostname}" (from ${where}): ` +
        `only https:// URLs are allowed. This response was not trusted.`,
    );
  }
  assertVendorHost(url.hostname, where);
}

/**
 * Throw unless `hostname` is a vendor host.
 *
 * @param hostname  the host a credential is about to be sent to
 * @param where     the call site, so the message names the defect rather than
 *                  the symptom. A credential is about to leave; say which path.
 *
 * Deliberately fatal rather than a warning: silently continuing would send the
 * password/token to the host that was just judged untrustworthy, which is the
 * exact outcome this check exists to prevent.
 */
export function assertVendorHost(hostname: string, where: string): void {
  if (isVendorHost(hostname)) return;
  throw new Error(
    `Refusing to send CareLink credentials to "${hostname}" (from ${where}): ` +
      `not a Medtronic host. Expected carelink/clcloud(.trials)? or carelink-login ` +
      `under minimed.eu or minimed.com. This response was not trusted.`,
  );
}

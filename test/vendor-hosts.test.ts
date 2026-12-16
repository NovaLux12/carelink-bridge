import { describe, it, expect } from 'vitest';
import { isVendorHost, assertVendorHost, assertVendorUrl } from '../src/vendor-hosts.js';

/**
 * The bridge takes request targets from vendor RESPONSES in three places, and
 * each one is followed by a credential (#259):
 *
 *   login.ts            ssoConfig.server.hostname        → username + PASSWORD
 *   client.ts           cumulusBaseUrlFrom(resp.data)    → Bearer token
 *   client.ts           blePereodicDataEndpoint          → username in the body
 *
 * None was checked against anything. A poisoned discovery document could name
 * any host and receive the credential.
 *
 * The repo's other control — `checkDiscoveryCertificates()`, a certificate
 * fingerprint pin — is dead code, and wiring it in is the wrong first move: a
 * rotated pin breaks every login and its currency cannot be verified offline.
 * An allowlist is derived from the repo's own constants, needs no network, and
 * cannot go stale.
 */
describe('isVendorHost() — the hostname allowlist (#259)', () => {
  it('accepts every host the bridge legitimately talks to', () => {
    // Drawn from the constants in src/carelink/urls.ts and src/discovery.ts.
    for (const h of [
      'carelink.minimed.eu',
      'carelink.minimed.com',
      'clcloud.minimed.eu',
      'clcloud.minimed.com',
      'carelink-login.minimed.eu',
      'carelink-login.minimed.com',
      'carelink-trials.minimed.com',
      'clcloud-trials.minimed.com',
    ]) {
      expect(isVendorHost(h), `${h} must be accepted`).toBe(true);
    }
  });

  it('accepts case-insensitively, because DNS does', () => {
    expect(isVendorHost('CARELINK.MINIMED.EU')).toBe(true);
    expect(isVendorHost('CareLink.Minimed.Eu')).toBe(true);
  });

  it('rejects the two shapes a naive endsWith/includes check accepts', () => {
    // These are why the pattern is fully anchored. A `endsWith('.minimed.eu')`
    // or `includes('minimed')` check passes both, and either would hand the
    // credential to an attacker-controlled host.
    expect(isVendorHost('carelink.minimed.eu.evil.com')).toBe(false);
    expect(isVendorHost('carelink.minimed.com@evil.com')).toBe(false);
  });

  it('rejects a bare domain, a prefix-squat, and a lookalike TLD', () => {
    expect(isVendorHost('minimed.eu')).toBe(false);
    expect(isVendorHost('evilmimimed.eu')).toBe(false);
    expect(isVendorHost('carelink.minimed.evil')).toBe(false);
    expect(isVendorHost('carelink.minimed.co')).toBe(false);
    // A subdomain the bridge does not use must not be waved through.
    expect(isVendorHost('anything.carelink.minimed.eu')).toBe(false);
  });

  it('rejects empty, whitespace and non-string input rather than throwing', () => {
    expect(isVendorHost('')).toBe(false);
    expect(isVendorHost(' ')).toBe(false);
    expect(isVendorHost('carelink.minimed.eu ')).toBe(false);
    expect(isVendorHost(undefined as unknown as string)).toBe(false);
  });

  it('rejects the DNS root form rather than silently widening for it', () => {
    // No vendor field has been observed to send a trailing dot. Accepting it
    // would widen the pattern for no measured reason; if one ever does, this is
    // the single place to change, with a test.
    expect(isVendorHost('carelink.minimed.eu.')).toBe(false);
  });
});

describe('assertVendorUrl() refuses cleartext and malformed URLs', () => {
  it('accepts an https URL on a vendor host', () => {
    expect(() => assertVendorUrl('https://clcloud.minimed.eu/connect/carepartner/v13', 'test')).not.toThrow();
  });

  it('rejects an http URL even when the hostname is a vendor host', () => {
    expect(() => assertVendorUrl('http://clcloud.minimed.eu/connect/carepartner/v13', 'test')).toThrow(/https/);
    expect(() => assertVendorUrl('http://carelink.minimed.eu/patient/users/me', 'test')).toThrow(/https/);
  });

  it('rejects an unparseable URL', () => {
    expect(() => assertVendorUrl('not a url', 'test')).toThrow(/unparseable/);
  });
});

describe('assertVendorHost() refuses to send a credential (#259)', () => {
  it('throws, naming the host and the call site', () => {
    // Deliberately fatal: silently continuing would send the credential to the
    // host that was just judged untrustworthy.
    expect(() => assertVendorHost('evil.example.com', 'Auth0 SSO config')).toThrow(
      /evil\.example\.com.*Auth0 SSO config/s,
    );
  });

  it('names the expected shape, so the message is actionable', () => {
    try {
      assertVendorHost('evil.example.com', 'test');
      expect.unreachable('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('minimed.eu');
      expect(msg).toContain('minimed.com');
    }
  });

  it('passes a legitimate host through', () => {
    expect(() => assertVendorHost('carelink.minimed.eu', 'test')).not.toThrow();
  });
});

/**
 * The wiring, not just the predicate (#259).
 *
 * A correct `isVendorHost` that nothing calls is exactly the defect
 * `checkDiscoveryCertificates` already represents in this repo. These tests
 * assert the CHECK IS REACHED on the path that carries a credential.
 */
describe('every credential-bearing path is guarded (#259)', () => {
  it('login.ts refuses an SSO host that is not Medtronic', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/login.ts', import.meta.url), 'utf8'),
    );
    // The guard must sit between reading the hostname and building the baseUrl
    // that the credential is POSTed to, so it cannot be bypassed by ordering.
    const guardAt = src.indexOf('assertVendorHost(ssoConfig.server.hostname');
    const useAt = src.indexOf("let baseUrl = 'https://' + ssoConfig.server.hostname");
    expect(guardAt, 'login.ts has no guard on ssoConfig.server.hostname').toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(useAt);
  });

  it('client.ts guards both the cumulus base and the BLE endpoint', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/carelink/client.ts', import.meta.url), 'utf8'),
    );
    // Two separate credential paths; a guard on one is not a guard on both.
    expect(src).toContain('cumulus URL (src/carelink/client.ts)');
    expect(src).toContain('blePereodicDataEndpoint (src/carelink/client.ts)');
  });
});

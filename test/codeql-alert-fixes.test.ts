import { describe, it, expect } from 'vitest';
import { browserOpenCommand } from '../src/login.js';
import { apiSecretDigest } from '../src/nightscout/upload.js';

/**
 * CodeQL alert 11 (js/command-line-injection) and alerts 4–7
 * (js/weak-cryptographic-algorithm).
 *
 * `openBrowser` used to run `exec(`${cmd} "${url}"`)` — a shell command string
 * built from the OAuth authorize URL, which is assembled from the vendor's
 * Auth0 SSO response. `browserOpenCommand` now returns an argv array for
 * `execFile`, so no shell runs and the URL cannot change the command's meaning.
 *
 * The api-secret digest moved from SHA-1 to SHA-512 because Nightscout has
 * accepted SHA-512 since 14.2.0 (`lib/server/enclave.js` `isApiKey()`), and the
 * live 15.0.9 accepted it on every API path on 2026-12-24.
 */
describe('browserOpenCommand returns argv for execFile, never a shell string', () => {
  const url = 'https://carelink-login.minimed.eu/authorize?client_id=cid&state=abc&code_challenge=xyz';

  it('returns a file plus an argument array with no cmd.exe or shell on Linux', () => {
    const cmd = browserOpenCommand(url, 'linux', {});
    expect(cmd).toEqual({ file: 'xdg-open', args: [url] });
  });

  it('uses `open` on macOS with the URL as one argv element', () => {
    const cmd = browserOpenCommand(url, 'darwin', {});
    expect(cmd).toEqual({ file: 'open', args: [url] });
  });

  it('uses rundll32 on Windows — not cmd /c start, which re-parses `&` and `%VAR%`', () => {
    const cmd = browserOpenCommand(url, 'win32', { SystemRoot: 'C:\\Windows' });
    expect(cmd).toBeDefined();
    expect(cmd!.file).toBe('C:\\Windows\\System32\\rundll32.exe');
    expect(cmd!.args[0]).toBe('url.dll,FileProtocolHandler');
    // The URL is its own argv element — never joined into a command string.
    expect(cmd!.args[1]).toBe(url);
    expect(cmd!.args).toHaveLength(2);
  });

  it('falls back to the bare rundll32.exe name when SystemRoot is unset', () => {
    const cmd = browserOpenCommand(url, 'win32', {});
    expect(cmd!.file).toBe('rundll32.exe');
  });

  it('refuses a non-http(s) URL rather than handing it to an opener', () => {
    expect(browserOpenCommand('javascript:alert(1)', 'linux', {})).toBeUndefined();
    expect(browserOpenCommand('com.medtronic.carelink://login?code=x', 'linux', {})).toBeUndefined();
    expect(browserOpenCommand('file:///etc/passwd', 'darwin', {})).toBeUndefined();
    expect(browserOpenCommand('not a url', 'linux', {})).toBeUndefined();
  });

  it('normalises the URL so a quote or space cannot split the argument', () => {
    // The WHATWG parser percent-encodes the quote and space before it becomes
    // an argv element; the guard rejects anything left unescaped.
    const cmd = browserOpenCommand('https://carelink.minimed.eu/a"b c?x=1&y=2', 'linux', {});
    expect(cmd).toBeDefined();
    expect(cmd!.args).toHaveLength(1);
    expect(cmd!.args[0]).toBe('https://carelink.minimed.eu/a%22b%20c?x=1&y=2');
  });

  it('keeps the ampersands — they are ordinary URL characters once a shell is gone', () => {
    // The reason the old `&` handling mattered: real authorize URLs always
    // contain `&`. With argv there is no shell to split on it.
    const cmd = browserOpenCommand(url, 'linux', {});
    expect(cmd!.args[0]).toContain('&');
  });
});

describe('apiSecretDigest is the SHA-512 hex Nightscout accepts', () => {
  it('is 128 lowercase hex characters', () => {
    expect(apiSecretDigest('s')).toMatch(/^[0-9a-f]{128}$/);
  });

  it('pins the SHA-512 vector for a known secret', () => {
    // Independent vector: `printf %s s | sha512sum`.
    expect(apiSecretDigest('s')).toBe(
      '2c1ee68372215b1ce064426b5cdbd4ef2581ace0dd3b21fa2be27f364827242e8' +
      '3f68b68be03f5b3e24be5d1b4315f98a0a96d19713fb3a19dc455fb6adc3431',
    );
  });

  it('is not the SHA-1 digest Nightscout used to require', () => {
    // Nightscout's enclave accepts sha1(key) OR sha512(key); this asserts the
    // bridge sends the strong one.
    expect(apiSecretDigest('s')).not.toBe('a0f1490a20d0211c997b44bc357e1972deab8ae3');
  });
});

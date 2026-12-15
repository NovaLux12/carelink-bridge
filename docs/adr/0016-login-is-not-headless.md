# 0016 — Login is not headless: two supported non-interactive paths, and exit 78 when neither applies

## Status

Accepted (2026-12-15, #341).

## Context

The CareLink OAuth login is the only step in this bridge that needs a person,
and three separate defects made a restart unable to recover a lost credential.
All three were measured on the live deployment on 2026-12-04
(`carelink-api-research` `findings-log/2026-12-04-recovery-path-is-interactive`).

1. **The token path was fixed inside the install.** `logindata.json` sat beside
   `package.json`, or in the image at `/app/logindata.json`. In a container that
   is the image's own filesystem, so every rebuild and recreate destroyed the
   credential and cost a re-login.
2. **The browser strategy could not be attempted under systemd.**
   `findBrowserPath()` shelled out to `which` and nothing else, and the
   unit's `PATH` omitted `/snap/bin` — where Chromium lives on Ubuntu. Strategy 2
   worked from a login shell and aborted under the unit with *"No Chrome, Edge, or
   Chromium browser found"*. A strategy that works when a human runs it and cannot
   work when the unit runs it is this repo's recurring wiring defect.
3. **Strategy 3 blocked forever with no terminal.** `readline.question()` never
   calls back on a non-TTY stdin. The unit reported `ActiveState=active /
   SubState=running` at the prompt — holding no credential, issuing no requests,
   and with nothing in the journal naming the cause. Node's eventual
   `Detected unsettled top-level await` → exit 13 at least stopped it, but the
   message pointed at the runtime.

Two facts constrain the fix. Strategy 1 cannot be repaired by scraping: Auth0's
Universal Login renders its form in JavaScript and serves no `<form>` element, so
there is nothing to scrape and nowhere to POST (measured 2026-11-14,
`findings-log/2026-11-14-first-authenticated-login` §4); making it work would
mean executing Auth0's client bundle or reimplementing the Universal Login
protocol. And a bind-mounted **single file** is not a way to persist the token:
`writeLoginDataAtomic` renames a sibling `.tmp` over the destination, and that
returns `EBUSY` onto a bind-mounted file `:ro` and `:rw` alike (ADR 0003, measured
2026-11-14).

So the one human step cannot be removed from the vendor side. It can only be
moved, or made to fail honestly.

## Decision

Three changes, together:

1. **`CARELINK_LOGINDATA_FILE` overrides the token path.** Deployment supplies a
   path inside a persistent **directory** volume (e.g.
   `/data/logindata.json` in a container), where the atomic rename has a real
   inode to land on. Resolution lives in `resolveLoginDataFile()` in
   `src/data-paths.ts` and is called on *use*, not at import — `main.ts` calls
   `dotenv.config()` in its module body and ESM evaluates imports first, so a
   module-level constant would read `process.env` before `.env` was loaded.
   `state.json` defaults to the token's directory, so both files move together.
2. **`CARELINK_LOGIN_CALLBACK_URL` supplies the OAuth redirect URL.** When set,
   `login()` goes straight to strategy 3, which extracts `code=` from it: no
   prompt, no URL printed, no browser, and no credential POST. Because a code is
   bound to the PKCE challenge in the authorize URL that requested it, the
   verifier is **parked beside the token** (`logindata.json.pending-login.json`,
   mode 0600, 15-minute expiry, removed on success) so a second run can redeem a
   code obtained from the first run's URL. That is the same two-step shape
   `carelink_pkce_login.py` already uses, and the `state` value in the supplied
   URL is checked against the parked one so a code from a different attempt is
   rejected by name rather than as an opaque `invalid_grant`. Together with (1)
   this makes a login possible with no TTY anywhere.
3. **No human and no token is a finite, loud failure.** `readline` now rejects on
   `close`/EOF instead of hanging, strategy 3 throws immediately when stdin is
   not a TTY, and `main.ts` logs the missing path plus both remedies and exits
   **78** (`EX_CONFIG`). The systemd unit carries `RestartPreventExitStatus=78`,
   so `Restart=on-failure` stops instead of relaunching. Independently,
   `findBrowserPath()` checks well-known absolute paths
   (`/snap/bin/chromium`, `/usr/bin/chromium`, …) before `PATH`, and the unit
   gains `/snap/bin` in `Environment=PATH`.

## Consequences

- A container rebuild no longer costs a re-login, provided the token is pointed
  into a mounted directory. A bind-mounted single file is still wrong, and the
  docs now say why rather than "the path is not configurable".
- A login can be completed from a browser on any machine and delivered as an
  environment variable. `npm run login` with a TTY is unchanged.
- An unauthenticated service now stops with a named error instead of appearing
  healthy. This is a **behaviour change for supervision**: the unit goes
  `failed`, not `active (running)`, and `Restart=on-failure` will not bring it
  back. That is the point (five silent retries would POST credentials to Auth0
  each time, and nothing measured how many attempts risk a lockout), but it does
  mean the data-age / `logindata.json`-exists check is the signal to watch — not
  the unit state.
- Two new environment variables to document and keep honest in
  `.env.example`, `deploy/systemd/carelink-bridge.env.example`, `deploy/README.md`
  and the Docker quick start.
- The Home Assistant app keeps `CARELINK_LOGINDATA_FILE` unset, so its pinned
  `/app/logindata.json` layout and its `/config` mirror are unchanged.

**What would justify reversing this.** A working headless login: if Medtronic's
Auth0 tenant ever serves a server-renderable login form, strategy 1 becomes
viable again and (2) is no longer needed. If the two-run callback flow proves
unworkable in the field — e.g. the login session reliably expires before the
operator can complete step 2 — then drop it rather than extend the expiry, and
document the paste flow as the only supported path. Rename or re-number only
with a new superseding ADR.

## Notes

- Source: `src/data-paths.ts` (`resolveLoginDataFile`), `src/login-pending.ts`
  (`savePendingLogin`/`loadPendingLogin`/`clearPendingLogin`,
  `codeChallengeFor`), `src/login.ts` (`loginDataFile`, `findBrowserPath`,
  `extractCallbackCode`, `resolveTerminalAuthCode`), `src/main.ts`
  (`EXIT_CONFIG_ERROR`), `deploy/systemd/carelink-bridge.service`.
- Tests: `test/login-noninteractive.test.ts` (every helper, the pending-verifier
  record and the unit file), `test/data-path-guard.test.ts` (the centralisation
  rule now names `resolveLoginDataFile`).
- Evidence: `carelink-api-research` `findings-log/2026-12-04-recovery-path-is-interactive/FINDINGS.md`
  §1, §2, §4, §5 and `findings-log/2026-11-14-first-authenticated-login/FINDINGS.md` §4.
- Not established: whether a snap Chromium actually completes the Auth0
  challenge when puppeteer drives it. The unit `PATH` change makes strategy 2
  *attemptable*; it does not prove it succeeds, and nothing here claims it does.

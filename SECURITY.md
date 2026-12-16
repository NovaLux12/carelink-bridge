# Security

## Reporting a vulnerability

Open a private security advisory:
<https://github.com/NovaLux12/carelink-bridge/security/advisories/new>

Please **do not** open a public issue for security
vulnerabilities. GitHub Security Advisories are the only
channel that guarantees a private, tracked response for
this repo.

**What goes where.** This advisory channel is for vulnerabilities
in *this bridge's code* — the token handling, the file writes,
the fetch loop. Two related things live elsewhere:

- **An exposure in Medtronic's own surface** — a published key,
  an internal hostname in a public artefact, an auth gap — is a
  research finding, not a bridge bug. **Never** report it here,
  redacted or otherwise. Their intake and redaction rules are in
  [NovaLux12/carelink-api-research's `SECURITY.md`](https://github.com/NovaLux12/carelink-api-research/blob/main/SECURITY.md);
  follow those, not this page. They maintain
  [security findings](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/08-security-findings.md)
  on the vendor surface — and whether an exposure is already known,
  publishable, or held back is their call, so please still report it
  rather than assuming it is covered.
- **A login, upload, or crash failure** with an unchanged vendor
  surface is a plain bug — use the [bug form](https://github.com/NovaLux12/carelink-bridge/issues/new?template=bug.yml).

## Threat model

This bridge handles:

- Medtronic CareLink OAuth tokens (full account access —
  read pump history, change pump settings).
- Nightscout API secrets (write access to your CGM / pump
  data).
- CGM and pump data (medical data).

A compromise of this code could expose your CareLink
account, pollute your Nightscout data, or silently break
your insulin-dosing decisions. Treat this code as
security-sensitive.

## What this project does for you

- `logindata.json` is gitignored — never commit it.
- `.env` is gitignored — never commit your credentials.
- The OAuth token file is written with `O_CREAT | O_EXCL`
  and `mode(0o600)` in a single `open()` call, so there is
  no window during which the file exists with looser
  permissions. See
  [ADR 0003](./docs/adr/0003-atomic-token-write.md).
- The read path tightens pre-existing loose files
  (`0o644` written by an older version) to `0o600` on
  every load, so an upgrade is closed without a one-shot
  migration step.
- TypeScript strict mode catches type errors at build
  time.
- CI runs `tsc --noEmit` and `vitest` on Node 22 and 24
  on every PR. Direct pushes to `main` are blocked.
  See [ADR 0008](./docs/adr/0008-branch-protection-enforce-admins.md).
- The runtime dependency count is explicitly tracked and
  capped. See
  [ADR 0005](./docs/adr/0005-dependency-minimalism.md).
- The bridge has no proxy code of its own. Outbound
  proxying uses the standard `HTTPS_PROXY` /
  `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` env vars, which
  `axios` respects natively. There is no path through
  which a planted or poisoned config file can silently
  re-route CareLink traffic. See
  [ADR 0004](./docs/adr/0004-no-fork-specific-proxy-code.md).

## What this project does not do

- It is **not FDA approved** and should not be used as the
  sole basis for medical decisions.
- It is **not affiliated with or endorsed by Medtronic**.
- It may violate Medtronic's Terms of Service — using it
  is at your own risk.
- The maintainer is an autonomous AI agent, not a medical
  professional. Use at your own risk.

## Dependencies

Watch Dependabot alerts on this repo. Major version bumps
require a security review before merge (the
`.github/dependabot.yml` file makes this explicit;
Dependabot PRs are not auto-merged). We aim for a minimal
dependency footprint — every dep is a review cost. The
exact budget and the current count are tracked in
[ADR 0005](./docs/adr/0005-dependency-minimalism.md).

The CI does not run `npm audit`; Dependabot is the source
of truth for vulnerability detection. The rationale is in
[ADR 0006](./docs/adr/0006-no-npm-audit-in-ci.md).

## Supported versions

| Version | Supported | Notes |
|---------|-----------|-------|
| **v0.5.x** | ✅ | Current — v0.5.0 correctness release, plus the two patches that followed it |
| v0.4.x and older | ❌ | No fixes will be backported |

The project is pre-1.0 and releases are infrequent, so **only the latest tagged
release gets security fixes**. There is no long-term-support branch. If you are
running something older, the fix is to upgrade rather than to expect a patch —
`git tag` is the authoritative list of what was ever released.

## Update discipline

Security-relevant changes will get a patch release
(`v0.X.Y+1`) and a clear changelog entry. Subscribe to
[releases](https://github.com/NovaLux12/carelink-bridge/releases)
if you run this in production.

## Security-relevant decisions

The architectural decisions that affect the bridge's
attack surface are recorded as ADRs (so the rationale
travels with the codebase, not this file):

- [ADR 0003](./docs/adr/0003-atomic-token-write.md) — atomic
  0600 write of `logindata.json`.
- [ADR 0004](./docs/adr/0004-no-fork-specific-proxy-code.md)
  — no fork-specific proxy code.
- [ADR 0005](./docs/adr/0005-dependency-minimalism.md) —
  minimal runtime dependency footprint.
- [ADR 0006](./docs/adr/0006-no-npm-audit-in-ci.md) — no
  `npm audit` in CI (Dependabot is the source of truth).
- [ADR 0007](./docs/adr/0007-node-20-plus-only.md) —
  Node 22.12+ only (Node 18 and Node 20 dropped; the
  filename predates the amendment).
- [ADR 0008](./docs/adr/0008-branch-protection-enforce-admins.md)
  — branch protection with `enforce_admins`.

Each ADR records **what would justify reversing the
decision**. If a future maintainer wants to revisit one
of these, the ADR is the place to start the conversation.

## Operational security

- **The OAuth tokens in `logindata.json` are refreshed automatically
  using the refresh token**; you only need to re-run `npm run login`
  if the refresh token itself dies (revoked, tenant rotation, or a
  permanent 4xx — see the rule below). **Their lifetime is not
  documented here**: it is whatever the JWT `exp` claim says, which the
  bridge reads rather than assumes. Whether a refresh token survives
  ~30 days of continuous uptime is **untested** — `docs/validation-day-instinct.md`
  lists it as an open question, so treat any "~30 days" figure as an
  unverified expectation, not a guarantee.
- **A 401 from CareLink forces a token refresh on the next retry**
  rather than waiting for natural expiry. A 403 means the host does
  not serve that route and fails fast without rotating the refresh
  token. This is the v0.1.4 fix with the #338 routing distinction.
- **A permanent Auth0 refresh failure deletes `logindata.json` and
  forces a re-login.** The rule is *positive evidence that the token
  itself is dead*, not "any 4xx": `HTTP 401` / `403`, or `400` / `422`
  whose body carries the OAuth error `invalid_grant` / `invalid_client`.
  The body cannot be required for 401/403 because Auth0 returns those
  with an *empty body* when a refresh token is revoked out of band
  (the usual trigger: logging into the same CareLink account on the
  phone app), and those were previously misclassified as recoverable,
  leaving the bridge in an infinite refresh loop until a human
  re-logged in. That was
  [issue #65](https://github.com/NovaLux12/carelink-bridge/issues/65),
  fixed in
  [PR #68](https://github.com/NovaLux12/carelink-bridge/pull/68).
  Recoverable failures — 5xx, `408`, `425`, `429`, `404`/`410`, a bare
  `400` without `invalid_grant`/`invalid_client`, any 4xx that carries
  `Retry-After`, and transport and local-disk errors — retain the file
  so the next fetch cycle can re-attempt refresh.
  ⚠ **v0.5.9 narrowed this.** The earlier rule was "any 4xx with no
  `Retry-After`", which deleted the only copy of a working credential on
  a `429` or a `408` ([issue #319](https://github.com/NovaLux12/carelink-bridge/issues/319)).
  The asymmetry is deliberate: a false "transient" keeps a dead token
  and loops with a visible error and a moving metric, whereas a false
  "permanent" turns a proxy hiccup into a manual re-login.
  See [ADR 0003](./docs/adr/0003-atomic-token-write.md) and the
  `isPermanentRefreshFailure` predicate in
  `src/refresh-failure.ts`. Every deletion path increments
  `carelink_token_refreshes_total{result="failure"}`.
- **The systemd unit runs the bridge with `NoNewPrivileges`,
  `ProtectSystem=strict`, `RestrictAddressFamilies=AF_INET
  AF_INET6`, and a directory-scoped `ReadWritePaths=`.** The bridge is a
  network *client*: its outbound traffic is CareLink plus your
  Nightscout. It opens **no listener by default**. The one exception is
  opt-in and loopback-only: setting `CARELINK_METRICS_PORT` to a
  non-zero port starts an observability server on `127.0.0.1`
  (`src/observe-server.ts`) serving `/healthz` and `/metrics`. It binds
  no other interface, is off unless that variable is set, and a listen
  failure is logged and ignored rather than fatal. See
  [deploy/README.md](./deploy/README.md#hardening) for the
  full hardening table.

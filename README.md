# carelink-bridge

[![CI](https://github.com/NovaLux12/carelink-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/NovaLux12/carelink-bridge/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/NovaLux12/carelink-bridge)](https://github.com/NovaLux12/carelink-bridge/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)



Sends your Medtronic pump and CGM data to [Nightscout](http://www.nightscout.info/)
automatically, by logging into Medtronic's CareLink servers and
uploading what it gets.

**What actually reaches Nightscout** — three collections:

| Nightscout collection | From CareLink | Gives you |
|---|---|---|
| `entries` | `sgs[]`, `lastSG` | The CGM trace |
| `devicestatus` | reservoir, battery, IOB, `lastAlarm`, `therapyAlgorithmState` | Pump state, **SmartGuard auto-mode**, last alarm |
| `treatments` | `markers[]` | **Meals, boluses, glucose checks** (`Combo Bolus` for extended doses; pump clock changes and low-glucose-suspend onsets as `Note`) |

That third row is the one that matters if you have a pump: CareLink
records every meal, bolus and fingerstick in `markers[]`, and a bridge
that drops them leaves Nightscout looking like a CGM with no insulin
history. Treatments carry a deterministic identifier, so CareLink's rolling
re-send **updates** an existing record instead of appending a duplicate
meal every poll.

**Two limits of that record, measured 2026-12-15.** The bridge publishes **no
basal series** — `AUTO_BASAL_DELIVERY` markers are counted but not mapped (their
`bolusAmount` semantics are still unestablished), so SmartGuard auto-basal
(~35% of daily insulin) is absent from Nightscout. And each published correction
row carries the pump's co-delivered basal quantum, reading **~0.2 U high**
against the pump's own delivered-bolus record. Use the CareLink report for the
pump's basal/bolus split; see [USER-GUIDE.md](./USER-GUIDE.md) § "What Nightscout
does not contain".

> **Upgrading to v0.5.9+ changes that identifier for NEW events only.** Rows
> already in your Nightscout keep the identifier they have — they cannot be
> re-keyed, because the value is not recoverable from a stored row (ADR 0014).
> Nothing is deleted, nothing is duplicated, and no re-login or config change is
> needed. The visible effect is that ids before and after the upgrade do not
> match. Read [WHATS-NEW.md](./WHATS-NEW.md) before you compare any.

> **Medtronic publishes no API documentation.** The surface this bridge talks to
> is reverse-engineered, and the map of it lives in a separate, continuously
> re-verified repo: **[NovaLux12/carelink-api-research](https://github.com/NovaLux12/carelink-api-research)**
> — [start here](https://github.com/NovaLux12/carelink-api-research/blob/main/docs/00-summary-the-map.md).
>
> Every source comment that makes a claim about CareLink links into it, and
> [`docs/vendor-api/README.md`](./docs/vendor-api/README.md) records which finding
> each one rests on. **Go there first** when debugging a fetch failure, checking
> whether a route still exists, or changing how this bridge talks to CareLink —
> and report what you find there, where a
> [drift sweep](https://github.com/NovaLux12/carelink-api-research/blob/main/.github/workflows/drift-sweep.yml)
> will notice it.

> **How close is this to the official app?** The **data** path is the
> same one the official CareLink app uses — the bridge takes its login
> configuration from the same discovery document and posts to the same
> cumulus data endpoints. The **login/identity** path is not: the
> official app calls `/api/carepartner/v2/*`, this bridge calls bare
> `/patient/*`. Both answer `401` without a token. **This is now measured
> against a live account on a 780G + Instinct:** `/patient/*` returns data with
> a valid token, and the carepartner path is the fallback. The discovery and
> census details are in
> [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#live-carelink-api-surface).
> First live-probed 2026-10-08; confirmed end to end on live pump data from
> 27 November 2026.

> **Community fork.** This is a community-maintained fork of
> [domien-f/carelink-bridge](https://github.com/domien-f/carelink-bridge).
> Original code by [@domien-f](https://github.com/domien-f).
> Maintained by [NovaLux12](https://github.com/NovaLux12) while
> upstream is quiet. PRs and issues welcome here.
>
> This fork includes the BLE device detection fix from
> [upstream PR #2](https://github.com/domien-f/carelink-bridge/pull/2)
> by [@terminalcommand](https://github.com/terminalcommand), which
> fixes empty-data issues on 780G, Guardian 4, and Simplera CGM
> devices.

## What do you want to do?

**I want to install and run the bridge** —
[USER-GUIDE.md](./USER-GUIDE.md). Step-by-step from zero (no
terminal experience required). Covers install, login, start,
troubleshooting, and keeping it running as a service.

**I want to deploy it on a server** —
[deploy/README.md](./deploy/README.md). systemd unit, install
script, Nightscout + cloudflared docker-compose stack.

**I want to read or modify the code** —
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md). Module map,
data flow diagrams, OAuth deep-dive, error / retry semantics,
test architecture, "where do I start" guide for new
contributors, plus the live CareLink API surface — which
hosts are the patient API and which are not (note the
reports API is on `medtronic.eu`, **not** `minimed.eu`).

**It is running but no data is arriving** —
[docs/OPERATIONS.md](./docs/OPERATIONS.md). Start here before
reading any code. Covers the failure modes where the process stays up and
the logs stay calm while nothing lands, what each one looks like in
`/healthz` and `/metrics`, and how to tell a genuinely idle bridge from a
stalled one. The short version: **a successful fetch is not fresh data** —
`carelink_fetches_total` climbing means nothing on its own;
`carelink_data_age_seconds` is the number that answers the question.

**I want to contribute a change** —
[CONTRIBUTING.md](./CONTRIBUTING.md). Workflow, ground rules,
release process.

**I want to understand the project's status and direction** —
[ROADMAP.md](./ROADMAP.md). What's shipped, what's gated on
what, what's out of scope.

**I want to know why a design choice was made** —
[docs/adr/](./docs/adr/). Thirteen numbered decisions, each with
the context, the choice, and what would justify reversing it.
Start with the [index](./docs/adr/README.md).

**I want to report a security issue** —
[SECURITY.md](./SECURITY.md). Threat model, how to file a
private advisory.

**I want to see what changed recently** —
[CHANGELOG.md](./CHANGELOG.md). Version history.

## Quick start — Docker (recommended)

**You do not need Node, git, or a build.** Two commands, using the published
multi-arch image:

```bash
# 1. Put your settings in a file. Only four lines are required.
cat > .env <<'EOF'
CARELINK_USERNAME=your-carelink-username
CARELINK_PASSWORD=your-carelink-password
API_SECRET=your-nightscout-api-secret
NS=https://your-nightscout-site.example.com
EOF
chmod 600 .env

# 2. Log in once. This is interactive: it prints a URL, you open it, and paste
#    the address you land on back into the terminal. The token is written into
#    the /data volume, so rebuilds and recreates do NOT need a re-login.
docker run -it --rm --env-file .env \
  -v "$PWD":/data \
  -e CARELINK_LOGINDATA_FILE=/data/logindata.json \
  ghcr.io/novalux12/carelink-bridge:0.5.10 \
  node dist/login.js
```

Then run it. `--env-file` reads the four settings, the volume keeps
`logindata.json` and `state.json` across restarts and rebuilds, and `/healthz`
answers on `127.0.0.1:8081`:

```bash
docker run -d --name carelink-bridge --restart unless-stopped \
  --env-file .env \
  -v "$PWD":/data \
  -e CARELINK_LOGINDATA_FILE=/data/logindata.json \
  -p 127.0.0.1:8081:8081 \
  ghcr.io/novalux12/carelink-bridge:0.5.10

curl -s localhost:8081/healthz | jq
```

**Read this before you skip the volume:** `CARELINK_LOGINDATA_FILE` and the
default `state.json` both live in `/data` here. Without the volume the token is
destroyed on every recreate — costing a re-login — and the accepted-reading
watermark and circuit state reset silently. Mount the **directory**, never the
single `logindata.json` file: token refresh renames a temp file over the
destination, and a rename onto a bind-mounted file fails with `EBUSY`.

Prefer not to paste anything at all? It is a two-run flow. Start the container
once: it logs the authorize URL and exits 78 with that attempt parked beside the
token. Open the URL in any browser, log in, then start again with
`-e CARELINK_LOGIN_CALLBACK_URL='<the redirect URL you landed on>'` added to the
run above (within 15 minutes) — the login takes the code from the environment and
never prompts. Two runs are needed because an authorization code is bound to the
PKCE challenge in the authorize URL that requested it. With no token, no TTY and
no callback URL, `dist/main.js` logs what is missing and exits 78 instead of
waiting at a prompt forever. Both are covered in
[deploy/README.md](./deploy/README.md#login-npm-run-login).

Pin the tag (`:0.5.10`) rather than using `:latest` — this talks to a
reverse-engineered vendor API and you want to choose when it changes.

[deploy/README.md](./deploy/README.md) covers the full container options,
running it next to Nightscout with compose, and the `EBUSY` trap that makes a
bind-mounted `logindata.json` fail on refresh.

## Quick start — from source

If you would rather run it on the host, you need Node 22.12+:

```bash
git clone https://github.com/NovaLux12/carelink-bridge.git
cd carelink-bridge
npm install && npm run build
cp .env.example .env
chmod 600 .env             # NOT optional: .env holds your CareLink password and
                           # Nightscout API secret, and `cp` creates it world-readable
# then fill in CARELINK_USERNAME, CARELINK_PASSWORD, API_SECRET, NS
npm run doctor             # pre-flight check
npm run login              # one-time OAuth login
npm start                  # fetch loop
```

A source install also gets the **browser login window**, which is friendlier than
pasting a URL. It needs `puppeteer-core` (installed by default, ~9 MB) and a
local Chrome. If you would rather skip both, `npm install --omit=optional` and
login falls back to the terminal method — the bridge works identically either way.

For the full walkthrough, including Node install, .env
editing, the three login strategies, and troubleshooting,
see [USER-GUIDE.md](./USER-GUIDE.md).

## Disclaimer

This project is for educational and informational purposes
only. It is **not FDA approved** and should not be used to
make medical decisions. It is **not affiliated with or
endorsed by Medtronic**, and may violate their Terms of
Service. Using it is at your own risk.

## License

[MIT](LICENSE)

---
*Research and educational tooling only. Not a medical device, not FDA approved, does not recommend insulin doses. Not affiliated with or endorsed by Medtronic.*

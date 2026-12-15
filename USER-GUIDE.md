# User guide

This is a step-by-step guide for people who want to **use**
`carelink-bridge` to get their Medtronic pump and CGM data into
Nightscout. It assumes you have never used a terminal before.

If you want to **read or modify** the bridge's code, see
[ARCHITECTURE.md](./docs/ARCHITECTURE.md) instead.

## What is this?

`carelink-bridge` is a small program that runs on your computer
(or a small server). Every 5 minutes it:

1. Logs into your [Medtronic CareLink](https://carelink.minimed.com/)
   account (the same one you use with the CareLink phone app).
2. Downloads your latest pump and CGM (sensor) data, plus your
   treatments — meals, boluses and fingersticks — and your pump's
   SmartGuard auto-mode state. **Not everything the pump does is published:**
   basal/auto-basal delivery is deliberately not written to Nightscout, and
   correction bolus rows run ~0.2 U above the pump's own delivered record — see
   [What Nightscout does not contain](#what-nightscout-does-not-contain).
3. Uploads it to your
   [Nightscout](http://www.nightscout.info/) site, as three
   collections: `entries` (glucose), `devicestatus` (reservoir,
   battery, IOB, auto-mode state, last alarm, and your pump's BG target
   range) and `treatments` (meals, boluses, glucose checks, extended
   or combo doses, pump clock changes, and low-glucose-suspend onsets).

Nightscout is a free, open-source website for tracking diabetes
data. Once your data is there, you (and your chosen tools) can see
trends, set alarms, and feed looping systems like Loop, xDrip, or
AAPS.

This is useful if you want to:

- See your CGM data in Nightscout without using a separate uploader
  (like a phone with the official app open).
- Feed Nightscout data to a DIY closed-loop system.
- Have a backup of your pump and sensor data in a place you control.

## Is this for me?

You need all three of these:

- **A Medtronic pump.** MiniMed 7xxG (720G, 740G, 754), MiniMed 780G,
  MiniMed Connect, or Guardian Connect. (The 780G is what this fork
  was specifically fixed for; older models also work.)
- **A CareLink account** with your pump already paired. If you can
  see your pump data in the CareLink phone app, you have this.
- **A working Nightscout site.** If you don't have one, set one up
  first — the [Nightscout project](http://www.nightscout.info/)
  has instructions. Heroku is the easiest free option, but they
  removed their free tier; the most common options now are
  self-hosting or paying a small monthly fee to a Nightscout host.

## What you will need

- **A computer** that can stay on or be on during the day. A small
  always-on machine is ideal — a Raspberry Pi, a home server, an
  old laptop. It needs to be on the same network as the internet
  (most are). It does not need to be fast; this is a tiny program.
- **A CareLink username and password.** The same email and password
  you use to log in to the CareLink website or app.
- **A Nightscout URL and API secret.** The URL is something like
  `https://yoursitename.herokuapp.com` or
  `https://nightscout.yourdomain.com`. The API secret is a long
  random string you set when you created your Nightscout site.
  Both are required.
- **15 minutes.** First-time setup takes about that long.

## What is a "terminal"?

A terminal (also called a "command line" or "shell") is a
text-based way to talk to your computer. On Windows it's called
**Command Prompt** or **PowerShell**. On macOS it's called
**Terminal**. On Linux it's usually called a terminal too.

You'll be typing commands like `npm install` and pressing Enter.
The computer will print back results. If you've never used one
before, don't worry — every command you need is listed below,
in order, with the expected output.

## Glossary

These words come up a lot in this guide. Skim this once and come
back if you hit a confusing word.

- **Bridge** — a small program that moves data from one place to
  another. This project is a bridge between CareLink and Nightscout.
- **CGM** — Continuous Glucose Monitor. The sensor that measures
  your blood sugar every few minutes.
- **SGV** — Sensor Glucose Value. One reading from your CGM.
- **Nightscout** — a free, open-source website for displaying
  CGM and pump data.
- **API secret** — a password that lets a program write to your
  Nightscout site. It's different from your CareLink password.
- **OAuth / OAuth2** — a way to log into a website without
  sharing your password with the program. The bridge uses
  OAuth2 to log into CareLink.
- **PKCE** — an extra safety layer on top of OAuth2. The bridge
  uses it; you don't need to do anything special.
- **`.env` file** — a plain text file in the project folder that
  holds your secrets. The bridge reads it on startup. Never share
  this file; never commit it to git.
- **`logindata.json`** — a file the bridge creates after you log
  in for the first time. It holds the OAuth tokens. Treat it like
  a password — never share it.
- **npm** — "Node Package Manager". A tool that downloads the
  bridge's code dependencies. It comes with Node.js.
- **Node.js** — the program that actually runs the bridge. You
  install it once.
- **git** — a tool for downloading source code. You install it
  once.

## Step 1: Install Node.js

The bridge is written in TypeScript and runs on Node.js. You need
**Node 22.12 or newer**. (Earlier versions of this guide said Node 20. That
became wrong on 2026-11-13, when `puppeteer-core@25` entered the tree and
requires Node ≥ 22.12; `package.json` declares `"node": ">=22.12.0"` and the
installer refuses to run below it. Note `puppeteer-core` is now an *optional*
dependency — see below — but the Node floor stands on its own.)

If you are using Docker you do not need Node at all; see the README quick start.

**Check if you already have it.** Open a terminal and type:

```bash
node --version
```

If you see `v22.12.x` or higher (or `v24.x.x`), skip to the next step. If you
see `command not found`, or anything below 22.12, install Node:

- **Windows / macOS:** download the LTS installer from
  <https://nodejs.org/>. Run it. Accept the defaults. Open a
  **new** terminal window when it's done.
- **Debian / Ubuntu / Raspberry Pi OS:** **do not use `apt install nodejs`.**
  Every stable release of Debian, Ubuntu and Raspberry Pi OS ships Node 18 or
  older, which this bridge cannot run, and the installer will stop with a
  version error. Use the NodeSource repository instead:

  ```bash
  # Node 22 LTS on Debian/Ubuntu/Raspberry Pi OS
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt install -y nodejs
  ```

  (Or download the official tarball / installer from
  <https://nodejs.org/en/download>.)
- **Fedora:** `sudo dnf install nodejs` may also be too old; check
  `node --version` afterwards and use NodeSource or the tarball if so.
- **Arch:** `sudo pacman -S nodejs npm`.

**If you use nvm, read this before you start.** nvm installs Node somewhere
under your home directory (`~/.nvm/versions/node/vX/bin/node`) and puts it on
your `PATH` from your shell profile. The systemd unit this project ships
hardcodes `ExecStart=/usr/bin/node` (`deploy/systemd/carelink-bridge.service`),
so a service started from an nvm install fails immediately with
`status=203/EXEC` and **nothing in the journal naming the cause**. Pick one:

- Install Node system-wide (NodeSource/tarball, above) and don't use nvm for
  this; or
- keep nvm and edit the unit's `ExecStart` to the absolute path of the node
  binary (`command -v node`) after installing.

Verify the install:

```bash
node --version
npm --version
```

You should see two version numbers. **Node must be 22.12 or higher.**
npm's version label is separate and much smaller — npm 10 or 11 on a
Node 22 install — so do not compare it to 22.12; it only needs to
exist and work.

## Step 2: Get the bridge code

You need **git** to download the code. If you don't have it:

- **Windows:** install from <https://git-scm.com/>. Accept the
  defaults.
- **macOS:** open Terminal and type `git --version`. If it says
  not found, macOS will offer to install the Command Line Tools
  — accept.
- **Linux:** `apt install git` / `dnf install git` / your
  package manager.

Then download the bridge:

```bash
git clone https://github.com/NovaLux12/carelink-bridge.git
cd carelink-bridge
```

You should see a folder called `carelink-bridge` containing
files like `package.json`, `README.md`, and `src/`. You're now
inside it.

## Step 3: Install dependencies

Still inside the `carelink-bridge` folder, run:

```bash
npm install
```

Expected output: a list of packages being added, ending with
something like `added 60 packages in 5s`. There will likely be
some warnings (deprecation notices, mostly); these are fine to
ignore. **If you see red error text, see the
[Troubleshooting](#troubleshooting) section below.**

Then compile the TypeScript code:

```bash
npm run build
```

Expected output: nothing on success. (TypeScript compiles
silently when there are no errors.) You should now see a new
folder called `dist/`.

## Step 4: Configure your secrets

Copy the example config file and edit it:

```bash
cp .env.example .env
chmod 600 .env
```

**The `chmod 600` is not optional.** `cp` creates the file world-readable
(mode 644 under the usual umask), and `.env` holds your CareLink password and
your Nightscout API secret. `600` means only your user can read it. (This
guide omitted the step until 2026-11-14, and only mentioned it in the
pre-pump checklist — see [SECURITY.md](./SECURITY.md), which claims careful
`0600` handling for tokens.) Re-check it after any edit: some editors save by
writing a new file, which resets the mode. `ls -l .env` should show
`-rw-------`.

Now open the new `.env` file in any text editor. (Notepad on
Windows, TextEdit on macOS — but make sure TextEdit is in
"plain text" mode, not rich text. VS Code is a popular free
editor that handles this correctly.)

Fill in four required values:

```env
CARELINK_USERNAME=your-carelink-username
CARELINK_PASSWORD=your-carelink-password
API_SECRET=your-nightscout-api-secret
NS=https://your-nightscout-site.example.com
```

- **CARELINK_USERNAME** — the email or username you use to log
  into CareLink. If your CareLink username is different from
  your email (some accounts are), use the username, not the
  email. The bridge will figure out which is which on the
  first fetch.
- **CARELINK_PASSWORD** — your CareLink password.
- **API_SECRET** — your Nightscout API secret. This is a
  long random string you set when you created your Nightscout
  site. (It might be called `API_SECRET`, `Nightscout API
  Secret`, or similar in your Nightscout settings.)
- **NS** — the full URL of your Nightscout site, starting
  with `https://`. Example: `https://nightscout.example.com`.

**Are you in the US?** Add this line:

```env
MMCONNECT_SERVER=US
```

The default is `EU` (Europe). Set it explicitly if you are in the US: the
`CareLink region` row cross-checks your country (`MMCONNECT_COUNTRYCODE`,
default `gb`) against the region `MMCONNECT_SERVER` selects, and shows `✗` when
they disagree — a US account left on the EU default fails there, not on
`CareLink reachable` (both hosts answer 200 from anywhere; the EU/US split only
selects which hostname and metadata is used — see
[ADR 0002](./docs/adr/0002-discovery-app-version-pin.md)). Set the country too
if it is not `gb`, or the row reports a mismatch against the wrong region.

**Save the file.** Don't share it with anyone. Don't paste it
into chat. Don't commit it to git (the bridge's `.gitignore`
already prevents that, but be careful).

## Step 5: Run the pre-flight check

Before logging in, run:

```bash
npm run doctor
```

Before you have logged in, expect `✗ CareLink login (logindata.json)` and a
non-zero exit: that is doctor telling you to do Step 6, not a broken install.
Once you are logged in, expected output is a list of rows marked with a `✓`,
ending with `All checks passed — ready to run "npm start".`
(A `!` marks a warning, `✗` a failure.) This means:

- Your `.env` is complete and parseable.
- CareLink's servers are reachable.
- Your Nightscout site is reachable and your `API_SECRET` is
  accepted.
- You hold a token that can authenticate.

If anything fails, the doctor will tell you exactly what.

**What it does not check** (worth knowing before you trust a green result):
without `--deep` it never attempts a login, so it cannot see an MFA/CAPTCHA
failure, and it makes no data call, so it cannot distinguish a `204`, a
`206 Upgrade application`, or a stale-but-200 response. It reads the discovery
document and reports the cumulus track that document *declares*
(`CareLink cumulus track`), but it never fetches from that track.

**`npm run doctor -- --deep`** closes those gaps. It is opt-in (it needs
`logindata.json`) and adds four authenticated rows: `CareLink token (deep)`,
`CareLink account (/users/me)` (role, and whether the account's own country is
served by the region you configured), `CareLink data (display/message)` (a real
data call — it names 204, 206 and which endpoint generation answered), and
`CareLink newest SGV` (the reading's age, against the same 20-minute threshold
the bridge refuses data on — the only way to see stale-but-200 before it reaches
your graph). Add `--write-test` to make it write, read back and delete one
throwaway Nightscout `devicestatus` record; that is off unless you ask.

MFA is the one gap `--deep` cannot close: it would need an interactive login, and
a pre-flight that posted credentials would risk tripping CAPTCHA on your own
account. The token row says so explicitly rather than claiming a pass.

A missing `logindata.json` is now `✗` (failure) and exits non-zero. It used to be
`!` (warning) and exit 0, which meant `npm run doctor && systemctl start` started
a service that could not authenticate. A green run now means config, region, the
declared track, reachability, the Nightscout secret **and** a usable token.

## Step 6: Log into CareLink

This is the only step that takes human action beyond typing
commands. The bridge needs your CareLink login tokens; it
gets them by logging in on your behalf.

```bash
npm run login
```

What happens next depends on your account and your machine. (Strategy 1 —
posting your password straight to Auth0 — is **known not to work**: Auth0's login
page is rendered in JavaScript and serves no `<form>` element to scrape, so the
bridge falls through. See
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#strategy-1-is-broken-and-the-reason-is-structural-measured-2026-11-14).)

- **If a browser window opens:** CareLink wants you to
  complete a CAPTCHA or multi-factor authentication in a
  real browser. The bridge will open Chrome / Edge / Chromium
  automatically. Log in like you normally do. The window
  will close itself when it's done. This is the normal path on a desktop.
- **If no browser opens and you see a URL printed:** your
  environment doesn't have a browser the bridge can use.
  Copy the URL, paste it into any browser, log in, then copy
  the URL the browser redirects you to (it will contain
  `code=...`), and paste it back into the terminal. Press
  Enter. This is the normal path on a headless server.

You only need to do this once. Your tokens are saved in
`logindata.json` and the bridge will refresh them
automatically. Set `CARELINK_LOGINDATA_FILE` if you want that
file somewhere else — e.g. inside a container volume, so a
rebuild does not cost you a re-login.

**With no token and no human, startup fails fast.** If the login reaches the
paste step with no terminal attached and no `CARELINK_LOGIN_CALLBACK_URL`, it
does not wait: `dist/main.js` prints `Cannot start: no CareLink login at …` and
**exits 78**, and a systemd unit carrying `RestartPreventExitStatus=78` stays
stopped instead of relaunching. Run `npm run login` on a machine with a
browser and copy `logindata.json` over; or open the authorize URL the bridge
logged, log in, and start again with `CARELINK_LOGIN_CALLBACK_URL='<redirect
URL>'` — a two-run flow, because the code is bound to the PKCE challenge of the
run that issued that URL (see the two-run note in
[deploy/README.md](./deploy/README.md#login-npm-run-login)). There is
no fully headless HTTP login to offer as an alternative — Auth0's page is
JavaScript-rendered and serves no `<form>`, so there is nothing to post to
([ARCHITECTURE.md](./docs/ARCHITECTURE.md#strategy-1-is-broken-and-the-reason-is-structural-measured-2026-11-14)).

## Step 7: Start the bridge

```bash
npm start
```

**Expected output at the default settings (`CARELINK_QUIET=true`): nothing, or
at most a warning.** Every startup line — "Starting — interval set to 300s",
"Fetching data now…", "Fetch succeeded" — is an `info` line, and `info` is
verbose-gated, so it is not printed at the default. Silence here is success,
not a hang. (This guide used to say "a few lines of startup messages, then
silence"; those lines only appear with `CARELINK_QUIET=false`.)

If you want to *see* it working, start it once with logging on:

```bash
CARELINK_QUIET=false npm start
```

That prints the startup lines plus a summary every 5 minutes. It also prints
your full upload payload, so use it to confirm and then go back to the default.

**To stop it:** press `Ctrl+C` in the terminal. The bridge
shuts down cleanly.

**To run it in the background** (so you can close the terminal
window and the bridge keeps running), see
[Run as a long-lived service](#run-as-a-long-lived-service)
below.

Open your Nightscout site in a browser. Within 5 minutes, you
should see your CGM data appearing. If you don't, see
[Troubleshooting](#troubleshooting).

## What happens every 5 minutes

The bridge wakes up, checks if it's time to fetch, and:

1. **Reads your tokens** from `logindata.json`.
2. **Refreshes them if needed.** The access token is short-lived
   and the bridge refreshes it in the background about 10
   minutes before it expires — you do not have to do anything.
   The *refresh* token, stored in `logindata.json`, is the
   long-lived one (reported as roughly 30 days, though nothing in
   the bridge guarantees that). If CareLink ever rejects it, the
   bridge deletes `logindata.json` itself and tells you to run
   `npm run login` again.

   One exception, and it matters if you see it: if the bridge says it is
   **refusing to replay a refresh token**, it has deliberately **kept** the
   file, because re-sending a token that may already have been used would make
   Medtronic revoke the whole credential family. Run `npm run login`. Do not
   delete anything to get past it.
3. **Calls CareLink's data API** for your latest pump and
   sensor readings.
4. **Transforms the data** into Nightscout's format.
5. **Uploads to Nightscout.** Three collections go up
   separately: CGM `entries`, `devicestatus` (reservoir,
   battery, IOB, SmartGuard auto-mode state, last alarm),
   and `treatments` — which is where your meals, boluses
   and fingersticks land. Entries and devicestatus are
   filtered to what is new; treatments carry a deterministic
   `_id`, so CareLink's rolling re-send updates the existing
   record instead of duplicating it.
6. **Sleeps until the next interval.** Default is 300
   seconds (5 minutes).

## What Nightscout does not contain

Two things a reader of the treatment record should know, measured on a
SmartGuard 780G in December 2026:

- **No basal or auto-basal series.** `AUTO_BASAL_DELIVERY` markers are counted
  and logged but deliberately not turned into Nightscout treatments, because
  what their `bolusAmount` means as delivered insulin is not established yet.
  On a SmartGuard pump a measured **~28.5 U/day (~35% of daily insulin)** is
  auto-basal, so it does not appear in Nightscout at all. The same applies to
  programmed basal — there is no basal event stream in Nightscout from this
  bridge.
- **Correction bolus rows read a little high.** Every auto-correction the pump
  sent on the treatment stream was **~0.2 U above** the pump's own delivered
  bolus record (0.211 U on 13 Dec, 0.205 U on 14 Dec) — a co-delivered basal
  quantum the pump books in its basal column. Meals match the pump exactly,
  while the day's bolus total from Nightscout reads **~16 % high** (`+0.2 U`
  on each correction row). **Use
  the CareLink report for the pump's own basal/bolus split**; do not adjust
  doses from the Nightscout treatment total alone.

Also, a gap in the auto-basal marker stream does **not** back-fill later
(research area CC): do not read an absence as zero delivery or fill it by hand.

## Settings

All settings go in the `.env` file. Only the first four are
required — the rest are optional. The table below covers the
settings most people use; the full list of what the bridge reads
is in `.env.example` and `deploy/systemd/carelink-bridge.env.example`.

| Setting | Default | What it does |
|---|---|---|
| `CARELINK_USERNAME` | *(required)* | Your CareLink email/username |
| `CARELINK_PASSWORD` | *(required)* | Your CareLink password |
| `API_SECRET` | *(required)* | Your Nightscout API secret |
| `NS` | *(required)* | Your Nightscout URL (e.g. `https://mysite.herokuapp.com`) |
| `MMCONNECT_SERVER` | `EU` | Set to `US` if you're in the United States |
| `MMCONNECT_COUNTRYCODE` | `gb` | Your country code (e.g. `us`, `de`, `nl`) |
| `MMCONNECT_LANGCODE` | `en` | Your language code |
| `MMCONNECT_SERVERNAME` | *(empty)* | Pins the CareLink hostname explicitly instead of the EU/US default. Leave blank unless you know you need it. An unrecognised value keeps the single-host behaviour. |
| `CARELINK_INTERVAL` | `300` | How often to fetch data, in seconds (300 = 5 minutes) |
| `CARELINK_SGV_LIMIT` | `288` | How many SGV entries to upload per fetch. 288 = a full 24 h of 5-minute slots, i.e. CareLink's whole rolling window. **Lower it and you cap how far back the bridge can recover after an outage**, because the limit is applied before de-duplication. |
| `CARELINK_QUIET` | `true` | Set to `false` to see more detailed logs. Note: verbose mode logs the **full upload payload** (every glucose value) — do not leave it on in production. Only the literal `false` enables it: `0`, `no` and `yes` all mean quiet, and an empty value counts as unset. |
| `LOG_FORMAT` | `pretty` | `pretty` (human, default) or `json` (one JSON object per line — for `journalctl -o json`, Loki, Vector). Key names matching `secret`/`password`/`passwd`/`token`/`authorization`/`api-key`/`bearer`/`credentials`/`cookie` are redacted, including inside nested objects and arrays. That is key-name matching only — a credential in an innocuously-named field would still be logged. The verbose upload payload (see `CARELINK_QUIET`) is **not** redacted. |
| `CARELINK_PATIENT` | *(empty)* | Patient username, only needed if your care-partner account has multiple patients |
| `CARELINK_DATA_PATH` | `auto` | Which CareLink data route to use. `auto` tries `POST {baseUrlCumulus}/display/message` (the route the modern CareLink Connect app uses, and the one needed for Instinct-era sensors) and falls back to the legacy `monitor/data` / `blePereodicDataEndpoint` / `connect/data` chain if it fails. `cumulus` uses only `display/message` — a failure is then a visible failure rather than a quiet fallback, which is what you want while validating a new device. `legacy` never calls `display/message` (pre-v0.3 behaviour). |
| `CARELINK_METRICS_PORT` | `0` | `0` = disabled (default, no inbound port). Set e.g. `8081` for a loopback-only observability server (`/healthz` + `/metrics`). |
| `CARELINK_STATE_FILE` | `<deploy-dir>/state.json` | Where the bridge persists its circuit-breaker and last-success state, plus the low-glucose-suspend level so a restart mid-episode does not re-post an onset (mode `600`). Only set this to move the file. |
| `CARELINK_CIRCUIT_THRESHOLD` | `5` | Consecutive failed fetches before the circuit breaker opens. |
| `CARELINK_CIRCUIT_COOLDOWN_S` | `60` | Seconds the circuit stays open before a retry is attempted. |
| `CARELINK_STALE_THRESHOLD_MINUTES` | `15` | Minutes without a successful fetch before the bridge logs a `STALE` warning. |
| `STALE_WEBHOOK_URL` | *(empty)* | If set, the bridge POSTs a JSON alert to this URL when data goes stale. |
| `CARELINK_ASSUME_TIMEZONE` | *(empty)* | IANA zone (e.g. `Europe/London`) used when CareLink sends no usable `clientTimeZoneName`. Without it the bridge assumes UTC and every reading is offset. |
| `CARELINK_APP_VERSION` | `3.8.0` | The request-body `appVersion` sent to `display/message`. There is **no version floor**: measured 2026-12-04, a live account accepted `3.6.9` through `99.0.0` and an absent field. Leave it alone unless you are testing a specific request shape. |

After changing any setting, restart the bridge (`Ctrl+C`,
then `npm start`).

### Structured logging (`LOG_FORMAT=json`)

For log aggregation (systemd journal, Loki, Vector, Datadog), set `LOG_FORMAT=json` in your `.env`:

```env
LOG_FORMAT=json
CARELINK_QUIET=false   # json logs are also verbose-gated for info; warn/error always emit
```

Each line is a single JSON object `{"ts":"2026-08-20T...","level":"info","msg":"Fetch succeeded",...}` that `journalctl -o json` or `jq` can filter without regex. In `pretty` mode (default) the bridge keeps its current `Date + message` format so existing `grep` workflows keep working.

Structured fields (`info`/`warn`/`error`) have credential-looking **key names**
replaced with `"[REDACTED]"`, at any nesting depth — see the `LOG_FORMAT` row above
for the exact list and for what redaction does *not* cover. Redaction is
key-name matching, not content inspection: a credential passed under an
innocuous field name is still logged. The legacy `log()` helper takes positional
arguments rather than a fields object, so it does not redact at all.

### Prometheus metrics + health (`CARELINK_METRICS_PORT`)

The bridge tracks in-memory counters with zero dependencies (`src/metrics.ts`):

- `carelink_fetches_total{result="success|failure"}`
- `carelink_uploads_total{endpoint="entries|devicestatus|treatments"}`
- `carelink_token_refreshes_total{result="success|failure"}`
- `carelink_last_success_timestamp_seconds` (gauge)
- `carelink_circuit_open` (gauge: 1 = circuit open, 0 = closed)
- `carelink_fetch_duration_ms` (summary: p50/p90/p99, sum, count)
- `carelink_data_age_seconds` (gauge; `-1` = no reading seen yet)
- `carelink_upload_failures_total{endpoint,reason}` (closed label sets)
- `carelink_stale` (gauge: 1 = past the stale threshold, 0 = not)

They are served over HTTP only when you opt in — set `CARELINK_METRICS_PORT=8081`
in your `.env` and restart. The server binds `127.0.0.1` only (loopback, no
LAN/Internet surface; the systemd unit needs no change):

```sh
curl http://127.0.0.1:8081/healthz   # {"status":"ok","lastSuccessTimestamp":...,"consecutiveFailures":0,"circuitOpen":false}
curl http://127.0.0.1:8081/metrics   # Prometheus exposition for scraping
```

With the port unset (default `0`) the bridge opens no inbound port at all.
Nothing user-identifying is served — all labels are low-cardinality
(`result`, `endpoint`).

## Pre-flight checklist (deploy, or re-deploy after a rebuild)

**The maintainer's 780G has been in use since 27 November 2026**, and this
bridge has been running against it since — so none of this is hypothetical
anymore. The checklist below is still the right order for a fresh deployment,
a rebuild, or moving the bridge to another host. Run it whenever the bridge is
not yet authenticated against CareLink; it takes data from nothing to flowing
within ~5 minutes of `npm run login`.

Originally tracked in [issue #7](https://github.com/NovaLux12/carelink-bridge/issues/7).

1. **Bridge host** — `bash deploy/install.sh` on the machine that will run the bridge; create `~/carelink-bridge/.env` from `deploy/systemd/carelink-bridge.env.example`; fill in `CARELINK_USERNAME`, `CARELINK_PASSWORD`, `API_SECRET`, `NS`; `chmod 600 ~/carelink-bridge/.env`; verify with `systemd-analyze --user verify deploy/systemd/carelink-bridge.service`.
2. **Nightscout** — bring up your Nightscout site and confirm the host answers. `curl https://your-nightscout/api/v1/status.json` returns **`401` on a default install** (`AUTH_DEFAULT_ROLES=denied` makes status.json non-public), which is a healthy server, not a fault; a `200` means that setting is open. Note the exact `NS` URL and `API_SECRET` — they must match the bridge's `.env`. `npm run doctor` is the check that distinguishes "up" from "secret rejected".
3. **Pre-flight without a token** — `npm run doctor` should show `✓` for `Config (.env)`, `CareLink reachable`, `Nightscout reachable`, and `Nightscout API secret`. `CareLink login (logindata.json)` will show **`✗` (fail) until you have logged in**, and doctor will exit 1 — that is correct and expected before `npm run login`, not a fault to fix. It became a fail in v0.5.0 because a deploy gate that passed on a box with no token was passing on a box that could not authenticate.
4. **Authenticate and start** — if the pump is a new one, pair it in the CareLink app first, then `cd ~/carelink-bridge && npm run login` (one-time OAuth), `systemctl --user start carelink-bridge`, `journalctl --user -u carelink-bridge -f` and watch for `Fetch succeeded` within ~10 s; check `https://your-nightscout/api/v1/entries.json?count=10` for fresh SGVs.

   **`Fetch succeeded` only appears with `CARELINK_QUIET=false`** — it is an
   `info` line, and `info` is suppressed at the default setting, so a healthy
   service with a silent journal looks identical to a wedged one. Either restart
   the unit with `CARELINK_QUIET=false` added to `.env` for this check (then
   remove it), or judge by the Nightscout entries above, which is the
   observable that does not depend on log verbosity.

Full runbook: [deploy/README.md](./deploy/README.md).
## Proxy / firewall support

If you need to route CareLink traffic through a proxy
(corporate firewall, Tor, etc.), set the standard
`HTTPS_PROXY` environment variable. `axios` (the HTTP
library the bridge uses) respects it natively — no bridge-
specific config needed.

```bash
HTTPS_PROXY=http://proxy.example.com:8080 npm start
# or with authentication
HTTPS_PROXY=http://user:pass@proxy.example.com:8080 npm start
```

The bridge has no proxy code of its own. (A previous
version did, but it was removed because the design was
insecure for a medical-data app — see
[ADR 0004](./docs/adr/0004-no-fork-specific-proxy-code.md).)

## Run as a long-lived service

If you want the bridge to run unattended (24/7), you have
three options:

### Option A: A server with `screen` or `tmux` (easy)

Install `screen` or `tmux` on your Linux/macOS server, start
a session, run `npm start` inside it, detach. The bridge
runs in the background and survives your SSH session ending.

### Option B: A Linux server with systemd (recommended)

If you're on a Linux server with systemd (Ubuntu, Debian,
most modern Linux), the project ships a hardened user-level
systemd unit. See [deploy/README.md](./deploy/README.md) for
the full step-by-step. The short version:

```bash
bash deploy/install.sh     # clones, installs, builds, enables
# edit the .env file the installer created
npm run login
systemctl --user start carelink-bridge
journalctl --user -u carelink-bridge -f
```

### Option C: Windows / macOS desktop

The bridge will run as long as the terminal window is open
and the computer is on. For a 24/7 setup on Windows, consider
[Windows Task Scheduler](https://learn.microsoft.com/en-us/windows/win32/taskschd/task-scheduler-start-page)
or a small always-on Linux machine (a Raspberry Pi is
sufficient).

## Troubleshooting

Start with `npm run doctor` — it pinpoints most setup
problems (missing settings, expired login, unreachable
CareLink / Nightscout, wrong API secret) in one command.

### Common problems

- **"No logindata.json found"** — Run `npm run login` first.
- **"Refresh token rejected. Run "npm run login" to log in again."**
  — CareLink will no longer accept your stored refresh token
  (Medtronic has revoked it, or it expired). The bridge has
  already deleted `logindata.json` for you — do **not** go
  looking for the file. Just run `npm run login` again.
- **Data not showing up in Nightscout** — Make sure your
  `NS` URL and `API_SECRET` are correct in the `.env` file.
  Try `npm run doctor` and check the Nightscout checks
  pass.
- **US users seeing errors** — Make sure you have
  `MMCONNECT_SERVER=US` in your `.env` file.
- **"npm install" fails with permission errors** — On
  Linux/macOS, do not use `sudo npm install`. Either fix
  your npm permissions
  (<https://docs.npmjs.com/resolving-eula-permissions-errors>)
  or use nvm to install Node into your home directory.
- **`NoAuth0SSOConfigurationError`** — Discovery answered, but the
  track it points at is not the one this bridge is built against.
  This is almost always a **wrong discovery app-version pin**, not a
  region problem: a version tail the server does not key on echoes
  the request and serves the default document, which declares an
  older cumulus track with no Auth0 config. The bridge only supports
  the verified cumulus-v13 family (`android/3.6`, `3.7`, `3.8`).
  The message names the region, the pinned version and the cumulus
  track it actually saw, e.g.:

  ```
  Discovery for region "EU" (pinned app version "android/3.5") declares
  cumulus ".../connect/carepartner/v11", but this bridge requires the
  "/connect/carepartner/v13" track. …
  ```

  If you have changed `MMCONNECT_SERVER`, check that first; otherwise
  this is a pin/upstream change, so run `npm run doctor` and report
  the message.
- **Bridge keeps saying "fetch failed"** — Run with
  `CARELINK_QUIET=false npm start` to see the actual
  errors. The retry policy is documented in
  [ADR 0001](./docs/adr/0001-status-aware-retry-policy.md).
- **The bridge is running but nothing is arriving** — this is not
  usually a "fetch failed". Read
  [docs/OPERATIONS.md](./docs/OPERATIONS.md); it covers the failure
  modes where every request succeeds and the data still does not
  move, which is the harder case and the common one.

### Where to get more help

- Read [docs/OPERATIONS.md](./docs/OPERATIONS.md) first if data is
  missing — it is a checklist, not a story.
- Read [ARCHITECTURE.md](./docs/ARCHITECTURE.md) for a deeper
  look at how the bridge works.
- Check [CHANGELOG.md](./CHANGELOG.md) — what version
  you're on and what changed recently.
- Open an issue on GitHub:
  <https://github.com/NovaLux12/carelink-bridge/issues>.

  **Before pasting anything, remove these** — they identify you or your
  hardware, and an issue is public and permanent:
  - your CareLink **username** (`npm run doctor` prints it in the
    `CareLink login` row as `user <your-address>`);
  - your pump or sensor **serial number** — the `Device identity` log line
    carries `deviceSerialNumber` verbatim and is **not** redacted;
  - your Nightscout **URL and API secret**, and any `CARELINK_PASSWORD`.

  The safest form is a *description* rather than a paste: say what the value
  looked like and what you expected. "The device line shows
  `medicalDeviceFamily: NGP` and a serial I've removed" is as useful as the raw
  line and safe to leave up.

## Updates

To update to the latest version:

```bash
git pull
npm install
npm run build
```

Then restart the bridge. If you set it up with the systemd
unit, `deploy/install.sh` does the pull, `npm ci` and the build,
reloads the systemd manager and re-enables the unit — **but it does
not restart a running service**. Restart it yourself:

```bash
systemctl --user restart carelink-bridge
```

Before a major version (e.g. v0.2.0 → v0.3.0), check the
[release notes](https://github.com/NovaLux12/carelink-bridge/releases)
— there may be new `.env` settings or breaking changes.

### Upgrading to v0.5.9 — read this if you inspect treatment ids

v0.5.9 changed how a treatment's identifier is derived, which is what stops the
same meal or bolus being stored twice. **You do not need to do anything**: no
re-login, no `.env` change, no Nightscout schema change.

What you will see, if you look: **ids written before the upgrade and ids written
after it do not match.** That is expected, not corruption.

- Rows already stored keep the identifier they have. They are **not** migrated,
  because the new value cannot be computed from a stored row — it comes from the
  pump marker, not from the treatment. For 91% of a live window there is no input
  to compute it from (ADR 0014).
- **Nothing is deleted** and **nothing is duplicated**. Each existing row is
  still one row per event.
- The fix applies to every event from the upgrade onward, and a row still being
  re-sent by CareLink picks up the new id as the window drains.

The alternatives were deleting medical rows or accepting a duplicate dose
forever, and neither is acceptable. If you want the full reasoning, it is in
[WHATS-NEW.md](./WHATS-NEW.md) and `docs/adr/0014-treatment-identifiers-forward-only.md`.

## Acknowledgements

This project is a community fork of
[domien-f/carelink-bridge](https://github.com/domien-f/carelink-bridge)
by [@domien-f](https://github.com/domien-f), maintained by
[@NovaLux12](https://github.com/NovaLux12) while upstream is
quiet.

It includes a fix from
[upstream PR #2](https://github.com/domien-f/carelink-bridge/pull/2)
by [@terminalcommand](https://github.com/terminalcommand) and
[@nraverdy](https://github.com/nraverdy), which fixes
empty-data issues on 780G, Guardian 4, and Simplera CGM
devices.

Inspired by
[nightscout/minimed-connect-to-nightscout](https://github.com/nightscout/minimed-connect-to-nightscout),
the original MiniMed Connect to Nightscout bridge by Mark
Wilson and the Nightscout community.

## Disclaimer

This project is for educational and informational purposes
only. It is **not FDA approved** and should not be used to
make medical decisions. It is **not affiliated with or
endorsed by Medtronic**, and may violate their Terms of
Service. Using it is at your own risk.

## License

[MIT](LICENSE)

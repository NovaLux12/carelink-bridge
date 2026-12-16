# What's new

Plain-English notes on what has changed in `carelink-bridge`, written for the
person running it rather than the person reading the code.

If you want the engineering detail — the exact defect, the file, the test that
proves it — that is in [CHANGELOG.md](./CHANGELOG.md). This file answers a
different question: **do I need to do anything, and will my numbers look
different?**

Every release is listed below, newest first. The further back you go the less
there is to say: the early releases were about getting a first version that
worked at all, so their entries are short on purpose.

---

## v0.5.10 — 16 December 2026

A hardening release from three audits of the live 780G bridge. Most of it is
about the bridge telling you the truth about its own health, and not publishing
a dose or carb entry twice.

**Do you need to do anything?** No re-login, no config change, no schema
change. Two things to know: a numeric setting with a typo in it now fails at
startup instead of being silently reinterpreted, and if you run the Docker
image with a restart, pass `--stop-timeout 90` so a Nightscout upload in flight
is not cut off (the compose file already sets it).

### Duplicate rows and treatment identifiers

- **A meal whose bolus arrives on the next poll no longer leaves two carb
  rows.** The bridge holds a lone meal for one poll; if its bolus turns up, the
  paired meal bolus is published once. If the meal is older than an hour (a
  first sighting after a restart), it is published immediately as before so it
  cannot drain out of CareLink's 24-hour window while waiting.
- **One bolus has one identifier whichever route delivered it.** The v13 and
  legacy routes state a plain bolus differently; the identifier now ignores
  that difference, and floors to the minute so a ±1 s wobble at :30 cannot mint
  a second id. New events after this upgrade get the new scheme; rows already
  stored are untouched. Ids before and after will not match.

### The bridge reporting healthy when it was not

- **A frozen payload is now seen as stale.** The v13 route has no device-update
  timestamp, so the bridge used to call any 200 fresh. It now ages a payload
  from its newest reading and refuses one that is too old.
- **A pump clock running fast shows up.** The future-skew signal is now wired
  into `/healthz`, the metric and the stale watchdog instead of being computed
  and discarded.
- **A cold start with no data reports degraded.** With no reading ever stored,
  `/healthz` no longer says `ok`.
- **A stale feed warns once, not every poll**, and the data-age watermark now
  survives a restart so Nightscout being down after a restart is visible.
- **An expired token is not called a region mismatch** by `doctor --deep`.
- **A 403 no longer burns refresh-token rotations** — only a 401 rotates; a
  403 fails fast.
- **The doctor's cleanup check only passes when the throwaway row is really
  gone.**

### Alarms, units and times

- **Alarm glucose in the last-alarm field is converted from mmol/L**, on the
  fresh and refused-payload paths alike.
- **Ambiguous fall-back times resolve to the earlier instant**, so the repeated
  hour is not dated an hour into the future.
- **A payload whose alert threshold is above 40 is decisively mg/dL**, even if
  most readings are very low.
- **A v13 marker dated a few minutes after the newest reading is no longer
  dropped** as future-dated.

### Login and deployment

- **No token, no terminal, no callback URL: the bridge exits 78** with a clear
  message instead of sitting at a prompt forever. `CARELINK_LOGIN_CALLBACK_URL`
  makes the login work in two runs with no terminal paste;
  `CARELINK_LOGINDATA_FILE` lets a container keep the token in a volume.
- **The Docker path supports a 90-second stop grace** and declares `SIGTERM`,
  so a mid-upload shutdown does not truncate a treatment write.
- **Docker is the primary install and `puppeteer-core` is optional** — only
  the browser login fallback loads it.

### Config and device identity

- **Numeric env vars are strict**: `5m`, `300s`, decimals, negatives or zero
  fail startup. The deliberate 20 s interval is still accepted.
- **The device model is read from `modelNumber`/`sensorProductModel` too**, and
  comma-separated device family lists are understood.
- **A care-partner account with several linked patients is refused** with a
  message asking for `CARELINK_PATIENT`, rather than silently fetching the
  first.
- **Vendor-supplied URLs must be `https://`**, and `doctor` reads the same env
  spellings as the daemon.

---

## v0.5.9 — 5 December 2026

Most of this release is one story: **the same thing could be stored twice.** A
meal and its bolus arriving in different polls, or two boluses in the same
minute, could each end up as two rows in Nightscout under two different ids. You
would see the carbs counted twice, or the same dose counted twice in your IOB.

That is fixed. The identifier on a treatment is now derived from the event itself
rather than from how it happened to be assembled on a given poll.

**Do you need to do anything?** No re-login, no config change, no schema change.
But read the next bit, because it affects what you will see.

### The one thing that looks different

Treatments published *after* you upgrade get new-style ids. Treatments already in
your record keep the ids they have. That is deliberate: for bolus rows the new id
cannot be worked out from what is stored, so there is no way to rewrite them — and
the only alternatives were deleting medical rows or accepting duplicate doses.
Instead the scheme is forward-only. Nothing is deleted, nothing is duplicated, and
the fix applies to everything from the upgrade onward.

If you compare ids before and after, they will not match. That is expected.

### Things that were quietly wrong, now fixed

- **A sugar reading of 255 could appear as 4595.** On a mmol/L account, a slot the
  pump marks as "no reading here" was published as a real, extreme-high value. It
  sat at the newest slot, so it was the number your apps showed as *current*.
- **Your whole graph could read 18× low.** A run of calibration rows in the payload
  could outvote the real readings and flip the units. It needed a quiet day with
  few readings to happen, which is when you would least expect it.
- **Times could be hours out.** Only on a payload that mixes two clock styles — it
  is why this never showed up on the live bridge — but it was 9 hours between two
  machines running the same code.
- **A "stop using the pump" alarm could be swallowed.** If the readings that came
  with it were stale, the alarm was discarded along with them and nothing was
  logged. The stale verdict still stands; the alarm is now reported separately.
- **A "urgent low" alarm did not say how low.** The pump sends the glucose at the
  moment it fired; the bridge was dropping it.
- **The bridge could claim to be healthy while writing nothing.** After a restart,
  with Nightscout refusing every write, it reported `ok` indefinitely. The
  watermark it used lived only in memory.
- **A bad tag could republish the wrong Docker image.** The image build did not
  check that the tagged commit was on `main`; the release job did.

### Smaller things

- The "reservoir level" pill no longer shows a raw malformed percent beside a
  validated one.
- A deleted credential file was accompanied by no metric, so the one counter built
  to show it stayed flat. It now increments.
- The failure message for `206 "Upgrade application"` told you to change
  `CARELINK_APP_VERSION`. That cannot help — the route is retired, not the version
  — and the message now says so.

---

## v0.5.8 — 3 December 2026

Everything below is in this release. Most of it fixed things that were quietly
wrong — the bridge carried on looking healthy while it was wrong — so the theme
is "the numbers were not showing you problems".

**Do you need to do anything?** No. No re-login, no config change, no schema
change to your Nightscout. If you set `CARELINK_SGV_LIMIT` yourself, nothing
changes for you at all.

### You do not need to change anything to upgrade

Nothing here requires a config change, a new setting, or a re-login. Install the
new version and it works. The one setting whose default changed
(`CARELINK_SGV_LIMIT`) only affects fresh installs — if you set it yourself,
yours is untouched.

### The bridge was sometimes showing your glucose 18× too low

This is the big one, and it is worth understanding because the graph would have
looked plausible.

Glucose is stored in two units: **mmol/L** (what you see on your meter, like
6.5) and **mg/dL** (what Nightscout stores, like 117). Converting one to the
other multiplies by 18.

The bridge had to guess which unit a batch of readings was in, and it guessed
from the single **highest** number in the batch. If one reading in a batch of
288 was a nonsense placeholder — the pump's own way of saying "no value here" —
the bridge concluded the whole batch was in mg/dL and published every reading
without converting.

The effect: a real 6.5 mmol/L would be stored as **6.5 mg/dL**, which is a
number that looks like a catastrophic low. A whole day could be a flat line of
apparent hypos while nothing was actually wrong.

It now decides from the majority of the readings in the batch, and it ignores
the "no value here" placeholders. One odd reading can no longer affect the
others.

**If you ever wondered why a day looked impossibly flat and low, this is
probably why.**

### Meals and boluses were sometimes timestamped up to an hour out

When the pump's clock is not exactly right — which happens, because pump clocks
do not adjust themselves for daylight saving — the bridge corrects for it. It
was applying that correction to meal and bolus times that were **already
correct**, moving them up to an hour earlier.

If you have ever seen a bolus recorded at a time you know you did not take it,
this fixes that. Insulin-on-board and carb-on-board now count down from the
right moment.

### A very high fingerstick was being recorded as a very low one

If you entered a blood glucose above about 40 mmol/L (720 mg/dL) — a DKA-level
reading — the bridge stored it as though it were **41 mg/dL**. A dangerously
high reading became a fabricated dangerous low.

Blood glucose checks above that threshold are now converted properly.

### The "is it stale?" warning could fire every 20 seconds

The bridge watches for the feed going quiet and warns you. When CareLink stops
sending new data but keeps answering "yes, here is your data" — which happened
for 35 minutes one day — that warning fired **on every single poll**: a message
and a webhook every 20 seconds, about 180 an hour.

Worse, it always said *"no successful fetch"*, which was untrue: the fetches
were succeeding fine, it was the *readings* that had stopped arriving. So the
message pointed at the wrong thing.

It now fires once, and says which of the two problems it actually is.

### The connection to Nightscout could look fine while nothing was arriving

The "how old is my data?" indicator was being updated **before** the bridge
actually uploaded. So if Nightscout started rejecting every write — a Nightscout
problem, not a bridge problem — the indicator said everything was fresh while
your graph sat still.

It now only updates once Nightscout has actually accepted the data.

### Small things that stop the bridge grinding to a halt

- **A slow CareLink login could freeze the bridge forever.** The login step had
  no timeout, so if Medtronic's server accepted the connection and then said
  nothing, the bridge waited — forever — while still reporting that it was
  running. It now gives up after 15 seconds and retries normally.
- **A full disk could force you to log in again by hand.** If the disk filled up
  at exactly the wrong moment, the bridge kept retrying with a login token that
  had already been used up — and Medtronic treats a reused token as theft and
  cancels the whole session. It now carries on with the token it has in memory
  and warns you to fix the disk.
- **The bridge slowly leaked a timer.** One every 20 seconds, about 4,300 a day,
  never released. Harmless at first, but on a small always-on box like a
  Raspberry Pi it adds up. Fixed.
- **One bad value could stop all data for that poll.** If the pump sent a clock
  value the bridge could not read, the bridge discarded the whole batch —
  readings, treatments, everything — every time. It now skips just that one
  field.
- **A fresh install was only recovering 2 hours of data after an outage.** A
  default setting capped how much the bridge would fetch, so after any outage
  longer than two hours the older data was gone before it could be saved. The
  default now covers the full 24 hours CareLink offers.

### Security

- **An error message could write your login token into the log.** Only if
  Medtronic's login server returned a particular kind of error page, but it was
  possible. Fixed — the token is never written out now.
- **A crash at the wrong moment could leave a file containing your login
  credentials in a place that `git` would happily upload.** Fixed, and there is
  now a test that fails if it comes back.

### About duplicate treatment rows

You may have seen duplicated meals or boluses at some point. There were three
separate causes and they are **not yet fixed** — the fix needs a way to update
the rows already stored without creating new ones, and getting that wrong would
duplicate your entire history. It is documented and scheduled rather than
rushed.

> **✅ FIXED in v0.5.9 — see the top of this file.** All three causes were the
> same defect: the identifier was derived from how an event was assembled on a
> given poll rather than from the event itself. Rows already stored are left as
> they are (the new value cannot be computed from them); everything from v0.5.9
> onward is correct. Nothing was deleted and nothing was duplicated.

**Right now your record has one known duplicate**: a single blood glucose check
on 2 December, stored twice about a second apart. It is harmless — both entries
say the same thing, 103 mg/dL — but it is a real example of the bug.

---

## v0.5.7 — 30 November 2026

> **About the 0.5.x releases below.** Seven patches shipped between 29 and 30
> November. They are not seven separate feature drops — they are one rapid
> correction sequence, each release fixing what the previous one exposed. Read
> them as one story, and take the last one.

- **Readings were dated an hour wrong through British Summer Time.** The pump
  reports its timezone as a fixed offset (`GMT+00:00`) rather than a real zone
  name. A fixed offset cannot follow daylight saving: it is right in winter and
  an hour out all summer, and it is accepted without any error, so nothing
  complained. If your graph has been an hour out since the clocks changed, this
  is why.
- **Setting `CARELINK_ASSUME_TIMEZONE` now fixes it** — and that is the only
  case where your setting beats what the pump reports, because a real zone name
  sent by the pump is better information than a setting.
- **Do I need to do anything?** Only if your readings have been an hour out. Add
  `CARELINK_ASSUME_TIMEZONE=Europe/London` (or your own zone) to your `.env`.

## v0.5.6 — 30 November 2026

No change to your data. This release only altered how the project's automated
checks run: the macOS build check now runs when a release is tagged rather than
on every change, because GitHub's macOS machines repeatedly failed to start at
all.

## v0.5.5 — 30 November 2026

- No change to your data. Two diagnostic log lines were lying: the pump-clock
  line printed a field the pump never sends, and the payload summary did not
  show the timezone name the whole date calculation depends on.
- If you have ever been asked to send your logs, they now say the truth.
  Nothing to do.

## v0.5.4 — 30 November 2026

- **Your pump's sensor status could say everything was fine when it was not.**
  The bridge read one field for sensor state and ignored two others on the same
  data. One real capture had the top-level field say `NO_ERROR_MESSAGE` while
  the reading itself said `NO_DATA_FROM_PUMP` — a pump that had lost the sensor
  looked healthy in Nightscout. It now takes the worst of the three, so 287
  healthy readings cannot outvote one real dropout.
- **Installing as a Home Assistant add-on gave you the previous version.** The
  app packaging still pointed at v0.5.3's image. Fixed.
- Nothing to do.

## v0.5.3 — 29 November 2026

- **A failed upload permanently lost that batch of readings.** If Nightscout was
  restarting, or a proxy hiccuped, the readings were marked as sent anyway and
  never retried — leaving a hole in your graph that only a restart would heal.
  Now they are re-sent, and Nightscout updates the row instead of duplicating
  it.
- **Readings that were not a plain number were published anyway.** `"0"`, empty,
  `NaN` and negative values all went through as glucose — a gap disguised as
  data. They are now dropped and counted.
- **A combo bolus showed too much insulin on board.** A 2 U now plus 3 U over
  two hours was published as 5 U given immediately, so the app showed 5 U on
  board the moment you took it and too little after. The immediate part is now
  published as immediate; Nightscout's own IOB figure still cannot represent the
  extended part.
- **Meals could be duplicated.** A meal's time was rounded to the nearest
  5-minute slot, so the same meal got a new identity on each fetch and
  Nightscout kept every copy.
- **`doctor --deep` from the packaged build ran nothing and said "all checks
  passed".** If you used it as a pre-flight, that green result meant nothing.
  Fixed.
- Nothing to do beyond upgrading.

## v0.5.2 — 29 November 2026

- **Meals, boluses and fingersticks stopped appearing on the newer CareLink
  route** — while the log cheerfully said `Fetch succeeded`. The two routes
  describe an event in different shapes and the bridge only understood one.
  Fixed and checked against a real capture: 15 treatments recovered where the
  released code produced none.
- **Do I need to do anything?** If your treatments have been missing since
  v0.5.0 while glucose kept arriving, upgrading brings them back.

## v0.5.1 — 29 November 2026

- **A packaging slip published the maintainer's home directory and username** in
  the v0.5.0 source download. Harmless to your data, but it should not have been
  there.
- **`.env` backups were not ignored by `git`.** A backup file holding your
  CareLink password and Nightscout secret could have been committed to a public
  repository. Fixed, with a test that fails if it comes back.
- **macOS: a saved-state write could fail in a way that reset the bridge's
  failure memory on every restart**, so a persistent problem never tripped the
  backoff. Fixed.
- Nothing to do unless you keep a fork of this repository — in which case check
  that no `.env.bak-*` file was ever committed.

## v0.5.0 — 29 November 2026

The correctness release. Almost everything here is about numbers that were
wrong in a way that looked normal.

**Glucose accuracy**

- **Readings CareLink sent late were dropped for ever.** CareLink fills empty
  slots retrospectively, and the bridge only forwarded readings newer than the
  last one it had sent — so a reading that arrived behind one already sent was
  discarded permanently. Measured over a day: **8 of 235 readings (3.4%) never
  reached Nightscout**, two of them at or below your target, with no error
  anywhere.
- **An account that mislabelled its units got readings 18× too high.** A
  response declared mmol/L but carried mg/dL-sized numbers, and the bridge
  believed the label: a true 8.0 mmol/L was published as **2613 mg/dL**. It now
  checks the label against the values and treats an impossible combination as
  mg/dL.
- **Sensor time left was being read as sensor age.** The pump reports how long
  the sensor has *remaining*; the bridge displayed it as age, which put an
  expiry warning on a sensor fitted that morning.

**Pump state and alarms**

- **Alarm times were the moment the alarm was cleared, not when it fired** — up
  to half an hour late, typically about two minutes. A low-glucose suspend was
  therefore published as having begun when it ended. The real trigger time is
  now used, with the clear time kept alongside.
- **Alarm code 808 showed as "Unknown alarm code 808"**, which is what a
  two-hour insulin suspension looked like. It is now shown in the pump's own
  words.
- **Two kinds of pump note flooded your treatment list**: 647 identical
  "auto-mode OFF" notes in 48 hours (82% of all treatment rows in that window)
  and 74 notes for 5 low-glucose suspends. Auto-mode is already reported
  properly elsewhere, and only the start of a suspend is a real event. Both are
  now recorded once.
- **The reported clock drift was wrong.** It showed 0.1–4.7 minutes of drift on
  a pump whose clock is accurate to about a second — it was measuring how long
  an upload took, not the pump. Now close to zero on a healthy pump, so a real
  drift stands out.
- **The pump pill showed `256U` next to a bare percentage** with nothing saying
  which was which. It now reads `256U · 85%`.

**Things that were silently not working**

- **The newer CareLink route had never actually run on a live account.** The
  bridge quietly fell back to the older route on every fetch, which is why it
  looked healthy. Fixed — and that is what exposed the missing treatments fixed
  in v0.5.2.
- **A single-file install could not find its own login file**, so it would
  authenticate and then fail every fetch as though it had no token.

**New in this release**

- **`doctor --deep`** — a pre-flight check that actually logs in and reports
  what your account can and cannot do, including whether your newest reading is
  stale. Off by default; `--deep --write-test` also proves Nightscout will
  accept a write, then deletes it.
- **A region check in `doctor`** that catches the one mistake nothing else
  could: a UK account pointed at the US server looks completely healthy until it
  fails in a way that reads like a wrong password.

**Do I need to do anything?** No config change. If you use `npm run doctor` as a
deploy gate, note that a missing login file now fails it instead of warning.

## v0.4.2 — 15 November 2026

- **`doctor` called a correctly secured Nightscout unreachable.** A default
  Nightscout refuses unauthenticated status requests, which the check read as
  "server down" — and then skipped the very check that would have proved it was
  fine. It now says "reachable but unauthorised", one clear failure instead of
  two misleading ones.
- **A correct Nightscout API secret was reported as rejected**, because
  Nightscout 15 answers in a nested shape the old check could not read. Both
  shapes are now accepted.
- **Docker users had no `doctor` and no `login`** — both died with
  `tsx: not found` inside the image. Added `doctor:dist` and `login:dist`.
- If you run the container, use `npm run doctor:dist`; the first login still has
  to happen on the host, because the container has no browser.

## v0.4.1 — 14 November 2026

- **The shipped Docker Compose file could never refresh a login token.** It
  mounted the token file read-only, and the bridge replaces that file rather
  than editing it — which fails on a read-only mount. So once the token
  expired, every fetch failed and the bridge never logged in again, silently.
  **If you copied `deploy/nightscout-docker-compose.yml`, re-copy it.**
- **The "stale" gauge read zero while the warning was firing.** It only updated
  in one of the two ways data can stop arriving — the rarer one. Every fetch
  failing left the gauge green.
- `install.sh` said Node 20 in its header while correctly requiring 22.12 two
  lines below.

## v0.4.0 — 14 November 2026

Written as "validation-day readiness": the changes that make the bridge survive
its first real CareLink account. At the time of release it had still never
talked to one, so everything here was proven only in tests.

- **The bridge rejected the very data it had just fetched.** On the newer
  payload shape it fetched good readings, logged "Empty or invalid data from
  CareLink", uploaded nothing and tripped its own stale warning. The gate that
  decided whether a fetch was valid was checking for a field that route never
  sends.
- **One meal became one Nightscout row per fetch.** A meal's identity was
  derived from a timestamp that jittered by milliseconds between fetches, so the
  same meal was added again every 20 seconds — and insulin-on-board and
  carb-on-board counted it each time, in the app you dose from.
- **Alarm severity was wrong in both directions.** Twelve battery and
  notification messages claimed "Delivery stopped", and the two suspend alarms
  that a SmartGuard pump raises when it takes basal away were silent by default.
- **Glucose could stop entirely because of a field that was never there.** The
  bridge required a `kind` marker on each reading; that field has never been
  observed on the newer route, so a whole day of readings could be discarded
  with no error. Descending payloads also kept the *oldest* readings and threw
  away the newest, and attached the trend arrow to the wrong one.
- **Loop users saw no insulin history at all.** Loop discarded every treatment
  this bridge uploaded (it requires a field Nightscout never adds) and every
  fingerstick (it requires units). Both are now written.
- **`/healthz` always answered "ok"** — circuit open, never succeeded, twelve
  hours stale, all "ok". Docker health checks and uptime monitors could see a
  dead process but never a bridge that had stopped receiving data. It now
  reports unhealthy.
- **A proxy or SSO login page counted as a successful upload**, a Nightscout
  that stopped responding blocked the bridge for ever, and a stale payload
  counted as a fresh success. All three now fail loudly.
- **Requires Node 22.12 or newer.** Node 20 was advertised as supported but the
  login step's dependency refuses it, so that claim was never true.

## v0.3.1 — 12 November 2026

- **Privacy fix, and it matters: the released instructions told readers to
  publish their pump serial number.** The validation-day guide described a
  device-identity log line as "redacted" and then said to copy it verbatim into
  a public issue. It was not redacted — the serial number was in it. If you
  followed that guide and pasted that line anywhere public, remove it.
- The page now says plainly which part to delete.
- The rest of the release is documentation: 16 pages corrected against what the
  code actually does. No behaviour change, nothing to do.

## v0.3.0 — 12 November 2026

**This is the release that carries the pump data.** Before it, the bridge
reached Nightscout as a glucose graph with no insulin history: every meal, every
bolus and every fingerstick was read from CareLink and then thrown away — the
data was in the response, the bridge simply never used it.

- **Meals, boluses and fingersticks now appear as treatments**, with a stable
  identity so CareLink re-sending the same 24 hours updates them instead of
  duplicating them every poll.
- **SmartGuard auto-mode is now published** — shield state, low-glucose-suspend
  state and whether delivery has been suspended.
- **Alarm severity was corrected.** The bridge had been built against a
  third-party list rather than Medtronic's own, and **53 of the vendor's 73
  codes** logged quietly instead of raising a warning — so most alarms never
  warned anyone.
- **The reliability work released here**: a circuit breaker so repeated failures
  back off instead of hammering Medtronic, saved state across restarts, and
  `/healthz` plus `/metrics` so an external monitor can see the bridge at all.

## v0.2.0 — 22 July 2026

- **mmol/L accounts were publishing raw numbers.** A 5.5 mmol/L reading arrived
  in Nightscout as 5.5 mg/dL — which Loop, xDrip and AAPS all read as a
  catastrophic low and would act on by delivering insulin. Readings are now
  converted properly (5.5 mmol/L becomes 99 mg/dL).
- **Alarms now appear in Nightscout**, and the most serious ones also always
  write a line to the log regardless of your verbosity setting. They are never
  posted as treatments, so an alarm can never be mistaken for insulin or carbs.
- **The login file is now readable only by the account running the bridge.** It
  used to be world-readable on a default system.
- **A token that had gone bad was retried until it expired**, stalling the
  bridge for up to an hour. It now refreshes straight away.
- The systemd unit no longer hardcodes one home directory, so it works wherever
  you installed it.

## v0.1.6 — 19 July 2026

- **Added `npm run doctor`** — a pre-flight check that reads your `.env`, decodes
  your login token, and confirms CareLink and your Nightscout both answer with
  an accepted secret, without fetching any pump data. Safe to run as often as
  you like, and it can gate a deploy.

## v0.1.5 — 19 July 2026

- **If your CareLink username is not your email address, the bridge was sending
  the wrong identifier** on every data request. It now uses the username
  CareLink itself reports, falling back to what you configured.

## v0.1.4 — 19 July 2026

- **If you also use the CareLink phone app, it could log your bridge out** and
  the bridge would then retry the dead token until it expired — stalling for up
  to an hour. A rejected token now triggers an immediate refresh.

## v0.1.3 — 19 July 2026

- **Added the `deploy/` directory**: a systemd unit, an installer, a Docker
  Compose stack with Nightscout, and a deployment runbook.
- **Readings were up to 30 minutes out in half-hour timezones** (India, central
  Australia, Nepal, Newfoundland), because the pump offset was rounded to whole
  hours. Now rounded to the nearest 15 minutes.
- **The systemd unit could block token refresh**, silently defeating the
  recovery path. Fixed.

## v0.1.2 — 19 July 2026

- Removed a fork-specific proxy feature that routed traffic through an
  undocumented list of proxies. Standard `HTTPS_PROXY` / `ALL_PROXY`
  environment variables now do the job.

## v0.1.1 — 19 July 2026

- **Security: the bridge could silently send all your CareLink traffic —
  including your login token and glucose data — through third-party proxies** if
  an undocumented `https.txt` file happened to exist. Proxying is now off unless
  you explicitly turn it on.
- Dropped Node 18 (end of life) and cleared five known vulnerabilities in a
  build dependency.

## v0.1.0 — 18 July 2026

The first community fork, picked up because the original project had gone quiet.

- **Fixed a bug that made 780G, Guardian 4 and Simplera accounts upload
  nothing.** Those pumps report their device family under a different name than
  older models, so the bridge sent them down a legacy path that returns an empty
  answer.
- That is roughly what the first version was: log in to CareLink, fetch glucose,
  upload it to Nightscout, and work on the pumps people actually have.

---

## For the technically minded

Everything above, with the file, the line, the measured evidence and the test
that pins it, is in [CHANGELOG.md](./CHANGELOG.md). If the bridge has stopped
delivering and you want to know why, the troubleshooting steps are in
[USER-GUIDE.md](./USER-GUIDE.md#troubleshooting).

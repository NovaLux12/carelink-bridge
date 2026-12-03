# What's new

Plain-English notes on what has changed in `carelink-bridge`, written for the
person running it rather than the person reading the code.

If you want the engineering detail — the exact defect, the file, the test that
proves it — that is in [CHANGELOG.md](./CHANGELOG.md). This file answers a
different question: **do I need to do anything, and will my numbers look
different?**

---

## Not released yet — what has been fixed since v0.5.7

A lot of work has gone into the bridge since the last release. Most of it fixed
things that were quietly wrong. Here is what actually matters to you.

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

**Right now your record has one known duplicate**: a single blood glucose check
on 2 December, stored twice about a second apart. It is harmless — both entries
say the same thing, 103 mg/dL — but it is a real example of the bug.

---

## For the technically minded

Everything above, with the file, the line, the measured evidence and the test
that pins it, is in [CHANGELOG.md](./CHANGELOG.md). Operational notes for
diagnosing a stalled bridge are in [docs/OPERATIONS.md](./docs/OPERATIONS.md).

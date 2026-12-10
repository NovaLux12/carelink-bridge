# 0015 — Treatment identity is intrinsic to the event, not to the route

## Status

**Accepted, 2026-12-10.** Depends on
[0014](./0014-treatment-identifiers-forward-only.md), which remains in force:
identifiers are forward-only and stored rows are not re-keyed.

## Context

v0.5.9 builds a treatment identifier as
`sha1(minute | marker.type | intrinsicContent | ordinal)[:24]`. That removed
positional and outcome-dependent identity (#237/#301/#304), but measurement on a
live 780G found two remaining ways for one physical event to mint two ids:

1. **Route-dependent content.** The v13 `display/message` payload omits
   `programmedExtendedAmount` and `programmedDuration` on a plain FAST bolus;
   the legacy `data` payload states both as `0`. `markerContent()` hashed the
   difference, so a single route fallback mid-run published the same dose twice.
   A third shape puts the dose in `amount` when there is no programmed report.
   The shape used to identify the event was a property of *how it arrived*, not
   of what it was.
2. **Jitter crossing a quantisation boundary.** `identityOf()` used
   `Math.round(ms / 60_000)`. The pump restates a marker's second by ±1 s; on
   the measured account that wobble sits at second :29–:31, exactly where
   JavaScript rounding of `.5` moves the value into the next minute bucket.
   The earlier design premise — that markers always sit on :00 — was wrong and
   is withdrawn.

A third fault, a scheme change re-emitting CareLink's rolling window, is not
fixable by a better identity function alone; it is why the identifier must be a
pure function of the payload and why changing it has a migration cost.

## Decision

Make identity intrinsic and route-blind:

- `markerContent()` puts the dose in **one canonical slot**, taking it from
  whichever field a route used (`programmedFastAmount`, then `amount`, then
  `value`). Extended amount and duration normalise absent and `0` to the same
  token. One bolus has one preimage on every route.
- `identityOf()` **floors** to the wall-clock minute instead of rounding, so a
  ±1 s wobble anywhere in the minute — including :29/:30 — cannot cross a
  bucket.
- `created_at` still carries the pump's own second. Only the identifier is
  coarsened; nothing a human reads loses precision.
- The reading-restatement collapse in `mapMarkers()` keeps a **rounded** minute
  as its key, because #237's pair sits at :00/:59. The emitted row still uses
  the floored id, and a pair that floors together but rounds apart shares an id,
  so a Nightscout upsert cannot double-count it.

Carbs stay out of `markerContent` (#301), `delivered*` stays out (#202), the
unmapped census stays null-prototype, INSULIN markers stay in a list with
canonical ordinals, and the transform stays stateless across polls. None of
those properties is traded away by this decision.

## Consequences

- **Every id changes.** No new preimage can reproduce an old identifier. Rows
  already in Nightscout keep their old ids (ADR 0014); the first poll after
  deploying a build with this scheme re-emits the rolling window under new ids,
  which is expected and is not a new defect. Operators must plan for a
  settle-then-reconcile cycle, not an instant cutover.
- **Flooring moves the collision risk to the other boundary.** Two genuinely
  distinct doses a second or two apart on opposite sides of :30 now share a
  bucket where rounding separated them. This is bounded: dose and bolus shape
  are intrinsic content and stay distinct, and markers identical in every
  intrinsic field are separated by the canonical ordinal. A real double bolus
  within one second would be a dosing error, not a routine payload shape.
- **The dose slot must never be normalised to zero.** Doing so would make every
  bolus on a route hash identically and silently overwrite real insulin. The
  dose-collapsing counter-case is pinned by a regression test over a dose ×
  bolus-type × route-shape matrix.
- **Stored duplicates are not cleaned by this PR.** The authorisation to delete
  medical rows is separate and stays with the record's owner. Per ADR 0014, no
  re-keying migration ships; a reviewed, count-guarded deletion is an operator
  action, not a side effect of repo work.
- **The bridge must not be restarted casually across this change** until the
  operator has accepted the re-emit and the settle time. A restart on a stale
  build is a record-mutating operation, not a routine deploy.

## What would justify reversing this

A measurement showing that two real doses routinely arrive within a second of
each other — the ordinal would then be carrying a load it was not designed for
— or a CareLink payload that states the dose in a field this canonicalisation
does not read. A future scheme change needs a new ADR and a fresh statement of
the recoverable fraction of stored rows, exactly as ADR 0014 requires.

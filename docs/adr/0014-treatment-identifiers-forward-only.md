# 0014 — Treatment identifiers are forward-only; existing rows are not migrated

## Status

**Accepted, 2026-12-04.** Resolves
[issue #331](https://github.com/NovaLux12/carelink-bridge/issues/331). Ships in
v0.5.9.

## Context

v0.5.9 changes how a treatment's identifier is derived. The identifier is the
dedupe key — Nightscout 15.0.9's `upsertQueryFor()` looks it up first and
`normalizeTreatmentId()` rehomes any non-hex `_id` onto it — so a row whose
identifier changes is **not updated**. It is inserted beside the old one.

That makes the change itself a data-integrity decision, not a cosmetic one. The
obvious follow-up is a migration script:

```js
db.treatments.updateMany(
  { identifier: /^carelink-marker-/ },
  { $set: { identifier: <recomputed> } },
);
```

The blocker is that `<recomputed>` does not exist for most rows.

The new scheme is
`sha1(minute | marker.type | intrinsicContent | ordinal)[:24]`. Three of those
four inputs are reconstructed from the **marker**, and a stored treatment is not
a marker. It is the *output* of mapping one.

Measured on a live 90-day window: **212 of 234 in-window treatments (91%) are a
bolus or a meal-bolus row**, the class whose new identifier cannot be computed
from what is stored. What is missing, per class:

| Class | Missing input | Recoverable? |
|---|---|---|
| Meal / meal-bolus | the marker minute, and the ordinal among same-content markers | No — `created_at` is the emitted time, not the marker's |
| Correction bolus | the marker minute and `ordinal` | No |
| Carb correction | the marker minute | No |
| Any row where a bolus was absorbed | which marker became the anchor | No |

`created_at` cannot stand in for the marker minute: it is the *resolved* time,
which for a slot-dated marker is computed from the pump clock at fetch time, and
which the marker's own `dateTime` may contradict (`docs/ARCHITECTURE.md`
§"Times"). Two rows could share a `created_at` and need different identifiers.

## The four options considered

1. **Leave existing rows alone; new rows get the new scheme.** Forward-only.
2. **`updateMany` from a recomputed identifier.** Impossible for 91% of rows —
   the input does not exist. Not an option, it is an empty set.
3. **Delete and re-publish the window.** Deletes medical rows. A gap in the
   record is worse than a duplicate, and Nightscout has no transaction: a failed
   re-publish between DELETE and POST loses the data outright.
4. **Accept duplicates for the transition and document them.** The duplicates
   are the very thing v0.5.9 exists to stop, and the affected rows would carry a
   double-counted dose forever.

## Decision

**Option 1 — forward-only.** Existing rows keep the identifiers they have. Every
kept row is correct *as stored*; only the identifier is from the old scheme, and
an identifier nobody recomputes has no observable effect.

Why this is sufficient rather than a compromise:

- **The defect is a rate, not a state.** #237/#301/#330 fire when the same event
  is mapped twice. Existing rows were each written once — they are already one
  row per event, which is what the new scheme would have produced.
- **Nothing is deleted, so nothing is lost.**
- **Nothing is re-keyed, so nothing is duplicated.** A duplicate costs insulin or
  carbs in IOB/COB; a gap costs the event entirely.
- **It self-heals.** The moment a row is next touched by a poll that would have
  re-emitted it, the new identifier applies and the old row stops being a second
  copy. Measured behaviour: the window drains and the survivor carries the new id.

The cost is honest and worth stating plainly: **identifiers before and after the
upgrade do not match.** Any consumer that joined on `identifier` across the
upgrade boundary sees two namespaces. Nothing in this project does that, and
Nightscout does not care — it dedupes, it does not join.

## What would have changed the answer

A migration becomes viable if a future marker store persists the raw marker
alongside the row (the input would then exist). That is a Nightscout schema
decision this project does not control, and it cannot be applied retroactively
to rows written before it existed. If it ever happens, revisit for rows written
from that point on — not for the historical ones, which remain unrecoverable.

## Consequences

- `identifier` is a **forward-compatible** value, not a stable one. Any code
  comparing identifiers across the v0.5.8 → v0.5.9 boundary is comparing two
  namespaces and must not.
- No migration script ships. `scripts/` deliberately contains none, so nobody
  writes one believing the input is there.
- The release notes say this explicitly (CHANGELOG §0.5.9, WHATS-NEW §0.5.9),
  because an operator comparing ids will otherwise read it as corruption.
- If a future scheme change is needed, it gets the same treatment: state the
  recoverable fraction BEFORE proposing the migration.

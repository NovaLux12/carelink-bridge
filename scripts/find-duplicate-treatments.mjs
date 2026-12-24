#!/usr/bin/env node
/**
 * Find treatment rows that are probably the same physical event.
 *
 * ── WHY THIS EXISTS (issue #226) ──────────────────────────────────────────
 *
 * Three mechanisms can make this bridge write two rows for one event:
 *
 *   #237  `occurrence` is positional, so a sibling draining out of CareLink's
 *         rolling 24 h window renumbers the rest — same dose, two ids.
 *   #239  a ±1 s restatement across the minute boundary unmakes the
 *         meal↔bolus pairing — one event, two documents. (Now fixed.)
 *   #240  dedupe runs on `identifier`, not `_id`, because the marker string
 *         fails Nightscout's isHexId check and is silently rehomed.
 *
 * #226 was written to CLEAN UP a duplicate backlog. When re-checked, the
 * backlog was gone — 120 rows, 120 distinct identifiers — but that is not
 * evidence the code is safe: it only means no drain-boundary event had occurred
 * since. And a later, more careful query found ONE duplicate the first check
 * missed, because grouping on `identifier` cannot see it by definition (the
 * duplicates have DIFFERENT identifiers, which is the whole problem).
 *
 * So this is a DETECTOR, not a cleaner. It deletes nothing, ever.
 *
 * ── WHAT IT REPORTS ───────────────────────────────────────────────────────
 *
 * Two rows are flagged as a probable duplicate when ALL of these hold:
 *
 *   - same `eventType`
 *   - `created_at` within --window seconds (default 120)
 *   - same `carbs` and same `insulin` (missing counts as equal to missing)
 *   - different `identifier`
 *
 * Every one of those is load-bearing. Different `identifier` is REQUIRED —
 * two rows sharing one are an upsert bug, not a duplicate. Same amounts are
 * required because a genuine meal and a genuine correction can be seconds
 * apart and are legitimately two events.
 *
 * Read-only by construction: it uses GET only, and has no delete path.
 *
 * USAGE
 *   node scripts/find-duplicate-treatments.mjs                  # all bridge rows
 *   node scripts/find-duplicate-treatments.mjs --window 300
 *   node scripts/find-duplicate-treatments.mjs --json
 *
 * Needs NS and API_SECRET in the environment (or .env), the same as the bridge.
 * Exits 1 if any probable duplicate is found, so it can be a cron/monitor.
 */

import 'dotenv/config';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const argValue = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt;
};
const asJson = args.includes('--json');
const windowSec = Number(argValue('window', '120'));
const days = Number(argValue('days', '90'));

if (!Number.isFinite(windowSec) || windowSec <= 0) {
  console.error('--window must be a positive number of seconds');
  process.exit(2);
}

const nsBase = process.env.NS || (process.env.WEBSITE_HOSTNAME ? `https://${process.env.WEBSITE_HOSTNAME}` : '');
const secret = process.env.API_SECRET || process.env.CARELINK_NS_SECRET || '';

if (!nsBase) {
  console.error('Set NS (or WEBSITE_HOSTNAME) to your Nightscout URL.');
  process.exit(2);
}
if (!secret) {
  console.error('Set API_SECRET to your Nightscout API secret.');
  process.exit(2);
}

// Nightscout's api-secret protocol: SHA-512 hex of API_SECRET. Nightscout
// accepts either SHA-1 or SHA-512 (lib/server/enclave.js, since 14.2.0);
// SHA-512 is the supported form that does not use a broken hash.
const hashedSecret = crypto.createHash('sha512').update(secret).digest('hex');

const since = new Date(Date.now() - days * 24 * 3600_000).toISOString();
const url = `${nsBase.replace(/\/$/, '')}/api/v1/treatments.json?count=50000&find[created_at][$gte]=${encodeURIComponent(since)}`;

let rows;
try {
  const res = await fetch(url, { headers: { 'api-secret': hashedSecret } });
  if (!res.ok) {
    console.error(`Nightscout returned HTTP ${res.status}`);
    process.exit(2);
  }
  rows = await res.json();
  if (!Array.isArray(rows)) {
    console.error('Nightscout returned a non-array body; refusing to guess what it means.');
    process.exit(2);
  }
} catch (e) {
  console.error(`Could not reach Nightscout: ${e.message}`);
  process.exit(2);
}

/** Only rows this bridge wrote. Apple Health / sleep imports are not ours. */
const ours = rows.filter((r) => r.enteredBy === 'carelink-bridge');

const normaliseAmount = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const keyOf = (r) => `${r.eventType}|${normaliseAmount(r.carbs)}|${normaliseAmount(r.insulin)}`;

const byKey = new Map();
for (const r of ours) {
  const t = Date.parse(r.created_at);
  if (!Number.isFinite(t)) continue;
  const k = keyOf(r);
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push({ row: r, t });
}

const findings = [];
for (const [k, list] of byKey) {
  list.sort((a, b) => a.t - b.t);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const gap = list[j].t - list[i].t;
      // Sorted, so once the gap exceeds the window no later row can match.
      if (gap > windowSec * 1000) break;
      const a = list[i].row;
      const b = list[j].row;
      // Two rows sharing an identifier are an upsert failure, not a duplicate —
      // and a different finding entirely. Skip; they cannot be two rows anyway.
      if (a.identifier && a.identifier === b.identifier) continue;
      findings.push({
        key: k,
        gapSeconds: Math.round(gap / 1000),
        a: { created_at: a.created_at, identifier: a.identifier ?? null },
        b: { created_at: b.created_at, identifier: b.identifier ?? null },
      });
    }
  }
}

if (asJson) {
  console.log(JSON.stringify({ scanned: ours.length, windowSec, findings }, null, 2));
} else {
  console.log(`Scanned ${ours.length} bridge-written treatment rows over the last ${days} days.`);
  console.log(`Window: ${windowSec}s.\n`);
  if (findings.length === 0) {
    console.log('No probable duplicates.');
  } else {
    console.log(`${findings.length} probable duplicate${findings.length === 1 ? '' : 's'}:\n`);
    for (const f of findings) {
      console.log(`  ${f.key.replace(/\|/g, ' ')}\n    ${f.a.created_at}  ${f.a.identifier}`);
      console.log(`    ${f.b.created_at}  ${f.b.identifier}   (+${f.gapSeconds}s)\n`);
    }
    console.log('Nothing has been changed. Deleting treatment rows is irreversible and');
    console.log('they are a medical record — review each one before acting.');
  }
}

// A monitor-friendly exit code: 1 means "there is something to look at".
process.exit(findings.length === 0 ? 0 : 1);

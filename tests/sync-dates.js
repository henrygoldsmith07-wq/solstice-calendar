'use strict';
require('fake-indexeddb/auto');
/* §5/§6 shared date boundary helpers: node tests/sync-dates.js
   All-day: provider EXCLUSIVE end ↔ Solstice INCLUSIVE enddate (one-day,
   multi-day, leap day, month/year boundary, DST weekend).
   Timed: RFC3339 ↔ wall time round trips must not drift across zones/DST. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'sync-dates.js']) require(__dirname + '/../js/' + f);
const D = globalThis.SyncDates;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* ---------- all-day: exclusive end → inclusive enddate ---------- */
eq(D.exclusiveEndToInclusive('2026-09-13'), '2026-09-12', 'one-day event: remote end 9/13 → enddate 9/12');
eq(D.exclusiveEndToInclusive('2026-09-15'), '2026-09-14', 'three-day event: Sep 12–15 → Sep 12–14');
eq(D.exclusiveEndToInclusive('2024-03-02'), '2024-03-01', 'leap day boundary (exclusive 3/02 -> inclusive 3/01)');
eq(D.exclusiveEndToInclusive('2027-01-01'), '2026-12-31', 'year boundary');
eq(D.exclusiveEndToInclusive('2026-05-01'), '2026-04-30', 'month boundary');
eq(D.exclusiveEndToInclusive(null), null, 'missing end stays null');
eq(D.inclusiveEndToExclusive('2026-09-12'), '2026-09-13', 'inverse: enddate 9/12 → remote end 9/13');
eq(D.inclusiveEndToExclusive('2024-02-29'), '2024-03-01', 'inverse across leap day');
eq(D.exclusiveEndToInclusive(D.inclusiveEndToExclusive('2026-09-12')), '2026-09-12', 'round trip identity');

/* ---------- timed: RFC3339 → wall (event zone authoritative) ---------- */
{
  const p = D.fromRfc3339('2026-07-12T15:30:00+01:00', 'Europe/London');
  eq([p.date, p.minutes], ['2026-07-12', 930], 'Europe/London summer: 15:30+01:00 → 15:30 local');
  const w = D.fromRfc3339('2026-01-12T15:30:00+00:00', 'Europe/London');
  eq([w.date, w.minutes], ['2026-01-12', 930], 'Europe/London winter: 15:30Z (BST0) → 15:30 local');
  const ny = D.fromRfc3339('2026-07-12T09:30:00-04:00', 'America/New_York');
  eq([ny.date, ny.minutes], ['2026-07-12', 570], 'America/New_York summer 09:30-04:00 → 09:30');
  const u = D.fromRfc3339('2026-09-12T23:30:00Z', 'UTC');
  eq([u.date, u.minutes], ['2026-09-12', 1410], 'UTC zone');
  const mid = D.fromRfc3339('2026-09-13T00:45:00+01:00', 'Europe/London');
  eq([mid.date, mid.minutes], ['2026-09-13', 45], 'cross-midnight event: next-day 00:45 → 00:45 on the 13th');
}

/* ---------- malformed provider timestamps are rejected safely ---------- */
{
  for (const bad of [
    '2026-13-01T10:00:00Z', '2026-02-30T10:00:00Z', '2026-00-10T10:00:00Z',
    '2026-09-12T24:00:00Z', '2026-09-12T12:60:00Z', '2026-09-12T12:30:60Z',
    '2026-09-12T12:30:00+24:00', '2026-09-12T12:30:00+01:60',
    '2026/09/12T12:30:00Z', '2026-09-12 12:30:00Z'
  ]) {
    eq(D.parseRfc3339(bad), null, `reject malformed provider timestamp: ${bad}`);
    eq(D.fromRfc3339(bad, 'Europe/London'), null, `malformed timestamp cannot reach timezone conversion: ${bad}`);
  }
  eq(D.parseRfc3339('2024-02-29T23:59:59Z').date, '2024-02-29', 'valid leap-day timestamp remains accepted');
}

/* ---------- timed: Solstice wall → RFC3339 (DST-correct offset) ---------- */
{
  eq(D.toRfc3339('2026-07-12', 930, 'Europe/London'), '2026-07-12T15:30:00+01:00', 'summer offset +01:00');
  eq(D.toRfc3339('2026-01-12', 930, 'Europe/London'), '2026-01-12T15:30:00Z', 'winter offset +00:00 (as Z)');
  eq(D.toRfc3339('2026-07-12', 930, 'America/New_York'), '2026-07-12T15:30:00-04:00', 'New York summer -04:00');
  eq(D.toRfc3339('2026-01-12', 930, 'America/New_York'), '2026-01-12T15:30:00-05:00', 'New York winter -05:00');
  eq(D.toRfc3339('2026-09-12', 930, 'UTC'), '2026-09-12T15:30:00Z', 'UTC → Z');
}

/* ---------- no hour drift across repeated sync (§6 invariant) ---------- */
{
  for (const [tz, date] of [['Europe/London', '2026-07-12'], ['Europe/London', '2026-01-12'],
    ['America/New_York', '2026-03-07'], ['America/New_York', '2026-03-09'],
    ['UTC', '2026-09-12'], ['Australia/Lord_Howe', '2026-04-05']]) {
    const a = D.toRfc3339(date, 930, tz);
    const back = D.fromRfc3339(a, tz);
    eq([back.date, back.minutes], [date, 930], `no drift: ${tz} ${date}`);
    eq(D.toRfc3339(back.date, back.minutes, tz), a, `byte-stable second export: ${tz} ${date}`);
  }
}

/* ---------- DST transition weekend (US spring forward 2026-03-08) ---------- */
{
  const instant = D.wallToInstant('2026-03-08', 150, 'America/New_York');
  ok(Number.isFinite(instant), 'nonexistent wall time resolves to a finite instant');
  const back = D.fromRfc3339(D.toRfc3339('2026-03-08', 150, 'America/New_York'), 'America/New_York');
  eq(back.date, '2026-03-08', 'gap time stays on the transition date');
  ok(back.minutes >= 90 && back.minutes <= 210, 'gap time normalizes within the transition hour');
  eq(D.fromRfc3339(D.toRfc3339(back.date, back.minutes, 'America/New_York'), 'America/New_York').minutes, back.minutes,
    'normalized gap time is stable under repeated sync');
  eq(D.toRfc3339('2026-03-08', 180, 'America/New_York').slice(-6), '-04:00', 'post-transition offset is -04:00');
  eq(D.toRfc3339('2026-03-08', 60, 'America/New_York').slice(-6), '-05:00', 'pre-transition offset is -05:00');
}

/* ---------- timedToLocalFields: end across midnight ---------- */
{
  const f = D.timedToLocalFields('2026-09-12T23:00:00+01:00', '2026-09-13T01:00:00+01:00', 'Europe/London');
  eq([f.date, f.start, f.end, f.enddate], ['2026-09-12', 1380, 60, '2026-09-13'], 'cross-midnight: end lands on the next date');
  const f2 = D.timedToLocalFields('2026-09-12T10:00:00+01:00', '2026-09-12T11:00:00+01:00', 'Europe/London');
  eq([f2.date, f2.start, f2.end], ['2026-09-12', 600, 660], 'same-day event, enddate null');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

'use strict';
require('fake-indexeddb/auto');
/* §7/§8 recurrence translation: node tests/sync-recurrence.js
   Round trips Google → Solstice → Google and Microsoft → Solstice →
   Microsoft asserting SEMANTIC equivalence (same occurrence set over a
   3-year window), plus lossless-preserve behavior for unmappable rules. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'sync-dates.js', 'sync-recurrence.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Recur = globalThis.Recur, SR = globalThis.SyncRecurrence;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* semantic equivalence: expand both representations over a 3-year window */
function occurrenceSet(recur, date, start) {
  const probe = { id: 'x', title: 'x', date, start: start || 540, end: (start || 540) + 30, recur };
  const out = new Set();
  for (const o of Recur.expand(probe, U.addDays(U.today(), -400), U.addDays(U.today(), 700))) {
    out.add(o && o.date ? o.date : o);
  }
  return out;
}
function sameOccurrences(recurA, recurB, date, start, label) {
  eq(occurrenceSet(recurB, date, start), occurrenceSet(recurA, date, start), label);
}

const start = '2026-09-12';

/* ---------- §8 Google round trips ---------- */
{
  const cases = [
    ['daily', { freq: 'D', interval: 1 }],
    ['daily interval 3', { freq: 'D', interval: 3 }],
    ['weekly', { freq: 'W', interval: 1, byday: ['MO'] }],
    ['weekdays', { freq: 'W', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'] }],
    ['weekly byday two', { freq: 'W', interval: 2, byday: ['TU', 'FR'] }],
    ['monthly bymonthday', { freq: 'M', interval: 1, bymonthday: [12] }],
    ['yearly', { freq: 'Y', interval: 1, bymonth: [9], bymonthday: [12] }],
    ['finite count', { freq: 'W', interval: 1, byday: ['MO'], count: 6 }],
    ['until date', { freq: 'D', interval: 1, until: { date: '2026-12-31' } }]
  ];
  for (const [name, recur] of cases) {
    const ev = { id: 'e', title: 'R', date: start, start: 540, end: 570, recur };
    const rows = SR.solsticeToGoogle(ev);
    ok(rows && rows.some(r => /^RRULE:/.test(r)), `google export produces RRULE (${name})`);
    const back = SR.googleMasterToSolstice({ recurrence: rows, start: { date: start } });
    ok(!back.providerOwned, `google round trip is lossless (${name})`);
    sameOccurrences(recur, back.recur, start, 540, `google occurrence set preserved: ${name}`);
  }
  // exdates ride along
  const ev = { id: 'e', title: 'R', date: start, start: 540, end: 570, recur: { freq: 'D', interval: 1 }, exdates: ['2026-09-13', '2026-09-15'] };
  const rows = SR.solsticeToGoogle(ev);
  ok(rows.some(r => /^EXDATE:20260913/.test(r)), 'EXDATE rows exported');
  const back = SR.googleMasterToSolstice({ recurrence: rows, start: { date: start } });
  eq((back.exdates || []).sort(), ['2026-09-13', '2026-09-15'], 'EXDATE rows imported back as exdates');
  ok(back.recur, 'master still parsed with recur');
}

/* ---------- §8 Microsoft round trips ---------- */
{
  const cases = [
    ['daily', { recur: { freq: 'D', interval: 2 } }, { type: 'daily', interval: 2 }],
    ['weekly two days', { recur: { freq: 'W', interval: 1, byday: ['TU', 'FR'] } }, { type: 'weekly', interval: 1, daysOfWeek: ['Tuesday', 'Friday'] }],
    ['weekdays', { recur: { freq: 'W', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'] } }, { type: 'weekly', interval: 1, daysOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] }],
    ['absolute monthly', { recur: { freq: 'M', interval: 3, bymonthday: [15] } }, { type: 'absoluteMonthly', interval: 3, dayOfMonth: 15 }],
    ['relative monthly 3rd Fri', { recur: { freq: 'M', interval: 1, byday: ['3FR'] } }, { type: 'relativeMonthly', interval: 1, index: 'third', daysOfWeek: ['Friday'] }],
    ['last Monday monthly', { recur: { freq: 'M', interval: 2, byday: ['-1MO'] } }, { type: 'relativeMonthly', interval: 2, index: 'last', daysOfWeek: ['Monday'] }],
    ['absolute yearly', { recur: { freq: 'Y', interval: 1, bymonth: [9], bymonthday: [12] } }, { type: 'absoluteYearly', interval: 1, month: 9, dayOfMonth: 12 }]
  ];
  for (const [name, sol, graph] of cases) {
    const ev = { id: 'e', title: 'R', date: start, start: 540, end: 570, recur: sol.recur };
    const out = SR.solsticeToGraph(ev);
    const back = SR.graphToSolstice(out);
    ok(!back.providerOwned, `graph round trip lossless (${name})`);
    sameOccurrences(sol.recur, back.recur, start, 540, `graph occurrence set preserved: ${name}`);
  }
  // numbered range → count; endDate range → until
  const evC = { id: 'e', title: 'R', date: start, start: 540, end: 570, recur: { freq: 'D', interval: 1 } };
  let g = SR.solsticeToGraph({ ...evC, recur: { freq: 'W', interval: 1, byday: ['MO'], count: 6 } });
  eq(g.range.type, 'numbered', 'count → numbered range');
  eq(SR.graphToSolstice(g).recur.count, 6, 'count round trips');
  g = SR.solsticeToGraph({ ...evC, recur: { freq: 'D', interval: 1, until: { date: '2026-12-31' } } });
  eq(g.range.type, 'endDate', 'until → endDate range');
  eq(SR.graphToSolstice(g).recur.until, { date: '2026-12-31' }, 'until round trips');
}

/* ---------- §7 lossless-preserve rule ---------- */
{
  // weekly-byday from Graph without daysOfWeek must NOT be silently simplified
  const res = SR.graphToSolstice({ type: 'weekly', interval: 1, daysOfWeek: [] });
  ok(res.providerOwned, 'unmappable Graph pattern flagged providerOwned');
  ok(res.reason, 'reason provided for the caller to keep the raw payload');
  // Graph-only relative-yearly etc. — unsupported type flagged, not guessed
  ok(SR.graphToSolstice({ type: 'relativeYearly', interval: 1, month: 3, index: 'first', daysOfWeek: ['Monday'] }).providerOwned,
    'relativeYearly flagged providerOwned (Solstice has no ordinal-yearly model)');
}

/* ---------- §9 series ownership classification ---------- */
{
  eq(SR.googleMasterToSolstice({ recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'], start: { date: start } }).kind, 'master', 'recurrence rows → master');
  eq(SR.googleMasterToSolstice({ recurringEventId: 'm1', originalStart: { dateTime: '2026-09-14T09:00:00Z' }, start: { dateTime: '2026-09-14T10:00:00Z' } }),
    { kind: 'exception', originalDate: '2026-09-14' }, 'recurringEventId + originalStart → exception with slot date');
  eq(SR.googleMasterToSolstice({ start: { date: start } }).kind, 'standalone', 'no recurrence → standalone');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

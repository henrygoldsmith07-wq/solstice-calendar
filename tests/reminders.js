'use strict';
/* Reminder engine tests: node tests/reminders.js — pure logic only. */

require('../js/util.js');
require('../js/tz.js');
require('../js/nlp.js');
require('../js/reminders.js');
const U = globalThis.U, Reminders = globalThis.Reminders;

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const TODAY = U.today();
function occ(date, startMin, reminderMin, keySuffix = '') {
  return { key: 'k' + date + '|' + startMin + keySuffix, title: 'e', date,
    start: startMin, reminder: reminderMin, enddate: date };
}

const base = [occ(TODAY, 540, 15)];

{
  const now = new Date(TODAY + 'T08:44:30');
  const r = Reminders.computeDue(base, now, new Set());
  eq(r.due.length, 0, 'not yet due');
  ok(r.nextAt && r.nextAt.getTime() === new Date(TODAY + 'T08:45:00').getTime(),
    'nextAt is exact fire instant');
}
{
  const now = new Date(TODAY + 'T08:59:00');
  const { due } = Reminders.computeDue(base, now, new Set());
  eq(due.map(d => d.key), [`${base[0].key}|15`], 'late-but-before-start → due now');
}
{
  const fired = new Set([`${base[0].key}|15`]);
  const { due } = Reminders.computeDue(base, new Date(TODAY + 'T08:59:00'), fired);
  eq(due.length, 0, 'fired set suppresses duplicates');
}
{
  const duplicate = { ...base[0] };
  const r = Reminders.computeDue([base[0], duplicate], new Date(TODAY + 'T08:59:00'), new Set());
  eq(r.due.map(d => d.key), [`${base[0].key}|15`],
    'duplicate occurrence rows produce only one due reminder per tick');
}
{
  // missed: fire moment passed AND start passed within grace
  const now = new Date(TODAY + 'T09:40:00'); // 40 min past start
  const { due, missed } = Reminders.computeDue(base, now, new Set());
  eq(due.length, 0, 'after start → not in due');
  eq(missed.map(m => m.key), [`${base[0].key}|15`], 'within grace → reported missed');
}
{
  const now = new Date(TODAY + 'T20:00:00');
  const r = Reminders.computeDue(base, now, new Set());
  eq([r.due.length, r.missed.length], [0, 0], 'stale ignored');
  eq(r.stale.length, 1, 'stale key returned for persistence');
}
{
  const occs = [{ key: 'x1', title: 'allday', date: TODAY, start: null, reminder: 10 },
                { key: 'x2', title: 'none', date: TODAY, start: 600, reminder: null }];
  const r = Reminders.computeDue(occs, new Date(TODAY + 'T08:00'), new Set());
  eq([r.due.length, r.missed.length], [0, 0], 'all-day & reminder-less skipped');
}
{
  const occs = [occ(TODAY, 18 * 60, 60), occ(TODAY, 12 * 60, 30)];
  const r = Reminders.computeDue(occs, new Date(TODAY + 'T10:00:00'), new Set());
  const want = new Date(TODAY + 'T11:30:00').getTime();
  ok(r.nextAt && r.nextAt.getTime() === want, 'nextAt picks earliest pending reminder');
}
{
  // Legacy/imported corruption must not produce Invalid Date arithmetic or
  // stale markers that permanently suppress a repaired reminder later.
  const bad = [
    occ(TODAY, 540, 'not-a-number', 'bad-reminder'),
    occ(TODAY, 540, -15, 'negative-reminder'),
    occ(TODAY, 'bad-start', 15, 'bad-start'),
    occ('not-a-date', 540, 15, 'bad-date')
  ];
  const r = Reminders.computeDue(bad, new Date(TODAY + 'T20:00:00'), new Set());
  eq([r.due.length, r.missed.length, r.stale.length], [0, 0, 0],
    'invalid persisted reminder data is ignored without being marked fired');
  eq(r.nextAt, null, 'invalid persisted reminder data cannot poison next wake-up');
}
{
  // Numeric strings from old/imported records remain compatible.
  const legacy = [occ(TODAY, '540', '15', 'legacy')];
  const r = Reminders.computeDue(legacy, new Date(TODAY + 'T08:59:00'), new Set());
  eq(r.due.length, 1, 'finite numeric-string reminder data remains supported');
}

/* IANA-zoned event: 09:00 New York in June = 13:00Z; 15m reminder = 12:45Z */
{
  const zoned = [{
    key: 'ny-zone', title: 'NY event', date: '2026-06-15',
    start: 9 * 60, reminder: 15, enddate: '2026-06-15',
    ev: { tz: 'America/New_York' }
  }];
  const before = Reminders.computeDue(zoned, new Date('2026-06-15T12:44:00Z'), new Set());
  eq(before.due.length, 0, 'zoned reminder is not due before the event-zone fire instant');
  ok(before.nextAt && before.nextAt.toISOString() === '2026-06-15T12:45:00.000Z',
    'zoned reminder nextAt is derived from the event timezone');

  const due = Reminders.computeDue(zoned, new Date('2026-06-15T12:59:00Z'), new Set());
  eq(due.due.map(x => x.key), ['ny-zone|15'],
    'zoned reminder fires before the event-zone start, independent of device zone');

  const missed = Reminders.computeDue(zoned, new Date('2026-06-15T13:20:00Z'), new Set());
  eq(missed.missed.map(x => x.key), ['ny-zone|15'],
    'zoned event enters missed-grace after its true absolute start');
}

/* adapter availability without a Tauri shell */
ok(Reminders._tauriAvailable() === false, 'no Tauri → web notification channel');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

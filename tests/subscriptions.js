'use strict';
/* Subscription tests: node tests/subscriptions.js
   ICS fetch is mocked; parsing, import, refresh, 304, deletion,
   read-only guards and the undo integration are real. */

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js', 'planning.js','idb.js','holidays.js', 'store.js','ics.js','subscriptions.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Subs = globalThis.Subs, ICS = globalThis.ICS,
      Recur = globalThis.Recur;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

const TODAY = U.today();

const FEED_V1 = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN',
  'BEGIN:VEVENT',
  'UID:fix-1@a', 'DTSTART:20260901T090000', 'DTEND:20260901T094500',
  'SUMMARY:Timetable Maths', 'LOCATION:Room 12',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=8',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:fix-2@a', 'DTSTART;VALUE=DATE:20261005',
  'SUMMARY:Fixture: Football vs Rivals',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

const FEED_V2 = FEED_V1.replace('COUNT=8', 'COUNT=4')
  .replace('SUMMARY:Timetable Maths', 'SUMMARY:Timetable Maths (moved)');

(async () => {
await Store.ready;

/* mock network */
let responses = [];
let calls = [];
Subs._setFetch(async (url, init) => {
  calls.push({ url, headers: init.headers || {} });
  const r = responses.shift();
  if (!r) throw new Error('no canned response');
  if (r.throw) throw r.throw;
  return { ok: true, status: r.status || 200,
    headers: { get: h => (h.toLowerCase() === 'etag' ? r.etag : null) },
    text: async () => r.text };
});

/* ---------------- add + first sync ---------------- */

{
  responses.push({ text: FEED_V1, etag: 'W/"v1"' });
  const s = Store.addSub({ name: 'School timetable', url: 'https://school.example/ics',
    color: '#123456', refreshMinutes: 60 });
  ok(s.id && s.url.startsWith('https://'), 'add: normalized');
  const r = await Subs.syncOne(Store.getSub(s.id));
  ok(r.ok && r.count === 2, 'first sync imports 2 feed events (expansion at read time)');
  eq(Store.getSub(s.id).etag, 'W/"v1"', 'first sync stores etag');

  const calId = Store.subCalId(s.id);
  const evs = Store.events().filter(e => e.subId === s.id);
  eq(evs.length, 2, 'events tagged to subscription');
  ok(evs.every(e => e.calId === calId), 'events carry sub calendar id');
  ok(evs.some(e => e.title === 'Fixture: Football vs Rivals' && e.start == null),
    'all-day fixture imported as all-day');
  // read-only calendar visible in list
  ok(Store.allCals().some(c => c.id === calId && c.readOnly), 'sub calendar registered read-only');
}

/* ---------------- refresh replaces the set ---------------- */

{
  const s = Store.getSubs()[0];
  responses.push({ text: FEED_V2 });
  await Subs.syncOne(s);
  const evs = Store.events().filter(e => e.subId === s.id);
  eq(evs.length, 2, 'refresh: replaced set (2 feed events)');
  ok(evs.some(e => e.title.includes('(moved)')), 'refresh: new titles present');
  // expansion shrinks: weekly COUNT=8 -> COUNT=4
  const mathsRow = evs.find(e => e.recur);
  const expanded = Recur.expand(mathsRow.recur, mathsRow.date, '2026-09-01', '2026-10-31');
  eq(expanded.length, 4, 'refresh: shrunk series expands to 4 occurrences');
}

/* ---------------- 304 unchanged ---------------- */

{
  const s = Store.getSubs()[0];
  responses.push({ status: 304 });
  const before = JSON.stringify(Store.events().map(e => e.id));
  const r = await Subs.syncOne(s);
  ok(r.unchanged, '304 reported unchanged');
  eq(JSON.stringify(Store.events().map(e => e.id)), before, '304 leaves events untouched');
}

/* ---------------- due calculation ---------------- */

{
  const now = Date.now();
  const subs = [
    { id: 'a', enabled: true, refreshMinutes: 15, lastFetched: now - 20 * 60000 },
    { id: 'b', enabled: true, refreshMinutes: 1440, lastFetched: now - 60000 },
    { id: 'c', enabled: false, refreshMinutes: 15, lastFetched: 0 },
    { id: 'd', enabled: true, refreshMinutes: 0, lastFetched: 0 } // manual
  ];
  eq(Subs.due(subs, now).map(s => s.id), ['a'], 'due: only elapsed intervals, enabled, non-manual');
}

/* ---------------- remove cascades ---------------- */

{
  const s = Store.getSubs()[0];
  const nEvents = Store.events().length;
  Store.removeSub(s.id);
  ok(!Store.events().some(e => e.subId === s.id), 'remove: imported events deleted');
  ok(Store.events().length < nEvents, 'remove: event count dropped');
  ok(!Store.allCals().some(c => c.id === Store.subCalId(s.id)), 'remove: sub calendar gone');
}

/* ---------------- last writable calendar guard ---------------- */

{
  const writable = Store.cals().filter(c => !c.readOnly && !c.system);
  for (const c of writable.slice(1)) Store.deleteCal(c.id);
  const last = Store.cals().find(c => !c.readOnly && !c.system);
  ok(!!last, 'at least one writable calendar remains before final-delete test');
  const before = Store.cals().map(c => c.id);
  Store.deleteCal(last.id);
  eq(Store.cals().map(c => c.id), before,
    'deleteCal refuses to remove the final writable local calendar');
}

/* ---------------- missing subscription calendar self-repairs ---------------- */

{
  responses.unshift({ text: FEED_V1 });
  const s = Store.addSub({ name: 'Repair feed', url: 'https://repair.example/f.ics', refreshMinutes: 0 });
  await Subs.syncOne(Store.getSub(s.id));
  const calId = Store.subCalId(s.id);
  const idx = Store.cals().findIndex(c => c.id === calId);
  ok(idx >= 0, 'repair fixture starts with subscription calendar');
  Store.cals().splice(idx, 1); // emulate legacy/broken state from an older build
  eq(Store.calById(calId), undefined, 'legacy fixture calendar row removed');

  responses.unshift({ text: FEED_V2 });
  await Subs.syncOne(Store.getSub(s.id));
  const repaired = Store.calById(calId);
  ok(repaired && repaired.readOnly && repaired.system,
    'subscription refresh recreates a missing read-only calendar');
  ok(Store.events().filter(e => e.subId === s.id).every(e => e.calId === calId),
    'repaired refresh attaches imported events to the recreated calendar');
  Store.removeSub(s.id);
}

/* ---------------- read-only guards ---------------- */

{
  responses.unshift({ text: FEED_V1 });
  const s = Store.addSub({ name: 'Fixtures feed', url: 'https://x.example/f.ics', refreshMinutes: 0 });
  await Subs.syncOne(Store.getSub(s.id));
  const ev = Store.events().find(e => e.subId === s.id);
  ok(Store.isReadOnlyEvent(ev.id), 'read-only flag detected on subscribed event');
  ok(Store.isReadOnlyCal(ev.calId), 'read-only calendar detected');
  const calBefore = JSON.parse(JSON.stringify(Store.calById(ev.calId)));
  const eventIdsBefore = Store.events().filter(e => e.subId === s.id).map(e => e.id).sort();
  Store.updateCal(ev.calId, { name: 'Should not rename', color: '#ffffff' });
  eq(Store.calById(ev.calId), calBefore, 'generic calendar edit cannot mutate subscription calendar');
  Store.deleteCal(ev.calId);
  eq(Store.calById(ev.calId), calBefore, 'generic calendar delete cannot remove subscription calendar');
  eq(Store.events().filter(e => e.subId === s.id).map(e => e.id).sort(), eventIdsBefore,
    'blocked generic calendar delete preserves subscription events');
  const before = JSON.parse(JSON.stringify(ev));
  Store.applyChanges([{ kind: 'event_move', eventId: ev.id, scope: 'all',
    from: {}, to: { date: ev.date, start: 720, end: 780 } }]);
  eq(Store.findEvent(ev.id), before, 'proposal move cannot mutate a subscribed event');
  Store.applyChanges([{ kind: 'event_exdate', eventId: ev.id, date: ev.date }]);
  eq(Store.findEvent(ev.id), before, 'proposal occurrence deletion cannot mutate a subscribed series');
  Store.applyChanges([{ kind: 'event_delete', eventId: ev.id }]);
  eq(Store.findEvent(ev.id), before, 'proposal delete cannot remove a subscribed event');
  // guard helper exists for views wiring
  ok(typeof Store.isReadOnlyEvent === 'function', 'guard API exported');
}

/* ---------------- duplicate UIDs must not collide on one id ---------------- */

{
  const duplicateFeed = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN',
    'BEGIN:VEVENT', 'UID:dup@a', 'DTSTART:20260901T090000', 'DTEND:20260901T094500',
    'SUMMARY:First', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:dup@a', 'DTSTART:20260902T090000', 'DTEND:20260902T094500',
    'SUMMARY:Second', 'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  responses.unshift({ text: duplicateFeed });
  const s = Store.addSub({ name: 'Duplicate UIDs', url: 'https://x.example/dup.ics', refreshMinutes: 0 });
  const r = await Subs.syncOne(Store.getSub(s.id));
  const evs = Store.events().filter(e => e.subId === s.id);
  ok(r.ok, 'duplicate-UID feed still syncs');
  eq(evs.length, 2, 'both feed events are kept');
  eq(new Set(evs.map(e => e.id)).size, 2, 'each imported event gets a distinct id');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

'use strict';
require('fake-indexeddb/auto');
/* Recurrence & timezone hardening tests: node tests/recurrence.js
   Covers RRULE parse/serialize/expand (BYDAY ordinals, BYMONTHDAY,
   BYMONTH, WKST, BYSETPOS, COUNT/UNTIL), IANA timezone math (DST gaps,
   ambiguous hours), DST-safe recurrence, Google/Apple/Outlook ICS
   fixtures, randomized property tests against a brute-force reference,
   and expansion performance smoke tests. */

require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/ics.js');
const U = globalThis.U, TZ = globalThis.TZ, Recur = globalThis.Recur,
      Store = globalThis.Store, ICS = globalThis.ICS;

(async () => {
await Store.ready;


let pass = 0, fail = 0;
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual(a[k], b[k]));
}
function eq(actual, expected, label) {
  if (deepEqual(actual, expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected: ${JSON.stringify(expected)}\n   actual:   ${JSON.stringify(actual)}`);
  }
}
const ok = (cond, label) => { if (cond) pass++; else { fail++; console.error(`✗ ${label}`); } };
const p2r = n => String(n).padStart(2, '0');

/* ---------------- RRULE parse / serialize ---------------- */

{
  const r = Recur.parse('FREQ=MONTHLY;INTERVAL=2;BYDAY=-1FR;BYMONTHDAY=31;BYMONTH=1,7;WKST=SU;BYSETPOS=-1;COUNT=4');
  eq(r.freq, 'M', 'parse freq');
  eq([r.interval, r.count], [2, 4], 'parse interval/count');
  eq(r.byday, ['-1FR'], 'parse ordinal byday preserved');
  eq(r.bymonthday, [31], 'parse bymonthday');
  eq(r.bymonth, [1, 7], 'parse bymonth list');
  eq(r.wkst, 'SU', 'parse wkst');
  eq(r.bysetpos, [-1], 'parse bysetpos');

  const s = Recur.serialize(r);
  const back = Recur.parse(s);
  ok(deepEqual(back, r), 'serialize→parse round-trip: ' + s);

  eq(Recur.serialize({ freq: 'W', interval: 1 }), 'FREQ=WEEKLY', 'minimal serialize');
  ok(Recur.parse('FREQ=SECONDLY') === null || ['S', 'T', 'H'].includes(Recur.parse('FREQ=SECONDLY').freq) === false,
    'sub-daily freq not silently mapped to a day-based letter');
  ok(Recur.parse('FREQ=NOPE') === null, 'invalid freq rejected');
  eq(Recur.parse('FREQ=DAILY;UNTIL=20260305T080000Z').until.utc != null, true, 'until Z parsed as absolute');
  eq(Recur.parse('FREQ=DAILY;UNTIL=20260305').until.date, '2026-03-05', 'until date parsed');
  eq(Recur.parse('FREQ=DAILY;UNTIL=20260305T235900').until.min, 1439, 'until floating datetime parsed');
}

/* ---------------- expansion semantics ---------------- */

const datesOf = (ruleStr, anchor, from, to) =>
  Recur.expand(Recur.parse(ruleStr), anchor, from, to);

eq(datesOf('FREQ=MONTHLY;BYDAY=-1FR', '2026-01-01', '2026-01-01', '2026-04-30'),
  ['2026-01-30', '2026-02-27', '2026-03-27', '2026-04-24'], 'monthly last Friday (-1FR)');
eq(datesOf('FREQ=MONTHLY;BYDAY=2TU', '2026-01-01', '2026-01-01', '2026-03-31'),
  ['2026-01-13', '2026-02-10', '2026-03-10'], 'monthly 2nd Tuesday (2TU)');
eq(datesOf('FREQ=MONTHLY;BYMONTHDAY=-1', '2026-01-15', '2026-01-01', '2026-04-30'),
  ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'], 'monthly last day (bymonthday -1)');
eq(datesOf('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', '2026-01-01', '2026-01-01', '2032-12-31'),
  ['2028-02-29', '2032-02-29'], 'yearly Feb 29 via bymonth+bymonthday');
eq(datesOf('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH', '2026-01-01', '2026-01-01', '2026-01-31'),
  // anchor Thu Jan 1 2026; WKST=MO default → weeks of Dec29 & Jan12 & Jan26
  ['2026-01-01', '2026-01-13', '2026-01-15', '2026-01-27', '2026-01-29'], 'biweekly TU/TH respects WKST=MO week parity');
eq(datesOf('FREQ=DAILY;BYDAY=MO,WE,FR', '2026-01-01', '2026-01-01', '2026-01-11'),
  ['2026-01-02', '2026-01-05', '2026-01-07', '2026-01-09'], 'daily limited by BYDAY');
eq(datesOf('FREQ=DAILY;BYMONTH=1,3', '2026-01-30', '2026-01-01', '2026-04-15'),
  ['2026-01-30', '2026-01-31',
   ...Array.from({ length: 31 }, (_, i) => `2026-03-${p2r(i + 1)}`)],
  'daily limited by BYMONTH');
eq(datesOf('FREQ=MONTHLY;BYSETPOS=-1;BYDAY=MO,TU,WE,TH,FR', '2026-01-01', '2026-01-01', '2026-03-31'),
  ['2026-01-30', '2026-02-27', '2026-03-31'], 'bysetpos -1 over weekday set = last weekday');
eq(datesOf('FREQ=MONTHLY', '2026-01-31', '2026-01-01', '2026-04-30'),
  ['2026-01-31', '2026-03-31'], 'monthly anchor-day fallback skips short months');

// COUNT counts from series start even when the window starts later
eq(datesOf('FREQ=DAILY;COUNT=5', '2026-01-01', '2026-01-10', '2026-01-31'), [], 'count exhausted before window');
eq(datesOf('FREQ=DAILY;COUNT=12', '2026-01-01', '2026-01-10', '2026-01-31'),
  ['2026-01-10', '2026-01-11', '2026-01-12'], 'count spans window boundary');

// UNTIL as absolute instant resolved against event zone (inclusive equality)
{
  const rule = Recur.parse('FREQ=DAILY;UNTIL=' + TZ.toUtcCompact(Date.UTC(2026, 2, 7, 15, 0, 0)));
  const out = Recur.expand(rule, '2026-03-01', '2026-03-01', '2026-03-31', { tz: 'America/New_York', startMin: 600 });
  // 10:00 NY = 15:00Z while EST; Mar 7 15:00Z == UNTIL → included; Mar 8 onward excluded
  eq(out, ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07'],
    'UNTIL Z bounds occurrences by absolute instant');
}

// exdate/rdate stay out of the engine; Store merges them (tested below)

/* ---------------- timezone math ---------------- */

{
  // Fixed-offset zone
  eq(TZ.offsetAt(Date.UTC(2026, 5, 1), 'Asia/Tokyo'), 540, 'Tokyo +9h no DST');
  eq(TZ.offsetAt(Date.UTC(2026, 0, 15, 12, 0, 0), 'America/New_York'), -300, 'NY EST in January');
  eq(TZ.offsetAt(Date.UTC(2026, 6, 15, 12, 0, 0), 'America/New_York'), -240, 'NY EDT in July');

  // wall → utc → wall round-trip away from transitions
  const w = { ymd: '2026-06-15', min: 600 };
  const inst = TZ.wallToUtc(w.ymd, w.min, 'Europe/Berlin');
  eq(TZ.utcToWall(inst, 'Europe/Berlin'), w, 'wall↔utc round trip Berlin');

  // spring-forward gap: 02:30 doesn't exist in NY on 2026-03-08 → jumps to 03:30 EDT
  const gapInst = TZ.wallToUtc('2026-03-08', 150, 'America/New_York');
  eq(gapInst, Date.UTC(2026, 2, 8, 7, 30), 'gap wall time maps past the jump');
  eq(TZ.utcToWall(gapInst, 'America/New_York').min, 210, 'gap resolution wall clock = 03:30');
  eq(TZ.offsetAt(gapInst, 'America/New_York'), -240, 'gap resolution lands in EDT');

  // fall-back ambiguity: 01:30 happens twice on 2026-11-01 → earlier instant chosen
  const ambInst = TZ.wallToUtc('2026-11-01', 90, 'America/New_York');
  eq(ambInst, Date.UTC(2026, 10, 1, 5, 30), 'ambiguous wall time picks first occurrence (EDT)');
  ok(TZ.isValidZone('America/New_York') && !TZ.isValidZone('Not/A_Zone'), 'zone validation');

  ok(TZ.vtimezone('Asia/Tokyo', 2026).includes('BEGIN:STANDARD'), 'fixed zone → single STANDARD block');
  const nyVtz = TZ.vtimezone('America/New_York', 2026);
  ok(nyVtz.includes('BEGIN:DAYLIGHT') && nyVtz.includes('BEGIN:STANDARD'), 'DST zone → both blocks');
  ok(nyVtz.some(l => /^RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU$/.test(l)), 'US spring rule derived');
  ok(nyVtz.some(l => /^TZOFFSETFROM:-0500$/.test(l) || /^TZOFFSETTO:-0400$/.test(l)), 'offset labels present');
}

/* ---------------- DST-safe recurrence (Store level) ---------------- */

{
  const TESTCAL = Store.addCal('TzTest', '#123456');
  const addEv = o => {
    const ev = Object.assign({
      id: U.uid(), uid: U.uid(), calId: TESTCAL.id, title: 'TZX', location: '', notes: '',
      date: null, enddate: null, start: null, end: null, recur: null,
      exdates: [], overrides: {}, reminder: null
    }, o);
    Store.events().push(Store.normalize(ev));
    return ev;
  };
  // Daily 09:00 America/New_York spanning the 2026 spring-forward night:
  // wall clock stays 09:00; UTC instant moves 14:00Z → 13:00Z.
  const ev = addEv({
    title: 'Daily NY', tz: 'America/New_York', date: '2026-03-06',
    start: 540, end: 600, recur: { freq: 'D', interval: 1 }
  });
  const slots = Store.expand('2026-03-06', '2026-03-10', { all: true })
    .filter(o => o.title === 'Daily NY');
  eq(slots.map(o => o.date), ['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10'],
    'recurrence crosses DST gap without losing or duplicating days');
  const insts = slots.map(o => TZ.wallToUtc(o.date, o.start, ev.tz));
  eq(insts.map(i => TZ.offsetAt(i, ev.tz)), [-300, -300, -240, -240, -240],
    'offset flips across transition; wall time stable');
  // Sunday 02:30 series hitting the nonexistent 02:30 on Mar 8 2026
  addEv({
    title: 'GapSlot', tz: 'America/New_York', date: '2026-03-01',
    start: 150, end: 210, recur: { freq: 'W', interval: 1, byday: ['SU'] }
  });
  const gapOcc = Store.expand('2026-03-08', '2026-03-08', { all: true }).find(o => o.title === 'GapSlot');
  ok(gapOcc && TZ.wallToUtc(gapOcc.date, gapOcc.start, 'America/New_York') >=
    TZ.wallToUtc('2026-03-08', 180, 'America/New_York'), 'occurrence in gap maps to valid instant');
}

/* ---------------- ICS compatibility fixtures ---------------- */

// Google Calendar export: VTIMEZONE + TZID + UNTIL Z + EXDATE
const GOOGLE_FIXTURE = [
  'BEGIN:VCALENDAR',
  'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  'VERSION:2.0',
  'CALSCALE:GREGORIAN',
  'METHOD:PUBLISH',
  'X-WR-CALNAME:Test Import',
  'BEGIN:VTIMEZONE',
  'TZID:America/New_York',
  'X-LIC-LOCATION:America/New_York',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'TZNAME:EDT',
  'DTSTART:19700308T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'TZNAME:EST',
  'DTSTART:19701101T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'DTSTART;TZID=America/New_York:20260302T090000',
  'DTEND;TZID=America/New_York:20260302T100000',
  'RRULE:FREQ=DAILY;COUNT=10;UNTIL=20260311T130000Z',
  'EXDATE;TZID=America/New_York:20260304T090000',
  'DTSTAMP:20260101T000000Z',
  'UID:gcal1@google.com',
  'SUMMARY:Standup (imported)',
  'LOCATION:Zoom',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Apple Calendar export: floating times + moved-occurrence override
const APPLE_FIXTURE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Apple Inc.//macOS 15.0//EN',
  'CALSCALE:GREGORIAN',
  'X-WR-CALNAME:From Mac',
  'BEGIN:VEVENT',
  'UID:apple-1@mac',
  'DTSTAMP:20260101T000000Z',
  'SUMMARY:Weekly review',
  'DTSTART:20260106T140000',
  'DTEND:20260106T150000',
  'RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=TU;COUNT=8',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:Event reminder',
  'TRIGGER:-PT10M',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:apple-1@mac',
  'RECURRENCE-ID:20260120T140000',
  'DTSTAMP:20260101T000000Z',
  'SUMMARY:Weekly review (moved)',
  'DTSTART:20260122T160000',
  'DTEND:20260122T170000',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');


/* Same legal series, but the detached exception appears before its master.
   RFC 5545 does not require VEVENT components to be ordered master-first. */
const REVERSED_OVERRIDE_FIXTURE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//ordering-test//EN',
  'BEGIN:VEVENT',
  'UID:reverse-1@test',
  'RECURRENCE-ID:20260414T090000',
  'DTSTART:20260415T110000',
  'DTEND:20260415T120000',
  'SUMMARY:Ordered later (moved)',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:reverse-1@test',
  'DTSTART:20260407T090000',
  'DTEND:20260407T100000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4',
  'SUMMARY:Ordered later',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

// Outlook export: custom-ish TZID naming + Microsoft props + RDATE
const OUTLOOK_FIXTURE = [
  'BEGIN:VCALENDAR',
  'PRODID:-//Microsoft Corporation//Outlook 16.0 MIMEDIR//EN',
  'VERSION:2.0',
  'METHOD:PUBLISH',
  'X-CALSTART:20260101T000000Z',
  'BEGIN:VTIMEZONE',
  'TZID:W. Europe Standard Time',
  'BEGIN:STANDARD',
  'DTSTART:16010101T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010101T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:outlook-1@ms',
  'X-MICROSOFT-CDO-BUSYSTATUS:BUSY',
  'CLASS:PUBLIC',
  'SUMMARY:Outlook sync',
  'DTSTART;TZID=W. Europe Standard Time:20260105T100000',
  'DTEND;TZID=W. Europe Standard Time:20260105T110000',
  'RRULE:FREQ=MONTHLY;BYDAY=1MO',
  'RDATE;VALUE=DATE:20260701',
  'EXDATE;TZID=W. Europe Standard Time:20260202T100000',
  'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');

{
  const FIXCAL = Store.addCal('Fixtures', '#336699');
  const addToStore = parsed => {
    for (const ev of parsed.events) {
      ev.calId = FIXCAL.id;
      Store.events().push(Store.normalize(ev));
    }
  };
  // Google fixture
  const res = ICS.parse(GOOGLE_FIXTURE);
  eq(res.events.length, 1, 'google: imported one event');
  const g = res.events[0];
  eq(g.tz, 'America/New_York', 'google: TZID captured');
  eq([g.date, g.start, g.end], ['2026-03-02', 540, 600], 'google: wall times kept under TZID');
  eq(g.exdates, ['2026-03-04'], 'google: EXDATE slot captured');
  ok(g.recur && g.recur.count === 10 && g.recur.until && g.recur.until.utc != null,
    'google: COUNT + UNTIL-Z preserved');
  addToStore(res);
  // expansion honors EXDATE + COUNT
  const slots = Store.expand('2026-03-01', '2026-03-31', { all: true })
    .filter(o => o.title === 'Standup (imported)').map(o => o.date);
  eq(slots.length, 9, 'google: exdate removes exactly one of ten');
  ok(!slots.includes('2026-03-04'), 'google: excluded date absent');

  // Apple fixture
  const ap = ICS.parse(APPLE_FIXTURE);
  addToStore(ap);
  const a = ap.events[0];
  eq([a.date, a.start], ['2026-01-06', 840], 'apple: floating times untouched');
  eq(a.reminder, 10, 'apple: VALARM trigger imported');
  eq(Object.keys(a.overrides)[0], '2026-01-20', 'apple: RECURRENCE-ID attached to parent');
  eq([a.overrides['2026-01-20'].date, a.overrides['2026-01-20'].start],
    ['2026-01-22', 960], 'apple: moved occurrence lands Thursday 16:00');

  // Detached exception before master must still attach to the series.
  const reversed = ICS.parse(REVERSED_OVERRIDE_FIXTURE);
  eq(reversed.events.length, 1, 'ics: exception-before-master imports as one series');
  const rev = reversed.events[0];
  eq(Object.keys(rev.overrides), ['2026-04-14'], 'ics: reversed exception attaches by RECURRENCE-ID');
  eq([rev.overrides['2026-04-14'].date, rev.overrides['2026-04-14'].start],
    ['2026-04-15', 660], 'ics: reversed moved exception keeps its new date/time');

  // Outlook fixture
  const ol = ICS.parse(OUTLOOK_FIXTURE);
  addToStore(ol);
  const o = ol.events[0];
  eq(o.recur.byday, ['1MO'], 'outlook: ordinal BYDAY survives import');
  eq(o.rdates, ['2026-07-01'], 'outlook: RDATE captured');
  eq(o.exdates, ['2026-02-02'], 'outlook: EXDATE captured');
  const oSlots = Store.expand('2026-01-01', '2026-12-31', { all: true })
    .filter(x => x.title === 'Outlook sync').map(x => x.date);
  eq(oSlots.slice(0, 4), ['2026-01-05', '2026-03-02', '2026-04-06', '2026-05-04'],
    'outlook: first-Monday monthly, February removed by EXDATE');
  ok(oSlots.includes('2026-07-01'), 'outlook: RDATE occurrence expands');
  ok(!oSlots.includes('2026-02-02'), 'outlook: EXDATE removes Feb occurrence');
  ok(oSlots.includes('2026-03-02'), 'outlook: first Monday of March correct');
}

{
  // Solstice export with a zoned recurring event: TZID param + VTIMEZONE emitted,
  // and the whole calendar round-trips through parse().
  const cal = Store.addCal('ExportTz', '#654321');
  const ev = Object.assign({
    id: 'ex-tz-1', uid: 'round-trip-uid', calId: cal.id, title: 'Berlin sync',
    location: '', notes: '', date: '2026-01-05', enddate: null,
    start: 600, end: 660, recur: { freq: 'M', interval: 1 }, exdates: [], rdates: [],
    overrides: {}, reminder: null, tz: 'Europe/Berlin'
  });
  Store.events().push(Store.normalize(ev));
  const str = ICS.exportString();
  ok(str.includes('DTSTART;TZID=Europe/Berlin:20260105T100000'), 'export: TZID param emitted');
  ok(str.includes('BEGIN:VTIMEZONE') && str.includes('TZID:Europe/Berlin'), 'export: VTIMEZONE emitted');
  ok(str.split('\r\n').every(l => l.length <= 75), 'export: folding respected');

  const back = ICS.parse(str);
  const rt = back.events.find(e => e.title === 'Berlin sync');
  ok(rt, 'round-trip: event found');
  eq([rt.date, rt.start, rt.end, rt.tz], ['2026-01-05', 600, 660, 'Europe/Berlin'],
    'round-trip: zone + wall time intact');
  eq(rt.recur.freq, 'M', 'round-trip: rrule intact');

  // EXDATE/RDATE round-trip on floating events too
  const ev2 = Object.assign({
    id: 'ex-rd-2', uid: 'rd-uid', calId: cal.id, title: 'RD/EX check', location: '', notes: '',
    date: '2026-02-02', enddate: null, start: null, end: null,
    recur: { freq: 'W', interval: 1, byday: ['MO'] }, exdates: ['2026-02-09'], rdates: ['2026-02-10'],
    overrides: {}, reminder: null
  });
  Store.events().push(Store.normalize(ev2));
  const back2 = ICS.parse(ICS.exportString()).events.find(e => e.title === 'RD/EX check');
  eq(back2.exdates, ['2026-02-09'], 'round-trip: exdate');
  eq(back2.rdates, ['2026-02-10'], 'round-trip: rdate');
}

{
  // Exported detached instances must identify the ORIGINAL recurrence slot,
  // not the moved occurrence's new wall time.
  const cal = Store.addCal('ExceptionExport', '#123456');
  const timed = {
    id: 'rid-timed', uid: 'rid-timed', calId: cal.id, title: 'Moved recurring timed',
    location: '', notes: '', date: '2026-04-07', enddate: null,
    start: 9 * 60, end: 10 * 60,
    recur: { freq: 'W', interval: 1, byday: ['TU'], count: 4 },
    exdates: [], rdates: [], reminder: null,
    overrides: {
      '2026-04-14': { date: '2026-04-15', start: 11 * 60, end: 12 * 60 }
    }
  };
  Store.events().push(Store.normalize(timed));

  const allDay = {
    id: 'rid-allday', uid: 'rid-allday', calId: cal.id, title: 'Moved recurring all-day',
    location: '', notes: '', date: '2026-05-04', enddate: null,
    start: null, end: null,
    recur: { freq: 'W', interval: 1, byday: ['MO'], count: 3 },
    exdates: [], rdates: [], reminder: null,
    overrides: {
      '2026-05-11': { date: '2026-05-11', start: 13 * 60, end: 14 * 60 }
    }
  };
  Store.events().push(Store.normalize(allDay));

  const out = ICS.exportString();
  ok(out.includes('RECURRENCE-ID:20260414T090000'),
    'export: moved timed exception keeps original recurrence time');
  ok(!out.includes('RECURRENCE-ID:20260414T110000'),
    'export: moved timed exception never uses override time as identity');
  ok(out.includes('RECURRENCE-ID;VALUE=DATE:20260511'),
    'export: timed override of all-day series keeps date-only recurrence identity');

  const roundTrip = ICS.parse(out);
  const timedBack = roundTrip.events.find(e => e.uid === 'rid-timed@solstice.local' || e.title === 'Moved recurring timed');
  ok(timedBack && timedBack.overrides['2026-04-14'],
    'round-trip: moved timed exception remains attached to its master');
  if (timedBack && timedBack.overrides['2026-04-14']) {
    eq([timedBack.overrides['2026-04-14'].date, timedBack.overrides['2026-04-14'].start],
      ['2026-04-15', 660], 'round-trip: moved timed exception destination preserved');
  }
}

/* ---------------- property tests vs brute-force reference ---------------- */

/* Independent DAY-SCAN implementation of the supported RFC subset.
   Structurally different from the engine (period jumps) on purpose. */
function refExpand(rule, anchor, from, to) {
  const IDX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
  const p2 = n => String(n).padStart(2, '0');
  const mkDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  const dim = (y, m) => new Date(y, m, 0).getDate();
  const dowOf = s => mkDate(s).getDay();
  const diffD = (a, b) => Math.round((mkDate(b) - mkDate(a)) / 86400000);
  const wkst = IDX[rule.wkst || 'MO'];
  const sow = s => ymd(new Date(mkDate(s).setDate(mkDate(s).getDate() - (((mkDate(s).getDay() - wkst) % 7) + 7) % 7)));
  const parseB = b => {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(b);
    return { ord: m[1] ? parseInt(m[1], 10) : null, day: IDX[m[2]] };
  };
  /* loop-based nth weekday of month (independent of engine's closed form) */
  const nthDow = (y, m, target, ord) => {
    if (ord > 0) {
      let n = 0;
      for (let d = 1, L = dim(y, m); d <= L; d++) {
        if (new Date(y, m - 1, d).getDay() === target && ++n === ord) return d;
      }
      return null;
    }
    let n = 0;
    for (let d = dim(y, m); d >= 1; d--) {
      if (new Date(y, m - 1, d).getDay() === target && ++n === -ord) return d;
    }
    return null;
  };
  const byFiltersPass = ds => {
    const dt = mkDate(ds);
    if (rule.bymonth && !rule.bymonth.includes(dt.getMonth() + 1)) return false;
    if (rule.bymonthday && rule.bymonthday.length) {
      const L = dim(dt.getFullYear(), dt.getMonth() + 1);
      if (!rule.bymonthday.some(md => dt.getDate() === (md > 0 ? md : L + md + 1))) return false;
    }
    if (rule.byday && rule.byday.length) {
      if (!rule.byday.some(b => {
        const { ord, day } = parseB(b);
        if (ord == null) return dt.getDay() === day;
        return nthDow(dt.getFullYear(), dt.getMonth() + 1, day, ord) === dt.getDate();
      })) return false;
    }
    return true;
  };
  const untilYmd = rule.until ? (rule.until.date ||
    (rule.until.utc != null ? ymd(new Date(rule.until.utc)) : rule.until.ymd)) : null;
  /* BYMONTH + BYMONTHDAY act as pure filters on D/W frequencies */
  const mdFiltersPass = ds => {
    const dt = mkDate(ds);
    if (rule.bymonth && !rule.bymonth.includes(dt.getMonth() + 1)) return false;
    if (rule.bymonthday && rule.bymonthday.length) {
      const L = dim(dt.getFullYear(), dt.getMonth() + 1);
      if (!rule.bymonthday.some(md => dt.getDate() === (md > 0 ? md : L + md + 1))) return false;
    }
    return true;
  };
  const bydayFilterPass = ds => {
    if (!rule.byday || !rule.byday.length) return true;
    const dt = mkDate(ds);
    return rule.byday.some(b => {
      const { ord, day } = parseB(b);
      if (ord == null) return dt.getDay() === day;
      return nthDow(dt.getFullYear(), dt.getMonth() + 1, day, ord) === dt.getDate();
    });
  };

  const out = [];
  let produced = 0;
  for (let t = anchor, guard = 0; diffD(t, to) >= 0 && guard++ < 40000; t = ymd(new Date(mkDate(t).setDate(mkDate(t).getDate() + 1)))) {
    let hit = false;
    if (rule.freq === 'D') {
      hit = diffD(anchor, t) % rule.interval === 0 && bydayFilterPass(t) && mdFiltersPass(t);
    } else if (rule.freq === 'W') {
      const weeks = Math.round(diffD(sow(anchor), sow(t)) / 7);
      const dows = rule.byday && rule.byday.length ? rule.byday.map(b => parseB(b).day) : [dowOf(anchor)];
      hit = weeks % rule.interval === 0 && dows.includes(dowOf(t)) && mdFiltersPass(t);
    } else if (rule.freq === 'M') {
      const a = mkDate(anchor), c = mkDate(t);
      const mb = (c.getFullYear() - a.getFullYear()) * 12 + c.getMonth() - a.getMonth();
      if (mb >= 0 && mb % rule.interval === 0 &&
          (!rule.bymonth || rule.bymonth.includes(c.getMonth() + 1))) {
        let doms = [];
        if (rule.bymonthday && rule.bymonthday.length) {
          const L = dim(c.getFullYear(), c.getMonth() + 1);
          doms = rule.bymonthday.map(md => md > 0 ? md : L + md + 1);
        } else if (rule.byday && rule.byday.some(b => parseB(b).ord != null)) {
          doms = rule.byday.map(b => { const { ord, day } = parseB(b); return ord == null ? null : nthDow(c.getFullYear(), c.getMonth() + 1, day, ord); });
        } else if (rule.byday && rule.byday.length) {
          doms = [];
          for (let d = 1, L = dim(c.getFullYear(), c.getMonth() + 1); d <= L; d++) {
            if (rule.byday.some(b => parseB(b).day === new Date(c.getFullYear(), c.getMonth(), d).getDay())) doms.push(d);
          }
        } else {
          doms = [a.getDate()];
        }
        hit = doms.filter(d => d != null && d >= 1 && d <= dim(c.getFullYear(), c.getMonth() + 1)).includes(c.getDate());
      }
    } else { // Y
      const a = mkDate(anchor), c = mkDate(t);
      const ydiff = c.getFullYear() - a.getFullYear();
      if (ydiff >= 0 && ydiff % rule.interval === 0) {
        const hasByMonth = !!(rule.bymonth && rule.bymonth.length);
        if (!hasByMonth || rule.bymonth.includes(c.getMonth() + 1)) {
          const cy = c.getFullYear(), cm = c.getMonth() + 1;
          const L = dim(cy, cm);
          let doms = null;
          if (rule.byday && rule.byday.some(b => parseB(b).ord != null) && hasByMonth) {
            doms = rule.byday.map(b => { const { ord, day } = parseB(b); return ord == null ? null : nthDow(cy, cm, day, ord); });
          } else if (rule.byday && rule.byday.length && hasByMonth) {
            doms = [];
            for (let d = 1; d <= L; d++) {
              if (rule.byday.some(b => parseB(b).day === new Date(cy, cm - 1, d).getDay())) doms.push(d);
            }
          } else if (rule.bymonthday && rule.bymonthday.length) {
            // without BYMONTH, YEARLY stays in DTSTART's month
            const inAnchorMonth = !hasByMonth && cm !== a.getMonth() + 1;
            doms = inAnchorMonth ? []
              : rule.bymonthday.map(md => md > 0 ? md : L + md + 1);
          } else if (!rule.byday || !rule.byday.length) {
            // no explicit day selector → DTSTART day, only in DTSTART's month
            doms = c.getMonth() === a.getMonth() ? [a.getDate()] : [];
          }
          if (doms) {
            hit = doms.filter(d => d != null && d >= 1 && d <= L).includes(c.getDate());
          } else {
            // YEARLY without BYMONTH: ordinal BYDAY = n-th weekday of the
            // year; plain BYDAY = every such weekday of the year
            const doy = Math.round((c - new Date(cy, 0, 1)) / 86400000) + 1;
            const jan1Dow = new Date(cy, 0, 1).getDay();
            const dec31Dow = new Date(cy, 11, 31).getDay();
            const dimY = ((cy % 4 === 0 && cy % 100 !== 0) || cy % 400 === 0) ? 366 : 365;
            for (const b of rule.byday) {
              const { ord, day } = parseB(b);
              if (c.getDay() !== day) continue;
              if (ord == null) { hit = true; break; }
              if (ord > 0 && doy === 1 + ((day - jan1Dow + 7) % 7) + (ord - 1) * 7) { hit = true; break; }
              if (ord < 0 && doy === dimY - ((dec31Dow - day + 7) % 7) - (-ord - 1) * 7) { hit = true; break; }
            }
          }
        }
      }
    }
    if (!hit) continue;
    if (untilYmd && t > untilYmd) break;
    produced++;
    if (t >= from) out.push(t);
    if (rule.count && produced >= rule.count) break;
  }
  return out.filter(d => d <= to);
}

/* seeded PRNG */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
{
  const rnd = mulberry32(42);
  const pick = arr => arr[Math.floor(rnd() * arr.length)];
  const DOWS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
  let mismatches = 0;
  const N = 250;
  for (let i = 0; i < N; i++) {
    const freq = pick(['D', 'W', 'M', 'Y']);
    const rule = { freq, interval: 1 + Math.floor(rnd() * 3), wkst: pick(['MO', 'SU']) };
    if (rnd() < 0.5) rule.count = 2 + Math.floor(rnd() * 25);
    else if (rnd() < 0.6) rule.until = { date: `2027-${p2r(1 + Math.floor(rnd() * 12))}-${p2r(1 + Math.floor(rnd() * 28))}` };
    if (freq === 'W' && rnd() < 0.7) {
      rule.byday = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(DOWS)))];
    }
    if ((freq === 'M' || freq === 'Y') && rnd() < 0.4) {
      rule.byday = [pick(['1MO', '-1FR', '2TU', '3WE'])];
    } else if ((freq === 'M' || freq === 'Y') && rnd() < 0.35) {
      rule.bymonthday = [pick([1, 10, 15, -1, 31])];
    }
    if (rnd() < 0.25) rule.bymonth = [...new Set([1 + Math.floor(rnd() * 12), 1 + Math.floor(rnd() * 12)])];
    const anchor = `202${5 + Math.floor(rnd() * 2)}-0${1 + Math.floor(rnd() * 6)}-${p2r(1 + Math.floor(rnd() * 28))}`;
    const got = Recur.expand(rule, anchor, '2025-01-01', '2028-12-31');
    const want = refExpand(JSON.parse(JSON.stringify(rule)), anchor, '2025-01-01', '2028-12-31');
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      mismatches++;
      if (mismatches <= 3) console.error(`✗ property mismatch #${i}`, JSON.stringify(rule), 'anchor', anchor,
        '\n   got: ', got.slice(0, 8), '\n   want:', want.slice(0, 8));
    }
  }
  eq(mismatches, 0, `property: ${N} random rules match brute-force reference`);

  // structural invariants on a deterministic sample
  const sample = Recur.expand({ freq: 'D', interval: 3 }, '2026-01-01', '2026-01-01', '2027-01-01');
  ok(sample.every((d, i) => i === 0 || d > sample[i - 1]), 'invariant: strictly ascending');
  ok(sample.every(d => d >= '2026-01-01'), 'invariant: never before anchor/window');
  ok(sample.every((d, i) => i === 0 || diffDaysSafe(sample[i - 1], d) === 3), 'invariant: exact interval spacing');
  function diffDaysSafe(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
}

/* ---------------- performance smoke ---------------- */

{
  let t0 = Date.now();
  const big = Recur.expand({ freq: 'D', interval: 1 }, '2000-01-01', '2000-01-01', '2050-01-01');
  const dtDaily = Date.now() - t0;
  eq(big.length, 18264, 'perf: 50y daily expansion count'); // inclusive of both endpoints
  ok(dtDaily < 500, `perf: 50y daily expansion fast (${dtDaily}ms)`);

  t0 = Date.now();
  const counted = Recur.expand({ freq: 'W', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'], count: 20000 },
    '2010-01-04', '2010-01-01', '2100-01-01');
  const dtCounted = Date.now() - t0;
  eq(counted.length, 20000, 'perf: 20k-occurrence weekly-byday count');
  ok(dtCounted < 1000, `perf: 20k weekly enumeration fast (${dtCounted}ms)`);

  t0 = Date.now();
  const many = [];
  for (let i = 0; i < 2000; i++) many.push({ id: 'p' + i, uid: 'p' + i, calId: 'c', title: 'e' + i,
    location: '', notes: '', date: '2026-08-01', enddate: null, start: 600 + (i % 60), end: 660,
    recur: { freq: 'D', interval: 7 }, exdates: [], overrides: {} });
  const savedEvents = Store.events().splice(0, Store.events().length, ...many);
  const occs = Store.expand('2026-08-01', '2026-08-31', { all: true });
  const dtMany = Date.now() - t0;
  ok(occs.length >= 2000 * 5, `perf: 2k-series month expansion size (${occs.length})`);
  ok(dtMany < 1200, `perf: 2k-series month expansion fast (${dtMany}ms)`);
  Store.events().splice(0, Store.events().length, ...savedEvents);
}

/* ---------------- jump-ahead equivalence (perf fast paths) ---------------- */

{
  /* Expanding a window far from the series anchor must return exactly the
     same dates as expanding from the anchor and filtering to the window.
     Covers the D/W/M/Y jump-ahead paths used for long-running series. */
  const cases = [
    ['FREQ=DAILY', '1995-03-15', '2026-01-01', '2026-03-31'],
    ['FREQ=DAILY;INTERVAL=3', '1995-03-15', '2026-01-01', '2026-03-31'],
    ['FREQ=DAILY;INTERVAL=7', '1999-12-31', '2026-02-01', '2026-04-30'],
    ['FREQ=DAILY;BYDAY=MO,WE,FR', '1990-01-01', '2026-01-01', '2026-01-31'],
    ['FREQ=DAILY;BYMONTH=1,3', '1990-01-30', '2026-01-01', '2026-04-15'],
    ['FREQ=DAILY;BYMONTHDAY=1,15,-1', '1990-01-01', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY', '1990-01-03', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY;INTERVAL=2', '1999-12-31', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH', '1990-01-02', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;WKST=SU', '1990-01-02', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY;BYDAY=MO;BYMONTH=1,7', '1990-01-01', '2026-01-01', '2026-12-31'],
    ['FREQ=WEEKLY;BYDAY=MO;BYMONTHDAY=1,15', '1990-01-01', '2026-01-01', '2026-12-31'],
    ['FREQ=WEEKLY;BYDAY=1MO', '1990-01-01', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY', '1990-01-31', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;INTERVAL=2', '1990-01-15', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;BYMONTHDAY=-1', '1990-01-15', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;BYDAY=-1FR', '1990-01-01', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;BYDAY=2TU', '1990-01-01', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '1990-01-01', '2026-01-01', '2026-06-30'],
    ['FREQ=MONTHLY;BYMONTH=1,7;BYMONTHDAY=15', '1990-01-01', '2026-01-01', '2026-12-31'],
    ['FREQ=YEARLY', '1990-02-28', '2026-01-01', '2030-12-31'],
    ['FREQ=YEARLY;INTERVAL=2', '1990-06-15', '2026-01-01', '2032-12-31'],
    ['FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', '1996-02-29', '2026-01-01', '2036-12-31'],
    ['FREQ=YEARLY;BYMONTH=11;BYDAY=-1FR', '1990-01-01', '2026-01-01', '2030-12-31'],
    ['FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', '1990-01-01', '2026-01-01', '2030-12-31'],
    ['FREQ=YEARLY;BYDAY=20MO', '1990-01-01', '2026-01-01', '2030-12-31'],
    ['FREQ=YEARLY;BYDAY=MO', '1990-01-01', '2026-01-01', '2026-12-31'],
    ['FREQ=YEARLY;BYMONTH=1,7', '1990-01-10', '2026-01-01', '2030-12-31'],
    ['FREQ=DAILY;UNTIL=20261231', '1990-01-01', '2026-01-01', '2026-03-31'],
    ['FREQ=WEEKLY;BYDAY=MO;UNTIL=20261231', '1990-01-01', '2026-01-01', '2026-03-31'],
    ['FREQ=MONTHLY;BYMONTHDAY=1;UNTIL=20261231', '1990-01-01', '2026-01-01', '2026-03-31'],
    ['FREQ=YEARLY;UNTIL=20261231', '1990-01-01', '2026-01-01', '2030-12-31']
  ];
  let bad = 0;
  for (const [ruleStr, anchor, from, to] of cases) {
    const rule = Recur.parse(ruleStr);
    const full = Recur.expand(rule, anchor, anchor, to).filter(d => d >= from && d <= to);
    const jumped = Recur.expand(rule, anchor, from, to);
    if (JSON.stringify(full) !== JSON.stringify(jumped)) {
      bad++;
      console.error(`✗ jump mismatch ${ruleStr} anchor ${anchor} window ${from}..${to}` +
        `\n   full:   ${full.slice(0, 6)}\n   jumped: ${jumped.slice(0, 6)}`);
    }
  }
  eq(bad, 0, `jump-ahead: ${cases.length} far-anchor rules equal full expansion`);

  // COUNT must never jump: occurrences are counted from the series anchor
  eq(datesOf('FREQ=DAILY;COUNT=5', '2026-01-01', '2026-06-01', '2026-06-30'), [],
    'count: daily exhausted long before window');
  eq(datesOf('FREQ=WEEKLY;BYDAY=MO;COUNT=10', '2020-01-06', '2026-01-01', '2026-12-31'), [],
    'count: weekly exhausted long before window');
  eq(datesOf('FREQ=MONTHLY;COUNT=3', '2020-01-15', '2026-01-01', '2026-12-31'), [],
    'count: monthly exhausted long before window');
  eq(datesOf('FREQ=YEARLY;COUNT=2', '2000-05-05', '2026-01-01', '2030-12-31'), [],
    'count: yearly exhausted long before window');
  eq(datesOf('FREQ=WEEKLY;BYDAY=MO;COUNT=10', '2026-01-05', '2026-02-01', '2026-03-31'),
    ['2026-02-02', '2026-02-09', '2026-02-16', '2026-02-23', '2026-03-02', '2026-03-09'],
    'count: weekly window inside counted range');

  // DAILY BYDAY is a filter, not a generator — ordinal BYDAY included
  eq(datesOf('FREQ=DAILY;BYDAY=1MO', '2026-01-01', '2026-01-01', '2026-03-31'),
    ['2026-01-05', '2026-02-02', '2026-03-02'], 'daily limited by ordinal BYDAY');
  eq(datesOf('FREQ=DAILY;BYDAY=1MO', '1990-01-01', '2026-01-01', '2026-03-31'),
    ['2026-01-05', '2026-02-02', '2026-03-02'], 'daily ordinal BYDAY filter after jump-ahead');
  eq(datesOf('FREQ=DAILY;BYDAY=MO;BYMONTHDAY=1,2,3,4,5,6,7', '1990-01-01', '2026-01-01', '2026-01-31'),
    ['2026-01-05'], 'daily BYDAY + BYMONTHDAY filters combine after jump-ahead');
  eq(datesOf('FREQ=DAILY;BYSETPOS=1', '2026-01-01', '2026-01-01', '2026-01-05'),
    ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'], 'daily bysetpos 1 keeps every day');
  eq(datesOf('FREQ=DAILY;BYSETPOS=2', '2026-01-01', '2026-01-01', '2026-01-05'), [],
    'daily bysetpos 2 selects nothing from a one-date set');
}

/* ---------------- Store.expand range fast paths ---------------- */

{
  const cal = Store.addCal('RangeFast', '#224466');
  const add = o => Store.events().push(Store.normalize(Object.assign({
    id: U.uid(), uid: U.uid(), calId: cal.id, title: 'RF', location: '', notes: '',
    date: null, enddate: null, start: null, end: null, recur: null, exdates: [], overrides: {}, reminder: null
  }, o)));
  add({ title: 'RF before', date: '2020-01-01', start: 600, end: 660 });
  add({ title: 'RF after', date: '2030-01-01', start: 600, end: 660 });
  add({ title: 'RF inside', date: '2026-06-10', start: 600, end: 660 });
  add({ title: 'RF overnight', date: '2026-06-09', start: 1380, end: 60 });
  add({ title: 'RF overnight far', date: '2026-06-07', start: 1380, end: 60 });
  add({ title: 'RF span', date: '2026-06-07', enddate: '2026-06-11', start: null, end: null });
  add({ title: 'RF span ended', date: '2026-06-01', enddate: '2026-06-09', start: null, end: null });
  const got = Store.expand('2026-06-10', '2026-06-10', { all: true })
    .filter(o => o.title.startsWith('RF ')).map(o => o.title).sort();
  eq(got, ['RF inside', 'RF overnight', 'RF span'],
    'range reject keeps in-window, overnight-spill and spanning events only');

  add({ title: 'RF recur', date: '2026-06-01', start: 600, end: 660,
    recur: { freq: 'W', interval: 1, byday: ['MO'] }, rdates: ['2026-06-10'], exdates: ['2026-06-08'] });
  const r = Store.expand('2026-06-01', '2026-06-15', { all: true })
    .filter(o => o.title === 'RF recur').map(o => o.date);
  eq(r, ['2026-06-01', '2026-06-10', '2026-06-15'], 'recurrence with rdate/exdate merges both');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();

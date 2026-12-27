'use strict';
require('fake-indexeddb/auto');
'use strict';
/* Node test runner: node tests/test.js
   Loads the browser modules (they degrade gracefully without DOM) and
   asserts the core logic: dates, lane layout, recurrence expansion,
   overrides, NLP parsing, ICS round-trips. */

require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/nlp.js');
require('../js/ics.js');
const U = globalThis.U, Store = globalThis.Store, NLP = globalThis.NLP, ICS = globalThis.ICS;

(async () => {
await Store.ready;

let pass = 0, fail = 0;
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual(a[k], b[k]));
}
function eq(actual, expected, label) {
  if (deepEqual(actual, expected)) { pass++; }
  else {
    fail++;
    console.error(`✗ ${label}\n   expected: ${JSON.stringify(expected)}\n   actual:   ${JSON.stringify(actual)}`);
  }
}
function ok(cond, label) { if (cond) pass++; else { fail++; console.error(`✗ ${label}`); } }

/* fresh calendar for test events */
const TESTCAL = Store.addCal('Test', '#4263eb');
function addTestEv(o) {
  const { title, ...rest } = o;
  const ev = Object.assign({
    id: U.uid(), uid: U.uid(), calId: TESTCAL.id,
    title: 'T:' + (title || 'x'),
    location: '', notes: '', date: null, enddate: null, start: null, end: null,
    recur: null, exdates: [], overrides: {}, reminder: null
  }, rest);
  Store.events().push(Store.normalize(ev));
  return ev;
}
const occDates = (from, to, title) =>
  Store.expand(from, to, { all: true })
    .filter(o => o.title.startsWith('T:' + (title || '')))
    .map(o => o.date + (o.start != null ? ' ' + o.start : ''));

/* ---------------- date utils ---------------- */

eq(U.addDays('2026-08-31', 1), '2026-09-01', 'addDays across month');
eq(U.addMonths('2026-01-31', 1), '2026-02-28', 'addMonths clamps short month');
eq(U.startOfWeek('2026-08-21', 0), '2026-08-16', 'startOfWeek Sunday');
eq(U.startOfWeek('2026-08-21', 1), '2026-08-17', 'startOfWeek Monday');
eq(U.diffDays('2026-08-21', '2026-09-01'), 11, 'diffDays');
eq(U.fmtDur(90), '1h 30m', 'fmtDur');
eq(U.dowOf('2026-08-21'), 5, '2026-08-21 is a Friday');
ok(U.readableOn('#f6bf26') === '#1f2328' && U.readableOn('#4263eb') === '#ffffff', 'readableOn contrast');

/* ---------------- lane layout ---------------- */

{
  const a = { s: 0, e: 60 }, b = { s: 30, e: 90 }, c = { s: 120, e: 180 };
  U.layoutLanes([c, a, b]);
  eq([a.col, b.col], [0, 1], 'overlapping items get separate lanes');
  eq(a.totalCols, 2, 'cluster width');
  eq(c.totalCols, 1, 'separate cluster');
  ok(c.col === 0, 'lonely item full width');
}

/* ---------------- timezone UI helpers ---------------- */
eq(TZ.convertWall('2026-06-15', 600, 'Europe/London', 'America/Toronto').min, 300, 'convertWall London 10:00 -> Toronto 05:00 summer');
eq(TZ.convertWall('2026-06-15', 600, 'Europe/London', 'America/Toronto').ymd, '2026-06-15', 'convertWall keeps same date across 5h shift');
eq(TZ.convertWall('2026-01-15', 600, 'Europe/London', 'America/Toronto').min, 300, 'convertWall winter 10:00 London -> 05:00 Toronto');
ok(TZ.COMMON_ZONES.includes('Europe/London') && TZ.COMMON_ZONES.includes('America/Toronto'), 'COMMON_ZONES curated');
ok(typeof TZ.shortZone('Europe/London') === 'string' && TZ.shortZone('Europe/London').length > 0, 'shortZone returns label');

/* ---------------- task field parser (offline) ---------------- */

const TCTX = { today: '2026-08-25', nowMin: 600, defaultDur: 60 }; // Tuesday
{
  // full parse: "Physics homework Thursday 90m high priority"
  const r = NLP.parseTaskFields('Physics homework Thursday 90m high priority', TCTX);
  eq(r.title, 'Physics homework', 'task parse: title cleaned');
  ok(r.deadline !== null && r.deadline > TCTX.today, 'task parse: Thursday deadline');
  eq(r.estimatedDuration, 90, 'task parse: 90m duration');
  eq(r.priority, 'high', 'task parse: high priority');
}
{
  // compound duration: "1h30m"
  const r = NLP.parseTaskFields('Read chapter 1h30m by tomorrow @school', TCTX);
  eq(r.title, 'Read chapter', 'task parse: title from compound');
  eq(r.estimatedDuration, 90, 'task parse: 1h30m = 90 min');
  eq(r.project, 'school', 'task parse: project from @');
  ok(r.deadline === U.addDays(TCTX.today, 1), 'task parse: tomorrow deadline');
}
{
  // energy + splitting
  const r = NLP.parseTaskFields('Deep work on proposal 2h non-splittable', TCTX);
  eq(r.energyLevel, 'high', 'task parse: deep work → high energy');
  eq(r.splittable, false, 'task parse: non-splittable detected');
  eq(r.estimatedDuration, 120, 'task parse: 2h = 120 min');
}

/* ---------------- recurrence ---------------- */

// daily every 2 days, 5 times
addTestEv({ title: 'd2', date: '2026-08-01', start: 600, end: 660, recur: { freq: 'D', interval: 2, count: 5 } });
eq(occDates('2026-08-01', '2026-08-31', 'd2'),
  ['2026-08-01 600', '2026-08-03 600', '2026-08-05 600', '2026-08-07 600', '2026-08-09 600'],
  'daily interval 2 count 5');

// weekly Mon/Wed/Fri from a Wednesday
addTestEv({ title: 'mwf', date: '2026-08-19', start: 540, end: 570, recur: { freq: 'W', interval: 1, byday: ['MO', 'WE', 'FR'] } });
eq(occDates('2026-08-19', '2026-08-31', 'mwf'),
  ['2026-08-19 540', '2026-08-21 540', '2026-08-24 540', '2026-08-26 540', '2026-08-28 540', '2026-08-31 540'],
  'weekly byday MO/WE/FR');

// biweekly anchored on a Wednesday
addTestEv({ title: 'biw', date: '2026-08-19', start: 700, end: 730, recur: { freq: 'W', interval: 2, byday: ['WE'] } });
eq(occDates('2026-08-19', '2026-09-30', 'biw'),
  ['2026-08-19 700', '2026-09-02 700', '2026-09-16 700', '2026-09-30 700'],
  'biweekly Wednesday');

// monthly on the 31st skips short months
addTestEv({ title: 'm31', date: '2026-01-31', start: 300, end: 360, recur: { freq: 'M', interval: 1 } });
eq(occDates('2026-01-01', '2026-06-30', 'm31'),
  ['2026-01-31 300', '2026-03-31 300', '2026-05-31 300'],
  'monthly 31st skips short months');

// yearly Feb 29
addTestEv({ title: 'leap', date: '2020-02-29', start: null, end: null, recur: { freq: 'Y', interval: 1 } });
eq(occDates('2020-01-01', '2030-12-31', 'leap'),
  ['2020-02-29', '2024-02-29', '2028-02-29'],
  'yearly Feb 29 only in leap years');

// splitting an unbounded series stops the base exactly before the split
{
  const ev = addTestEv({
    title: 'split weekly', date: '2026-08-05', start: 600, end: 660,
    recur: { freq: 'W', interval: 1, byday: ['WE'] }
  });
  const tail = Store.splitAt(ev.id, '2026-08-19');
  ok(!!tail, 'series split creates a tail');
  eq(ev.recur.until, { date: '2026-08-18' },
    'series split stores a structured inclusive base boundary');
  eq(occDates('2026-08-01', '2026-09-05', 'split weekly'),
    ['2026-08-05 600', '2026-08-12 600', '2026-08-19 600', '2026-08-26 600', '2026-09-02 600'],
    'series split has no duplicated future occurrences');
  ok(Number.isFinite(ev.updated) && Number.isFinite(tail.updated) && tail.updated > ev.updated,
    'series split stamps both halves as edits');
}

// COUNT is partitioned between the base and tail instead of copied wholesale
{
  const ev = addTestEv({
    title: 'split count', date: '2026-09-01', start: 480, end: 540,
    recur: { freq: 'D', interval: 1, count: 5 }
  });
  const tail = Store.splitAt(ev.id, '2026-09-03');
  ok(!!tail, 'counted series split creates a tail');
  eq(tail.recur.count, 3, 'tail count equals the original remaining occurrences');
  eq(ev.recur.until, { date: '2026-09-02' }, 'counted base is bounded before split');
  eq(ev.recur.count, undefined, 'base count removed after conversion to an until boundary');
  eq(occDates('2026-09-01', '2026-09-10', 'split count'),
    ['2026-09-01 480', '2026-09-02 480', '2026-09-03 480', '2026-09-04 480', '2026-09-05 480'],
    'counted split preserves original total occurrence count');
}

// exdate removes one occurrence
addTestEv({ title: 'ex', date: '2026-08-04', start: 600, end: 660, recur: { freq: 'W', interval: 1, byday: ['TU'] }, exdates: ['2026-08-18'] });
eq(occDates('2026-08-01', '2026-08-31', 'ex'),
  ['2026-08-04 600', '2026-08-11 600', '2026-08-25 600'],
  'exdate removes occurrence');

// until bounds the series (inclusive)
addTestEv({ title: 'un', date: '2026-08-01', start: 100, end: 130, recur: { freq: 'D', interval: 1, until: '2026-08-05' } });
eq(occDates('2026-08-01', '2026-08-31', 'un').length, 5, 'until inclusive');

// count with byday
addTestEv({ title: 'cnt', date: '2026-08-19', start: 800, end: 830, recur: { freq: 'W', interval: 1, byday: ['MO', 'WE', 'FR'], count: 3 } });
eq(occDates('2026-08-19', '2026-09-30', 'cnt'),
  ['2026-08-19 800', '2026-08-21 800', '2026-08-24 800'],
  'count 3 with byday');

// override changes a single occurrence's time
{
  const ev = addTestEv({ title: 'ov', date: '2026-08-05', start: 600, end: 660, recur: { freq: 'W', interval: 1, byday: ['WE'] } });
  ev.overrides['2026-08-19'] = { start: 700, end: 760 };
  eq(occDates('2026-08-19', '2026-08-19', 'ov'), ['2026-08-19 700'], 'override replaces slot time');
}

// partial overrides inherit omitted timing fields instead of turning all-day
{
  const ev = addTestEv({
    title: 'partial', date: '2026-08-05', start: 600, end: 660,
    recur: { freq: 'W', interval: 1, byday: ['WE'] }, reminder: 15
  });
  ev.overrides['2026-08-19'] = { title: 'Renamed occurrence', reminder: null };
  const occ = Store.expand('2026-08-19', '2026-08-19', { all: true })
    .find(o => o.id === ev.id && o.baseDate === '2026-08-19');
  eq([occ.title, occ.start, occ.end, occ.reminder],
    ['Renamed occurrence', 600, 660, null],
    'partial override preserves omitted time and can explicitly clear reminder');
}

// explicit start:null still converts only that occurrence to all-day
{
  const ev = addTestEv({
    title: 'all-day override', date: '2026-08-06', start: 540, end: 600,
    recur: { freq: 'W', interval: 1, byday: ['TH'] }
  });
  ev.overrides['2026-08-20'] = { start: null, end: null };
  const occ = Store.expand('2026-08-20', '2026-08-20', { all: true })
    .find(o => o.id === ev.id && o.baseDate === '2026-08-20');
  eq([occ.start, occ.end, occ.enddate], [null, null, '2026-08-20'],
    'explicit null start converts one timed occurrence to all-day');
}

// an override-specific all-day span must replace the base series span
{
  const ev = addTestEv({
    title: 'override-long-span', date: '2026-08-03', start: null, end: null,
    recur: { freq: 'W', interval: 1, byday: ['MO'] }
  });
  ev.overrides['2026-08-17'] = { enddate: '2026-08-19' };
  const occ = Store.expand('2026-08-18', '2026-08-18', { all: true })
    .find(o => o.id === ev.id && o.baseDate === '2026-08-17');
  eq([occ.date, occ.enddate], ['2026-08-17', '2026-08-19'],
    'override enddate controls the occurrence span');
}

// moved recurring overrides must be discoverable from their destination dates,
 // even when the original slot lies outside the requested view.
{
  const ev = addTestEv({
    title: 'move bounds', date: '2026-08-03', start: 600, end: 660,
    recur: { freq: 'W', interval: 1, byday: ['MO'] }
  });
  ev.overrides['2026-08-17'] = { date: '2026-08-25', start: 720, end: 780 };
  let occ = Store.expand('2026-08-25', '2026-08-25', { all: true })
    .find(o => o.id === ev.id && o.baseDate === '2026-08-17');
  eq([occ && occ.date, occ && occ.start], ['2026-08-25', 720],
    'override moved later is found from its destination date');

  ev.overrides['2026-08-31'] = { date: '2026-08-20', start: 480, end: 540 };
  occ = Store.expand('2026-08-20', '2026-08-20', { all: true })
    .find(o => o.id === ev.id && o.baseDate === '2026-08-31');
  eq([occ && occ.date, occ && occ.start], ['2026-08-20', 480],
    'override moved earlier is found even when its slot is after the view');

  eq(Store.expand('2026-08-18', '2026-08-18', { all: true })
    .filter(o => o.id === ev.id && o.baseDate === '2026-08-17').length, 0,
    'override moved outside the view is not rendered at its original slot');
}

// an overridden overnight occurrence spans exactly one following day
{
  const ev = addTestEv({
    title: 'override spill', date: '2026-08-04', start: 1380, end: 60,
    recur: { freq: 'W', interval: 1, byday: ['TU'] }
  });
  ev.overrides['2026-08-18'] = { title: 'Overnight renamed' };
  const onNextDay = Store.expand('2026-08-19', '2026-08-19', { all: true })
    .filter(o => o.id === ev.id && o.baseDate === '2026-08-18');
  eq(onNextDay.length, 1, 'partial override of overnight event reaches the next day once');
  const twoDaysLater = Store.expand('2026-08-20', '2026-08-20', { all: true })
    .filter(o => o.id === ev.id && o.baseDate === '2026-08-18');
  eq(twoDaysLater.length, 0, 'override overnight spill is not double-counted as two days');
}

// multi-day event reaches into range from before (occ keeps its original start day)
addTestEv({ title: 'span', date: '2026-08-01', enddate: '2026-08-05' });
eq(occDates('2026-08-03', '2026-08-03', 'span'), ['2026-08-01'], 'multi-day span into range');

// spilling past midnight is visible on the next day
addTestEv({ title: 'spill', date: '2026-08-20', start: 1380, end: 60 });
eq(occDates('2026-08-21', '2026-08-21', 'spill'), ['2026-08-20 1380'], 'spill into next day');

/* ---------------- undo / redo ---------------- */

{
  const ev = addTestEv({ title: 'undoable', date: '2026-08-01' });
  Store.tx('test', () => {});
  const before = Store.events().length;
  Store.removeEvent(ev.id);
  eq(Store.events().length, before - 1, 'remove works');
  Store.undo();
  eq(Store.events().length, before, 'undo restores');
  Store.redo();
  eq(Store.events().length, before - 1, 'redo re-removes');
  Store.undo();
  ok(Store.canUndo(), 'undo stack alive');
}

/* ---------------- NLP ---------------- */

const NOW = { today: '2026-08-21', nowMin: 600, defaultDur: 60 }; // Friday 10:00

{
  const p = NLP.parse('Lunch with Sam tomorrow 12:30pm for 1h', NOW);
  eq([p.title, p.date, p.start, p.end, p.recur], ['Lunch with Sam', '2026-08-22', 750, 810, null], 'nlp: lunch tomorrow');
}
{
  // Impossible clock values must not silently become real start times.
  const badHour = NLP.parse('Coffee tomorrow 25:00', NOW);
  ok(badHour.start == null, 'nlp: hour 25 is not accepted as a start time');
  ok(/25:00/.test(badHour.title), 'nlp: invalid time stays in the title for review');
  const badMinute = NLP.parse('Coffee tomorrow 9:99', NOW);
  ok(badMinute.start == null, 'nlp: minute 99 is not accepted as a start time');
}
{
  const p = NLP.parse('Team standup every weekday 9:15-9:30', NOW);
  eq([p.title, p.start, p.end], ['Team standup', 555, 570], 'nlp: weekday standup times');
  // 9:15 already passed at 10:00 → anchor snaps to the next weekday
  eq(p.date, '2026-08-24', 'nlp: byday snaps past time to Monday');
  eq(p.recur, { freq: 'W', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'] }, 'nlp: weekday byday');
}
{
  const p = NLP.parse('Dentist aug 28 2-3pm', NOW);
  eq([p.title, p.date, p.start, p.end], ['Dentist', '2026-08-28', 840, 900], 'nlp: dentist range');
}
{
  const p = NLP.parse('Gym every mon/wed/fri 7am', NOW);
  eq([p.date, p.start, p.recur.byday], ['2026-08-24', 420, ['MO', 'WE', 'FR']], 'nlp: gym snaps to Monday');
}
{
  const p = NLP.parse('Call mom sunday 5pm for 30m', NOW);
  eq([p.title, p.date, p.start, p.end], ['Call mom', '2026-08-23', 1020, 1050], 'nlp: sunday call');
}
{
  const p = NLP.parse('Conference 9/12-9/14', NOW);
  eq([p.date, p.enddate, p.allDay], ['2026-09-12', '2026-09-14', true], 'nlp: numeric date range');
}
{
  const p = NLP.parse('Retreat aug 28 to aug 30', NOW);
  eq([p.date, p.enddate], ['2026-08-28', '2026-08-30'], 'nlp: named date range');
}
{
  const p = NLP.parse('Retrospective every 2 weeks friday 4pm', NOW);
  eq([p.recur.freq, p.recur.interval, p.date, p.start], ['W', 2, '2026-08-21', 960], 'nlp: biweekly retro');
}
{
  const p = NLP.parse('Pay rent monthly on the 1st', NOW);
  eq([p.date, p.recur.freq, p.allDay], ['2026-09-01', 'M', true], 'nlp: on the 1st');
}
{
  const p = NLP.parse('in 3 days 9am review', NOW);
  eq([p.date, p.start], ['2026-08-24', 540], 'nlp: in 3 days');
}
{
  const p = NLP.parse('Standup 9:30 daily', NOW);
  eq([p.start, p.recur.freq], [570, 'D'], 'nlp: bare colon time');
}
{
  const p = NLP.parse('Dinner tonight 7pm', NOW);
  eq([p.date, p.start, p.end], ['2026-08-21', 1140, 1200], 'nlp: tonight');
}
{
  const p = NLP.parse('Flight to NYC 8/25 6:00-9:30am note bring headphones', NOW);
  eq([p.title, p.date, p.start, p.end, p.notes], ['Flight to NYC', '2026-08-25', 360, 570, 'bring headphones'], 'nlp: flight + note');
}
{
  // Impossible calendar dates must never become ghost events: the parser
  // either finds the next real occurrence or leaves the text in the title.
  const bad = [
    ['Dentist 13/45', 'Dentist 13/45'],
    ['Dentist 9/31', 'Dentist 9/31'],
    ['Dentist feb 30', 'Dentist feb 30'],
    ['Gym 2026-02-31', 'Gym 2026-02-31']
  ];
  for (const [txt, title] of bad) {
    const p = NLP.parse(txt, NOW);
    eq([p.date, p.title], [NOW.today, title], `nlp: impossible date stays in title (${txt})`);
  }
  const feb = { today: '2026-02-01', nowMin: 600, defaultDur: 60 };
  eq(NLP.parse('Pay rent on the 31st', feb).date, '2026-03-31', 'nlp: the 31st skips February');
  eq(NLP.parse('Pay rent on the 30th', feb).date, '2026-03-30', 'nlp: the 30th skips February');
  eq(NLP.parse('Pay rent on the 31st', { today: '2026-04-01', nowMin: 600 }).date, '2026-05-31', 'nlp: the 31st skips April');
  const dec = { today: '2026-12-23', nowMin: 600, defaultDur: 60 };
  eq(NLP.parse('Dentist feb 29', dec).date, '2028-02-29', 'nlp: feb 29 rolls to the next leap year');
  eq(NLP.parse('Dentist 2/29', dec).date, '2028-02-29', 'nlp: 2/29 rolls to the next leap year');
  const badLeap = NLP.parse('Dentist 2/29/2026', dec);
  eq([badLeap.date, badLeap.title], [dec.today, 'Dentist 2/29/2026'], 'nlp: explicit non-leap 2/29 is rejected');
  eq(NLP.parse('Dentist 9/12', dec).date, '2027-09-12', 'nlp: past numeric date rolls to next year');
  const ny = NLP.parse('Conference 12/30-1/2', dec);
  eq([ny.date, ny.enddate], ['2026-12-30', '2027-01-02'], 'nlp: numeric range crosses the year');
  const ny2 = NLP.parse('Retreat dec 30 to jan 2', dec);
  eq([ny2.date, ny2.enddate], ['2026-12-30', '2027-01-02'], 'nlp: named range crosses the year');
}
{
  // "this weekend" on a Saturday or Sunday is today, not next week.
  const sat = { today: '2026-12-26', nowMin: 600, defaultDur: 60 };
  const sun = { today: '2026-12-27', nowMin: 600, defaultDur: 60 };
  const mon = { today: '2026-12-21', nowMin: 600, defaultDur: 60 };
  eq(NLP.parse('Gym this weekend', sat).date, '2026-12-26', 'nlp: this weekend on Saturday is today');
  eq(NLP.parse('Gym this weekend', sun).date, '2026-12-27', 'nlp: this weekend on Sunday is today');
  eq(NLP.parse('Gym this weekend', mon).date, '2026-12-26', 'nlp: this weekend on Monday is the coming Saturday');
  eq(NLP.parse('Gym next weekend', sat).date, '2027-01-02', 'nlp: next weekend on Saturday is the following Saturday');
}
{
  // Weekday-name recurrence: full names and plurals are weekly BYDAY rules,
  // not a one-off date with "every" left in the title.
  const mon = NLP.parse('Standup every monday 9am', NOW);
  eq([mon.title, mon.date, mon.start, mon.recur],
    ['Standup', '2026-08-24', 540, { freq: 'W', interval: 1, byday: ['MO'] }],
    'nlp: every monday is a weekly MO series');
  const monWed = NLP.parse('Standup every monday and wednesday 9am', NOW);
  eq([monWed.title, monWed.date, monWed.recur],
    ['Standup', '2026-08-24', { freq: 'W', interval: 1, byday: ['MO', 'WE'] }],
    'nlp: every monday and wednesday');
  const tueThu = NLP.parse('Gym every tuesday and thursday 7am', NOW);
  eq([tueThu.title, tueThu.date, tueThu.recur && tueThu.recur.byday],
    ['Gym', '2026-08-25', ['TU', 'TH']],
    'nlp: full weekday names in a list');
  const fri = NLP.parse('Standup every friday 9am', NOW);
  eq([fri.title, fri.date, fri.recur],
    ['Standup', '2026-08-28', { freq: 'W', interval: 1, byday: ['FR'] }],
    'nlp: every friday after 9am on Friday starts next week');
  const monBefore = NLP.parse('Standup every monday 9am', { today: '2026-08-24', nowMin: 480, defaultDur: 60 });
  eq(monBefore.date, '2026-08-24', 'nlp: every monday before 9am on Monday starts today');
  const monAfter = NLP.parse('Standup every monday 9am', { today: '2026-08-24', nowMin: 600, defaultDur: 60 });
  eq(monAfter.date, '2026-08-31', 'nlp: every monday after 9am on Monday starts next week');
  const recurring = NLP.parse('Standup mondays recurring 9am', NOW);
  eq([recurring.title, recurring.date, recurring.recur],
    ['Standup', '2026-08-24', { freq: 'W', interval: 1, byday: ['MO'] }],
    'nlp: mondays recurring anchors on Monday');
  const recurringWed = NLP.parse('Standup wednesdays recurring 9am', NOW);
  eq([recurringWed.date, recurringWed.recur && recurringWed.recur.byday], ['2026-08-26', ['WE']],
    'nlp: wednesdays recurring anchors on Wednesday');
}

/* ---------------- ICS ---------------- */

{
  const ev = addTestEv({
    title: 'ics1', date: '2026-08-19', start: 840, end: 900,
    recur: { freq: 'W', interval: 1, byday: ['MO', 'WE'], count: 10 },
    location: 'Room 1', notes: 'bring\nnotes', reminder: 15
  });
  const str = ICS.exportString('Test');
  ok(str.includes('RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10'), 'ics: rrule out');
  ok(str.includes('SUMMARY:T:ics1'), 'ics: title present');
  ok(str.split('\r\n').every(l => l.length <= 75), 'ics: folding');

  const back = ICS.parse(str);
  const mine = back.events.filter(e => e.title.startsWith('T:ics1'));
  eq(mine.length, 1, 'ics: round-trip count');
  const r = mine[0];
  eq([r.date, r.start, r.end], ['2026-08-19', 840, 900], 'ics: round-trip times');
  eq(r.recur, { freq: 'W', interval: 1, byday: ['MO', 'WE'], count: 10 }, 'ics: round-trip rrule');
  eq([r.location, r.notes, r.reminder], ['Room 1', 'bring\nnotes', 15], 'ics: round-trip fields');
}
{
  // all-day multi-day round trip
  addTestEv({ title: 'ics2', date: '2026-08-29', enddate: '2026-08-30', start: null, end: null });
  const back = ICS.parse(ICS.exportString());
  const r = back.events.find(e => e.title.startsWith('T:ics2'));
  eq([r.date, r.enddate, r.start], ['2026-08-29', '2026-08-30', null], 'ics: all-day multi-day round trip');
}
{
  // spill event round trip
  addTestEv({ title: 'ics3', date: '2026-08-20', start: 1380, end: 60 });
  const back = ICS.parse(ICS.exportString());
  const r = back.events.find(e => e.title.startsWith('T:ics3'));
  eq([r.date, r.start, r.end, r.enddate], ['2026-08-20', 1380, 60, '2026-08-21'], 'ics: spill round trip');
}
{
  // import: external minimal calendar with exdate + utc time
  const ext = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//t//EN',
    'BEGIN:VEVENT',
    'UID:ext1@t',
    'DTSTART:20260901T090000',
    'DTEND:20260901T100000',
    'RRULE:FREQ=DAILY;COUNT=4',
    'EXDATE;VALUE=DATE:20260902',
    'SUMMARY:External thing',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const back = ICS.parse(ext);
  eq(back.events.length, 1, 'ics: import count');
  const e = back.events[0];
  eq([e.date, e.start, e.end], ['2026-09-01', 540, 600], 'ics: import fields');
  eq(e.recur, { freq: 'D', interval: 1, count: 4 }, 'ics: import rrule');
  eq(e.exdates, ['2026-09-02'], 'ics: import exdate');
}
{
  // long line folding
  const ext = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:f1@t\r\nDTSTART;VALUE=DATE:20260901\r\nSUMMARY:' +
    'A'.repeat(200) + '\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const back = ICS.parse(ext);
  ok(back.events[0].title.length === 200, 'ics: unfolded long summary');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();

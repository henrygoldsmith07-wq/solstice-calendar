'use strict';
/* Day-pressure tests: node tests/pressure.js — no DOM, no network.
   Covers the booked/committed distinction, overlap pairs, back-to-back
   runs, midnight wrap, all-day and holiday exclusion, level escalation
   and the empty day. */

require('../js/util.js');
require('../js/pressure.js');
const Pressure = globalThis.Pressure;

let pass = 0, fail = 0;
function eq(actual, expected, label) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a === b) { pass++; return; }
  fail++;
  console.error(`FAIL ${label}\n  expected ${b}\n  actual   ${a}`);
}
function ok(cond, label) { eq(!!cond, true, label); }

const D = '2026-04-14';
/** A timed occurrence on D, minutes from midnight. */
const ev = (title, s, e, extra) => Object.assign({ title, date: D, start: s, end: e }, extra || {});

/* ---- empty day ---- */
{
  const day = Pressure.forDay(D, []);
  eq(day.level, 'clear', 'empty day is clear');
  eq(day.timedCount, 0, 'empty day has no timed events');
  eq(day.committedMin, 0, 'empty day commits nothing');
  eq(day.reasons, [], 'empty day gives no reasons');
  eq(Pressure.summarize(day), '', 'a clear day summarises to nothing');
}

/* ---- all-day events and holidays occupy no clock time ---- */
{
  const day = Pressure.forDay(D, [
    { title: 'Conference', date: D, start: null, end: null },
    { title: 'Independence Day', date: D, start: null, end: null, isHoliday: true },
    ev('Standup', 540, 555)
  ]);
  eq(day.timedCount, 1, 'only the timed event counts toward the clock');
  eq(day.allDayCount, 1, 'the all-day event is counted separately, the holiday is not');
  eq(day.committedMin, 15, 'all-day events add no minutes');
}

/* ---- booked vs committed: the double-booking is stated, not averaged ---- */
{
  const day = Pressure.forDay(D, [
    ev('Design review', 600, 720),   // 10:00-12:00
    ev('1:1', 660, 780)              // 11:00-13:00, overlapping by an hour
  ]);
  eq(day.bookedMin, 240, 'booked time sums both events');
  eq(day.committedMin, 180, 'committed time counts the union once');
  eq(day.doubleBookedMin, 60, 'the difference is exactly the overlap');
  eq(day.overlaps.length, 1, 'one overlapping pair');
  eq(day.overlaps[0].minutes, 60, 'the overlap is an hour');
  ok(day.reasons.some(r => /double-booked/.test(r)), 'the double-booking is reported');
}

/* ---- an overlap is never a clear day, however short ---- */
{
  const day = Pressure.forDay(D, [ev('A', 600, 630), ev('B', 615, 645)]);
  eq(day.committedMin, 45, 'union of two 30-min events overlapping by 15');
  eq(day.level, 'tight', 'an overlap raises the level even on a quiet day');
}

/* ---- back-to-back runs ---- */
{
  // Four 45-minute meetings with 5-minute turnarounds: no overlap at all.
  const day = Pressure.forDay(D, [
    ev('Sync', 540, 585), ev('Review', 590, 635),
    ev('Planning', 640, 685), ev('Retro', 690, 735)
  ]);
  eq(day.overlaps.length, 0, 'nothing overlaps');
  eq(day.committedMin, 180, 'three hours committed — under the busy threshold');
  eq(day.runs.length, 1, 'one unbroken run');
  eq(day.runs[0].count, 4, 'four events in the run');
  eq(day.level, 'tight', 'a run of four with no real gap is tight regardless of minutes');
  ok(day.reasons.some(r => /back to back/.test(r)), 'the run is explained');
}

{
  // The same four meetings, but with a proper break in the middle.
  const day = Pressure.forDay(D, [
    ev('Sync', 540, 585), ev('Review', 590, 635),
    ev('Planning', 780, 825), ev('Retro', 830, 875)
  ]);
  eq(day.runs.length, 2, 'the break splits the day into two runs');
  eq(day.runs[0].count, 2, 'two events before the break');
  eq(day.longestGapMin, 145, 'the inner gap is measured');
  eq(day.level, 'clear', 'three hours with a real break is not tight');
}

/* ---- gap measurement ignores the edges of the day ---- */
{
  const day = Pressure.forDay(D, [ev('Late meeting', 1020, 1080)]);
  eq(day.longestGapMin, 0, 'an empty evening is not a gap inside the day');
  eq(day.firstStart, 1020, 'first start recorded');
  eq(day.lastEnd, 1080, 'last end recorded');
  eq(day.spanMin, 60, 'span is first start to last end');
}

/* ---- minute thresholds ---- */
{
  const busy = Pressure.forDay(D, [ev('Workshop', 540, 660), ev('Studio', 780, 900)]);
  eq(busy.committedMin, 240, 'four hours');
  eq(busy.level, 'busy', 'four hours is busy');

  const tight = Pressure.forDay(D, [ev('Workshop', 540, 720), ev('Studio', 780, 960)]);
  eq(tight.committedMin, 360, 'six hours');
  eq(tight.level, 'tight', 'six hours is tight');

  const over = Pressure.forDay(D, [ev('Workshop', 480, 720), ev('Studio', 780, 1020)]);
  eq(over.committedMin, 480, 'eight hours');
  eq(over.level, 'overloaded', 'eight hours is overloaded');
  ok(/^Overloaded — /.test(Pressure.summarize(over)), 'summary leads with the level');
}

/* ---- events crossing midnight land on both days ---- */
{
  const night = { title: 'Night shift', date: D, start: 1320, end: 360 }; // 22:00 → 06:00
  const first = Pressure.forDay(D, [night]);
  eq(first.committedMin, 120, 'two hours before midnight');
  const second = Pressure.forDay('2026-04-15', [night]);
  eq(second.committedMin, 360, 'six hours after midnight, on the next date');
}

/* ---- an event with no end is treated as wrapping to the day's edge ---- */
{
  const day = Pressure.forDay(D, [{ title: 'Open ended', date: D, start: 1380, end: null }]);
  eq(day.committedMin, 60, 'runs to midnight');
  const next = Pressure.forDay('2026-04-15', [{ title: 'Open ended', date: D, start: 1380, end: null }]);
  eq(next.committedMin, 0, 'and spills nothing into the next day');
}

/* ---- task blocks are commitments, and can be excluded ---- */
{
  const occs = [ev('Meeting', 540, 600), ev('Revision', 600, 720, { isTask: true })];
  eq(Pressure.forDay(D, occs).committedMin, 180, 'task blocks count by default');
  eq(Pressure.forDay(D, occs, { includeTasks: false }).committedMin, 60, 'and can be excluded');
}

/* ---- options are honoured ---- */
{
  const occs = [ev('A', 540, 570), ev('B', 590, 620)];
  eq(Pressure.forDay(D, occs).runs.length, 0, '20 minutes is a real gap by default');
  eq(Pressure.forDay(D, occs, { minGapMin: 30 }).runs.length, 1, 'a stricter gap makes it a run');
}

/* ---- forRange covers every date, including empty ones ---- */
{
  const days = Pressure.forRange('2026-04-13', '2026-04-15', [ev('Meeting', 540, 600)]);
  eq(days.length, 3, 'three days returned');
  eq(days.map(d => d.level), ['clear', 'clear', 'clear'], 'a single hour is clear everywhere');
  eq(days[1].committedMin, 60, 'the event lands on its own date');
  eq(days[0].committedMin, 0, 'and nowhere else');
}

/* ---- internals ---- */
{
  eq(Pressure._unionMinutes([{ s: 0, e: 60 }, { s: 30, e: 90 }, { s: 200, e: 210 }]), 100, 'union merges then adds');
  eq(Pressure._unionMinutes([]), 0, 'union of nothing is zero');
  const contained = Pressure.forDay(D, [ev('Long', 540, 720), ev('Short', 600, 630)]);
  eq(contained.committedMin, 180, 'a fully contained event adds no committed time');
  eq(contained.doubleBookedMin, 30, 'but is still reported as double-booked');
}

console.log(`pressure: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

'use strict';
require('fake-indexeddb/auto');
/* One scheduling truth — consolidation invariants: node tests/planning-invariants.js
   Planning owns the scheduling primitives; the Scheduler owns ordering, chunk
   size, priority and preference. These tests exist so that split cannot rot.

   They pin three things:
     1. the primitives AGREE (Scheduler delegates, there is no second copy)
     2. the primitives are not SILENTLY lossy (the merge landmine)
     3. every consumer obeys the one daily cap: task work only, never meetings
   Run: node tests/planning-invariants.js */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)},
  removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js','store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Planning = globalThis.Planning,
  Scheduler = globalThis.Scheduler;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;   // deterministic clock

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`x ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('x '+l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };

/* ==================================================================== *
 * §A  The merge landmine.
 *
 * Planning.merge used to accept ONLY {s,e} objects. Handed a [s,e] pair —
 * which is the shape merge itself RETURNS, so callers reasonably pass them
 * back in — every value read as undefined, NaN > NaN is false, and the
 * segment was DROPPED. A merge that silently returns [] is indistinguishable
 * from "nothing is occupied", and it inverts every capacity, fit and
 * feasibility number built on it. The failure was found the hard way: a
 * conflict fix stopped moving a block that genuinely clashed.
 * ==================================================================== */
{
  const seg = { s: 960, e: 1060 };
  const pair = [960, 1060];
  const win = { start: 480, end: 1260 };
  eq(Planning.merge([seg], win), [[960,1060]], 'A1 merge accepts {s,e} segments');
  eq(Planning.merge([pair], win), [[960,1060]], 'A2 merge accepts [s,e] pairs it itself returns');
  eq(Planning.merge([{start:960,end:1060}], win), [[960,1060]], 'A3 merge accepts {start,end} segments');
  eq(Planning.merge([pair], win), Planning.merge([seg], win), 'A4 both shapes give an identical result');
  ok(Planning.merge([pair], win).length === 1, 'A5 a real occupied hour is never silently dropped');

  /* the exact shape that broke: occupancy present must shrink the fit */
  const fitWithOcc = Planning.earliestFit(30, 1020, Planning.merge([pair], win), { start: 1020, end: 1260 });
  const fitNoOcc   = Planning.earliestFit(30, 1020, Planning.merge([], win),    { start: 1020, end: 1260 });
  eq(fitWithOcc, { start: 1060, end: 1090 }, 'A6 occupancy pushes the fit past the clash');
  ok(fitNoOcc.start === 1020 && fitWithOcc.start === 1060,
     'A7 ignoring occupancy and honouring it give DIFFERENT answers (so the bug was load-bearing)');

  /* genuinely empty occupancy must still read as empty, not as a merge failure */
  eq(Planning.merge([], win), [], 'A8 empty occupancy merges to empty');
  eq(Planning.merge([[600,600]], win), [], 'A9 a zero-length segment is dropped, not merged');
}

/* ==================================================================== *
 * §B  Primitive agreement — Scheduler must not re-implement these.
 *
 * Exported for their behaviour, but they must be Planning's: a second
 * implementation of "what time is free" is how a plan and the feasibility
 * report printed beside it drift apart.
 * ==================================================================== */
{
  const cases = [
    [[[600,700],[650,900],[1000,1100]]],
    [[[480,1260]]],
    [[[900,600],[500,560]]],
    [[[480,700],[700,960],[960,1260]]],   // touching, not overlapping
    [[[300,400],[1400,1500]]]              // outside the window
  ];
  const WIN2 = { start: 480, end: 1260 };
  for (const [list] of cases) {
    const viaScheduler = Scheduler.windowsFor({ preferredTimes: list.map(p => ({ f: p[0], t: p[1] })) }, WIN2);
    const viaPlanning  = Planning.merge(list.map(w => ({ s: w[0], e: w[1] })), null);
    // windowsFor clamps preferred times to the day window first
    const clamped = list
      .map(w => [Math.max(WIN2.start, w[0]), Math.min(WIN2.end, w[1])])
      .filter(w => w[1] > w[0]);
    eq(viaScheduler, Planning.merge(clamped.map(w => ({ s: w[0], e: w[1] })), null),
       'B windowsFor merges through the same primitive: ' + JSON.stringify(list));
  }
  eq(Planning.subtractIntervals([[480,1260]], [[960,1060]]), [[480,960],[1060,1260]],
     'B2 subtractIntervals splits a window around a clash');
}
{
  /* orderTasks is byte-identical logic in both modules; assert it stays so */
  const mk = (id, deps) => ({ id, dependencies: deps });
  const chain = [mk('c', ['b']), mk('a', []), mk('b', ['a'])];
  eq(Scheduler.orderTasks(chain).map(t => t.id), Planning.orderTasks(chain).map(t => t.id),
     'B3 Scheduler.orderTasks agrees with Planning.orderTasks');
  ok(Planning.orderTasks(chain).map(t => t.id).indexOf('a') < Planning.orderTasks(chain).map(t => t.id).indexOf('b'),
     'B4 a prerequisite is ordered before its dependent');
  const cyclic = [mk('x', ['y']), mk('y', ['x'])];
  ok(Scheduler.orderTasks(cyclic).length === 2, 'B5 a dependency cycle still yields every task exactly once');
}

/* ==================================================================== *
 * §C  One daily cap, one meaning: TASK work only. Meetings never consume it.
 * ==================================================================== */
{
  const day = { fixed: [{ s: 600, e: 660 }], protected: [], movable: [], done: [] };
  const capped = Planning.dayCapacity(day, WIN, 240, 1);
  const uncapped = Planning.dayCapacity(day, WIN, Infinity, 1);
  ok(capped.taskCapRemaining === 240, 'C1 a 60m meeting does not consume any task budget');
  eq(Planning.merge(day.fixed, WIN), [[600,660]], 'C2 the meeting still blocks its clock window');
  ok(uncapped.remainingClock < WIN.end - WIN.start, 'C3 but it does reduce remaining wall clock');
  ok(capped.reliable <= capped.remainingClock, 'C4 reliable never exceeds remaining clock');

  /* and when TASK work exists, only that reduces the cap */
  const withTask = Planning.dayCapacity(
    { fixed: [], protected: [], movable: [{ s: 600, e: 720 }], done: [] }, WIN, 240, 1);
  eq(withTask.taskCapRemaining, 120, 'C5 task minutes DO consume the daily task cap');
}

/* ==================================================================== *
 * §D  nextFreeSlot must obey the same cap definition.
 *
 * It is the one path that re-anchors a displaced block. Its cap check used
 * to fall back to summing busy segments, and at its only call site that map
 * holds FIXED MEETINGS AND HOLIDAYS ONLY — so the same "daily cap" setting
 * silently meant "meetings plus task work" here and "task work alone" in
 * buildPlan. Two definitions of one number.
 * ==================================================================== */
{
  const busy = new Map();
  busy.set(TODAY, [{ s: 960, e: 1060 }]);            // a 100m meeting
  const cap = { dailyCap: 240, breakAfter: Infinity, breakMin: 0 };
  const noHoliday = null;

  // No task load supplied: the meeting must NOT count against a 240 task cap,
  // otherwise 100+30 <= 240 happens to pass only by luck of arithmetic.
  const tight = { dailyCap: 120, breakAfter: Infinity, breakMin: 0 };
  const slot = Scheduler.nextFreeSlot(
    { id: 'w', estimatedDuration: 30 }, 30, TODAY, 1020, busy, WIN, noHoliday, tight);
  ok(!!slot, 'D1 a 100m meeting does not block a 120m TASK cap for 30m of work');
  if (slot) eq({ date: slot.date, start: slot.start }, { date: TODAY, start: 1060 },
     'D2 the block still clears the meeting itself');

  // When task load IS supplied, it must actually be honoured.
  const withLoad = Scheduler.nextFreeSlot(
    { id: 'w', estimatedDuration: 30 }, 30, TODAY, 1020, busy, WIN, noHoliday, tight,
    new Map([[TODAY, 100]]));
  ok(!withLoad || withLoad.date !== TODAY,
     'D3 a supplied task load of 100m against a 120 cap leaves no room for 30 more');

  // A Map and a function must behave identically (store.js passes a function).
  const asFn = Scheduler.nextFreeSlot(
    { id: 'w', estimatedDuration: 30 }, 30, TODAY, 1020, busy, WIN, noHoliday, tight, d => (d === TODAY ? 100 : 0));
  ok(JSON.stringify(withLoad) === JSON.stringify(asFn), 'D4 Map and function task loads agree');

  // The occupied meeting must always be respected regardless of the cap.
  const huge = Scheduler.nextFreeSlot(
    { id: 'w', estimatedDuration: 30 }, 30, TODAY, 1020, busy, WIN, noHoliday,
    { dailyCap: Infinity, breakAfter: Infinity, breakMin: 0 });
  ok(huge && huge.start >= 1060, 'D5 with no cap the fit still clears the meeting');

  // now-clipping: never in the past on the first day.
  const late = Scheduler.nextFreeSlot(
    { id: 'w', estimatedDuration: 30 }, 30, TODAY, 1100, new Map(), WIN, noHoliday,
    { dailyCap: Infinity, breakAfter: Infinity, breakMin: 0 });
  ok(late && late.start >= 1100, 'D6 a slot is never offered before the search start');
}

/* ==================================================================== *
 * §E  Every consumer must agree with the authoritative model.
 * ==================================================================== */
(async () => {
  await Store.ready;
  Store.tx('clean', () => { Store.events().length = 0; Store.tasks().length = 0; });
  Store.setSetting('dailyCapMinutes', 0);
  Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480);
  Store.setSetting('taskWindowEnd', 1260);

  const days = [TODAY, D(1), D(2), D(3)];
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id: 'mtg', uid: 'mtg', calId, title: 'Meeting',
    date: TODAY, start: 600, end: 660, recur: null, exdates: [], overrides: {} }));

  const task = { id: 't1', title: 'Write', estimatedDuration: 120, minimumBlock: 30,
    maximumBlock: 60, schedulingMode: 'auto', dependencies: [] };
  const res = Scheduler.buildPlan([task], [{ date: TODAY, s: 600, e: 660 }], {
    today: TODAY, days, dayWindow: WIN, caps: { dailyCap: 240 } });
  const blocks = res.get('t1').blocks;

  ok(blocks.length > 0, 'E1 the scheduler produced a plan');
  const occup = { [TODAY]: { fixed: [{ s: 600, e: 660 }], protected: [], movable: [], done: [] } };
  for (const d of days.slice(1)) occup[d] = { fixed: [], protected: [], movable: [], done: [] };

  // Build the authoritative model from what was ACTUALLY placed, then check
  // every placed block is legal according to it.
  const placedByDay = {};
  for (const b of blocks) {
    (placedByDay[b.date] || (placedByDay[b.date] = [])).push({ s: b.start, e: b.end });
  }
  for (const d of days) {
    if (!placedByDay[d]) continue;
    const day = occup[d] || { fixed: [], protected: [], movable: [], done: [] };
    const merged = Planning.merge([...(day.fixed || []), ...placedByDay[d]], WIN);
    const mergedNoSelf = Planning.merge(day.fixed || [], WIN);
    for (const b of placedByDay[d]) {
      ok(b.s >= WIN.start && b.e <= WIN.end, `E2 block ${JSON.stringify(b)} sits inside the task window`);
      const clashed = (mergedNoSelf || []).some(([s, e]) => b.s < e && s < b.e);
      ok(!clashed, `E3 block ${JSON.stringify(b)} does not overlap fixed occupancy on ${d}`);
    }
    // no two placed blocks may overlap each other
    const sorted = [...placedByDay[d]].sort((a, b) => a.s - b.s);
    for (let i = 1; i < sorted.length; i++) {
      ok(sorted[i].s >= sorted[i - 1].e, `E4 placed blocks on ${d} do not overlap each other`);
    }
    const mins = placedByDay[d].reduce((n, b) => n + (b.e - b.s), 0);
    ok(mins <= 240, `E5 task minutes placed on ${d} (${mins}) respect the 240 daily cap`);
    ok(merged.length >= 1, 'E6 occupancy for a placed day is non-empty in the authoritative model');
  }

  // The authoritative capacity model must not claim more room than was booked.
  const capToday = Planning.dayCapacity(occup[TODAY], WIN, 240, 1, 480);
  ok(capToday.remainingClock > 0, 'E7 Planning still reports forward capacity today');
  ok(Planning.total(Planning.merge(placedByDay[TODAY] || [], WIN)) <= capToday.remainingClock + 1,
     'E8 nothing was placed beyond the model remaining clock');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
})();

'use strict';
require('fake-indexeddb/auto');
/* Invalid-state detection: node tests/overbook.js
   §1 — the physical-overbook invariant is mathematically valid (raw unmerged
   occupancy cannot exceed the window; segments cannot sit outside it), and
   validateSchedule detects every invalid state: window bounds, duplicates,
   task/task overlap, task/event overlap, daily-cap excess. Recovery surfaces
   elapsed pending blocks and never moves protected work. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Planning = globalThis.Planning, Store = globalThis.Store,
  Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };   // 780 min
const rulesOf = v => (v.violations || []).map(x => x.rule);

/* ---------- pure: the physical-overbook invariant fires ---------- */
{
  // a 120-minute window holding 40m of meeting + two overlapping 60m/60m task
  // blocks = 160 raw minutes of occupancy in 120 minutes of clock: impossible.
  const NARROW = { start: 480, end: 600 };
  const occ = { [TODAY]: { fixed: [{ s: 480, e: 520 }],
    protected: [], movable: [{ s: 480, e: 540 }, { s: 500, e: 560 }], done: [] } };
  const out = Planning.overbookFromStates(occ, NARROW, [TODAY]);
  ok(out.length === 1 && out[0].loadMin > NARROW.end - NARROW.start,
    `overlapping raw occupancy is physically overbooked (${out[0] && out[0].loadMin} > 120)`);
}
{
  // a normal, valid day stays silent
  const occ = { [TODAY]: { fixed: [{ s: 480, e: 540 }], protected: [],
    movable: [{ s: 540, e: 600 }], done: [] } };
  eq(Planning.overbookFromStates(occ, WIN, [TODAY]), [], 'a legal day is not flagged');
}
/* ---------- pure: out-of-window placement is detected ---------- */
{
  const occ = { [TODAY]: { fixed: [], protected: [], movable: [{ s: 300, e: 360 }], done: [] } };
  const out = Planning.overbookFromStates(occ, WIN, [TODAY]);
  ok(out.length === 1 && out[0].outOfWindow >= 1, 'a block outside the task window is flagged');
}

(async () => {
await Store.ready;

/* ---------- validateSchedule detects every invalid state ---------- */
Store.tx('c', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
Store.setSetting('dailyCapMinutes', 240); Store.setSetting('holidays', false);
Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260);
const mkTask = (id, title, blocks, extra) => Object.assign({
  id, title, minimumBlock: 30, maximumBlock: 120, estimatedDuration: 60,
  deadline: null, earliestStart: null, dependencies: [], priority: 'med',
  energyLevel: 'medium', schedulingMode: 'auto', flexibility: 'movable',
  splittable: true, blocks
}, extra || {});
{
  // block at 05:00 — outside the 08:00–21:00 task window
  Store.tasks().push(mkTask('w1', 'W1', [{ date: TODAY, start: 300, end: 360, done: false }]));
  const blocks = Store.tasks().flatMap(x => (x.blocks || []).map(b => ({ ...b, taskId: x.id })));
  const v = Store.validateSchedule(blocks, {});
  ok(rulesOf(v).includes('window-bounds'), `validateSchedule detects a block outside the task window (${rulesOf(v)})`);
}
{
  // duplicate block: same task booked twice at the identical slot
  Store.tasks().push(mkTask('d1', 'Dup', [
    { date: TODAY, start: 540, end: 600, done: false },
    { date: TODAY, start: 540, end: 600, done: false }
  ]));
  const blocks = Store.tasks().flatMap(x => (x.blocks || []).map(b => ({ ...b, taskId: x.id })));
  const v = Store.validateSchedule(blocks, {});
  ok(rulesOf(v).includes('duplicate-block'), 'validateSchedule detects a duplicate block');
  ok(rulesOf(v).includes('task-overlap'), 'a duplicated block also overlaps itself');
}
{
  // task/task overlap
  Store.tasks().push(
    mkTask('o1', 'O1', [{ date: TODAY, start: 620, end: 680, done: false }]),
    mkTask('o2', 'O2', [{ date: TODAY, start: 650, end: 710, done: false }]));
  const blocks = Store.tasks().flatMap(x => (x.blocks || []).map(bl => ({ ...bl, taskId: x.id })));
  ok(rulesOf(Store.validateSchedule(blocks, {})).includes('task-overlap'), 'task/task overlap detected');
}
{
  // task/event overlap (fixed collision)
  const cal0 = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id: 'ev-x', uid: 'ev-x', calId: cal0, title: 'Meeting',
    date: TODAY, start: 740, end: 800, recur: null, exdates: [], overrides: {} }));
  Store.tasks().push(mkTask('o3', 'O3', [{ date: TODAY, start: 760, end: 820, done: false }]));
  const blocks = Store.tasks().flatMap(x => (x.blocks || []).map(bl => ({ ...bl, taskId: x.id })));
  ok(rulesOf(Store.validateSchedule(blocks, {})).includes('fixed-collision'), 'task/event overlap detected');
}

/* ---------- daily task-cap excess is surfaced (soft) ---------- */
{
  Store.tasks().push(mkTask('cap1', 'Cap', [{ date: D(1), start: 480, end: 880, done: false }],
    { estimatedDuration: 400, maximumBlock: 400 }));   // 400m > 240 cap
  const blocks = Store.tasks().flatMap(x => (x.blocks || []).map(bl => ({ ...bl, taskId: x.id })));
  const v = Store.validateSchedule(blocks, {});
  ok((v.capViolations || []).some(cv => cv.date === D(1)), 'daily task-cap excess is reported (soft)');
}

/* ---------- recovery: elapsed pending block + protected immovability ---------- */
{
  const ctx = {
    today: TODAY, nowMin: 15 * 60, days: [TODAY, D(1)], dayWindow: WIN,
    fixedByDate: new Map(), profile: Learning.profile([]),
    tasks: [{ id: 'late1', title: 'Late', flexibility: 'movable', estimatedDuration: 60,
      deadline: D(2), blocks: [{ date: TODAY, start: 540, end: 600, done: false, idx: 0 }] }]
  };
  ok(Recovery.detect(ctx).some(p => p.type === 'late' && p.taskId === 'late1'),
    'a pending block fully in elapsed time is detected as late');
}
{
  const ctx = {
    today: TODAY, nowMin: 8 * 60, days: [TODAY, D(1), D(2)], dayWindow: WIN,
    fixedByDate: new Map([[TODAY, [{ s: 480, e: 1260 }]]]),  // today fully booked
    profile: Learning.profile([]),
    tasks: [
      { id: 'prot', title: 'Gym', flexibility: 'protected', estimatedDuration: 60, deadline: D(2),
        blocks: [{ date: TODAY, start: 480, end: 540, done: false, idx: 0 }] },
      { id: 'mov', title: 'Move me', flexibility: 'movable', estimatedDuration: 60, deadline: D(2),
        blocks: [{ date: TODAY, start: 480, end: 540, done: false, idx: 0 }] }
    ]
  };
  const rep = Recovery.smallestSafeRepair(ctx);
  ok(rep === null || rep.changes.every(c => c.taskId !== 'prot'), 'recovery never relocates protected work');
}

/* ---------- monitor surfaces a physically overbooked day ---------- */
{
  Store.tx('ob', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
  Store.setSetting('dailyCapMinutes', 0); Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260);
  const cal0 = Store.cals()[0].id;
  // two overlapping 350m meetings (raw 700, double-counted) + a 120m task
  // block that fits the remaining gap: raw 820 > 780 → physically impossible
  Store.events().push(Store.normalize({ id: 'ob-e1', uid: 'ob-e1', calId: cal0, title: 'Block A',
    date: TODAY, start: 480, end: 830, recur: null, exdates: [], overrides: {} }));
  Store.events().push(Store.normalize({ id: 'ob-e2', uid: 'ob-e2', calId: cal0, title: 'Block A (room 2)',
    date: TODAY, start: 480, end: 830, recur: null, exdates: [], overrides: {} }));
  const t = Store.addTask({ title: 'Squeeze', estimatedDuration: 120, minimumBlock: 60, maximumBlock: 120, deadline: D(1) });
  // deliberately inject an invalid overlapping block (applyChanges would
  // correctly reject it) so detection can be proven
  Store.findTask(t.id).blocks.push({ date: TODAY, start: 830, end: 950, done: false });
  const st = Store.monitorStatus();
  ok(st && !st.analysis.ok, 'monitor detects the physically overbooked day');
  ok(st.analysis.risks.some(r => r.kind === 'overbooked'), 'the overbooked risk kind is surfaced');
  const sched = Store.validateSchedule(
    Store.tasks().flatMap(x => (x.blocks || []).map(b => ({ ...b, taskId: x.id }))), {});
  ok(sched.valid, 'validateSchedule passes (the task block itself is legal — the overlap is between events)');
  ok(st.analysis.risks.some(r => r.kind === 'overbooked'),
    'the monitor overbook invariant catches what per-block validation cannot (raw 820 > 780)');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
})().catch(e => { console.error(e); process.exit(1); });

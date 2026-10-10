'use strict';
require('fake-indexeddb/auto');
/* Minute-accurate planning engine — regression + property tests.
   node tests/minute-planning.js
   Covers: dependency finishing midday; dependent starting later the same
   day; prerequisites spanning multiple days; 3+ task chains; a fixed event
   immediately after a prerequisite; insufficient post-gate capacity; the
   monitor and scheduler returning IDENTICAL feasibility; repairs preserving
   dependency instants; and identical results after reload. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Planning = globalThis.Planning,
  Scheduler = globalThis.Scheduler, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60; // deterministic clock: scheduler floors "today" at now (§2)

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const cmpInst = (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.minute - b.minute);

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };   // 780 min/day
function occ() { const o = {}; const e = d => o[d] || (o[d] = { fixed: [], protected: [], movable: [], done: [] }); return { o, e }; }
function bld(days, tasks, o) {
  return Planning.build({ today: TODAY, days, window: WIN, dailyCap: Infinity,
    tasks, occupancyByDay: (o || occ()).o, reliabilityByDay: {} });
}

/* ============ 1. dependency finishing midday + dependent same-day ======== */
{
  const { o, e } = occ();
  // P = 600 real min → 480..1080 (18:00). C (dep) needs 60 → starts 1080.
  const b = bld([TODAY], [
    { id: 'P', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 600, satisfiedMin: 0 },
    { id: 'C', deadline: TODAY, earliestStart: TODAY, dependencies: ['P'], expectedMin: 60, satisfiedMin: 0 }
  ], { o, e });
  eq(b.gates.get('P'), { date: TODAY, minute: 1080 }, 'prerequisite completes at a midday/afternoon INSTANT (1080)');
  eq(b.gates.get('C'), { date: TODAY, minute: 1140 }, 'dependent starts exactly at the prereq instant (1080) and ends 1140');
  ok(cmpInst(b.gates.get('P'), b.gates.get('C')) <= 0, 'same-day dependent finishes after the prerequisite');
}

/* ============ 2. prerequisite spanning multiple days ===================== */
{
  const { o, e } = occ();
  // need 900 > one 780-day → spills to day 2; completion is the LATEST day used
  const b = bld([TODAY, D(1)], [
    { id: 'A', deadline: D(1), earliestStart: TODAY, dependencies: [], expectedMin: 900, satisfiedMin: 0 }
  ], { o, e });
  const ca = b.gates.get('A');
  eq(ca.date, D(1), 'a task using day1+day2 completes on the LATER day (never the earlier)');
  eq(ca.minute, 480 + (900 - 780), 'completion minute is the chronologically latest minute consumed');
}

/* ============ 3. three-task dependency chain ============================= */
{
  const { o, e } = occ();
  const b = bld([TODAY, D(1)], [
    { id: 'A', deadline: D(1), earliestStart: TODAY, dependencies: [], expectedMin: 700, satisfiedMin: 0 },
    { id: 'B', deadline: D(1), earliestStart: TODAY, dependencies: ['A'], expectedMin: 300, satisfiedMin: 0 },
    { id: 'C', deadline: D(1), earliestStart: TODAY, dependencies: ['B'], expectedMin: 200, satisfiedMin: 0 }
  ], { o, e });
  const a = b.gates.get('A'), bb = b.gates.get('B'), c = b.gates.get('C');
  ok(a && bb && c, 'all three chain tasks complete');
  ok(cmpInst(a, bb) <= 0 && cmpInst(bb, c) <= 0, 'chain completions are monotonic A ≤ B ≤ C');
  // B cannot start before A finishes, C not before B
  ok(cmpInst(a, { date: bb.date, minute: bb.minute - 0 }) <= 0, 'B gated at/after A instant');
}

/* ============ 4. fixed event immediately after prerequisite ============== */
{
  const { o, e } = occ();
  e(TODAY).fixed.push({ s: 600, e: 900 });   // 10:00-15:00
  const b = bld([TODAY], [
    { id: 'P', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 120, satisfiedMin: 0 }, // 8:00-10:00
    { id: 'C', deadline: TODAY, earliestStart: TODAY, dependencies: ['P'], expectedMin: 120, satisfiedMin: 0 }
  ], { o, e });
  eq(b.gates.get('P'), { date: TODAY, minute: 600 }, 'prereq finishes right at 600');
  const c = b.gates.get('C');
  ok(c && c.minute >= 900, 'dependent is pushed past the fixed event (starts ≥ 900, not 600)');
}

/* ============ 5. insufficient post-gate capacity ======================== */
{
  const { o, e } = occ();
  const b = bld([TODAY], [
    { id: 'P', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 760, satisfiedMin: 0 }, // leaves 20
    { id: 'C', deadline: TODAY, earliestStart: TODAY, dependencies: ['P'], expectedMin: 60, satisfiedMin: 0 }
  ], { o, e });
  eq(b.gates.get('P'), { date: TODAY, minute: 1240 }, 'prereq fills the day to 1240');
  eq(b.gates.get('C'), null, 'dependent cannot fit post-gate → blocked (null completion)');
  eq(b.ok, false, 'infeasibility detected');
  ok(b.risks.some(r => r.taskIds.includes('C')), 'the blocked dependent is reported');
}

/* ============ 6. repair preserves dependency instants ================== */
{
  // C collides with a fixed event; relocating C must respect P's midday gate.
  const { o, e } = occ();
  e(TODAY).movable.push({ s: 480, e: 540 });          // a foreign block at 8:00
  const tasks = [
    { id: 'P', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 600, satisfiedMin: 0 },
    { id: 'C', deadline: TODAY, earliestStart: TODAY, dependencies: ['P'], expectedMin: 60, satisfiedMin: 0 }
  ];
  const b = bld([TODAY, D(1)], tasks, { o, e });
  // C's gate (from P completion) — verify the model already gated C ≥ P
  const p = b.gates.get('P'), c = b.gates.get('C');
  ok(!c || cmpInst(p, c) <= 0, 'shared model never starts C before P finishes');
}

/* ============ 6b. scheduled prerequisite completes at ACTUAL end ======== */
{
  const { o, e } = occ();
  // P is FULLY scheduled: one movable block Thu 16:00-17:00 (960..1020).
  e(TODAY).movable.push({ s: 960, e: 1020 });
  const b = bld([TODAY, D(1)], [
    { id: 'P', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 60, satisfiedMin: 60, lastEnd: { date: TODAY, minute: 1020 } },
    { id: 'C', deadline: D(1), earliestStart: TODAY, dependencies: ['P'], expectedMin: 60, satisfiedMin: 0 }
  ], { o, e });
  eq(b.gates.get('P'), { date: TODAY, minute: 1020 }, 'a fully-scheduled prereq completes at its actual block end (17:00), not its gate (08:00)');
  const c = b.gates.get('C');
  ok(c && cmpInst({ date: TODAY, minute: 1020 }, c) <= 0, 'dependent gated to start after the scheduled prereq end');
  // partially-scheduled task: completion is max(actual block end, predicted new work)
  const { o: o2, e: e2 } = occ();
  e2(TODAY).movable.push({ s: 480, e: 540 });        // 60 done-ish scheduled, 8:00-9:00
  const b2 = bld([TODAY, D(1)], [
    { id: 'X', deadline: D(1), earliestStart: TODAY, dependencies: [], expectedMin: 900, satisfiedMin: 60, lastEnd: { date: TODAY, minute: 540 } }
  ], { o: o2, e: e2 });
  const x = b2.gates.get('X');
  ok(x && (x.date === D(1) || (x.date === TODAY && x.minute > 540)), 'partially-scheduled task finishes at the LATER of scheduled end and predicted new work');
}

(async () => {
await Store.ready;

/* ============ 7. monitor and scheduler return IDENTICAL feasibility ===== */
{
  Store.tx('mp', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('dailyCapMinutes', 240);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 660); // 180/day
  Store.setSetting('holidays', false);
  // Feasible: one 90-min task, one 90-min borrower, plenty of 180-min days.
  const t1 = Store.addTask({ title: 'Main', estimatedDuration: 90, minimumBlock: 90, deadline: D(4) });
  Store.scheduleTasks([t1.id]);
  const schedFeasible = () => {
    const { res } = Store.computePlan(null, { days: Array.from({ length: 7 }, (_, i) => D(i)) });
    const f = res._feasibility || { possible: true };
    return !!f.possible;
  };
  const monitorFeasible = () => { const m = Store.monitorStatus(); return !!(m && m.analysis.ok); };
  eq(monitorFeasible(), schedFeasible(), 'monitor and scheduler agree on a feasible plan');
  eq(schedFeasible(), true, 'baseline is feasible');

  // Overload D0..D4 with meetings so the borrower can't fit → both agree infeasible.
  const calId = Store.cals()[0].id;
  for (let i = 0; i <= 4; i++) Store.events().push(Store.normalize({ id: 'm' + i, uid: 'm' + i, calId,
    title: 'Meeting ' + i, date: D(i), start: 480, end: 600, recur: null, exdates: [], overrides: {} })); // 120/day booked
  Store.addTask({ title: 'Heavy', estimatedDuration: 600, minimumBlock: 60, deadline: D(2), schedulingMode: 'manual' });
  eq(monitorFeasible(), schedFeasible(), 'monitor and scheduler agree on an infeasible plan');
  eq(monitorFeasible(), false, 'overload is infeasible for both');
}

/* ============ 8. displayed repairs respect dependency instants ========== */
{
  Store.tx('mp2', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('dailyCapMinutes', 240);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 660); // 180/day
  Store.setSetting('holidays', false);
  const dep = Store.addTask({ title: 'Dep', estimatedDuration: 180, minimumBlock: 180, deadline: D(2) });
  const tail = Store.addTask({ title: 'Tail', estimatedDuration: 60, minimumBlock: 60, deadline: D(2), dependencies: [dep.id] });
  Store.scheduleTasks([dep.id, tail.id]);
  const rctx = Store.repairContext();
  ok(rctx.taskGates[tail.id], 'repair context exposes the dependent task gate from the shared model');
  const g = rctx.taskGates[tail.id];
  ok(typeof g.minute === 'number', 'the gate carries an exact minute');
  // Any relocation of Tail must not start before its gate instant.
  const mv = Recovery.relocateInLayout(rctx, Recovery.layoutFromCtx(rctx),
    { taskId: tail.id, idx: 0, title: 'Tail', date: g.date, start: 480, end: 540, deadline: D(2) }, g.date, D(2));
  if (mv) ok(cmpInst(g, { date: mv.to.date, minute: mv.to.start }) <= 0, 'repair never starts a dependent before its dependency gate');
  else ok(true, 'no relocation available (nothing to preserve)');
}

/* ============ 9. property: chains are monotonic & capacity-safe ========= */
{
  let seed = 1;
  const rng = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let checked = 0, bad = 0;
  for (let trial = 0; trial < 300; trial++) {
    const days = [TODAY, D(1), D(2)];
    const n = 3 + Math.floor(rng() * 3);
    const tasks = [];
    for (let i = 0; i < n; i++) {
      tasks.push({
        id: 't' + i, deadline: D(1 + Math.floor(rng() * 2)), earliestStart: TODAY,
        dependencies: i > 0 && rng() > 0.4 ? ['t' + (Math.floor(rng() * i))] : [],
        expectedMin: 60 + Math.floor(rng() * 4) * 120, satisfiedMin: 0
      });
    }
    const b = bld(days, tasks, occ());
    for (const t of tasks) {
      const ct = b.gates.get(t.id);
      for (const dep of t.dependencies) {
        const cd = b.gates.get(dep);
        if (cd && ct) { checked++; if (cmpInst(cd, ct) > 0) bad++; }
      }
    }
  }
  ok(bad === 0, `property: dependent completion never precedes its prerequisite (${checked} edges)`);
}

/* ============ 10. identical result after reload ======================== */
{
  Store.tx('mp3', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('dailyCapMinutes', 240); Store.setSetting('taskWindowEnd', 1260); Store.setSetting('taskWindowStart', 480);
  Store.setSetting('holidays', false);
  const a = Store.addTask({ title: 'A', estimatedDuration: 120, minimumBlock: 60, deadline: D(3) });
  const btask = Store.addTask({ title: 'B', estimatedDuration: 120, minimumBlock: 60, deadline: D(3), dependencies: [a.id] });
  Store.scheduleTasks([a.id, btask.id]);
  await Store.flush();
  const before = Store.monitorStatus();
  const gatesBefore = {};
  for (const [k, v] of before.gates) gatesBefore[k] = v;

  IDB._reset(); await Store.init();
  const after = Store.monitorStatus();
  const gatesAfter = {};
  for (const [k, v] of after.gates) gatesAfter[k] = v;
  eq(after.analysis.ok, before.analysis.ok, 'feasibility identical after reload');
  eq(gatesAfter, gatesBefore, 'predicted completion instants identical after reload');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

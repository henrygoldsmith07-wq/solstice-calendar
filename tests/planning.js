'use strict';
require('fake-indexeddb/auto');
/* Unified-planning regression tests: node tests/planning.js
   Proves one authoritative scheduling-truth model — scheduler, monitor,
   recovery and robustness can no longer contradict each other. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Planning = globalThis.Planning,
  Learning = globalThis.Learning, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
// deterministic clock: pin "today" so week/holiday arithmetic does not depend
// on when the suite runs. A mid-week anchor keeps every D(n) offset out of real
// US-holiday territory (the suite previously failed whenever an offset day
// landed on a holiday, e.g. Columbus Day, because the holiday-aware validator
// then rejected a move the test expected to stick: see #audit flakiness).
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

(async () => {
await Store.ready;

/* ================= 1. overlapping events counted ONCE ================ */
{
  const window = { start: 480, end: 1260 };   // 780 min
  // two fixed events that overlap each other: 480-900 and 600-1200
  const day = { fixed: [{ s: 480, e: 900 }, { s: 600, e: 1200 }] };
  const st = Planning.dayCapacity(day, window, Infinity, 1);
  eq(st.fixedMin, 720, 'overlapping meetings merge (counted once, not 420+600)');
  eq(st.remainingClock, 60, 'remaining clock after the merged meetings');
}

/* ================= 2. task cap independent of meetings =============== */
{
  const window = { start: 480, end: 1260 };   // 780
  // A day booked solid by meetings but with ZERO task work: the task cap is
  // untouched by meetings; only wall clock shrinks.
  const meetingsOnly = Planning.dayCapacity({ fixed: [{ s: 480, e: 1080 }] }, window, 240, 1); // 600 meeting
  eq(meetingsOnly.taskCapRemaining, 240, 'a 600m meeting never eats the 240m task cap');
  eq(meetingsOnly.remainingClock, 180, '…but it does reduce wall clock');
  eq(meetingsOnly.usable, 180, 'usable = min(remainingClock, taskCapRemaining)');
  // Task work consumes the cap: 240m of movable work exhausts a 240m day.
  const taskOnly = Planning.dayCapacity({ movable: [{ s: 480, e: 720 }] }, window, 240, 1); // 240 task
  eq(taskOnly.taskWork, 240, 'taskWork counts TASK blocks only');
  eq(taskOnly.taskCapRemaining, 0, 'the 240m of task work exhausts the cap');
}

/* ================= 3. monitor and scheduler agree on capacity ========= */
{
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id: 'meet', uid: 'meet', calId, title: 'Class',
    date: D(1), start: 540, end: 720, recur: null, exdates: [], overrides: {} }));
  Store.addTask({ title: 'Reading', estimatedDuration: 120, minimumBlock: 60, deadline: D(6) });
  Store.scheduleTasks(null);
  const days = Array.from({ length: 7 }, (_, i) => D(i));
  const prof = Learning.profile(Store.outcomes());
  const hm = Store.horizonModel(days, prof);
  const ms = Store.monitorStatus(days);
  const sumUsable = ds => days.reduce((n, d) => n + (ds[d] ? ds[d].usable : 0), 0);
  ok(hm && hm.dayState && ms && ms.dayState, 'both expose shared day states');
  eq(sumUsable(hm.dayState), sumUsable(ms.dayState), 'robustness and monitor read the SAME capacity');
  const capV = Store.validateSchedule(
    Store.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id }))), {}).capViolations;
  eq(capV.length, 0, 'scheduler never over-fills the daily task cap');
  eq(ms.analysis.ok, true, 'feasible plan → monitor agrees (no risk)');
}

/* ================= 4. dependency chains reduce future capacity ====== */
{
  const base = {
    today: TODAY, days: [TODAY, D(1)], window: { start: 0, end: 1000 }, dailyCap: Infinity,
    capacityByDay: { [TODAY]: 120, [D(1)]: 120 }
  };
  const hard = Planning.build({ ...base, tasks: [
    { id: 'A', title: 'A', deadline: TODAY, gate: TODAY, expectedMin: 200, satisfiedMin: 0, dependencies: [] },
    { id: 'B', title: 'B', deadline: D(1), gate: TODAY, expectedMin: 120, satisfiedMin: 0, dependencies: ['A'] }
  ] });
  eq(hard.gates.get('A'), null, 'unfinished A has no completion (still in debt)');
  ok(hard.risks.some(r => r.taskIds.includes('B')), 'B is blocked by the unfinished dependency A');
  ok(hard.risks.some(r => r.taskIds.includes('A')), 'A itself is reported infeasible');
  const soft = Planning.build({ ...base, tasks: [
    { id: 'A', title: 'A', deadline: TODAY, gate: TODAY, expectedMin: 120, satisfiedMin: 0, dependencies: [] },
    { id: 'B', title: 'B', deadline: D(1), gate: TODAY, expectedMin: 120, satisfiedMin: 0, dependencies: ['A'] }
  ] });
  eq(soft.ok, true, 'feasible chain: A finishes, B still fits on the later day');
}

/* ================= 5. multi-move repair cannot collide + is valid ==== */
{
  Store.tx('sandbox2', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('dailyCapMinutes', 0);            // unlimited cap → clock is the limit
  Store.setSetting('taskWindowStart', 480);
  Store.setSetting('taskWindowEnd', 660);            // 180 min/day
  const calId = Store.cals()[0].id;
  // The deadline day D3 is the only room before it (D0-D2 fully booked),
  // and two later-deadline borrowers are squatting on it.
  for (let i = 0; i <= 2; i++) Store.events().push(Store.normalize({
    id: 'mk' + i, uid: 'mk' + i, calId, title: 'Booked ' + i, date: D(i), start: 480, end: 660,
    recur: null, exdates: [], overrides: {}
  }));
  Store.addTask({ title: 'T1', estimatedDuration: 90, minimumBlock: 90, deadline: D(3), schedulingMode: 'manual' });
  Store.addTask({ title: 'T2', estimatedDuration: 90, minimumBlock: 90, deadline: D(3), schedulingMode: 'manual' });
  const e1 = Store.addTask({ title: 'E1', estimatedDuration: 45, minimumBlock: 45, deadline: D(5) });
  const e2 = Store.addTask({ title: 'E2', estimatedDuration: 45, minimumBlock: 45, deadline: D(5) });
  Store.applyChanges([
    { kind: 'add', taskId: e1.id, block: { date: D(3), start: 480, end: 525 } },
    { kind: 'add', taskId: e2.id, block: { date: D(3), start: 525, end: 570 } }
  ], { record: false });

  let st = Store.monitorStatus();
  ok(!st.analysis.ok, 'borrowers on the deadline day → predicted infeasibility');
  const risk = st.analysis.top;
  eq(risk.deadline, D(3), 'binding day is the deadline day');
  ok(risk.deficitMin > 0, `deficit detected (${risk.deficitMin})`);

  const rctx = Store.repairContext(st.daysList, st.profile);
  const rep = Recovery.proactiveRepair(rctx, risk);
  ok(rep && rep.changes.length >= 2, `multi-move repair relocates both borrowers (${rep && rep.changes.length})`);
  ok(rep.valid === true, 'the displayed repair is validator-backed');

  const slots = rep.changes.filter(c => c.kind === 'move').map(c => `${c.to.date} ${c.to.start}-${c.to.end}`);
  eq(new Set(slots).size, slots.length, 'two moves land in distinct slots (no collision)');
  const dayCounts = {};
  for (const c of rep.changes) dayCounts[c.to.date] = (dayCounts[c.to.date] || 0) + (c.to.end - c.to.start);
  ok(Object.values(dayCounts).every(x => x <= 180), 'no proposal over-fills a day (180/day)');

  const defBefore = rctx.deficit([]);
  const defAfter = rctx.deficit(rep.changes);
  ok(defBefore > defAfter, `applying the repair reduces the deficit (${defBefore} → ${defAfter})`);

  const rbBefore = Store.monitorStatus().robustness.score;
  const n = Store.applyChanges(rep.changes);
  ok(n > 0, 'applyChanges accepted the repair');
  eq(Store.findConflicts().length, 0, 'no conflicts after applying the repair');
  const st2 = Store.monitorStatus();
  ok(st2.analysis.ok || (st2.analysis.top && st2.analysis.top.deficitMin < risk.deficitMin), 'feasibility improved after apply');
  ok(st2.robustness.score >= rbBefore, 'robustness improved or held after apply');

  /* ============== 6. never show a repair applyChanges would reject === */
  {
    Store.setSetting('dailyCapMinutes', 240);
    const rctx2 = Store.repairContext();
    const fake = { kind: 'remaining-work', deadline: D(3), taskIds: ['ghost'], titles: ['Ghost'],
      needMin: 9999, reliableMin: 0, deficitMin: 9999, severity: 'high' };
    const bad = Recovery.proactiveRepair(rctx2, fake);
    ok(bad && (bad.changes.length === 0 || bad.valid === true),
      'no invalid repair is presented (empty or validated)');
    if (bad && bad.changes.length) ok(rctx2.validate(bad.changes).valid, 'any presented repair passes the authoritative validator');
  }

  /* ============== 7. state correct after reload ===================== */
  await Store.flush();
  const predsBefore = Store.predictions().length;
  const blocksBefore = Store.tasks().reduce((n, t) => n + (t.blocks || []).length, 0);
  IDB._reset(); await Store.init();
  eq(Store.predictions().length, predsBefore, 'predictions survive reload');
  eq(Store.tasks().reduce((n, t) => n + (t.blocks || []).length, 0), blocksBefore, 'blocks survive reload');
  const st3 = Store.monitorStatus();
  ok(st3 && typeof st3.robustness.score === 'number', 'robustness recomputes after reload');
  const hm3 = Store.horizonModel(st3.daysList, Learning.profile(Store.outcomes()));
  eq(Object.keys(hm3.dayState).length, st3.daysList.length, 'day states rebuilt after reload');
}

/* ====== 8. Scheduler ⇄ Planning unified by learned expected duration ===== */
{
  Store.tx('mp-unify', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('dailyCapMinutes', 240);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260);
  Store.setSetting('holidays', false);

  const schedTotal = id => Store.findTask(id).blocks.reduce((n, b) => n + (b.end - b.start), 0);
  const schedulerFeasible = () => {
    const { res } = Store.computePlan(null, { days: Array.from({ length: 7 }, (_, i) => D(i)) });
    return !!(res._feasibility || { possible: true }).possible;
  };
  const monitorFeasible = () => { const m = Store.monitorStatus(); return !!(m && m.analysis.ok); };

  // (a) Conservative when SPARSE — no genuine history → schedule the raw estimate.
  {
    const s = Store.addTask({ title: 'Flashcards', project: 'Sparse', estimatedDuration: 60, minimumBlock: 30, maximumBlock: 90, deadline: D(6) });
    Store.scheduleTasks([s.id]);
    ok(schedTotal(s.id) >= 30 && schedTotal(s.id) <= 70, `sparse → ≈ estimate, not inflated (${schedTotal(s.id)}m)`);
    const prof = Learning.profile(Store.outcomes());
    eq(prof.ready, false, 'no genuine actuals yet → profile not ready');
  }

  // Seed 4 GENUINE actuals for project 'Study': you really take ~78 for a 60 estimate.
  for (let i = 0; i < 4; i++) Store.outcomes().push({
    id: 'o' + i, taskId: 'hist' + i, title: 'Study ' + i, project: 'Study',
    plannedMin: 60, placedMin: 60, actualMin: 78, reschedules: 0, deadlineMet: true,
    completed: true, completedAt: Date.now(), blocks: [{ date: D(i), start: 600, end: 660, hour0: 10, moved: false }]
  });

  // (b) Learned expected duration IS applied to scheduling, but CONSERVATIVELY
  //     (4 data points shrink toward 1 → ~1.1x, not the raw 1.3x), and never
  //     inflates from allocation. Genuine actuals raise the target modestly.
  {
    const prof = Learning.profile(Store.outcomes());
    ok(prof.ready && prof.factor > 1.02 && prof.factor <= 1.25, `ready + conservative factor ${prof.factor}`);
    const exp = Learning.expectedDurationMin({ estimatedDuration: 60, project: 'Study' }, prof);
    ok(exp >= 62 && exp <= 78, `expected conservatively raised for a 60 estimate (${exp}m)`);
    const s = Store.addTask({ title: 'Report', project: 'Study', estimatedDuration: 60, minimumBlock: 30, maximumBlock: 90, deadline: D(6) });
    Store.scheduleTasks([s.id]);
    const total = schedTotal(s.id);
    ok(total > 60 && total <= 90, `scheduled MORE than the raw estimate (got ${total}m)`);
    const allBlocks = Store.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id })));
    const v = Store.validateSchedule(allBlocks, {});
    eq(v.violations.filter(x => x.rule === 'min-block').length, 0, 'no runt block below minimumBlock was ever placed');
    const reason = (Store.findTask(s.id).blocks[0].reason || '');
    ok(/learned/.test(reason), `block explains the extra allocation ("${reason}")`);
    // §3 core invariant: a Scheduler-produced plan is never instantly infeasible
    // in Planning, because both reason about the same learned expectedMin.
    eq(schedulerFeasible(), true, 'scheduler fully placed its own learned plan');
    eq(monitorFeasible(), true, 'monitor agrees it is feasible (no false infeasibility)');
  }

  // (c) Genuinely insufficient capacity → BOTH models agree it is infeasible.
  {
    Store.tx('mp-tight', () => { Store.events().length = 0; Store.tasks().length = 0; });
    Store.setSetting('dailyCapMinutes', 45);
    // expected ≈ 68 but only 45 fits before a same-day deadline → debt for both.
    const s = Store.addTask({ title: 'Thesis', project: 'Study', estimatedDuration: 60, minimumBlock: 30, maximumBlock: 90, deadline: D(0) });
    Store.scheduleTasks([s.id]);
    ok(schedTotal(s.id) <= 45, `daily task cap respected (${schedTotal(s.id)}m ≤ 45)`);
    ok(Store.findTask(s.id).unscheduled > 0, 'scheduler leaves the shortfall honestly unscheduled');
    eq(schedulerFeasible(), false, 'scheduler reports infeasible');
    eq(monitorFeasible(), false, 'monitor agrees it is infeasible (same expected duration)');
    Store.setSetting('dailyCapMinutes', 240);
  }

  // (d) Allocation is never treated as effort: placedMin-only outcomes stay neutral.
  {
    Store.tx('mp-alloc', () => { Store.outcomes().length = 0; Store.tasks().length = 0; });
    for (let i = 0; i < 4; i++) Store.outcomes().push({
      id: 'a' + i, taskId: 'x' + i, title: 'Big ' + i, project: 'Big', plannedMin: 60,
      placedMin: 600, actualMin: null, reschedules: 0, deadlineMet: true, completed: true,
      completedAt: Date.now(), blocks: [{ date: D(i), start: 600, end: 660, hour0: 10, moved: false }]
    });
    const prof = Learning.profile(Store.outcomes());
    eq(prof.genuineActuals, 0, 'placedMin (allocation) is never counted as genuine effort');
    eq(prof.ready, false, 'no genuine actuals → not ready → no learned inflation from allocation');
    ok(Learning.expectedDurationMin({ estimatedDuration: 60, project: 'Big' }, prof) === 60, 'expected stays at the raw estimate without genuine data');
  }
}

/* ============ 6. fragmented free time is not usable capacity ==========
   A day can hold a large total of free minutes split into scraps, none of
   which is long enough to host a minimum block. Summing free minutes is blind
   to that, so `usable` reads as a full afternoon while in reality no work can
   be placed at all. `longestFree` exposes the shape of the free time so the
   planner can tell "lots of free time" from "usable free time". */
{
  const window = { start: 480, end: 1260 };
  // 25-minute meetings every 50 minutes, continuing right to the end of the
  // window, so there is no large trailing gap either: every free run is 25m.
  const chop = { fixed: [], protected: [], movable: [], done: [] };
  let cur = 480;
  while (cur + 25 <= window.end) { chop.fixed.push({ s: cur, e: cur + 25 }); cur += 50; }
  const st = Planning.dayCapacity(chop, window, Infinity, 1, 480);
  ok(st.remainingClock >= 300, 'the day reports a large total of free minutes (' + st.remainingClock + ')');
  eq(st.longestFree, 25, 'every free run is only 25m — none can host a 30m block');
  ok(st.freeSegmentCount > 5, 'the free time is reported as several separate segments');
  // a clean open day still reports one long run
  const open = Planning.dayCapacity({ fixed: [{ s: 480, e: 540 }] }, window, Infinity, 1, 480);
  eq(open.longestFree, 720, 'an otherwise-open day reports its full contiguous run');
  eq(open.freeSegmentCount, 1, 'and it is a single segment');

  // the Scheduler agrees: it cannot place a 60m block (min 30) into the
  // chopped day even though 300+ free minutes exist, and reports it honestly
  // as unscheduled rather than inventing a placement.
  const res = Scheduler.buildPlan(
    [{ id: 'frag', title: 'frag', estimatedDuration: 60, minimumBlock: 30, maximumBlock: 60,
      splittable: true, schedulingMode: 'auto', dependencies: [], priority: 'med',
      deadline: TODAY, flexibility: 'movable' }],
    chop.fixed.map(f => ({ date: TODAY, s: f.s, e: f.e })),
    { today: TODAY, days: [TODAY], dayWindow: window, caps: { dailyCap: Infinity },
      now: { date: TODAY, minute: 480 } });
  ok(res.get('frag').unscheduled > 0,
    'a fragmented day yields no placement and an honest unscheduled remainder');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

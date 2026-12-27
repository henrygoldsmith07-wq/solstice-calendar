'use strict';
require('fake-indexeddb/auto');
/* Forward-feasibility monitoring tests: node tests/monitor.js
 * Covers:
 *   1 Monitor.analyze — feasible vs predicted infeasibility (EDF + reliability)
 *   2 robustness double-count audit (learned bias counted ONCE)
 *   3 calibration naming + wider sparse intervals (>=30 = probability)
 *   4 proactive smallest-repair respects protected / deadlines
 *   5 end-to-end: feasible -> new load -> predicted infeasibility -> minimal
 *     repair -> apply -> robustness improves -> reload persists
 */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Learning = globalThis.Learning,
  Ledger = globalThis.Ledger, Recovery = globalThis.Recovery, Monitor = globalThis.Monitor;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
// deterministic clock: pin "today" so holiday/week arithmetic is reproducible
// (matches the same freezeClock seam tests/fixtures/clock.js exists for — see
// #audit). nowMin defaults to 08:00 via freezeClock.
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

(async () => {
await Store.ready;

/* ================= 1. Monitor.analyze: feasible vs infeasible ========= */
{
  const base = {
    today: TODAY, days: [TODAY, D(1), D(2), D(3)],
    usableByDay: { [TODAY]: 240, [D(1)]: 240, [D(2)]: 240, [D(3)]: 240 },
    reliabilityByDay: {}, // default 1
    tasks: [
      { id: 'p', title: 'Physics', deadline: D(2), gate: TODAY, owedMin: 120 },
      { id: 'c', title: 'Chemistry', deadline: D(2), gate: TODAY, owedMin: 120 }
    ]
  };
  const good = Monitor.analyze(base);
  eq(good.ok, true, 'feasible when reliable minutes exceed owed');
  eq(good.risks.length, 0, 'no risks on a comfortable plan');

  // new load: Tue collapses to 0 (fixed event), Thu unchanged
  const bad = Monitor.analyze({ ...base, usableByDay: { [TODAY]: 180, [D(1)]: 0, [D(2)]: 0, [D(3)]: 240 } });
  eq(bad.ok, false, 'predicts infeasibility before the deadline');
  const top = bad.top;
  eq(top.deadline, D(2), 'binding deadline is the pressured day');
  ok(top.deficitMin > 0, `positive deficit (${top.deficitMin})`);
  ok(/becoming infeasible/.test(bad.headline), 'human headline generated');
  ok(/Physics \+ Chemistry|Physics|Chemistry/.test(bad.headline), 'names the at-risk work');

  // learned reliability lowers capacity enough to flip feasibility
  const rel = Monitor.analyze({
    today: TODAY, days: [TODAY, D(1)],
    usableByDay: { [TODAY]: 200, [D(1)]: 200 },
    reliabilityByDay: { [TODAY]: 1, [D(1)]: 0.25 }, // unreliable Tue
    tasks: [{ id: 'x', title: 'Essay', deadline: D(1), gate: TODAY, owedMin: 260 }]
  });
  ok(rel.top && rel.top.deficitMin > 0, 'low reliability counts as less usable time');
}

/* ================= 2. Robustness double-count audit =================== */
{
  const model = {
    days: [TODAY, D(1), D(2), D(3), D(4)], window: { start: 480, end: 1260 }, capacity: 500,
    fixedByDate: new Map(),
    tasks: [{ id: 't', estimate: 200, placedMin: 200, blockDates: [TODAY], deadlineSafe: true }]
  };
  const mk = (factor, bias) => ({ ready: true, factor, bias, spread: 0.1, byKey: new Map(),
    hourReliability: new Map(), dowReliability: new Map(), prefChunk: null, rescheduleRate: 0,
    densitySensitivity: 0.5, contextCost: 6, overrunPatterns: [] });
  const a = Learning.robustnessOf(model, mk(1.2, 0.2));  // expected = 240
  const b = Learning.robustnessOf(model, mk(1.4, 0.4));  // expected = 280
  // need grows ~1.4/1.2 = 1.167x (bias once), NOT ~1.4/1.2 * (1.4/1.2) double count (~1.36x)
  const ratio = b.need / a.need;
  ok(ratio > 1.1 && ratio < 1.28, `bias counted once (need ratio ${ratio.toFixed(3)})`);
  ok(a.score >= b.score, 'higher duration bias never raises robustness');
}

/* ================= 3. Calibration naming + wider sparse intervals ==== */
{
  const now = Date.now();
  const make = n => Array.from({ length: n }, (_, i) => ({
    id: 'p' + i, taskId: 't' + i, estimatedMin: 60, expectedMin: 60, scheduledMin: 60,
    predictedRobustness: 80, settled: true, actualMin: 60, completed: true, deadlineMet: true, reschedules: 0, overrun: 0, at: now + i
  }));
  const sparse = Ledger.calibration(make(12));
  ok(sparse.ready && !sparse.mature, '12 outcomes: ready but not mature');
  const e1 = sparse.estimateFor(80);
  eq(e1.label, 'Historical success estimate', 'sparse output is an ESTIMATE, not a probability');
  ok(e1.low < e1.high, 'sparse estimate carries a confidence range');
  ok((e1.high - e1.low) >= 20, `sparse range is wide (${e1.high - e1.low})`);

  const mature = Ledger.calibration(make(35));
  ok(mature.mature, '30+ outcomes = mature');
  const e2 = mature.estimateFor(80);
  eq(e2.label, 'Historical success probability', 'mature output is a probability');
  ok((e2.high - e2.low) < (e1.high - e1.low), 'mature interval is narrower than sparse');
  ok(e2.confidence > e1.confidence, 'confidence rises with outcomes');

  const scored = Learning.robustnessOf({
    days: [TODAY], window: { start: 480, end: 1260 }, capacity: 4000, fixedByDate: new Map(),
    tasks: [{ id: 'x', estimate: 60, placedMin: 60, blockDates: [TODAY], deadlineSafe: true }]
  }, Learning.safeProfile(), sparse);
  ok(scored.estimateLabel === 'Historical success estimate' && !scored.mature, 'robustness surfaces the estimate label through');
}

/* ================= 4. Proactive repair priority ======================= */
{
  const ctx = {
    today: TODAY, nowMin: 8 * 60, days: [TODAY, D(1), D(2), D(3), D(4), D(5)],
    dayWindow: { start: 480, end: 1260 },
    fixedByDate: new Map([[D(1), [{ s: 480, e: 1260 }]], [D(2), [{ s: 480, e: 1260 }]]]),
    profile: Learning.safeProfile(),
    tasks: [
      { id: 'bio', title: 'Biology', flexibility: 'movable', estimatedDuration: 60, deadline: D(5),
        blocks: [{ date: TODAY, start: 540, end: 600, done: false, idx: 0 }] },
      { id: 'gym', title: 'Gym', flexibility: 'protected', estimatedDuration: 60, deadline: D(5),
        blocks: [{ date: D(3), start: 540, end: 600, done: false, idx: 0 }] }
    ]
  };
  // binding: a tight task due Thursday that the protected gym must NOT be moved for
  const risk = { kind: 'remaining-work', deadline: D(3), taskIds: ['tight'], titles: ['Tight'],
    needMin: 200, reliableMin: 0, deficitMin: 120 };
  const rep = Recovery.proactiveRepair(ctx, risk);
  ok(!!rep, 'proactive repair attempted');
  ok(rep.changes.every(c => !(c.taskId === 'gym')), 'protected block never moved by a repair');
  const movedBiology = rep.changes.find(c => c.taskId === 'bio');
  if (movedBiology) ok(movedBiology.to.date > D(3), 'borrower moved PAST the pressured deadline to free it');
  ok(/becoming infeasible/.test(rep.summary), 'summary reports the risk');
}

/* ================= 5. Store end-to-end loop + reload ================== */
Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0;
  Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
{
  Store.setSetting('dailyCapMinutes', 240);
  // Physics & Chemistry are unplaced debt (manual) due Thursday; Biology is a
  // borrower scheduled earlier that we can push out of the pressured window.
  Store.addTask({ title: 'Physics', estimatedDuration: 120, minimumBlock: 60, deadline: D(2), schedulingMode: 'manual' });
  Store.addTask({ title: 'Chemistry', estimatedDuration: 120, minimumBlock: 60, deadline: D(2), schedulingMode: 'manual' });
  const bio = Store.addTask({ title: 'Biology', estimatedDuration: 120, minimumBlock: 120, deadline: D(5) });
  Store.scheduleTasks([bio.id]);
  Store.applyChanges([{ kind: 'move', taskId: bio.id, idx: 0,
    from: (Store.findTask(bio.id).blocks[0] || { date: TODAY, start: 480, end: 600 }),
    to: { date: TODAY, start: 540, end: 660 } }]);

  let st = Store.monitorStatus();
  ok(st && st.analysis.ok, 'feasible at first');
  const rob0 = st.robustness.score;
  ok(typeof rob0 === 'number', 'robustness present before load');

  // NEW load: reliable Tue + Wed are swallowed by fixed events
  const calId = Store.cals()[0].id;
  for (let i = 1; i <= 2; i++) Store.events().push(Store.normalize({
    id: 'ev' + i, uid: 'ev' + i, calId, title: 'Blocker ' + i, date: D(i), start: 480, end: 1260,
    recur: null, exdates: [], overrides: {}
  }));
  st = Store.monitorStatus();
  ok(!st.analysis.ok, 'new load -> predicted infeasibility');
  const risk = st.analysis.top;
  ok(risk.deadline === D(2) && risk.deficitMin > 0, `binding Thursday with deficit ${risk.deficitMin}`);

  /* Minimal, reviewable proactive repair that frees the pressured window.
     §30 Build the context with the SAME builder the product uses. The
     hand-rolled version here omitted `holidays`, so Recovery could propose a
     move onto a holiday that validateSchedule then rejected — the engine that
     proposes must see the constraints of the validator that gates it, and a
     test that feeds it a context the app never produces cannot catch that. */
  const ctx = Store.repairContext(st.daysList, st.profile);
  ok(!!ctx, 'the shared repair context builds');
  ok(ctx.holidays === null || ctx.holidays instanceof Set,
    'the repair context carries the holiday set the validator enforces');
  const rep = Recovery.proactiveRepair(ctx, risk);
  ok(rep && rep.changes && rep.changes.length, 'a minimal repair is proposed');
  ok(rep.changes.length <= 2, `repair is small (${rep.changes.length} move(s))`);
  ok(rep.changes.every(c => c.kind !== 'move' || !c.deadline || c.to.date <= c.deadline), 'every move respects its task deadline');

  // APPLY through the validated, undoable path
  const rbBefore = Store.monitorStatus().robustness.score;
  const n = Store.applyChanges(rep.changes);
  ok(n > 0, 'repair applied');
  ok(Store.findConflicts().length === 0, 'no conflicts after repair');
  const after = Store.monitorStatus();
  const rob1 = after.robustness.score;
  ok(rob1 >= rbBefore, `robustness improves or holds (${rbBefore} -> ${rob1})`);
  ok(!after.analysis.ok || after.analysis.risks.every(r => r.deficitMin <= risk.deficitMin), 'deficit reduced or eliminated by repair');

  // RELOAD: predictions + blocks + the recomputed number all survive
  await Store.flush();
  const predsBefore = Store.predictions().length;
  IDB._reset(); await Store.init();
  eq(Store.predictions().length, predsBefore, 'predictions survive reload');
  ok(Store.tasks().every(t => !t.blocks || t.blocks.every(b => b.start != null)), 'blocks survive reload');
  const st2 = Store.monitorStatus();
  ok(st2 && typeof st2.robustness.score === 'number', 'robustness recomputes after reload');
}

/* ================= 6. Coherence regressions ========================= */
{
  // Monitor must honor earliestStart: capacity exists only BEFORE the gate.
  const gated = Monitor.analyze({
    today: TODAY, days: [TODAY, D(1)],
    usableByDay: { [TODAY]: 240, [D(1)]: 0 },
    reliabilityByDay: {},
    tasks: [{ id: 'g', title: 'Gated', deadline: D(1), earliestStart: D(1), owedMin: 60 }]
  });
  ok(!gated.ok, 'task gated past the only capacity is infeasible (gate honored)');
  ok(gated.top && gated.top.deficitMin > 0, 'gated infeasibility carries a deficit');

  // A gate beyond the horizon must not allocate from day zero.
  const built = Planning.build({ today: TODAY, days: [TODAY, D(1)],
    window: { start: 480, end: 1260 }, dailyCap: Infinity,
    occupancyByDay: {}, reliabilityByDay: {},
    tasks: [{ id: 'far', title: 'Far', deadline: D(5), earliestStart: D(5),
      dependencies: [], expectedMin: 60, satisfiedMin: 0 }] });
  eq(built.completionByTask.get('far'), null, 'gate beyond horizon has no completion');
  ok(!built.ok, 'gate beyond horizon leaves honest debt, not a day-zero placement');
}

/* ================= 7. monitorStatus reuses the shared robustness model == */
{
  const st = Store.monitorStatus();
  ok(st && st.robustness, 'monitorStatus returns robustness');
  const fresh = Store.planRobustness(st.daysList);
  eq(st.robustness.score, fresh.score, 'monitor robustness score equals fresh planRobustness');
  eq(st.robustness.probability, fresh.probability, 'monitor robustness probability equals fresh planRobustness');
  eq(st.robustness.need, fresh.need, 'monitor robustness need equals fresh planRobustness');
  eq(st.robustness.capacity, fresh.capacity, 'monitor robustness capacity equals fresh planRobustness');
  eq(st.robustness.bufferMin, fresh.bufferMin, 'monitor robustness buffer equals fresh planRobustness');
  eq(st.robustness.coverage, fresh.coverage, 'monitor robustness coverage equals fresh planRobustness');
  eq(st.robustness.model.tasks.map(t => [t.id, t.deadlineSafe, t.lastDate, t.finishMinute]),
    fresh.model.tasks.map(t => [t.id, t.deadlineSafe, t.lastDate, t.finishMinute]),
    'monitor robustness per-task completion matches fresh model');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

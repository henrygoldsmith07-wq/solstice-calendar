'use strict';
require('fake-indexeddb/auto');
/* Adaptive-scheduling tests: node tests/adaptive.js
 * Covers the full personal-adaptive loop:
 *   Learning profile (conservative, safe defaults)
 *   robustness 0-100 (not a probability) + calibration gating
 *   prediction backtesting (Ledger): predicted vs actual — NEVER allocation
 *   Recovery: smallest safe repair, reviewable, with robustness delta
 *   end-to-end prediction -> execution -> overrun -> recovery -> learning -> reload
 */

globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Learning = globalThis.Learning,
  Ledger = globalThis.Ledger, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const between = (v, lo, hi, l) => ok(typeof v === 'number' && v >= lo && v <= hi, `${l} (got ${v})`);

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

/* build an outcome row the way Store.recordOutcome does */
function outcome(project, title, planned, actual, hour0, moved, date, reschedules) {
  return {
    id: 'o:' + Math.random().toString(36).slice(2), taskId: 'tk:' + title, title, project,
    plannedMin: planned, placedMin: planned, actualMin: actual != null ? actual : null,
    reschedules: reschedules || 0, deadlineMet: true, completedAt: Date.now(), completed: true,
    blocks: [{ date: date || TODAY, start: hour0 * 60, end: hour0 * 60 + planned, hour0, moved: !!moved }]
  };
}

(async () => {
await Store.ready;

/* ================= 1. Learning: safe defaults on sparse data ========= */
{
  const p = Learning.profile([]);
  eq(p.ready, false, 'sparse: profile not ready');
  eq(p.factor, 1, 'sparse: duration factor neutral');
  eq(p.bias, 0, 'sparse: no bias');
  eq(Learning.expectedDurationMin({ estimatedDuration: 60 }, p), 60, 'sparse: expected == estimate');
  between(p.spread, 0.1, 0.45, 'spread floored within sane band');
  eq(p.hourReliability.size, 0, 'sparse: no hour reliability');
  eq(p.prefChunk, null, 'sparse: no chunk preference');
}

/* ================= 2. Learning: conservative, not runaway ============= */
{
  // consistent underestimation (always ~1.5x) should calibrate up but capped
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(outcome('physics', 'Physics ' + i, 60, 90, 14 + (i % 3), false));
  const p = Learning.profile(rows);
  ok(p.ready, 'physics actuals -> profile ready');
  ok(p.factor > 1 && p.factor <= 1.6, `factor inflates conservatively (${p.factor})`);
  ok(Learning.expectedDurationMin({ estimatedDuration: 60, project: 'physics' }, p) > 60, 'expected duration grows with evidence');
  // a couple of early-finish reports must not shrink below floor
  const mixed = rows.slice(0, 2).map(o => ({ ...o, actualMin: 30 }));
  const p2 = Learning.profile(mixed);
  ok(p2.factor >= 0.85, 'factor never below 0.85');
}

/* ================= 3. Learning: 8 signals present ==================== */
{
  // 6 sessions same hour (9am) + same weekday (weekly) -> hour & dow buckets
  // reach MIN_BUCKET; some moved + rescheduled -> reschedule/density signals.
  const rows = [];
  for (let i = 0; i < 6; i++)
    rows.push(outcome('maths', 'Maths ' + i, 50, 65, 9, i % 2 === 0, D(i * 7), i % 2 === 0 ? 2 : 0));
  const p = Learning.profile(rows);
  ok(p.hourReliability.size >= 1, 'learned hour-of-day reliability');
  ok(p.dowReliability.size >= 1, 'learned day-of-week reliability');
  ok(typeof p.rescheduleRate === 'number' && p.rescheduleRate > 0, 'learned reschedule frequency');
  ok(typeof p.densitySensitivity === 'number' && p.densitySensitivity >= 0 && p.densitySensitivity <= 1, 'learned density effect');
  ok(typeof p.contextCost === 'number' && p.contextCost >= 3 && p.contextCost <= 20, 'learned context-switch cost');
  ok(Array.isArray(p.overrunPatterns), 'repeated overrun patterns captured');
  ok(p.prefChunk === null || typeof p.prefChunk === 'number', 'preferred chunk length (or null)');
}

/* ================= 4. Robustness is an index 0-100, not a probability = */
{
  const prof = Learning.safeProfile();
  const base = {
    days: [TODAY, D(1), D(2), D(3), D(4)], window: { start: 480, end: 1260 },
    fixedByDate: new Map(),
    tasks: [{ id: 'a', estimate: 60, placedMin: 60, blockDates: [TODAY], deadlineSafe: true }]
  };
  const roomy = Learning.robustnessOf({ ...base, capacity: 4000 }, prof);
  const packed = Learning.robustnessOf({ ...base, capacity: 60 }, prof);
  between(roomy.score, 0, 100, 'robustness within 0-100');
  ok(roomy.score > packed.score, 'more capacity -> higher robustness');
  ok(roomy.probability === null, 'robustness is NOT a probability by default');
  ok(!roomy.calibrated, 'not calibrated without a curve');
  ok(Array.isArray(roomy.drivers) && roomy.drivers.length >= 3, 'robustness exposes drivers');
  // density hurts robustness
  const dense = Learning.robustnessOf({
    ...base, capacity: 1200,
    fixedByDate: new Map([[TODAY, [{ s: 480, e: 1260 }]]])
  }, prof);
  ok(dense.score < roomy.score, 'a wall of fixed events lowers robustness');
}

/* ================= 5. Recovery: smallest safe repair (Physics example) */
{
  // Physics 17:30-18:00 runs +22m -> ends 18:22, colliding with Chemistry 18:00-18:30.
  // Everything else (French 19:00) stays put.
  const ctx = {
    today: TODAY, nowMin: 17 * 60 + 40, days: [TODAY, D(1)],
    dayWindow: { start: 480, end: 1320 }, fixedByDate: new Map(),
    profile: Learning.safeProfile(),
    tasks: [
      { id: 'phys', title: 'Physics', flexibility: 'movable', estimatedDuration: 30, deadline: D(3),
        blocks: [{ date: TODAY, start: 17 * 60 + 30, end: 18 * 60, done: true, idx: 0 }] },
      { id: 'chem', title: 'Chemistry', flexibility: 'movable', estimatedDuration: 30, deadline: D(3),
        blocks: [{ date: TODAY, start: 18 * 60, end: 18 * 60 + 30, done: false, idx: 0 }] },
      { id: 'fr', title: 'French', flexibility: 'movable', estimatedDuration: 30, deadline: D(3),
        blocks: [{ date: TODAY, start: 19 * 60, end: 19 * 60 + 30, done: false, idx: 0 }] }
    ]
  };
  const rep = Recovery.smallestSafeRepair(ctx, { overrun: { taskId: 'phys', idx: 0, overrun: 22, title: 'Physics' } });
  ok(!!rep, 'overrun produced a repair');
  const moves = rep.changes.filter(c => c.kind === 'move');
  const resized = rep.changes.filter(c => c.kind === 'resize');
  eq(resized.length, 1, 'physics block resized once (the overrun itself)');
  eq(moves.length, 1, 'exactly one downstream block moved (smallest repair)');
  eq(moves[0].taskId, 'chem', 'Chemistry is the block that shifts');
  ok(moves[0].to.start >= 18 * 60 + 22, 'Chemistry pushed to clear the overrun');
  ok(!moves.some(m => m.taskId === 'fr'), 'French stays unchanged');
  ok(/Physics ran 22 min long/.test(rep.summary), 'summary names the cause');
  ok(/Robustness \d+ → \d+/.test(rep.summary), 'summary reports robustness before -> after');
  ok(rep.robustnessBefore != null && rep.robustnessAfter != null, 'repair reports robustness endpoints');
}

/* ================= 6. Recovery: protects deadlines / fixed / protected */
{
  // an infeasible block (today after a past deadline) must be relocated before
  // the deadline; robustness should rise.
  const ctx = {
    today: TODAY, nowMin: 9 * 60, days: [TODAY, D(1)],
    dayWindow: { start: 480, end: 1260 },
    fixedByDate: new Map([[TODAY, [{ s: 480, e: 1260 }]]]), // today fully booked by events
    profile: Learning.safeProfile(),
    tasks: [{
      id: 'essay', title: 'Essay', flexibility: 'movable', estimatedDuration: 60, deadline: D(1),
      blocks: [{ date: TODAY, start: 900, end: 960, done: false, idx: 0 }]
    }]
  };
  const rep = Recovery.smallestSafeRepair(ctx);
  ok(!!rep, 'infeasible day -> repair found');
  eq(rep.changes[0].kind, 'move', 'repair is a single move');
  ok(rep.changes[0].to.date > TODAY, 'relocated off the fully-booked day');
  ok(rep.delta === null || rep.delta >= 0, 'robustness never worsens after a repair');
}
{
  // protected blocks and fixed events must never be moved by a repair
  const ctx = {
    today: TODAY, nowMin: 10 * 60, days: [TODAY, D(1)],
    dayWindow: { start: 480, end: 1260 },
    fixedByDate: new Map([[TODAY, [{ s: 600, e: 660 }]]]),
    profile: Learning.safeProfile(),
    tasks: [
      { id: 'prot', title: 'Gym', flexibility: 'protected', estimatedDuration: 60, deadline: D(2),
        blocks: [{ date: TODAY, start: 600, end: 660, done: false, idx: 0 }] },
      { id: 'read', title: 'Read', flexibility: 'movable', estimatedDuration: 60, deadline: D(2),
        blocks: [{ date: TODAY, start: 600, end: 660, done: false, idx: 0 }] }
    ]
  };
  const rep = Recovery.smallestSafeRepair(ctx);
  ok(rep && rep.changes.every(c => !(c.taskId === 'prot' && c.kind === 'move')), 'protected block never moved');
}

/* ================= 7. Backtest: never allocation-as-effort ============ */
{
  const preds = [
    { id: 'p1', taskId: 'a', estimatedMin: 60, expectedMin: 72, scheduledMin: 999,
      predictedRobustness: 80, settled: true, actualMin: 70, completed: true, deadlineMet: true, reschedules: 0, overrun: 0 },
    { id: 'p2', taskId: 'b', estimatedMin: 60, expectedMin: 72, scheduledMin: 1,
      predictedRobustness: 40, settled: true, actualMin: null, completed: false, deadlineMet: false, reschedules: 3, overrun: 0 }
  ];
  const ev = Ledger.evaluate(preds);
  ok(ev.durationMAE != null, 'duration error computed from actuals only');
  // expected 72 vs actual 70 -> ~3% error; scheduledMin (999/1) must not appear
  ok(Math.abs(ev.durationMAE) < 15, `durationMAE from expected-vs-actual, not allocation (${ev.durationMAE})`);
  eq(ev.withActual, 1, 'only the row with a genuine actual counts for duration');
  ok(ev.settled === 2 && ev.completionRate === 50, 'completion uses settled outcomes');
  // calibration not ready on 2 rows
  eq(Ledger.calibration(preds).ready, false, 'calibration needs more settled outcomes');
}

/* ================= 8. Calibration gates a true probability =========== */
{
  const preds = [];
  const now = Date.now();
  for (let i = 0; i < 12; i++) {
    const robs = [30, 55, 78, 90];
    const r = robs[i % 4];
    preds.push({
      id: 'q' + i, taskId: 't' + i, estimatedMin: 60, expectedMin: 60, scheduledMin: 60,
      predictedRobustness: r, settled: true, actualMin: 60 + (i % 3) * 5, completed: true,
      deadlineMet: r >= 70, reschedules: 0, overrun: 0, at: now + i
    });
  }
  const calib = Ledger.calibration(preds);
  ok(calib.ready, 'calibration ready with >= 8 settled outcomes');
  const highP = calib.probabilityFor(92), lowP = calib.probabilityFor(35);
  ok(typeof highP === 'number' && typeof lowP === 'number', 'probabilityFor returns numbers once calibrated');
  ok(highP >= lowP, 'higher robustness -> >= success probability');
  // and the robustness scorer will surface it
  const scored = Learning.robustnessOf({
    days: [TODAY], window: { start: 480, end: 1260 }, capacity: 4000, fixedByDate: new Map(),
    tasks: [{ id: 'x', estimate: 60, placedMin: 60, blockDates: [TODAY], deadlineSafe: true }]
  }, Learning.safeProfile(), calib);
  ok(scored.calibrated && typeof scored.probability === 'number', 'true probability now presented');
}

/* ================= 9. Store loop: predict -> execute -> learn -> reload */
Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0;
  Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
{
  const t = Store.addTask({ title: 'Lab report', project: 'Chemistry', estimatedDuration: 60, minimumBlock: 60, deadline: D(3) });
  Store.scheduleTasks([t.id]);
  // pin the single block at 15:00-16:00 today so the overrun scenario is exact
  Store.applyChanges([{ kind: 'move', taskId: t.id, idx: 0,
    from: (Store.findTask(t.id).blocks[0] || { date: TODAY, start: 480, end: 540 }), to: { date: TODAY, start: 900, end: 960 } }]);
  const pred = Store.findOpenPrediction(t.id);
  ok(!!pred, 'planning recorded a prediction');
  ok(pred.predictedRobustness >= 0 && pred.predictedRobustness <= 100, 'prediction carries robustness 0-100');

  // add a second adjacent task that will collide when the first overruns
  const t2 = Store.addTask({ title: 'Review', project: 'Chemistry', estimatedDuration: 30, minimumBlock: 30, deadline: D(3) });
  Store.scheduleTasks([t2.id]);
  Store.applyChanges([{ kind: 'move', taskId: t2.id, idx: 0,
    from: (Store.findTask(t2.id).blocks[0] || { date: TODAY, start: 480, end: 510 }),
    to: { date: TODAY, start: 960, end: 990 } }]);

  // Start (timer) then report a genuine overrun of 82m against a 60m block
  Store.startBlock(t.id, 0);
  const res = Store.completeBlock(t.id, 0, 82, 'timer');
  ok(res && res.genuineActual === 82 && res.source === 'timer', 'timer/reported actual recorded');
  ok(res.overrun === 22, 'overrun of 22m detected');

  // the prediction settled with the REAL duration, not the 60m allocation
  const settled = Store.findOpenPrediction(t.id);
  eq(settled, null, 'prediction settled after completion');
  const predRow = Store.predictions().filter(p => p.taskId === t.id).pop();
  eq(predRow.actualMin, 82, 'settled prediction kept genuine actual');
  eq(predRow.source, 'timer', 'provenance recorded');

  // outcome feeds the learning profile (genuine actual present)
  const prof = Learning.profile(Store.outcomes());
  eq(prof.genuineActuals >= 1, true, 'outcome has a genuine actual');

  // recovery on the live store: Chemistry review collides -> smallest repair
  const ctx = globalThis.Today ? null : null; // (Today not required here)
  const rc = {
    today: TODAY, nowMin: 960, days: [TODAY, D(1)],
    dayWindow: { start: 480, end: 1260 },
    fixedByDate: new Map([[TODAY, [{ s: 900, e: 982 }]]]), // the overrun now occupies 15:00-16:22
    profile: prof,
    tasks: Store.tasks().filter(x => !x.completed).map(x => ({
      id: x.id, title: x.title, project: x.project, deadline: x.deadline, flexibility: x.flexibility,
      estimatedDuration: x.estimatedDuration,
      blocks: (x.blocks || []).map((b, i) => ({ date: b.date, start: b.start, end: b.end, done: !!b.done, idx: i }))
    }))
  };
  const rep = Recovery.smallestSafeRepair(rc);
  ok(rep && rep.changes.length, 'live-store overrun yields a reviewable repair');
  const before = Store.findTask(t2.id).blocks[0].start;
  const n = Store.applyChanges(rep.changes);
  ok(n > 0, 'repair applied through the validated undoable path');
  ok(Store.findTask(t2.id).blocks[0].start > before, 'colliding review shifted later');
  eq(Store.findConflicts().length, 0, 'no conflicts remain after repair');
}

/* ================= 10. Reload: predictions + blocks + learning persist */
{
  for (let i = 0; i < 3; i++) {
    const tt = Store.addTask({ title: 'Drill ' + i, project: 'Maths', estimatedDuration: 30, minimumBlock: 30, deadline: D(5) });
    Store.scheduleTasks([tt.id]);
    Store.applyChanges([{ kind: 'move', taskId: tt.id, idx: 0,
      from: (Store.findTask(tt.id).blocks[0] || { date: TODAY, start: 480, end: 510 }),
      to: { date: D(i + 1), start: 600, end: 630 } }]);
    Store.completeBlock(tt.id, 0, 40, 'report'); // consistent underestimate
  }
  await Store.flush();
  const predsBefore = Store.predictions().length;
  const blocksBefore = Store.findTask(Store.tasks().find(x => x.title === 'Lab report').id).blocks.length;
  const outBefore = Store.outcomes().length;

  // simulate an app reload
  IDB._reset();
  await Store.init();

  eq(Store.predictions().length, predsBefore, 'predictions survive reload');
  eq(Store.outcomes().length, outBefore, 'outcomes survive reload');
  const lab = Store.findTask(Store.tasks().find(x => x.title === 'Lab report').id);
  eq(lab.blocks.length, blocksBefore, 'task blocks survive reload');
  ok(lab.blocks.every(b => b.start != null && b.end != null), 'reloaded blocks have times');
  const rb = Store.planRobustness();
  between(rb.score, 0, 100, 'robustness recomputes after reload');
  const prof = Learning.profile(Store.outcomes());
  ok(prof.genuineActuals >= 4, 'genuine actuals survive reload and accumulate');
}

/* ================= 11. Robustness counts learned bias once ========== */
{
  const model = {
    days: [TODAY], window: { start: 480, end: 1260 }, capacity: 4000,
    fixedByDate: new Map(),
    tasks: [{ id: 't', estimate: 60, placedMin: 60, blockDates: [TODAY], deadlineSafe: true }]
  };
  const mk = (factor, bias) => ({ ready: true, factor, bias, spread: 0.1, byKey: new Map(),
    hourReliability: new Map(), dowReliability: new Map(), prefChunk: null, rescheduleRate: 0,
    densitySensitivity: 0.5, contextCost: 6, overrunPatterns: [] });
  const hist = r => r.drivers.find(d => d.key === 'history').pct;
  // same uncertainty, different mean bias -> identical history component
  // (the mean already lives in demand; penalizing it again double-counts).
  eq(hist(Learning.robustnessOf(model, mk(1.2, 0.2))),
     hist(Learning.robustnessOf(model, mk(1.4, 0.4))),
     'history driver reflects uncertainty, not mean bias');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

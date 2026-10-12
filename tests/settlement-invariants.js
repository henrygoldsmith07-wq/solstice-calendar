'use strict';
require('fake-indexeddb/auto');
/* §1–§5, §13–§15 settlement invariants: node tests/settlement-invariants.js
   Proves ONE production settlement path (Store.settlePredictionForOutcome),
   atomic outcome+settlement persistence (including under injected write
   failure + retry), the documented selection rule, one-to-one evidence
   accounting across reload, and Ledger/Calibration count agreement. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js',
  'sync-dates.js', 'calibration.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Calibration = globalThis.Calibration;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

async function reload() { globalThis.IDB._reset(); await Store.init(); }

(async () => {
  await Store.ready;

  /* ---------- §3 selection rule: one prediction ---------- */
  {
    const t = Store.addTask({ title: 'Single', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
    Store.predictions().push({ id: 'sp1', taskId: t.id, predictedMin: 60, predictedRobustness: 0.6, createdAt: Date.now() - 2000 });
    const oc = { id: 'oc-single', taskId: t.id, completedAt: Date.now(), deadlineMet: true, reschedules: 0 };
    const settled = Store.settlePredictionForOutcome(oc, { completed: true });
    eq(settled && settled.id, 'sp1', 'single prediction settles');
    eq(settled && settled.settledByOutcomeId, 'oc-single', 'settledByOutcomeId linked');
    Store.outcomes().push({ id: 'oc-single', taskId: t.id, deadlineMet: true, reschedules: 0, completedAt: Date.now() });
    const again = Store.settlePredictionForOutcome(oc, { completed: true });
    eq(again && again.id, 'sp1', 'duplicate call is idempotent (returns the same row)');
    eq(Store.predictions().filter(p => p.settled).length, 1, 'exactly one settled prediction');
  }

  /* ---------- §3 selection rule: several replans, superseded, future-created ---------- */
  {
    const t = Store.addTask({ title: 'Replans', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
    const now = Date.now();
    Store.predictions().push({ id: 'rp1', taskId: t.id, predictedRobustness: 0.5, createdAt: now - 9000 });
    Store.predictions().push({ id: 'rp2', taskId: t.id, predictedRobustness: 0.6, createdAt: now - 6000, superseded: true });
    Store.predictions().push({ id: 'rp3', taskId: t.id, predictedRobustness: 0.7, createdAt: now - 3000 });
    Store.predictions().push({ id: 'rp-future', taskId: t.id, predictedRobustness: 0.9, createdAt: now + 60000 }); // created AFTER the outcome
    const oc = { id: 'oc-replans', taskId: t.id, completedAt: now, deadlineMet: true, reschedules: 0 };
    const settled = Store.settlePredictionForOutcome(oc);
    eq(settled && settled.id, 'rp3', 'newest open non-superseded prediction created BEFORE the outcome settles');
    ok(!Store.predictions().find(p => p.id === 'rp-future').settled, 'prediction created after the outcome is ignored (no time travel)');
    ok(!Store.predictions().find(p => p.id === 'rp2').settled, 'superseded prediction ignored');
    eq(Store.predictions().filter(p => p.settledByOutcomeId === 'oc-replans').length, 1, 'one outcome → exactly one linked prediction');
    // deadline change after settlement: a NEW outcome (different id) may settle the next prediction
    const oc2 = { id: 'oc-replans-2', taskId: t.id, completedAt: now + 90000, deadlineMet: false, reschedules: 2 };
    const settled2 = Store.settlePredictionForOutcome(oc2);
    eq(settled2 && settled2.id, 'rp-future', 'a genuinely later outcome settles the next open prediction');
    // §14: synthetic settlements get outcome rows so global accounting agrees
    Store.outcomes().push({ id: 'oc-replans', taskId: t.id, deadlineMet: true, reschedules: 0, completedAt: now });
    Store.outcomes().push({ id: 'oc-replans-2', taskId: t.id, deadlineMet: false, reschedules: 2, completedAt: now + 90000 });
  }

  /* ---------- §2 atomicity: completion settles inside one tx; write failure retains BOTH ---------- */
  {
    Store._persistence.setRetryDelay(0);
    const t = Store.addTask({ title: 'Atomic', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
    Store.scheduleTasks([t.id], { days: [U.today()] });
    await Store.flush();
    let fail = true;
    Store._persistence.setFault(() => { if (fail) throw new Error('storage down'); });
    Store.completeBlock(t.id, 0);
    let err = null;
    try { await Store.flush(); } catch (e) { err = e; }
    ok(err && err.name === 'PersistenceError', 'persistence failure during settlement surfaces');
    // in memory: outcome created AND prediction settled (consistent pair), nothing half-applied
    const ocCount = Store.outcomes().filter(o => o.taskId === t.id).length;
    const settledCount = Store.predictions().filter(p => p.taskId === t.id && p.settled).length;
    eq([ocCount > 0, settledCount > 0], [true, true], 'outcome + settlement consistent in memory under failure');
    fail = false;
    await Store.retryPersistence();
    await reload();
    eq(Store.outcomes().filter(o => o.taskId === t.id).length, 1, 'outcome persisted exactly once after retry');
    eq(Store.predictions().filter(p => p.settled && p.settledByOutcomeId && p.taskId === t.id).length, 1, 'prediction re-linked after reload — no duplicate evidence');
    Store._persistence.setFault(null);
  }

  /* ---------- §4/§15 stable ids across reload ---------- */
  {
    const t = Store.addTask({ title: 'Reload ids', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
    Store.scheduleTasks([t.id], { days: [U.today()] });
    Store.completeBlock(t.id, 0);
    await Store.flush();
    const ocBefore = Store.outcomes().find(o => o.taskId === t.id);
    const predBefore = Store.predictions().find(p => p.taskId === t.id && p.settled);
    await reload();
    const ocAfter = Store.outcomes().find(o => o.taskId === t.id);
    const predAfter = Store.predictions().find(p => p.taskId === t.id && p.settled);
    eq(ocAfter && ocAfter.id, ocBefore && ocBefore.id, 'outcome id stable across reload');
    eq(predAfter && predAfter.settledByOutcomeId, ocBefore && ocBefore.id, 'prediction→outcome link survives reload exactly');
    eq(Store.outcomes().filter(o => o.taskId === t.id).length, 1, 'no duplicated outcomes after hydration');
    eq(Store.predictions().filter(p => p.settled && p.taskId === t.id).length, 1, 'no duplicated settlements after hydration');
  }

  /* ---------- §13/§14 Ledger/Calibration count agreement ---------- */
  {
    // 5 tasks completed with linked predictions → all three counts agree
    for (let i = 0; i < 5; i++) {
      const t = Store.addTask({ title: 'Agree' + i, estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
      Store.predictions().push({ id: 'ap' + i, taskId: t.id, predictedMin: 60, predictedRobustness: 0.4 + i * 0.1, createdAt: Date.now() - i });
      Store.scheduleTasks([t.id], { days: [U.today()] });
      Store.completeBlock(t.id, 0);
    }
    await Store.flush();
    const ledgerSettled = Store.predictions().filter(p => p.settled && p.settledByOutcomeId).length;
    const diag = Calibration.diagnostics();
    eq(diag.predictionsSettled, ledgerSettled, '§14: diagnostics settled count == Ledger settled count');
    const bands = Calibration.robustnessBands();
    const bandSum = bands.reduce((n, b) => n + b.realizedOutcomes, 0);
    eq(bandSum, diag.settledWithOutcomeLink, '§14: robustness-band realized outcomes == linked-settled count');
    eq(ledgerSettled, diag.settledWithOutcomeLink, '§14: Ledger settled == Calibration linked-settled');
    ok(diag.healthy, '§35 diagnostics: no orphan links, no duplicate links');
  }

  /* ---------- §36/§37 legacy evidence + schema version ---------- */
  {
    Store.predictions().push({ id: 'legacy1', taskId: 'ghost-task', predictedRobustness: 0.9, settled: true }); // pre-v2 evidence, no link
    const bands = Calibration.robustnessBands();
    const legacyInBands = bands.reduce((n, b) => n + b.settledPredictions, 0);
    ok(Store.predictions().find(p => p.id === 'legacy1').legacyUnlinked === true, '§36: unlinked settled prediction marked legacy');
    eq(legacyInBands, Store.predictions().filter(p => p.settled && !p.legacyUnlinked).length, '§36: legacy evidence excluded from band calibration');
    eq(Store.getSyncRow('evidenceSchemaVersion'), 2, '§37: evidence schema version persisted');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 50);
})().catch(e => { console.error(e); process.exit(1); });

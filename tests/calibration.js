'use strict';
require('fake-indexeddb/auto');
/* §15–§25 calibration evidence quality: node tests/calibration.js
   Proves: warning episodes have stable identity (same planning state dedupes,
   changed state opens a new episode); lifecycle settles as materialized /
   avoided / false / expired; precision counts only settled attributable
   episodes; predictions settle exactly once against the covering outcome;
   repaired warnings are counted as avoided, not false. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'planning.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'sync-dates.js', 'calibration.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Calibration = globalThis.Calibration;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
// §18 recall compares a warning's deadline (U.today()-derived, now pinned) against an
// outcome's completedAt, which several cases stamp with Date.now(). Freeze Date.now()
// to the pinned epoch so the horizon check is consistent. This is suite-scoped
// (one Node process per suite) so no restore is needed. NOT the shared fixture:
// duration/timing suites elsewhere depend on real wall-clock deltas.
const FIXED_EPOCH_MS = Date.UTC(2026, 7, 19, 8, 0, 0); // FIXED_TODAY @ 08:00 UTC
Date.now = () => FIXED_EPOCH_MS;
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

(async () => {
  await Store.ready;

  /* ---------- §15 episode identity ---------- */
  {
    const r1 = Calibration.recordWarning('remaining-work', U.addDays(U.today(), 2), ['t1'], { planningStateHash: 'HASH-A' });
    const r2 = Calibration.recordWarning('remaining-work', U.addDays(U.today(), 2), ['t1'], { planningStateHash: 'HASH-A' });
    eq(r2.isNew, false, 'same planning state → SAME episode (dedupe)');
    eq(r1.episode.warningId, r2.episode.warningId, 'identity stable across renders');
    const r3 = Calibration.recordWarning('remaining-work', U.addDays(U.today(), 2), ['t1'], { planningStateHash: 'HASH-B' });
    eq(r3.isNew, true, 'changed planning state → genuinely NEW episode');
    ok(r3.episode.warningId !== r1.episode.warningId, 'new episode has its own identity');
    const r4 = Calibration.recordWarning('overbooked', U.today(), ['t2'], { planningStateHash: 'HASH-A' });
    eq(r4.isNew, true, 'different kind → separate episode even with same hash');
  }

  /* ---------- §16/§17 lifecycle + precision denominator ---------- */
  {
    const rows = Store.allSyncRows();
    const ids = Object.keys(rows).filter(k => k.startsWith('warn:')).map(k => rows[k].warningId);
    eq(ids.length, 3, 'three episodes so far');
    for (let i = 0; i < 11; i++) {
      const r = Calibration.recordWarning('remaining-work', U.addDays(U.today(), 3), ['wtask' + i], { planningStateHash: 'H' + i });
      const outcome = i < 5 ? 'materialized' : i < 9 ? 'avoided_by_repair' : i < 11 ? 'false_alarm' : 'expired';
      Calibration.settleWarning(r.episode.warningId, outcome);
    }
    const st = Calibration.warningStats();
    eq(st.settled, 11, 'precision counts settled episodes only');
    eq(st.materialized, 5, 'materialized counted');
    eq(st.avoidedByRepair, 4, 'repaired warnings counted as AVOIDED, not false (§16)');
    eq(st.falseAlarms, 2, 'false alarms counted separately');
    eq(st.unresolved, 3, 'unresolved excluded from the settled set (3 open episodes)');
    // §6/§7: correct = materialized(5) + avoided(4) = 9; false = 2 → precision 9/11
    ok(typeof st.precision === 'object' && st.precision.rate === 0.818,
      'precision = (materialized+avoided)/(correct+false) = 9/11; expired/unresolved excluded (§6/§9)');
    ok(st.precision.note.includes('avoided_by_repair') && st.precision.note.includes('excluded from the denominator'), '§6/§9 semantics stated in the metric');
    eq(st.correct, 9, 'correct = materialized + avoided');
    eq(st.unknown, 3, 'unknown = unresolved only here (expired none)');
  }

  /* ---------- §25 settled-only guarantee: repaired ≠ false ---------- */
  {
    const st = Calibration.warningStats();
    eq(st.avoidedByRepair + st.falseAlarms, 6, 'avoided and false are disjoint sets (4 + 2)');
  }

  /* ---------- §18 recall over observable failures ---------- */
  {
    const before = Calibration.recallStats();
    Store.outcomes().push({ id: 'o-unwarned', taskId: 'never-warned', title: 'X', project: '',
      plannedMin: 60, placedMin: 60, actualMin: 90, reschedules: 3, deadlineMet: false, completedAt: Date.now(), completed: true });
    const afterUnwarned = Calibration.recallStats();
    eq(afterUnwarned.failures, before.failures + 1, 'observable failure recorded');
    eq(afterUnwarned.warned, before.warned, 'unwarned failure does NOT count as recalled');
    Store.outcomes().push({ id: 'o-warned', taskId: 'wtask0', title: 'Y', project: '',
      plannedMin: 60, placedMin: 60, actualMin: 90, reschedules: 3, deadlineMet: false, completedAt: Date.now(), completed: true });
    const afterWarned = Calibration.recallStats();
    eq(afterWarned.warned, before.warned + 1, 'warned failure counted in recall');
  }

  /* ---------- §19/§20/§25 prediction settlement ---------- */
  {
    const t = Store.addTask({ title: 'Settle me', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
    Store.predictions().push({ id: 'p1', taskId: t.id, predictedMin: 60, predictedRobustness: 0.55, createdAt: Date.now() - 5000 });
    Store.predictions().push({ id: 'p2', taskId: t.id, predictedMin: 60, predictedRobustness: 0.7, createdAt: Date.now() - 3000, superseded: true });
    Store.predictions().push({ id: 'p3', taskId: t.id, predictedMin: 60, predictedRobustness: 0.8, createdAt: Date.now() - 1000 });
    const outcome = { id: 'out-final', taskId: t.id, title: 'Settle me', plannedMin: 60, actualMin: 55,
      reschedules: 0, deadlineMet: true, completedAt: Date.now(), completed: true };
    Store.outcomes().push(outcome);   // the realized outcome exists in the ledger
    const s1 = Calibration.settlePredictionForOutcome(outcome);
    ok(s1 && s1.id === 'p3', 'the newest OPEN (non-superseded) prediction settles');
    eq(s1.settledByOutcomeId, 'out-final', 'settled against exactly this outcome');
    Calibration.settlePredictionForOutcome(outcome);
    eq(Store.predictions().filter(p => p.settled).length, 1, 'exactly one settled prediction for one outcome');
    Calibration.settlePredictionForOutcome(outcome);
    const bands = Calibration.robustnessBands();
    const totalRealized = bands.reduce((n, b) => n + b.realizedOutcomes, 0);
    eq(totalRealized, 1, 'one realized outcome evaluated exactly once across bands');
    const unsettledBand = bands.reduce((n, b) => n + b.settledPredictions, 0);
    eq(unsettledBand, 1, 'unsettled predictions excluded from band evidence');
  }

  /* ---------- §21 versioned success definition ---------- */
  {
    const rep = Calibration.report();
    eq(rep.successDefinition.version, 1, 'success definition versioned');
    ok(/deadline met/i.test(rep.successDefinition.text), 'definition text exposed');
    ok(Calibration.SUCCESS_DEFINITION.evaluate({ deadlineMet: true, reschedules: 0 }), 'definition: clean success');
    ok(!Calibration.SUCCESS_DEFINITION.evaluate({ deadlineMet: true, reschedules: 5 }), 'definition: severe reschedules fail');
  }

  /* ---------- report shape ---------- */
  {
    const rep = Calibration.report();
    ok(rep.warningRecall && typeof rep.warningRecall.rate === 'number', 'recall reported');
    ok(rep.warningEpisodes && typeof rep.warningEpisodes.avoidedByRepair === 'number', 'episode breakdown in report');
    ok(rep.caveat.includes('no scheduler change'), 'guardrail stated');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 50);
})().catch(e => { console.error(e); process.exit(1); });

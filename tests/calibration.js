'use strict';
require('fake-indexeddb/auto');
/* §26 calibration reporting: node tests/calibration.js
   Proves the report computes planned-vs-actual, deadline success and plan
   stability from on-device data, refuses to over-claim below MIN_SAMPLES,
   and honestly marks un-instrumented signals as unavailable. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'store.js', 'calibration.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Calibration = globalThis.Calibration;
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}: ${JSON.stringify(a)} != ${JSON.stringify(e)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

(async () => {
  await Store.ready;
  const empty = Calibration.report();
  eq(empty.samples.outcomes, 0, 'empty store → zero samples');
  eq(empty.sufficientData, false, 'insufficient data flagged');
  eq(empty.warningPrecision, 'unavailable — warnings are not yet logged with outcomes', 'un-instrumented metric honestly unavailable');
  ok(empty.plannedVsActual === null, 'no fabricated ratios without data');

  /* synthetic longitudinal use: 60 completed tasks with outcomes */
  for (let i = 0; i < 60; i++) {
    const t = Store.addTask({ title: 'T' + i, estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
    Store.scheduleTasks([t.id], { days: [U.today()] });
    Store.outcomes().push({
      id: 'o' + i, taskId: t.id, title: t.title, project: '',
      plannedMin: 60, placedMin: 60, actualMin: i % 2 ? 90 : 45,   // mean ratio 1.125
      reschedules: i % 3, deadlineMet: i % 4 !== 0,
      predictedRobustness: 0.6, completedAt: Date.now() + i, completed: true
    });
  }
  const rep = Calibration.report();
  eq(rep.samples.outcomes, 60, 'samples counted');
  eq(rep.sufficientData, true, 'MIN_SAMPLES threshold respected');
  eq(rep.plannedVsActual.meanActualOverPlanned, 1.125, 'planned-vs-actual bias computed');
  ok(rep.deadlineSuccess.total === 60 && rep.deadlineSuccess.met === 45, 'deadline success counted');
  eq(rep.deadlineSuccess.rate, 0.75, 'deadline rate');
  eq(rep.planStability.meanReschedulesPerTask, 1, 'plan stability (mean reschedules: mean of i%3)');
  ok(rep.caveat.includes('no scheduler change'), '§26/§27 guardrail stated in the report');
  await Store.flush();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

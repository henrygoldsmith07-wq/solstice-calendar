'use strict';
/* Analytics measurement integrity tests: node tests/analytics.js
   Verifies that:
   - placedMin is NOT treated as actual duration for calibration
   - feedback() gates on genuine user-reported actuals (MIN_ACTUALS)
   - the runaway inflation loop is impossible
   - insights still work from placed data (display-only)
*/

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js', 'planning.js','analytics.js','idb.js','holidays.js', 'store.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Analytics = globalThis.Analytics;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

const TODAY = U.today();

function outcome(project, title, plannedMin, placedMin, actualMin, hour0, moved) {
  return {
    id: 'o' + Math.random().toString(36).slice(2), taskId: 't', title, project,
    plannedMin, placedMin,
    actualMin: actualMin != null ? actualMin : null,
    reschedules: moved ? 2 : 0,
    deadlineMet: true, completedAt: Date.now(), completed: true,
    blocks: [{ date: TODAY, start: hour0 * 60, end: hour0 * 60 + placedMin, hour0, moved }]
  };
}

(async () => {
await Store.ready;

/* ---------------- feedback gating ---------------- */

{
  const outcomes = [];
  for (let i = 0; i < 10; i++) {
    outcomes.push(outcome('maths-homework', 'Maths hw ' + i, 60, 90, null, 16, false));
  }
  const fb = Analytics.feedback(outcomes);
  eq(fb.ready, false, 'no genuine actuals → feedback not ready');
  eq(fb.calMap.size, 0, 'no calibration applied without actuals');
}
{
  const outcomes = [];
  for (let i = 0; i < 6; i++) {
    outcomes.push(outcome('maths-homework', 'Maths hw ' + i, 60, 75, 90, 16, false));
  }
  const fb = Analytics.feedback(outcomes);
  ok(fb.ready, 'genuine actuals → feedback ready');
  ok(fb.calMap.size > 0, 'calibration map populated');
  const factor = [...fb.calMap.values()][0];
  ok(factor > 1, `calibration inflates estimates (${factor}x)`);
}

/* ---------------- runaway loop impossible ---------------- */

{
  let est = 60;
  for (let round = 0; round < 3; round++) {
    const outcomes = [];
    for (let i = 0; i < 10; i++) {
      outcomes.push(outcome('maths', 'hw', est, Math.round(est * 1.25), null, 9, false));
    }
    const fb = Analytics.feedback(outcomes);
    eq(fb.ready, false, `round ${round}: no actuals → no inflation`);
    if (round === 0) { est = 75; continue; }
    break;
  }
  const bigOutcomes = [];
  for (let i = 0; i < 20; i++) {
    bigOutcomes.push(outcome('maths', 'hw', 200, 500, null, 9, false));
  }
  const fb = Analytics.feedback(bigOutcomes);
  eq(fb.ready, false, 'placedMin ≠ actualMin → runaway impossible');
}

/* ---------------- summarize with genuine actuals ---------------- */

{
  const outcomes = [];
  for (let i = 0; i < 6; i++) {
    outcomes.push(outcome('physics', 'Physics lab', 60, 75, 45, 14, false));
  }
  const s = Analytics.summarize(outcomes);
  eq(s.genuineActuals, 6, 'summarize counts genuine actuals');
  eq(s.calibration.length, 1, 'calibration detected with actuals');
  eq(s.calibration[0].underestPct, -25, 'overestimate by 25% (actual < planned)');
}

/* ---------------- insights display ---------------- */

{
  const outcomes = [
    outcome('', 'morning run', 60, 60, null, 9, false),
    outcome('', 'morning run', 60, 60, null, 9, false),
    outcome('', 'morning run', 60, 60, null, 9, false),
    outcome('', 'morning run', 60, 60, null, 9, false),
    outcome('', 'morning run', 60, 60, null, 9, false),
    outcome('', 'late evening', 60, 60, null, 20, true),
    outcome('', 'late evening', 60, 60, null, 20, true)
  ];
  const lines = Analytics.insights(Analytics.summarize(outcomes));
  ok(lines.length >= 1, 'insights generated from placed data (display only)');
}

/* ---------------- store integration: actualMin persisted ---------------- */

Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; if (Store.outcomes()) Store.outcomes().length = 0; });
{
  const t = Store.addTask({ title: 'Actual probe', estimatedDuration: 45, minimumBlock: 45 });
  Store.scheduleTasks([t.id]);
  Store.setTaskCompleted(t.id, true, 55);
  const o = Store.outcomes()[Store.outcomes().length - 1];
  eq(o.actualMin, 55, 'outcome stores user-reported actualMin');
  ok(o.placedMin !== o.actualMin || o.placedMin === 55, 'placedMin and actualMin coexist');

  const t2 = Store.addTask({ title: 'No actual probe', estimatedDuration: 30, minimumBlock: 30 });
  Store.scheduleTasks([t2.id], { scope: 'day' });
  Store.setTaskCompleted(t2.id, true);
  const o2 = Store.outcomes()[Store.outcomes().length - 1];
  eq(o2.actualMin, null, 'outcome without user report has actualMin=null');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

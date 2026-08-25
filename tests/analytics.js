'use strict';
/* Planning analytics tests: node tests/analytics.js */

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','idb.js','store.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Analytics = globalThis.Analytics;

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

const TODAY = U.today();

function outcome(project, title, plannedMin, placedMin, hour0, moved, deadlineMet) {
  return {
    id: 'o' + Math.random().toString(36).slice(2), taskId: 't', title, project,
    plannedMin, placedMin, reschedules: moved ? 2 : 0,
    deadlineMet: !!deadlineMet, completedAt: Date.now(), completed: true,
    blocks: [{ date: TODAY, start: hour0 * 60, end: hour0 * 60 + placedMin,
      hour0, moved }]
  };
}

(async () => {
await Store.ready;

/* pure summarize */
{
  const outcomes = [];
  // maths homework chronically underestimated
  for (let i = 0; i < 6; i++) {
    outcomes.push(outcome('maths-homework', 'Maths hw ' + i, 60, 75, 16, false, true));
  }
  const s = Analytics.summarize(outcomes);
  eq(s.calibration.length, 1, 'calibration: key detected');
  eq(s.calibration[0].underestPct, 25, 'underestimation = 25%');
  ok(s.calibration[0].key.includes('maths'), 'calibration key from project');
}
{
  const outcomes = [];
  // 5 sessions starting 09:00 that never moved; 5 at 20:00 that always did
  for (let i = 0; i < 5; i++) outcomes.push(outcome('', 'morning run', 60, 60, 9, false, true));
  for (let i = 0; i < 5; i++) outcomes.push(outcome('', 'late evening', 60, 60, 20, true, true));
  const s = Analytics.summarize(outcomes);
  eq(s.hourReliability.get(9), 1, 'hour reliability: 09:00 never rescheduled');
  eq(s.hourReliability.get(20), 0, 'hour reliability: 20:00 always rescheduled');
}

/* feedback -> scheduler uses calibration */
sandboxStore();
{
  // six completed maths tasks: actual consistently 50% over plan
  for (let i = 0; i < 6; i++) {
    const t = Store.addTask({ title: 'Maths set ' + i, project: 'maths',
      estimatedDuration: 60, minimumBlock: 60 });
    t.blocks = [{ date: U.addDays(TODAY, -10 - i), start: 600, end: 690, done: true }];
    t.completed = true; t.completedAt = Date.now();
    Store.recordOutcome(t);
  }
  const t = Store.addTask({ title: 'New maths set', project: 'maths',
    estimatedDuration: 60, minimumBlock: 60 });
  const r = Store.scheduleTasks([t.id], { scope: 'day' });
  void r;
  const totalPlaced = (Store.findTask(t.id).blocks || [])
    .reduce((n, b) => n + (b.end - b.start), 0);
  eq(totalPlaced, 90, 'calibrated placement: 60m estimate × 1.5 → 90m scheduled');
  ok(Math.abs((Store.findTask(t.id).blocks.reduce((n, b) => n + (b.end - b.start), 0)) - 90) < 5,
    'placed minutes match calibration');
}

/* outcome recorded on completion */
{
  const t = Store.addTask({ title: 'Outcome probe', estimatedDuration: 45,
    minimumBlock: 45, project: 'probe' });
  Store.scheduleTasks([t.id]);
  const nBefore = Store.outcomes().length;
  Store.setTaskCompleted(t.id, true);
  eq(Store.outcomes().length, nBefore + 1, 'completion records an outcome');
  const o = Store.outcomes()[Store.outcomes().length - 1];
  eq(o.deadlineMet, true, 'outcome: no deadline counts as met');
  await Store.flush();
}

/* insights gating */
{
  const few = [outcome('x', 'a', 60, 60, 9, false, true)];
  const linesFew = Analytics.insights(Analytics.summarize(few));
  ok(linesFew.some(l => /Not enough data/.test(l)), 'insights gated by MIN_SAMPLES');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

function sandboxStore() {
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; });
}

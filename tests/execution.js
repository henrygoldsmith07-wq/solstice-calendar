'use strict';
require('fake-indexeddb/auto');
/* Execution capture tests: node tests/execution.js
   §7/§10 — Start/Pause/Resume/Finish accumulate GENUINE elapsed time; skip
   returns minutes to the plan; the timer survives reload; and actual duration
   is NEVER fabricated from allocation. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js','today.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Store = globalThis.Store, Today = globalThis.Today;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };
const near = (a,e,tol,l)=> ok(a!=null && Math.abs(a-e)<=tol, `${l} (got ${a}, want ~${e})`);

(async () => {
await Store.ready;
Store.tx('sandbox', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
Store.setSetting('holidays', false);
const MIN = 60000;
const mk = () => { const t = Store.addTask({ title:'S'+Math.random().toString(36).slice(2,6), estimatedDuration:60, minimumBlock:60, maximumBlock:60, deadline: U.addDays(U.today(),2) }); Store.scheduleTasks([t.id]); return t.id; };

/* Start → elapsed accumulates from the clock */
{
  const id = mk();
  Store.startBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 5*MIN;   // simulate 5 min of real work
  near(Store.measuredMinutes(id, 0), 5, 1, 'measured minutes after ~5m running');
  ok(Store.sessionState(id,0).running === true, 'session reports running');
}

/* Pause → banks time; Resume → continues; Finish → genuine actual is the sum */
{
  const id = mk();
  Store.startBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 5*MIN;
  const paused = Store.pauseBlock(id, 0);
  near(paused.accruedMin, 5, 1, 'pause banked ~5m');
  ok(Store.sessionState(id,0).running === false && Store.sessionState(id,0).paused === true, 'state is paused');
  Store.resumeBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 3*MIN;   // 3 more minutes
  near(Store.measuredMinutes(id, 0), 8, 1, 'resumed session totals ~8m');
  const res = Store.completeBlock(id, 0, null, 'timer');
  near(res.genuineActual, 8, 1, 'completion actual is accumulated elapsed (~8m)');
  eq(res.source, 'timer', 'provenance is the timer, not a fabricated report');
}

/* Reload persistence: an open run survives and keeps counting */
{
  const id = mk();
  Store.startBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 6*MIN;
  await Store.flush();
  IDB._reset(); await Store.init();
  const b = Store.findTask(id).blocks[0];
  ok(b && b.active === true, 'active session restored after reload');
  ok(b && b.startedAt != null, 'startedAt persisted across reload');
  near(Store.measuredMinutes(id, 0), 6, 1, 'elapsed continues across reload (not reset)');
  // pause then reload preserves the banked amount too
  Store.pauseBlock(id, 0); await Store.flush();
  IDB._reset(); await Store.init();
  near(Math.round((Store.findTask(id).blocks[0].accruedMs)/MIN), 6, 1, 'accrued time persisted across reload');
}

/* Never fabricate: a never-started block completed with no report → actual null */
{
  Store.tx('o', () => { Store.outcomes().length = 0; });
  const id = mk();
  const res = Store.completeBlock(id, 0, null);
  eq(res.genuineActual, null, 'no timing + no report → no fabricated actual');
  const o = Store.outcomes()[Store.outcomes().length-1];
  ok(!o || o.actualMin == null, 'outcome records actualMin null (allocation never used as effort)');
}

/* Skip returns the minutes to the plan; undo restores; reason kept */
{
  const id = mk();
  const before = Store.findTask(id).blocks.length;
  Store.skipBlock(id, 0, 'Ran out of the day');
  eq(Store.findTask(id).blocks.length, before - 1, 'skip removes the session block');
  eq(Store.findTask(id).skipReason, 'Ran out of the day', 'skip reason recorded on the task');
  Store.undo();
  eq(Store.findTask(id).blocks.length, before, 'undo restores the skipped block');
}

/* Repairs and reviews applied via applyChanges must never erase genuine
   timer evidence: banked minutes and startedAt provenance survive a move. */
{
  Store.tx('o', () => { Store.tasks().length = 0; Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  const id = mk();
  Store.startBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 5*MIN;
  Store.pauseBlock(id, 0);
  const before = Store.findTask(id).blocks[0];
  const startedAt = before.startedAt, accrued = before.accruedMs;
  const ret = Store.applyChanges([{ kind: 'move', taskId: id, idx: 0,
    from: { date: before.date, start: before.start, end: before.end },
    to: { date: before.date, start: 600, end: 660 } }], { record: false });
  ok(ret >= 0, `repair move apply succeeds (${ret})`);
  const after = Store.findTask(id).blocks[0];
  eq(after.accruedMs, accrued, 'banked minutes survive a repair move');
  eq(after.startedAt, startedAt, 'startedAt provenance survives a repair move');
  ok(!after.active && after.runStart == null, 'no phantom open run after the move');
  near(Store.measuredMinutes(id, 0), 5, 1, 'measured total preserved after repair');
}

/* An open run caught by a repair is banked, not discarded */
{
  Store.tx('o', () => { Store.tasks().length = 0; Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  const id = mk();
  Store.startBlock(id, 0);
  Store.findTask(id).blocks[0].runStart = Date.now() - 4*MIN;
  const b = Store.findTask(id).blocks[0];
  const ret = Store.applyChanges([{ kind: 'move', taskId: id, idx: 0,
    from: { date: b.date, start: b.start, end: b.end },
    to: { date: b.date, start: 600, end: 660 } }], { record: false });
  ok(ret >= 0, `active-run repair apply succeeds (${ret})`);
  const a = Store.findTask(id).blocks[0];
  ok(!a.active && a.runStart == null, 'open run is closed by the move');
  near((a.accruedMs || 0) / MIN, 4, 1, 'open elapsed banked into accrued by the move');
  ok(Store.sessionState(id, 0).paused === true, 'session reports paused after repair');
  near(Store.measuredMinutes(id, 0), 4, 1, 'measured total preserved for the banked run');
}

/* Today.nextUp orders by actual date (not one shared "future" bucket)
   and surfaces a paused session before untouched future work. */
{
  Store.tx('o', () => { Store.tasks().length = 0; Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  const at = (title, date) => {
    const t = Store.addTask({ title, estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60,
      schedulingMode: 'auto', deadline: U.addDays(U.today(), 5) });
    Store.findTask(t.id).blocks = [{ date, start: 480, end: 540, done: false }];
    return t.id;
  };
  const far = at('Far', U.addDays(U.today(), 3));
  const nearId = at('Near', U.addDays(U.today(), 1));
  let up = Today.nextUp();
  eq(up.first && up.first.taskId, nearId, 'earlier future date ranks before a later one');
  Store.startBlock(far, 0);
  Store.pauseBlock(far, 0);
  up = Today.nextUp();
  eq(up.first && up.first.taskId, far, 'paused session outranks untouched future work');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
})().catch(e => { console.error(e); process.exit(1); });

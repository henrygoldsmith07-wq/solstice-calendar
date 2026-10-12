'use strict';
require('fake-indexeddb/auto');
/* Replan idempotence: node tests/replan-idempotence.js
   Proves one explicit hypothetical pre-plan state drives both Planning and
   Scheduler, and that plan(state, now) is a fixed point. Exact schedule,
   debt, gates, feasibility and robustness must survive a second identical
   replan, reload, and randomized property trials. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Store = globalThis.Store;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const NOW = { date: TODAY, minute: 480 };
const DAYS = Array.from({length:7},(_,i)=>D(i));

function clean(cap=240) {
  Store.tx('clean', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
  Store.setSetting('dailyCapMinutes', cap);
  Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480);
  Store.setSetting('taskWindowEnd', 1260);
}
function addTask(o) {
  return Store.addTask({ schedulingMode:'auto', flexibility:'movable', priority:'med',
    minimumBlock:30, maximumBlock:120, ...o }).id;
}
function addEvent(o) {
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id:o.id, uid:o.id, calId, title:o.title||o.id,
    date:o.date, start:o.start, end:o.end, recur:null, exdates:[], overrides:{} }));
}
function snapshot(days, now) {
  const tasks = Store.tasks().map(t => ({
    id:t.id,
    blocks:(t.blocks||[]).map(b=>({date:b.date,start:b.start,end:b.end,done:!!b.done})),
    unscheduled:t.unscheduled||0
  })).sort((a,b)=>a.id<b.id?-1:1);
  const mon = Store.monitorStatus(days, now);
  return {
    tasks,
    feasible: mon.analysis.ok,
    robustness: mon.robustness.score,
    risks: mon.analysis.risks.map(r=>({deadline:r.deadline,needMin:r.needMin,reliableMin:r.reliableMin,deficitMin:r.deficitMin})),
    gates: Object.fromEntries([...mon.gates].sort((a,b)=>a[0]<b[0]?-1:1)),
    safe: Object.fromEntries(days.map(d=>[d, Math.round(mon.dayState[d].reliable)]))
  };
}
function noPastPlacement(label, now) {
  for (const t of Store.tasks()) for (const b of t.blocks||[]) {
    if (b.date < now.date || (b.date === now.date && b.start < now.minute)) {
      fail++; console.error(`✗ ${label}: block before now ${JSON.stringify(b)}`); return;
    }
  }
  pass++;
}
function twice(label, setup, opts={}) {
  clean(opts.cap);
  setup();
  const days = opts.days || DAYS, now = opts.now || NOW;
  Store.scheduleTasks(opts.ids || null, { days, now });
  noPastPlacement(label+' first plan respects now', now);
  const a = snapshot(days, now);
  Store.scheduleTasks(opts.ids || null, { days, now });
  noPastPlacement(label+' second plan respects now', now);
  const b = snapshot(days, now);
  eq(b, a, label+': second identical replan changes nothing');
  return a;
}

(async () => {
await Store.ready;

twice('one movable task', () => {
  addTask({id:'one', title:'One', estimatedDuration:90, deadline:D(3)});
});
twice('several movable tasks', () => {
  addTask({id:'a', title:'A', estimatedDuration:120, deadline:D(2)});
  addTask({id:'b', title:'B', estimatedDuration:90, minimumBlock:45, deadline:D(4)});
  addTask({id:'c', title:'C', estimatedDuration:60, deadline:D(5)});
});
twice('protected plus movable', () => {
  addTask({id:'prot', title:'Protected', flexibility:'protected', estimatedDuration:120, minimumBlock:60, maximumBlock:60, deadline:D(4)});
  addTask({id:'mov', title:'Movable', estimatedDuration:150, deadline:D(4)});
});
twice('dependency chain', () => {
  addTask({id:'p', title:'Prereq', estimatedDuration:120, minimumBlock:60, deadline:D(3)});
  addTask({id:'c', title:'Child', estimatedDuration:60, dependencies:['p'], deadline:D(4)});
});
twice('learned longer duration', () => {
  for (let i=0;i<4;i++) Store.outcomes().push({id:'learn'+i,taskId:'learn'+i,title:'Study '+i,project:'Study',
    plannedMin:60,placedMin:60,actualMin:78,reschedules:0,deadlineMet:true,completed:true,completedAt:Date.now(),
    blocks:[{date:D(1+i),start:600,end:660,hour0:10,moved:false}]});
  addTask({id:'study', title:'Study report', project:'Study', estimatedDuration:60, deadline:D(6)});
});
twice('low reliability', () => {
  for (let i=0;i<12;i++) Store.outcomes().push({id:'rel'+i,taskId:'rel'+i,title:'Routine '+i,project:'Routine',
    plannedMin:60,placedMin:60,actualMin:60,reschedules:2,deadlineMet:false,completed:false,completedAt:Date.now(),
    blocks:[{date:D(0),start:600,end:660,hour0:10,moved:true}]});
  addTask({id:'routine', title:'Routine work', project:'Routine', estimatedDuration:120, deadline:D(3)});
});
twice('fixed events', () => {
  addEvent({id:'meet', date:D(1), start:480, end:720});
  addTask({id:'work', title:'Work', estimatedDuration:180, minimumBlock:60, deadline:D(2)});
});
twice('partial completion', () => {
  const id = addTask({id:'part', title:'Partial', estimatedDuration:120, minimumBlock:60, deadline:D(3)});
  Store.scheduleTasks([id], {days:DAYS, now:NOW});
  Store.completeBlock(id, 0, null);
}, {ids:['part']});
twice('midday replan', () => {
  addTask({id:'mid', title:'Midday', estimatedDuration:120, minimumBlock:60, deadline:D(2)});
}, {now:{date:TODAY,minute:720}});
twice('daily caps', () => {
  addTask({id:'cap1', title:'Capped one', estimatedDuration:120, minimumBlock:60, deadline:D(2)});
  addTask({id:'cap2', title:'Capped two', estimatedDuration:120, minimumBlock:60, deadline:D(2)});
}, {cap:120});
twice('already optimal', () => {
  addTask({id:'opt', title:'Optimal', estimatedDuration:60, deadline:D(4)});
  Store.scheduleTasks(['opt'], {days:DAYS, now:NOW});
  eq(Store.proposeSchedule(['opt'], {days:DAYS, now:NOW}).length, 0, 'optimal plan proposes no changes');
}, {ids:['opt']});

{
  clean();
  const id = addTask({id:'reload', title:'Reload', estimatedDuration:120, minimumBlock:60, deadline:D(3)});
  Store.scheduleTasks([id], {days:DAYS, now:NOW});
  const before = snapshot(DAYS, NOW);
  await Store.flush();
  IDB._reset(); await Store.init();
  eq(snapshot(DAYS, NOW), before, 'reload preserves the same scheduling truth');
  Store.scheduleTasks([id], {days:DAYS, now:NOW});
  eq(snapshot(DAYS, NOW), before, 'post-reload replan is still identical');
}

{
  clean();
  const id = addTask({id:'hypo', title:'Hypothetical', estimatedDuration:120, minimumBlock:60, deadline:D(2)});
  Store.scheduleTasks([id], {days:DAYS, now:NOW});
  const before = Store.findTask(id).blocks.map(b=>({date:b.date,start:b.start,end:b.end}));
  ok(before.length > 0, 'hypothetical check starts from placed movable blocks');
  const pre = Store.preplanState([id], {days:DAYS, now:NOW});
  const hypo = pre.hypoTasks.find(t=>t.id===id);
  eq(hypo.blocks, [], 'target movable pending blocks are removed from the pre-plan state');
  eq(pre.busy.some(s=>before.some(b=>b.date===s.date&&b.start===s.s&&b.end===s.e)), false,
    'removed blocks do not reduce scheduler capacity');
  eq((pre.states.occ[DAYS[0]]||{movable:[]}).movable, [], 'planning occupancy uses the same hypothetical state');
  eq(pre.globalState.get(id).owedMin, 120, 'removed effort remains demand, not occupancy');
  eq(pre.globalState.get(id).lastEnd, null, 'no stale completion instant survives removal');
  eq(Math.round(pre.built.dayState[DAYS[0]].reliable), pre.effDaily[DAYS[0]],
    'scheduler effective capacity equals planning reliable capacity');
}

{
  let seed = 1234567;
  const rng = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let checked = 0;
  for (let trial=0; trial<60; trial++) {
    clean([120,240,480][trial%3]);
    const days = [TODAY,D(1),D(2),D(3)];
    const nEvents = Math.floor(rng()*4), nTasks = 1 + Math.floor(rng()*4);
    for (let i=0;i<nEvents;i++) {
      const d = days[Math.floor(rng()*days.length)];
      const s = 480 + Math.floor(rng()*10)*60;
      addEvent({id:`re${trial}-${i}`, date:d, start:s, end:Math.min(1260,s+60+Math.floor(rng()*3)*60)});
    }
    const ids = [];
    for (let i=0;i<nTasks;i++) {
      const id = `rt${trial}-${i}`;
      ids.push(id);
      addTask({id, title:'Random '+id, estimatedDuration:30+Math.floor(rng()*4)*30,
        minimumBlock:30, maximumBlock:60,
        flexibility: rng() > 0.7 ? 'protected' : 'movable',
        deadline: days[1+Math.floor(rng()*3)],
        dependencies: i>0 && rng()>0.6 ? [ids[Math.floor(rng()*ids.length)]] : []});
    }
    Store.scheduleTasks(null, {days, now:NOW});
    const a = snapshot(days, NOW);
    Store.scheduleTasks(null, {days, now:NOW});
    eq(snapshot(days, NOW), a, `random trial ${trial} replans exactly`);
    checked++;
  }
  ok(checked === 60, 'randomized replan property covered 60 schedules');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
})().catch(e => { console.error(e); process.exit(1); });

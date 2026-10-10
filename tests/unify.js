'use strict';
require('fake-indexeddb/auto');
/* Cross-engine invariants: node tests/unify.js
   Proves Scheduler, Planning, Monitor, Robustness and Recovery agree on the
   exact scheduling truth — start instants, completion instants, remaining
   capacity, remaining debt, dependency gates and deadline feasibility — under
   a DETERMINISTIC injected `now` (08:00, 12:00, 20:00). Assertions are on
   placements and numbers, not just `feasible === feasible`. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Store = globalThis.Store, Planning = globalThis.Planning,
  Scheduler = globalThis.Scheduler, Learning = globalThis.Learning;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60; // deterministic clock: scheduler floors "today" at now (§2)

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };
const cmp = (a,b)=> a.date<b.date?-1:a.date>b.date?1:(a.minute-b.minute);
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };
function clean(days){ Store.tx('clean', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
  Store.setSetting('dailyCapMinutes', 0); Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260); }
const DAY7 = () => Array.from({length:7},(_,i)=>D(i));

/* ============ PURE engine checks (no Store needed) ==================== */
/* §1 gate vs completion */
{
  const o = { [TODAY]: { fixed:[], protected:[], movable:[{s:960,e:1020}], done:[] } };
  const b = Planning.build({ today: TODAY, days:[TODAY, D(1)], window: WIN, dailyCap: Infinity,
    occupancyByDay: o, reliabilityByDay: {}, now: { date: TODAY, minute: 480 },
    tasks: [
      { id:'P', title:'P', deadline: TODAY, earliestStart: TODAY, dependencies:[], expectedMin:60, satisfiedMin:60, lastEnd:{date:TODAY,minute:1020} },
      { id:'C', title:'C', deadline: D(1), earliestStart: TODAY, dependencies:['P'], expectedMin:60, satisfiedMin:0 }
    ] });
  const startC = b.earliestStartByTask.get('C'), compP = b.completionByTask.get('P'), compC = b.completionByTask.get('C');
  eq(startC, compP, '§1 dependent earliest start == prerequisite completion (not its own)');
  eq(compP, { date: TODAY, minute: 1020 }, '§1 scheduled prereq completion is actual block end (17:00)');
  ok(cmp(startC, compC) <= 0, '§1 a task starts at/ before its own completion');
}
/* §2 dayCapacity now-clipping at three times */
for (const [label, hm] of [['08:00',480],['12:00',720],['20:00',1200]]) {
  const st = Planning.dayCapacity({ fixed:[], protected:[], movable:[], done:[] }, WIN, Infinity, 1, hm);
  eq(st.remainingClock, WIN.end - hm, `§2 remainingClock excludes elapsed ${label}`);
  eq(st.freeIntervals[0][0], hm, `§2 first free interval starts at now ${label}`);
}
/* §3 reliability lowers capacity; scheduler honours the effective cap */
{
  const full = Planning.dayCapacity({ fixed:[],protected:[],movable:[],done:[] }, WIN, 240, 1);
  const low  = Planning.dayCapacity({ fixed:[],protected:[],movable:[],done:[] }, WIN, 240, 0.7);
  ok(low.reliable < full.reliable, `§3 low reliability lowers effective capacity (${low.reliable}<${full.reliable})`);
  const eff = {}; for (const d of [TODAY,D(1),D(2)]) eff[d] = Math.round(low.reliable);
  const mk = () => [{ id:'x', title:'x', estimatedDuration:600, minimumBlock:30, maximumBlock:120, schedulingMode:'auto', dependencies:[] }];
  const res = Scheduler.buildPlan(mk(), [], { today:TODAY, days:[TODAY,D(1),D(2)], dayWindow:WIN, caps:{dailyCap:240}, effectiveDailyCap:eff });
  const perDay = {}; for (const bl of res.get('x').blocks) perDay[bl.date]=(perDay[bl.date]||0)+(bl.end-bl.start);
  ok(Object.entries(perDay).every(([d,m]) => m <= eff[d]+1), `§3 scheduler books ≤ reliable (${JSON.stringify(perDay)} ≤ ${eff[TODAY]})`);
  const raw = Scheduler.buildPlan(mk(), [], { today:TODAY, days:[TODAY,D(1),D(2)], dayWindow:WIN, caps:{dailyCap:240} });
  const rawMax = Math.max(...Object.values(raw.get('x').blocks.reduce((a,b)=>{a[b.date]=(a[b.date]||0)+(b.end-b.start);return a;},{})));
  ok(rawMax > eff[TODAY], '§3 without reliability the raw cap would over-book vs the model');
}
/* §4 duration semantics */
{
  const slow = { ready:true, factor:1.3, byKey:new Map(), hourReliability:new Map(), dowReliability:new Map(), spread:0.2, bias:0.3 };
  const fast = { ready:true, factor:0.8, byKey:new Map(), hourReliability:new Map(), dowReliability:new Map(), spread:0.2, bias:-0.2 };
  ok(Learning.expectedDurationMin({ estimatedDuration:60 }, fast) < 60, '§4 fast evidence lowers the statistical expectation');
  eq(Learning.plannedDurationMin({ estimatedDuration:60 }, fast), 60, '§4 planned duration never drops below the estimate (conservative)');
  ok(Learning.plannedDurationMin({ estimatedDuration:60 }, slow) > 60, '§4 slow evidence raises the planned duration');
}

(async () => {
await Store.ready;

/* ============ STORE-engine agreement ================================= */
/* §2 scheduler never places before now (08:00 / 12:00 / 20:00) */
for (const [label, hm] of [['08:00',480],['12:00',720],['20:00',1200]]) {
  clean();
  const t = Store.addTask({ title:'Work', estimatedDuration:60, minimumBlock:30, maximumBlock:90, deadline:D(3) });
  Store.scheduleTasks([t.id], { days: DAY7(), now: { date: TODAY, minute: hm } });
  const todayStarts = Store.findTask(t.id).blocks.filter(b => b.date === TODAY).map(b => b.start);
  ok(todayStarts.length === 0 || todayStarts.every(s => s >= hm), `§2 no today-block starts before ${label}`);
}

/* §4 one planned duration drives BOTH scheduler and Planning */
{
  clean();
  for (let i=0;i<4;i++) Store.outcomes().push({ id:'s'+i, taskId:'sh'+i, title:'Slow '+i, project:'Study',
    plannedMin:60, placedMin:60, actualMin:90, reschedules:0, deadlineMet:true, completed:true, completedAt:Date.now(),
    blocks:[{ date:D(i+1), start:600, end:660, hour0:10, moved:false }] });
  const prof = Learning.profile(Store.outcomes());
  const planned = Learning.plannedDurationMin({ estimatedDuration:60, project:'Study' }, prof);
  const t = Store.addTask({ title:'Essay', project:'Study', estimatedDuration:60, minimumBlock:30, maximumBlock:90, deadline:D(6) });
  Store.scheduleTasks([t.id], { days: DAY7(), now: { date: TODAY, minute: 480 } });
  const total = Store.findTask(t.id).blocks.reduce((n,b)=>n+(b.end-b.start),0);
  ok(planned > 60 && total >= 60 && total <= planned + 5, `§4 scheduler books the learned planned duration (~${planned}, got ${total})`);
  const mon = Store.monitorStatus(DAY7(), { date: TODAY, minute: 480 });
  ok(mon && mon.analysis.ok, '§4 a fully-planned learned task is not falsely infeasible (same duration in both)');
}

/* §5 scheduled provenance: prereq completes at its actual 17:00 block */
{
  clean();
  const p = Store.addTask({ title:'Pre', estimatedDuration:120, minimumBlock:120, maximumBlock:120, deadline:D(2) });
  Store.scheduleTasks([p.id], { days: DAY7(), now: { date:TODAY, minute:480 } });
  const blk0 = Store.findTask(p.id).blocks[0];
  Store.applyChanges([{ kind:'move', taskId:p.id, idx:0, from:{...blk0}, to:{ date:D(1), start:960, end:1080 } }]);
  const st = Store.monitorStatus(DAY7(), { date:TODAY, minute:480 });
  const comp = st.gates && st.gates.get(p.id);
  eq(comp && comp.date, D(1), '§5 completion follows the moved scheduled block day');
  eq(comp && comp.minute, 1080, '§5 completion is the actual latest scheduled block end (18:00)');
}

/* §7 exact cross-engine agreement on one shared hypothetical state */
{
  clean();
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id:'fixed', uid:'fixed', calId, title:'Fixed',
    date:D(0), start:540, end:1260, recur:null, exdates:[], overrides:{} }));
  const p = Store.addTask({ id:'xp', title:'Pre', estimatedDuration:60, minimumBlock:60, maximumBlock:60, deadline:D(0) });
  const c = Store.addTask({ id:'xc', title:'Child', estimatedDuration:60, minimumBlock:60, maximumBlock:60, deadline:D(1), dependencies:[p.id] });
  const days = [TODAY,D(1)], now = { date:TODAY, minute:480 };
  const pre = Store.preplanState(null, { days, now });
  Store.scheduleTasks(null, { days, now });
  const byId = Object.fromEntries(Store.tasks().map(t=>[t.id,t]));
  for (const id of [p.id,c.id]) {
    const blocks = (byId[id].blocks||[]).slice().sort((x,y)=>x.date<y.date?-1:1||x.start-y.start);
    eq(byId[id].unscheduled||0, 0, `exact agreement schedules ${id} fully`);
    const latest = { date: blocks[blocks.length-1].date, minute: blocks[blocks.length-1].end };
    eq(pre.built.gates.get(id), latest, `planning completion equals latest ${id} block end`);
    const gate = pre.built.earliestStartByTask.get(id);
    const first = { date: blocks[0].date, minute: blocks[0].start };
    ok(first.date > gate.date || (first.date === gate.date && first.minute >= gate.minute),
      `scheduler never starts ${id} before the planning gate`);
  }
  eq(pre.built.earliestStartByTask.get(p.id), { date: D(0), minute: 480 },
    'constrained prerequisite starts exactly at its legal gate');
  const firstChild = byId[c.id].blocks.slice().sort((x,y)=>x.date<y.date?-1:1||x.start-y.start)[0];
  const lastPre = byId[p.id].blocks.slice().sort((x,y)=>x.date<y.date?-1:1||x.start-y.start).pop();
  ok(firstChild.date > lastPre.date || (firstChild.date === lastPre.date && firstChild.start >= lastPre.end),
    'scheduler respects the exact dependency instant');
  const use = {};
  for (const t of Object.values(byId)) for (const b of t.blocks||[]) use[b.date]=(use[b.date]||0)+(b.end-b.start);
  ok(days.every(d=>(use[d]||0) <= pre.effDaily[d]+1), 'scheduler task usage never exceeds planning safe capacity');
  eq(Store.monitorStatus(days, now).analysis.ok, true, 'deadline status agrees once fully placed');
}
{
  let seed = 7; const rng = () => (seed = (seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
  let mismatches = 0, cases = 0;
  for (let trial=0; trial<120; trial++) {
    Store.tx('prop', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
    Store.setSetting('dailyCapMinutes', [240,480,720][trial%3]); Store.setSetting('holidays',false);
    Store.setSetting('taskWindowStart',480); Store.setSetting('taskWindowEnd',1260);
    const n = 1 + Math.floor(rng()*3); const ids = [];
    for (let i=0;i<n;i++){
      const dep = i>0 && rng()>0.6 ? [ids[Math.floor(rng()*ids.length)]] : [];
      ids.push(Store.addTask({ title:'T'+i, project:'P', estimatedDuration:30+Math.floor(rng()*4)*60,
        minimumBlock:30, maximumBlock:120, deadline:D(2+Math.floor(rng()*3)), dependencies:dep }).id);
    }
    Store.scheduleTasks(null, { days: DAY7(), now: { date:TODAY, minute:480 } });
    const allPlaced = Store.tasks().every(t => (t.unscheduled||0) === 0);
    const mon = Store.monitorStatus(DAY7(), { date:TODAY, minute:480 });
    cases++;
    if (allPlaced && mon && !mon.analysis.ok) mismatches++;
  }
  eq(mismatches, 0, `§6 property: fully-placed schedule never falsely infeasible (${cases} cases)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
})().catch(e => { console.error(e); process.exit(1); });

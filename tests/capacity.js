'use strict';
require('fake-indexeddb/auto');
/* §1/§2 capacity invariants: node tests/capacity.js
   Reliability reserves buffer by reducing how many RAW task minutes may be
   booked, applied EXACTLY ONCE. Existing task work must not be subtracted
   again. Proves the 126-fits / 127-doesn't boundary and that Scheduler and
   Planning expose identical safe remaining capacity; recovery and the monitor
   use the same number; repeated replan is idempotent; identical inputs give
   identical outputs over randomized mixed states. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Planning = globalThis.Planning, Scheduler = globalThis.Scheduler,
  Store = globalThis.Store, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };
const NOW = { date: TODAY, minute: 480 };

/* ---------- the §1 example, at the engine (deterministic) ---------- */
{
  const occ = { [TODAY]: { fixed: [], protected: [{ s: 480, e: 540 }], movable: [], done: [] } }; // 60 protected
  const dc = Planning.dayCapacity(occ[TODAY], WIN, 240, 0.7, 480);
  eq(dc.reliable, 126, 'dayCapacity: reliable remaining safe capacity == 126 (240-60)*0.7');

  const build = (need) => Planning.build({ today: TODAY, days: [TODAY], window: WIN, dailyCap: 240,
    occupancyByDay: occ, reliabilityByDay: { [TODAY]: 0.7 }, now: NOW,
    tasks: [{ id:'t', title:'t', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: need, satisfiedMin: 0 }] });
  ok(build(126).ok === true, '126 raw minutes fit inside the 126 safe budget (Planning)');
  ok(build(127).ok === false, '127 raw minutes do NOT fit (Planning)');
  const sched = (need) => Scheduler.buildPlan(
    [{ id:'t', title:'t', estimatedDuration: need, minimumBlock: 30, maximumBlock: 126, splittable:true, schedulingMode:'auto', dependencies:[] }],
    [{ date: TODAY, s: 480, e: 540 }],   // the protected block also blocks the clock
    { today: TODAY, days: [TODAY], dayWindow: WIN, caps: { dailyCap: 240 },
      now: NOW, initialTaskLoad: new Map([[TODAY, 60]]),
      effectiveDailyCap: { [TODAY]: Math.round(dc.reliable) } });
  eq(sched(126).get('t').unscheduled, 0, 'Scheduler books exactly 126 (== Planning)');
  const s127 = sched(127).get('t');
  eq(126, s127.blocks.reduce((n,b)=>n+(b.end-b.start),0), 'Scheduler books 126 raw minutes, not 66 (no double-subtract)');
  ok(s127.unscheduled >= 1, 'Scheduler leaves the 127th minute unscheduled, agreeing with Planning');

  // recovery uses the same reliable budget: a block that needs 127 cannot land here
  const rcvCtx = {
    today: TODAY, now: NOW, nowMin: 480, days: [TODAY, D(1)], dayWindow: WIN,
    caps: { dailyCap: 240 }, reliabilityByDay: { [TODAY]: 0.7 },
    fixedByDate: new Map(),
    tasks: [
      { id:'p', title:'p', flexibility:'protected', deadline: TODAY,
        blocks:[{ date: TODAY, start: 480, end: 540 }] }, // 60m existing PROTECTED task work
      { id:'m', title:'m', flexibility:'movable', deadline: TODAY,
        blocks:[{ date: D(1), start: 480, end: 607 }] }  // 127m block that must move onto TODAY
    ]
  };
  const moved = Recovery.relocateInLayout(rcvCtx, Recovery.layoutFromCtx(rcvCtx),
    { taskId:'m', idx:0, title:'m', date:D(1), start:480, end:607, deadline: TODAY }, TODAY, TODAY);
  ok(moved === null, 'recovery will not relocate a 127m block onto a day with only 126 reliable minutes');
}

(async () => {
await Store.ready;

/* ---------- midnight is a valid task-window boundary ---------- */
{
  Store.setSetting('holidays', false);
  Store.setSetting('dailyCapMinutes', 0);
  Store.setSetting('taskWindowStart', 0);
  Store.setSetting('taskWindowEnd', 1260);
  const midnightTask = Store.addTask({
    title: 'Midnight-window regression', estimatedDuration: 60,
    minimumBlock: 30, maximumBlock: 60, deadline: TODAY
  });
  const early = { taskId: midnightTask.id, date: TODAY, start: 60, end: 120, done: false };
  const checked = Store.validateSchedule([early], {});
  ok(!checked.violations.some(v => v.rule === 'window-bounds'),
    'taskWindowStart=0 allows a 01:00 block instead of falling back to 08:00');

  Store.removeTask(midnightTask.id);
  Store.setSetting('taskWindowStart', 480);
  Store.setSetting('dailyCapMinutes', 240);
}

/* ---------- through the real Store path (reliability-neutral, rel=1) ---------- */
{
  Store.tx('c1', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
  Store.setSetting('dailyCapMinutes', 240); Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260);
  // a protected 60m block already on TODAY consumes task work but not the meeting budget
  const prot = Store.addTask({ title:'Protected', flexibility:'protected', estimatedDuration:60, minimumBlock:60, maximumBlock:60, deadline: D(3) });
  Store.scheduleTasks([prot.id]);
  Store.applyChanges([{ kind:'move', taskId:prot.id, idx:0, from:{...Store.findTask(prot.id).blocks[0]}, to:{ date:TODAY, start:480, end:540 } }]);
  // a 180m movable task due TODAY: reliable remaining = min(720, 240-60)=180
  const t180 = Store.addTask({ title:'Big', estimatedDuration:180, minimumBlock:60, maximumBlock:90, deadline: TODAY });
  Store.scheduleTasks([t180.id], { days: Array.from({length:7},(_,i)=>D(i)), now: NOW });
  const placed180 = Store.findTask(t180.id).blocks.reduce((n,b)=>n+(b.end-b.start),0);
  eq(placed180, 180, 'Store path books the full 180 reliable minutes (no double-subtract of protected)');
  const mon = Store.monitorStatus(Array.from({length:7},(_,i)=>D(i)), NOW);
  ok(mon.analysis.ok, 'monitor agrees the 180 plan is feasible (no false infeasibility)');
}

/* ---------- replan idempotence through the real Store ---------- */
{
  Store.tx('c2', () => { Store.events().length=0; Store.tasks().length=0; Store.outcomes().length=0; if(Store.predictions().length) Store.predictions().length=0; });
  Store.setSetting('dailyCapMinutes', 240); Store.setSetting('holidays', false);
  Store.setSetting('taskWindowStart', 480); Store.setSetting('taskWindowEnd', 1260);
  Store.addTask({ title:'A', estimatedDuration:150, minimumBlock:50, maximumBlock:90, deadline: D(2) });
  Store.addTask({ title:'B', estimatedDuration:90, minimumBlock:45, maximumBlock:90, deadline: D(3) });
  Store.scheduleTasks(null, { days: Array.from({length:7},(_,i)=>D(i)), now: NOW });
  const snap = () => Store.tasks().map(t => ({ id:t.id, blocks:(t.blocks||[]).map(b=>({d:b.date,s:b.start,e:b.end})), unscheduled:t.unscheduled||0 }))
    .sort((x,y)=>x.id<y.id?-1:1);
  const first = snap();
  Store.scheduleTasks(null, { days: Array.from({length:7},(_,i)=>D(i)), now: NOW });
  eq(snap(), first, 'repeated Store replan is an exact fixed point');
}

/* ---------- §2 property: identical inputs → identical, reliability once ---------- */
{
  let seed = 12345; const rng = () => (seed = (seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
  let mismatches = 0, doubleSubtract = 0, checked = 0;
  for (let trial=0; trial<200; trial++) {
    const days = [TODAY, D(1), D(2)];
    const cap = [120,240,480,Infinity][trial%4];
    const rel = 0.5 + rng()*0.5;
    const occ = {}; const e = d => occ[d] || (occ[d] = { fixed:[], protected:[], movable:[], done:[] });
    // random existing occupancy
    for (const d of days) {
      if (rng()>0.5) e(d).fixed.push({ s:480, e:480+Math.floor(rng()*240) });
      if (rng()>0.5) e(d).protected.push({ s:600, e:600+Math.floor(rng()*120) });
      if (rng()>0.7) e(d).done.push({ s:760, e:760+Math.floor(rng()*120) });
    }
    const demand = 60 + Math.floor(rng()*4)*60;
    const t = [{ id:'q', deadline: D(trial%3), earliestStart: TODAY, dependencies: [], expectedMin: demand, satisfiedMin: 0 }];
    const base = { today: TODAY, days, window: WIN, dailyCap: cap, occupancyByDay: occ, reliabilityByDay: {}, now: NOW,
      tasks: t };
    days.forEach(d => base.reliabilityByDay[d] = rel);
    const a = Planning.build(JSON.parse(JSON.stringify({ ...base, tasks:t })));
    const b = Planning.build(JSON.parse(JSON.stringify({ ...base, tasks:t })));
    if (JSON.stringify([...a.gates]) !== JSON.stringify([...b.gates]) || a.ok !== b.ok) mismatches++;
    // reliability applied ONCE and existing work netted ONCE:
    //   usable = min(remainingClock, dailyCap - taskWork)  (taskWork subtracted once)
    //   reliable = round(usable * reliability)             (reliability multiplied once)
    for (const d of days) {
      const dc = Planning.dayCapacity(occ[d] || {}, WIN, cap, rel, d===TODAY?480:null);
      checked++;
      if (dc.reliable !== Math.round(dc.usable * rel)) doubleSubtract++;
      const taskWork = dc.protectedMin + dc.movableMin + dc.doneMin;
      if (dc.taskCapRemaining !== (cap===Infinity ? Infinity : Math.max(0, cap - taskWork))) doubleSubtract++;
    }
  }
  eq(mismatches, 0, '§2 identical inputs → identical gates/feasibility (deterministic)');
  eq(doubleSubtract, 0, '§2 reliable == usable×reliability exactly (applied once)');
  ok(checked >= 200, '§2 property covered many (capacity, reliability, occupancy) combinations');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
})().catch(e => { console.error(e); process.exit(1); });

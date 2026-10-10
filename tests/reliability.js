'use strict';
require('fake-indexeddb/auto');
/* Reliability semantics: node tests/reliability.js
   Proves one safe-capacity meaning everywhere: usable clock × reliability is
   the raw-minute booking limit; raw scheduled minutes satisfy raw demand; no
   engine divides progress by reliability. Granular evidence is shrunk toward
   neutral so sparse data stays near 1.0. */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Planning = globalThis.Planning, Scheduler = globalThis.Scheduler,
  Learning = globalThis.Learning;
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

function failedOutcomes(n) {
  const rows = [];
  for (let i=0;i<n;i++) rows.push({id:'r'+i,taskId:'r'+i,title:'Routine '+i,project:'Routine',
    plannedMin:60,placedMin:60,actualMin:60,reschedules:2,deadlineMet:false,completed:false,completedAt:Date.now(),
    blocks:[{date:D(i*7),start:600,end:660,hour0:10,moved:true}]});
  return rows;
}
function routineContext() {
  return { hours:[{key:10,weight:60}], chunks:[{key:60,weight:60}],
    projects:[{key:Learning.keyFor({project:'Routine',title:'Routine work'}),weight:60}], taskCount:1 };
}

eq(Learning.dayReliability(TODAY, Learning.profile([]), routineContext()), 1,
  'sparse reliability evidence defaults to neutral 1.0');
{
  const tiny = Learning.dayReliability(TODAY, Learning.profile(failedOutcomes(2)), routineContext());
  ok(tiny > 0.8 && tiny <= 1, `two failures cannot heavily reduce time (${tiny})`);
}
{
  const strong = Learning.dayReliability(TODAY, Learning.profile(failedOutcomes(30)), routineContext());
  ok(strong < 0.7 && strong >= 0.5, `thirty failures safely reduce time (${strong})`);
}

{
  const days = [TODAY];
  const occupancy = { [TODAY]: { fixed: [], protected: [], movable: [], done: [] } };
  const task = id => ({ id, deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 168, satisfiedMin: 0 });
  const planned = Planning.build({ today: TODAY, days, window: WIN, dailyCap: 240,
    occupancyByDay: occupancy, reliabilityByDay: { [TODAY]: 0.7 }, now: { date: TODAY, minute: 480 },
    tasks: [task('safe')] });
  eq(planned.ok, true, '168 raw minutes satisfy 168 raw demand inside the 168m safe budget');
  eq(planned.gates.get('safe'), { date: TODAY, minute: 648 }, 'safe completion is exact, not reliability-inflated');
  const sched = Scheduler.buildPlan(
    [{ id: 'safe', title: 'Safe', estimatedDuration: 168, minimumBlock: 168, maximumBlock: 168, schedulingMode: 'auto', dependencies: [] }],
    [], { today: TODAY, days, dayWindow: WIN, caps: { dailyCap: 240 }, effectiveDailyCap: { [TODAY]: 168 } });
  eq(sched.get('safe').unscheduled, 0, 'scheduler books exactly the safe budget');
  eq(sched.get('safe').blocks.map(b => b.end - b.start), [168], 'scheduler books raw minutes, not inflated minutes');
  const short = Planning.build({ today: TODAY, days, window: WIN, dailyCap: 240,
    occupancyByDay: occupancy, reliabilityByDay: { [TODAY]: 0.7 }, now: { date: TODAY, minute: 480 },
    tasks: [{ id: 'short', deadline: TODAY, earliestStart: TODAY, dependencies: [], expectedMin: 169, satisfiedMin: 0 }] });
  eq(short.ok, false, 'one minute beyond safe capacity is honestly infeasible');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);

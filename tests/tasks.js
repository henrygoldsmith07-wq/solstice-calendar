'use strict';
require('fake-indexeddb/auto');
/* Tasks & scheduler tests: node tests/tasks.js — no network.
   Covers the scheduling engine (splitting, windows, busy avoidance,
   deadlines, priorities, dependencies, determinism), store CRUD +
   undo, block lifecycle (done/move/remove → completion outcomes),
   calendar expansion of blocks, and AI task parsing (mocked). */

require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/scheduler.js');
// The scheduler delegates interval arithmetic and dependency ordering to
// Planning, so Planning must be loaded before any of its functions are called.
require('../js/planning.js');
require('../js/idb.js');
require('../js/holidays.js');
require('../js/store.js');
require('../js/nlp.js');
require('../js/ai.js');
const U = globalThis.U, Scheduler = globalThis.Scheduler, Store = globalThis.Store,
      NLP = globalThis.NLP, AI = globalThis.AI;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
// deterministic clock: the scheduler floors "today" at `now` (§2), so tests that
// place blocks at fixed times must not inherit the WALL clock. A mid-week
// anchor also keeps every D(n) offset out of real-holiday territory
// (previously this suite ran on live U.today(), so it failed whenever an
// offset day landed on a US holiday — e.g. Columbus Day at D(2) — by making a
// move the holiday-aware validator rejected: see #audit date-sensitivity).
freezeClock(U, { today: FIXED_TODAY });

(async () => {
await Store.ready;


let pass = 0, fail = 0;
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual(a[k], b[k]));
}
function eq(actual, expected, label) {
  if (deepEqual(actual, expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected: ${JSON.stringify(expected)}\n   actual:   ${JSON.stringify(actual)}`);
  }
}
const ok = (cond, label) => { if (cond) pass++; else { fail++; console.error(`✗ ${label}`); } };

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

/* localStorage stub (AI key storage) */
const mem = {};
globalThis.localStorage = {
  getItem: k => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; }
};

/* fresh sandbox per section */
function sandbox() {
  // keep only what we make here
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; });
}
let uidc = 0;
const mkTask = over => Object.assign({
  id: 't' + (++uidc), title: 'task', estimatedDuration: 60, priority: 'med',
  splittable: true, minimumBlock: 25, energyLevel: 'medium', schedulingMode: 'auto',
  dependencies: [], blocks: []
}, over);

/* ---------------- engine: windows ---------------- */

eq(Scheduler.windowsFor({ energyLevel: 'high' }, { start: 480, end: 1260 }), [[480, 720]],
  'energy high → morning window');
eq(Scheduler.windowsFor({ energyLevel: 'low' }, { start: 480, end: 1260 }), [[1020, 1260]],
  'energy low → evening window');
eq(Scheduler.windowsFor({ energyLevel: 'medium' }, { start: 480, end: 1260 }), [[480, 1260]],
  'energy medium → full window');
eq(Scheduler.windowsFor({ preferredTimes: [{ f: 540, t: 600 }] }, { start: 480, end: 1260 }),
  [[540, 600]], 'explicit preferredTimes win over energy');

/* ---------------- engine: placement ---------------- */

{
  // biology-revision example: 120m, split 30..45 → 45+45+30
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'bio', title: 'Biology revision', deadline: D(4), estimatedDuration: 120,
      minimumBlock: 30, maximumBlock: 45, energyLevel: 'low' })],
    [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] });
  const r = res.get('bio');
  eq(r.unscheduled, 0, 'bio: fully scheduled');
  eq(r.blocks.map(b => b.end - b.start), [45, 45, 30], 'bio: 120m splits 45/45/30 under maxBlock');
  ok(r.blocks.every(b => b.start >= 1020 && b.end <= 1260), 'bio: low-energy evening window honored');
}

{
  // busy avoidance: event occupies the whole first evening
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'a', estimatedDuration: 60, minimumBlock: 60, energyLevel: 'low', deadline: D(2) })],
    [{ date: TODAY, s: 1020, e: 1260 }], { today: TODAY, days: [TODAY, D(1), D(2)] });
  const r = res.get('a');
  ok(r.blocks[0].date === D(1), 'busy first evening → block lands next day');
}

{
  // non-splittable 90m task needs one contiguous slot
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'ns', estimatedDuration: 90, splittable: false, minimumBlock: 90 })],
    [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] });
  const r = res.get('ns');
  eq(r.blocks.length, 1, 'non-splittable → exactly one block');
  eq(r.blocks[0].end - r.blocks[0].start, 90, 'non-splittable keeps full duration');
}

{
  // impossible before deadline → unscheduled remainder reported
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'imp', estimatedDuration: 600, deadline: TODAY, minimumBlock: 300 })],
    [], { today: TODAY, days: [TODAY], dayWindow: { start: 18 * 60, end: 21 * 60 } });
  eq(res.get('imp').unscheduled > 0, true, 'overflow flagged when window too small');
}

{
  // earliestStart gates placement
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'es', estimatedDuration: 30, earliestStart: D(3), deadline: D(9) })],
    [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] });
  eq(res.get('es').blocks[0].date, D(3), 'earliestStart respected');
}

{
  // dependency: dependent may not start before dependency's last block day
  const dep = mkTask({ id: 'dep', estimatedDuration: 30, deadline: D(5) });
  const dependent = mkTask({ id: 'dnt', estimatedDuration: 30, dependencies: ['dep'] });
  const res = Scheduler.buildPlan([dependent, dep], [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] });
  const depLast = res.get('dep').blocks[0].date;
  ok(res.get('dnt').blocks[0].date > depLast, 'dependent starts after dependency block');
}

{
  // priority breaks ties on equal deadlines: high claims today, low is displaced
  const hi = mkTask({ id: 'hi', title: 'hi', estimatedDuration: 960, deadline: D(1), priority: 'high', minimumBlock: 60 });
  const lo = mkTask({ id: 'lo', title: 'lo', estimatedDuration: 60, deadline: D(1), priority: 'low' });
  const res = Scheduler.buildPlan([lo, hi], [], { today: TODAY,
    days: [TODAY, D(1), D(2)], dayWindow: { start: 480, end: 1290 } });
  const loR = res.get('lo');
  ok(loR.unscheduled > 0 || loR.blocks[0].date !== TODAY,
    'low-priority displaced off the first day by high-priority');
}

/* ---------------- engine v2: tiers, caps, breaks, balancing ---------------- */

{
  // workload balancing: second task avoids a crowded day when slack exists
  const big = mkTask({ id: 'big', estimatedDuration: 600, minimumBlock: 60 }); // fills today first
  const small = mkTask({ id: 'small', estimatedDuration: 60, minimumBlock: 60 });
  const res = Scheduler.buildPlan([big, small], [], { today: TODAY, days: [TODAY, D(1)] });
  eq(res.get('small').blocks[0].date, D(1), 'balancing: small task lands on the lighter day');
}
{
  // breaks: two back-to-back chunks crossing breakAfter get a rest gap
  const t = mkTask({ id: 'brk', estimatedDuration: 150, minimumBlock: 50, maximumBlock: 50 });
  const res = Scheduler.buildPlan([t], [], { today: TODAY,
    days: [TODAY], caps: { dailyCap: Infinity, breakAfter: 100, breakMin: 15 } });
  const b = res.get('brk').blocks;
  eq(b.map(x => x.end - x.start), [50, 50, 50], 'breaks: three 50m chunks');
  ok(b[2].start - b[1].end >= 15, 'breaks: rest inserted before third chunk');
}
{
  // daily cap stops placement once reached
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'cap', estimatedDuration: 300, minimumBlock: 60 })],
    [], { today: TODAY, days: [TODAY, D(1)], caps: { dailyCap: 120 } });
  const r = res.get('cap');
  eq(r.blocks.reduce((n, b) => n + (b.date === TODAY ? b.end - b.start : 0), 0) <= 120,
    true, 'daily cap respected on first day');
  eq(r.unscheduled, 60, 'cap overflow: 240/300 fits across two capped days, 60 remains');
}
{
  // protected tier may extend past the requested scope to its deadline
  const res = Scheduler.buildPlan(
    [mkTask({ id: 'prot', flexibility: 'protected', estimatedDuration: 60, minimumBlock: 60, deadline: D(9) })],
    [], { today: TODAY, days: [TODAY] });
  eq(res.get('prot').unscheduled, 0, 'protected: guaranteed within deadline despite scope');
}
{
  // pressure ordering: urgent movable beats distant-deadline work for scarce capacity
  const urgent = mkTask({ id: 'urgent', estimatedDuration: 60, deadline: TOMORROW(), minimumBlock: 60 });
  const calm = mkTask({ id: 'calm', estimatedDuration: 600, deadline: D(30), minimumBlock: 60 });
  const res = Scheduler.buildPlan([calm, urgent], [],
    { today: TODAY, days: [TODAY], caps: { dailyCap: 90 } });
  eq(res.get('urgent').blocks.length, 1, 'pressure: urgent task wins the only slot');
  ok(res.get('calm').unscheduled >= 510, 'pressure: calm task deferred');
  function TOMORROW() { return U.addDays(TODAY, 1); }
}

{
  // determinism
  const t = [mkTask({ id: 'x1', estimatedDuration: 50 }), mkTask({ id: 'x2', estimatedDuration: 80, deadline: D(1) })];
  const a = JSON.stringify([...Scheduler.buildPlan(t, [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] }).entries()]);
  const b = JSON.stringify([...Scheduler.buildPlan(t, [], { today: TODAY, days: [TODAY, D(1), D(2), D(3), D(4)] }).entries()]);
  eq(a, b, 'same inputs → identical plans');
}

/* ---------------- store integration ---------------- */

sandbox();
{
  // normalization
  const t = Store.addTask({
    title: '  Write essay  ', project: ' School ', deadline: 'not-a-date',
    estimatedDuration: -5, priority: 'urgent', minimumBlock: 10, maximumBlock: 5,
    dependencies: ['self', 'ghost']
  });
  eq(t.title, 'Write essay', 'normalize trims title');
  eq(t.project, 'School', 'normalize trims project');
  eq(t.deadline, null, 'normalize rejects bad date');
  eq(t.priority, 'med', 'normalize fixes bad priority');
  eq(t.minimumBlock <= t.maximumBlock, true, 'min ≤ max enforced');
  eq(t.dependencies, [], 'self + unknown dependency ids dropped');
}

{
  const implicit = Store.addTask({ title: 'Implicit max', estimatedDuration: 80 });
  eq([implicit.minimumBlock, implicit.maximumBlock], [25, 80],
    'normalize: unspecified maximum block follows estimated duration');

  const explicit = Store.addTask({
    title: 'Explicit max', estimatedDuration: 120, minimumBlock: 30, maximumBlock: 45
  });
  eq([explicit.minimumBlock, explicit.maximumBlock], [30, 45],
    'normalize: explicit maximum block is preserved');

  const clamped = Store.addTask({
    title: 'Clamped max', estimatedDuration: 90, minimumBlock: 40, maximumBlock: 20
  });
  eq(clamped.maximumBlock, 40,
    'normalize: explicit maximum smaller than minimum is clamped to minimum');
}

{
  // end-to-end through the store: event conflict steers blocks around
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({
    id: 'ev-conflict', uid: 'ev-conflict', calId, title: 'Dinner',
    date: TODAY, start: 1020, end: 1260, recur: null, exdates: [], overrides: {}
  }));
  const t = Store.addTask({ title: 'Read paper', estimatedDuration: 60, minimumBlock: 60, energyLevel: 'low' });
  const res = Store.scheduleTasks([t.id]);
  eq(res[0].unscheduled, 0, 'store schedule: fits');
  const b = Store.findTask(t.id).blocks[0];
  ok(!(b.date === TODAY && b.start < 1260 && b.end > 1020),
    'store schedule avoids conflicting event');
}

{
  // expansion + done flow + completion outcome
  const t = Store.addTask({ title: 'Expand me', estimatedDuration: 50, minimumBlock: 25 });
  Store.scheduleTasks([t.id]);
  const occs = Store.expand(TODAY, D(7), { all: true }).filter(o => o.isTask && o.title === 'Expand me');
  ok(occs.length >= 1, 'expand surfaces task blocks');
  eq(occs[0].calId, 'tasks', 'block occ uses tasks pseudo-calendar');
  ok(occs.every(o => o.ev === null && typeof o.blockIdx === 'number'), 'block occ shape');

  const t2 = Store.findTask(t.id);
  ok(!t2.completed, 'not complete initially');
  for (let i = 0; i < t2.blocks.length; i++) Store.toggleTaskBlock(t2.id, i);
  ok(Store.findTask(t.id).completed, 'all blocks done → task completed');
  const occDone = Store.expand(TODAY, D(7), { all: true }).filter(o => o.isTask && o.title === 'Expand me');
  ok(occDone.every(o => o.done === true), 'expanded blocks reflect done state');

  // reopen one block → completed flips back
  Store.toggleTaskBlock(t.id, 0);
  ok(Store.findTask(t.id).completed === false, 'reopening a block reopens the task');
}

{
  // undo covers tasks
  const before = Store.tasks().length;
  const t = Store.addTask({ title: 'undoable task' });
  eq(Store.tasks().length, before + 1, 'task added');
  Store.undo();
  eq(Store.tasks().length, before, 'undo removes task');
  Store.redo();
  eq(Store.tasks().length, before + 1, 'redo restores task');
  Store.removeTask(Store.tasks()[Store.tasks().length - 1].id);
}

{
  // moveTaskBlock validation
  const t = Store.addTask({ title: 'movable', estimatedDuration: 30, minimumBlock: 30 });
  Store.scheduleTasks([t.id]);
  const idx = 0;
  Store.moveTaskBlock(t.id, idx, { date: D(6), start: 99999, end: 55 });
  const b = Store.findTask(t.id).blocks[idx];
  eq([b.date, b.start], [D(6), 1439], 'move clamps start into range');
  ok(b.end > b.start, 'move keeps end after start');
}

{
  // visibility gate
  Store.setSetting('tasks', false);
  const visCount = Store.expand(TODAY, D(7)).filter(o => o.isTask).length;
  const allCount = Store.expand(TODAY, D(7), { all: true }).filter(o => o.isTask).length;
  Store.setSetting('tasks', true);
  ok(visCount === 0 && allCount >= 0, 'settings.tasks=false hides blocks from normal expand');
}

{
  // backup round-trip includes tasks
  const data = Store.getData();
  ok(Array.isArray(data.tasks), 'getData carries tasks');
}

/* ---------------- AI.parseTask (mocked) ---------------- */

(async () => {
  const CTX = { today: TODAY, nowMin: 600, defaultDur: 60 };
  {
    AI.setMode('openrouter');
    AI.setKey('openrouter', 'sk-or-v1-test');
    AI._setFetch(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content:
        'Planning:\n{"title":"Biology revision","project":"School","deadline":"' + D(4) + '",' +
        '"estimatedDuration":120,"priority":"high","splittable":true,' +
        '"minimumBlock":30,"maximumBlock":45,"energyLevel":"low","bogus":42}' } }] })
    }));
    const p = await AI.parseTask('revise biology by friday 2h', CTX);
    eq(p.title, 'Biology revision', 'ai task: title');
    eq(p.project, 'School', 'ai task: project');
    eq(p.deadline, D(4), 'ai task: deadline');
    eq(p.estimatedDuration, 120, 'ai task: duration');
    eq(p.priority, 'high', 'ai task: priority');
    eq(p.minimumBlock, 30, 'ai task: min block');
    ok(p.bogus === undefined, 'ai task: unknown keys not carried');
  }
  {
    AI._setFetch(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '{"title":"","estimatedDuration":99999}' } }] })
    }));
    const p = await AI.parseTask('do the thing', CTX);
    eq(p.title, 'do the thing', 'ai task: empty title falls back to input');
    eq(p.estimatedDuration, 60, 'ai task: absurd duration rejected → baseline');
  }

/* ---------------- proposal flow: never silently destroy ---------------- */

sandbox();
{
  // proposeSchedule must NOT mutate anything until applyChanges
  const t = Store.addTask({ title: 'Movable thing', estimatedDuration: 60, minimumBlock: 60, energyLevel: 'low' });
  Store.scheduleTasks([t.id], { scope: 'week' });
  const before = JSON.stringify(Store.findTask(t.id).blocks);
  const changes = Store.proposeSchedule([t.id], { scope: 'week' });
  eq(JSON.stringify(Store.findTask(t.id).blocks), before, 'propose leaves store untouched');
  eq(changes.length, 0, 'stable schedule → empty diff');
}
{
  // cascade — the "Maths runs long" scenario:
  // workout 17:00–17:30 and french 18:00–18:30 sit after a fixed event;
  // extending maths to end at 17:40 clashes workout; fixing it cascades.
  const calId = Store.cals()[0].id;
  const mk = (id, s, e) => Store.events().push(Store.normalize({
    id, uid: id, calId, title: id, date: TODAY, start: s, end: e,
    recur: null, exdates: [], overrides: {}
  }));
  mk('maths', 16 * 60, 17 * 60);
  const wo = Store.addTask({ title: 'Workout', flexibility: 'movable',
    estimatedDuration: 30, minimumBlock: 30, energyLevel: 'low', deadline: D(2) });
  const fr = Store.addTask({ title: 'French', flexibility: 'movable',
    estimatedDuration: 30, minimumBlock: 30, energyLevel: 'low', deadline: D(2) });
  Store.scheduleTasks(null, { scope: 'week' });
  // force exact slots the user described
  const wT = Store.findTask(wo.id), fT = Store.findTask(fr.id);
  wT.blocks = [{ date: TODAY, start: 1020, end: 1050, done: false }];
  fT.blocks = [{ date: TODAY, start: 1080, end: 1110, done: false }];

  // maths overruns by 40 → now ends 17:40 (1060)
  const ev = Store.events().find(e => e.id === 'maths'); ev.end = 1060;

  const clashes = Store.findConflicts();
  ok(clashes.some(c => c.taskId === wo.id), 'overrun detected as clash on Workout');

  // minimal-shift conflict fix: cascade without touching the maths block
  const fix = Store.proposeConflictFix();
  ok(fix.every(c => c.kind === 'move'), 'conflict fix proposes only moves');
  ok(fix.some(c => c.taskId === wo.id && c.to.start >= 1060), 'Workout moved to/after 17:40');
  ok(!fix.some(c => Store.findTask(c.taskId) && Store.findTask(c.taskId).title === 'Maths revision'),
    'initiating task untouched');
  // applying the fix resolves the clashes
  Store.applyChanges(fix);
  eq(Store.findConflicts().length, 0, 'after apply: no clashes remain');
  Store.undo();
  ok(Store.findConflicts().length >= 1, 'undo restores clashes');

  const changes = Store.proposeSchedule([wo.id, fr.id], { scope: 'day' });
  const moves = changes.filter(c => c.kind === 'move');
  ok(moves.length >= 1, 'cascade proposes at least one move');
  const woMove = changes.find(c => c.taskId === wo.id && c.kind === 'move');
  ok(woMove && woMove.to.start >= 1060, 'Workout moved to start at/after 17:40');
  const frChange = changes.find(c => c.taskId === fr.id);
  ok(!frChange || frChange.kind === 'move' || frChange.kind === 'add',
    'French either shifts or is re-added, never dropped silently');
}

{
  // didn't finish → removal + re-slot proposal, nothing written
  // clear ALL prior tasks/events to avoid cross-test collisions
  Store.tx('cleanup', () => { Store.events().length = 0; Store.tasks().length = 0; });
  const t = Store.addTask({ title: 'Reading', estimatedDuration: 60, minimumBlock: 60, deadline: D(5) });
  Store.scheduleTasks([t.id]);
  const orig = JSON.parse(JSON.stringify(Store.findTask(t.id).blocks));
  const changes = Store.proposeNotFinished(t.id, 0);
  ok(changes.some(c => c.kind === 'remove'), 'not-finished proposes removing the block');
  ok(changes.some(c => c.kind === 'add'), 'not-finished proposes a replacement slot');
  eq(JSON.stringify(Store.findTask(t.id).blocks), JSON.stringify(orig),
    'proposal alone does not touch blocks');
  // apply → the 60 owed minutes stay scheduled somewhere, original slot
  // either moved or was explicitly re-added; single undo restores everything
  Store.applyChanges(changes);
  const after = Store.findTask(t.id).blocks;
  const pendMin = after.filter(b => !b.done).reduce((n, b) => n + b.end - b.start, 0);
  eq(pendMin, 60, 'applied: the unfinished 60 minutes remain scheduled');
  ok(after.length >= 1, 'applied: replacement present');
  Store.undo();
  eq(JSON.stringify(Store.findTask(t.id).blocks), JSON.stringify(orig),
    'undo restores pre-proposal state atomically');
}

{
  // applyChanges handles move + resize + add together
  // clean slate to avoid cross-test constraint collisions
  Store.tx('cleanup2', () => { Store.events().length = 0; Store.tasks().length = 0; });
  const t = Store.addTask({ title: 'Multi', estimatedDuration: 300, minimumBlock: 60, maximumBlock: 200 });
  Store.scheduleTasks([t.id]);
  const t2 = Store.findTask(t.id);
  const first = t2.blocks[0];
  const changes = [
    { kind: 'move', taskId: t.id, idx: 0, from: { ...first }, to: { date: D(2), start: 900, end: 960 } },
    { kind: 'resize', taskId: t.id, idx: Math.min(1, t2.blocks.length - 1),
      from: { ...t2.blocks[Math.min(1, t2.blocks.length - 1)] },
      to: { date: t2.blocks[Math.min(1, t2.blocks.length - 1)].date,
            start: t2.blocks[Math.min(1, t2.blocks.length - 1)].start,
            end: t2.blocks[Math.min(1, t2.blocks.length - 1)].end + 15 } },
    { kind: 'add', taskId: t.id, block: { date: D(3), start: 600, end: 660 } }
  ];
  Store.applyChanges(changes);
  const all = Store.findTask(t.id).blocks;
  const b0 = all.find(b => b.date === D(2) && b.start === 900);
  ok(b0 && b0.end === 960, 'apply: move applied');
  const last = all.find(b => b.date === D(3));
  ok(last && last.start === 600 && last.end === 660, 'apply: add appended');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

})();

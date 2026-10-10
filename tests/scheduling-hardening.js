'use strict';
require('fake-indexeddb/auto');
/* Scheduling hardening: node tests/scheduling-hardening.js
   Proves the central validator and apply path catch cross-task overlaps,
   recurring fixed collisions, pending dependency inversion, historical done
   data, cycle-induced wipes, and invalid remove+move simulations. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Planning = globalThis.Planning;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };
const rulesOf = v => (v.rules || v.violations.map(x => x.rule));
const validate = () => Store.validateSchedule(
  Store.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id }))), {});
const reset = () => Store.tx('hardening reset', () => {
  Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0;
  if (Store.predictions().length) Store.predictions().length = 0;
});
const cleanSettings = () => {
  Store.setSetting('holidays', false);
  Store.setSetting('dailyCapMinutes', 0);
  Store.setSetting('taskWindowStart', 480);
  Store.setSetting('taskWindowEnd', 1260);
};
const mkTask = (id, title, blocks, extra) => Object.assign({
  id, title, estimatedDuration: blocks.reduce((n, b) => n + b.end - b.start, 0),
  minimumBlock: 30, maximumBlock: 120, deadline: D(6), earliestStart: null,
  dependencies: [], priority: 'med', energyLevel: 'medium', schedulingMode: 'auto',
  flexibility: 'movable', splittable: true, blocks
}, extra || {});

{
  const occ = { [TODAY]: { fixed: [{ s: 300, e: 360 }], protected: [], movable: [], done: [] } };
  eq(Planning.overbookFromStates(occ, WIN, [TODAY]), [],
    'a fixed event outside the task window is not an unrepairable overbook');
}
{
  const occ = { [TODAY]: { fixed: [], protected: [], movable: [{ s: 300, e: 360 }], done: [] } };
  const out = Planning.overbookFromStates(occ, WIN, [TODAY]);
  ok(out.length === 1 && out[0].outOfWindow === 1, 'a task placement outside the task window is flagged');
}
{
  const p = Planning.build({ today: TODAY, days: [TODAY, D(1)], window: WIN, dailyCap: Infinity,
    occupancyByDay: {}, tasks: [{ id: 'late', title: 'Late', deadline: D(-1), expectedMin: 60, satisfiedMin: 0, dependencies: [] }] });
  ok(!p.ok, 'overdue demand is not reported feasible');
  ok((p.risks || []).some(r => r.taskIds.includes('late')), 'overdue demand creates a remaining-work risk');
}

(async () => {
await Store.ready;

{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('x', 'X', [{ date: TODAY, start: 600, end: 660, done: false }]),
    mkTask('y', 'Y', [{ date: TODAY, start: 630, end: 690, done: false }]));
  const v = validate();
  ok(rulesOf(v).includes('task-overlap'), `cross-task pending overlap is detected (${rulesOf(v)})`);
}

{
  reset(); cleanSettings();
  const calId = Store.cals()[0].id;
  Store.events().push(Store.normalize({ id: 'stand', uid: 'stand', calId, title: 'Daily standup',
    date: TODAY, start: 540, end: 600, recur: { freq: 'D', interval: 1 }, exdates: [], overrides: {} }));
  Store.tasks().push(mkTask('r', 'Recurring victim', [{ date: D(1), start: 540, end: 600, done: false }]));
  const v = validate();
  ok(rulesOf(v).includes('fixed-collision'), `recurring fixed-event collision is detected (${rulesOf(v)})`);
}

{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('pre', 'Pre', [{ date: D(1), start: 540, end: 600, done: false }]),
    mkTask('sub', 'Sub', [{ date: TODAY, start: 600, end: 660, done: false }], { dependencies: ['pre'] }));
  const v = validate();
  ok(rulesOf(v).includes('dependency-order'), `pending dependency inversion is detected (${rulesOf(v)})`);
}

{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('hist', 'History', [{ date: D(-2), start: 300, end: 360, done: true }]),
    mkTask('fut', 'Future', [{ date: D(1), start: 540, end: 600, done: false }]));
  ok(validate().valid, 'historical done blocks outside the task window do not wedge future validation');
  const ret = Store.applyChanges([{ kind: 'move', taskId: 'fut', idx: 0,
    from: { date: D(1), start: 540, end: 600 }, to: { date: D(1), start: 600, end: 660 } }], { record: false });
  ok(ret >= 0, `unrelated apply still succeeds despite invalid done history (${ret})`);
}

{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('a', 'A', [{ date: TODAY, start: 540, end: 600, done: false }], { minimumBlock: 60, maximumBlock: 60 }),
    mkTask('b', 'B', [{ date: TODAY, start: 580, end: 640, done: false }], { minimumBlock: 30, maximumBlock: 60 }));
  const changes = Store.proposeOverrunRepair('a', 0, 30);
  ok(changes.length > 0, 'overrun repair proposes cascade moves');
  ok(changes.every(c => c.from && c.to && c.from.date === TODAY && c.to.date === TODAY),
    'overrun repair keeps block dates on proposed moves');
  const ret = Store.applyChanges(changes, { record: false });
  ok(ret >= 0, `overrun repair can be applied without throwing (${ret})`);
  ok(validate().valid, `applied overrun repair leaves a valid schedule (${rulesOf(validate())})`);
}

{
  reset(); cleanSettings();
  Store.tasks().push(mkTask('ord', 'Order', [
    { date: TODAY, start: 480, end: 540, done: false },
    { date: TODAY, start: 600, end: 660, done: false },
    { date: TODAY, start: 720, end: 780, done: false }
  ], { estimatedDuration: 180, minimumBlock: 60, maximumBlock: 60 }));
  const ret = Store.applyChanges([
    { kind: 'remove', taskId: 'ord', idx: 0, block: { date: TODAY, start: 480, end: 540 } },
    { kind: 'move', taskId: 'ord', idx: 2, from: { date: TODAY, start: 720, end: 780 },
      to: { date: TODAY, start: 600, end: 660 } }
  ], { record: false });
  ok(ret === -1, `remove+move list cannot pass by validating a different order than commit (${ret})`);
  ok(validate().valid, 'rejected apply leaves the original valid schedule untouched');
}

{
  reset(); cleanSettings();
  const keep = Store.addTask({ title: 'Keep scheduled', estimatedDuration: 60, minimumBlock: 60,
    maximumBlock: 60, deadline: D(1) });
  Store.scheduleTasks([keep.id], { days: [TODAY, D(1), D(2)] });
  const a = Store.addTask({ title: 'A', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60,
    deadline: D(2), dependencies: [] });
  const b = Store.addTask({ title: 'B', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60,
    deadline: D(2), dependencies: [a.id] });
  Store.updateTask(a.id, { dependencies: [b.id] });
  const before = Store.findTask(keep.id).blocks.length;
  const out = Store.scheduleTasks(null, { days: [TODAY, D(1), D(2)] });
  eq(out.length, 0, 'an infeasible cycle plan returns no successful schedule results');
  eq(Store.findTask(keep.id).blocks.length, before, 'a cycle in one batch does not wipe unrelated scheduled tasks');
}

{
  reset(); cleanSettings();
  const t = Store.addTask({ title: 'Undo outcome', estimatedDuration: 60, minimumBlock: 60,
    maximumBlock: 60, deadline: D(1) });
  Store.scheduleTasks([t.id], { days: [TODAY, D(1)] });
  const beforeOutcomes = Store.outcomes().length;
  Store.completeBlock(t.id, 0, 60, 'timer');
  ok(Store.outcomes().length > beforeOutcomes, 'completion records an outcome before undo');
  Store.undo();
  eq(Store.outcomes().length, beforeOutcomes, 'undo restores outcomes alongside task state');
}

{
  reset(); cleanSettings();
  const calId = Store.cals()[0].id;
  Store.addEvent({ id: 'ev-undo', uid: 'ev-undo', calId, title: 'Meet', date: TODAY,
    start: 600, end: 660, recur: null, exdates: [], overrides: {} });
  const t = Store.addTask({ title: 'Move with event', estimatedDuration: 60, minimumBlock: 60,
    maximumBlock: 60, deadline: D(6) });
  Store.scheduleTasks([t.id], { days: [TODAY, D(1)] });
  const taskBefore = JSON.stringify(Store.findTask(t.id));
  const eventBefore = JSON.stringify(Store.findEvent('ev-undo'));
  const task = Store.findTask(t.id), b0 = task.blocks[0], dur = b0.end - b0.start;
  const ret = Store.applyChanges([
    { kind: 'move', taskId: t.id, idx: 0, from: { date: b0.date, start: b0.start, end: b0.end },
      to: { date: D(3), start: 540, end: 540 + dur } },
    { kind: 'event_move', eventId: 'ev-undo', from: { date: TODAY, start: 600, end: 660 },
      to: { date: TODAY, start: 720, end: 780 } }
  ], { record: false });
  ok(ret >= 0, `combined task+event apply succeeds (${ret})`);
  ok(Store.findEvent('ev-undo').start === 720, 'event moved by apply');
  Store.undo();
  eq(JSON.stringify(Store.findEvent('ev-undo')), eventBefore, 'one undo restores the event from a combined apply');
  eq(JSON.stringify(Store.findTask(t.id)), taskBefore, 'one undo restores the task from a combined apply');
}

/* The P0 validator must judge the PROPOSED schedule: a move that creates a
   pending dependency inversion (dependent starts before its prereq's last
   block ends) must be rejected, not waved through from the pre-move state. */
{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('pre', 'Pre', [{ date: D(1), start: 540, end: 600, done: false }]),
    mkTask('sub', 'Sub', [{ date: D(1), start: 600, end: 660, done: false }], { dependencies: ['pre'] }));
  ok(validate().valid, 'baseline dependency order is valid before the apply');
  const ret = Store.applyChanges([{ kind: 'move', taskId: 'sub', idx: 0,
    from: { date: D(1), start: 600, end: 660 }, to: { date: D(1), start: 480, end: 540 } }], { record: false });
  ok(ret === -1, `a move creating a dependency inversion is rejected (${ret})`);
  ok(validate().valid, 'rejected apply leaves the valid schedule untouched');
}

{
  reset(); cleanSettings();
  Store.tasks().push(
    mkTask('pre', 'Pre', [{ date: D(1), start: 540, end: 600, done: false }]),
    mkTask('sub', 'Sub', [{ date: D(1), start: 480, end: 540, done: false }], { dependencies: ['pre'] }));
  ok(!validate().valid, 'baseline inversion is detected');
  const ret = Store.applyChanges([{ kind: 'move', taskId: 'sub', idx: 0,
    from: { date: D(1), start: 480, end: 540 }, to: { date: D(1), start: 600, end: 660 } }], { record: false });
  ok(ret >= 0, `a repair that FIXES a dependency inversion still applies (${ret})`);
  ok(validate().valid, 'schedule is valid after the fixing apply');
}

/* Unsplittable tasks never emit partial chunks: one 60m gap cannot host
   a 120m unsplittable task, while a splittable twin uses it honestly. */
{
  const mk = (splittable) => ({ id: splittable ? 's' : 'u', title: splittable ? 'S' : 'U',
    estimatedDuration: 120, minimumBlock: 30, maximumBlock: 120, splittable,
    dependencies: [], priority: 'med', energyLevel: 'medium', schedulingMode: 'auto',
    flexibility: 'movable', deadline: D(1), earliestStart: null, doneMinutes: 0 });
  const busy = [{ date: TODAY, s: 540, e: 1260 }];
  const run = (splittable) => Scheduler.buildPlan([mk(splittable)], busy,
    { today: TODAY, days: [TODAY], dayWindow: WIN });
  const u = run(false).get('u'), s = run(true).get('s');
  eq(u.blocks.length, 0, 'unsplittable: no partial chunk in a 60m gap');
  eq(u.unscheduled, 120, 'unsplittable: full 120m stays honestly unscheduled');
  eq(s.unscheduled, 60, 'splittable: uses the 60m gap, owes 60m');
}

/* Repair scoring must not accumulate day-hop penalties triangularly: two
   same-time day hops cost 2×1000 + 240 + 240, not 2000 + 240 + 720. */
{
  const mv = (from, to) => ({ kind: 'move', taskId: 't', idx: 0, _title: 'T',
    from: { date: from, start: 480, end: 540 }, to: { date: to, start: 480, end: 540 } });
  const r = Recovery.score({ today: TODAY }, [mv(D(0), D(1)), mv(D(1), D(2))], null);
  eq(r.cost, 2480, 'two day-hops score without triangular accumulation');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

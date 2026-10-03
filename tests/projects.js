'use strict';
require('fake-indexeddb/auto');
/* Projects tests: node tests/projects.js — no network.
   Covers project aggregation (list maths, no-project bucket,
   nextDeadline sorting), honest outlook states (unknown never
   fabricated, at-risk under a tiny daily cap, overdue), summary
   grouping + next-7-day blocks, and UI methods degrading in node. */

globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'planning.js', 'idb.js', 'holidays.js', 'store.js', 'monitor.js', 'projects.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Projects = globalThis.Projects;
U.nowMin = () => 8 * 60; // deterministic clock (§2)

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

function clear() {
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; });
}

/* ---------------- aggregation maths ---------------- */
{
  clear();
  // remaining = estimatedDuration − done-block minutes, floored at 0
  Store.addTask({ title: 'P1', project: 'Physics', estimatedDuration: 100, deadline: D(2),
    blocks: [{ date: D(1), start: 540, end: 570, done: true }] });        // 30 done → 70 left
  Store.addTask({ title: 'P2', project: 'Physics', estimatedDuration: 60, deadline: D(9),
    blocks: [{ date: TODAY, start: 600, end: 660, done: false }] });      // 60 scheduled, 60 left
  Store.addTask({ title: 'P3', project: 'Physics', estimatedDuration: 30,
    blocks: [{ date: TODAY, start: 700, end: 770, done: true }] });       // 70 done > est → 0 left
  const e = Projects.list().find(x => x.name === 'Physics');
  eq(e.taskCount, 3, 'aggregation: 3 tasks in Physics');
  eq(e.openCount, 3, 'aggregation: all open');
  eq(e.remainingMin, 70 + 60 + 0, 'remaining = est − done blocks, never negative');
  eq(e.scheduledMin, 60, 'scheduled = pending block minutes only');
  eq(e.completedMin, 30 + 0 + 70, 'completedMin = done-block minutes across the project');
  eq(e.nextDeadline, D(2), 'nextDeadline = earliest open deadline');
  eq(e.overdueCount, 0, 'no overdue yet');
}

/* ---------------- multiple projects + no-project bucket ---------------- */
{
  clear();
  Store.addTask({ title: 'A', project: 'A-level Physics', estimatedDuration: 60 });
  Store.addTask({ title: 'B', project: 'Fitness', estimatedDuration: 30, blocks: [{ date: TODAY, start: 540, end: 570, done: true }] });
  Store.addTask({ title: 'C', estimatedDuration: 45 });                    // implicit bucket
  Store.addTask({ title: 'D', project: 'No project', estimatedDuration: 20 }); // label == bucket
  const all = Projects.list();
  eq(all.length, 3, 'three buckets: two named + one no-project');
  const named = all.filter(x => x.name !== 'No project').map(x => x.name);
  eq(named, ['A-level Physics', 'Fitness'], 'named projects sorted');
  const np = all.find(x => x.name === 'No project');
  ok(!!np, 'no-project bucket always present');
  eq(np.taskCount, 2, 'no-project bucket aggregates unprojected + label-matched tasks');
  eq(np.openCount, 2, 'no-project open count');
  const fit = all.find(x => x.name === 'Fitness');
  eq(fit.completedMin, 30, 'done-block minutes reported per project');
  eq(fit.remainingMin, 0, 'est − done = 0 remaining');
}

/* ---------------- empty store → unknown, never fabricated ---------------- */
{
  clear();
  const o = Projects.outlook('A-level Physics');
  eq(o.state, 'unknown', 'empty project → unknown');
  ok(o.reasons.length >= 1, 'unknown carries a reason');
  ok(o.reasons.some(r => /Not enough planned yet to judge\./.test(r)),
    'unknown reason states the honesty rule verbatim');
  ok(!/on track/i.test(o.reasons.join(' ')), 'no fabricated confidence');

  // open tasks, no deadlines: still unknown (nothing to judge against)
  Store.addTask({ title: 'W', project: 'Work', estimatedDuration: 120 });
  const o2 = Projects.outlook('Work');
  eq(o2.state, 'unknown', 'no deadlines → unknown');
  ok(o2.reasons.some(r => /Not enough planned yet to judge\./.test(r)), 'honesty reason kept');

  // open task WITH a deadline but nothing scheduled yet: still unknown
  Store.addTask({ title: 'W2', project: 'Work', estimatedDuration: 60, deadline: D(5) });
  const o3 = Projects.outlook('Work');
  eq(o3.state, 'unknown', 'unplanned work never claims on-track');
  ok(o3.reasons.some(r => /Nothing is scheduled/i.test(r)), 'says why it cannot judge');
}

/* ---------------- at-risk: tiny daily cap vs deadline today ---------- */
{
  clear();
  Store.setSetting('dailyCapMinutes', 30);
  Store.addTask({ title: 'Cram', project: 'Cram', estimatedDuration: 300, minimumBlock: 25,
    deadline: TODAY });
  const o = Projects.outlook('Cram');
  eq(o.state, 'at-risk', 'tiny dailyCap + deadline today → at-risk');
  ok(o.reasons.some(r => /can'?t fit/i.test(r)),
    'at-risk reason is a plain-English sentence about fit');
  ok(o.reasons.some(r => /“Cram”/.test(r)), 'reason names the task');
  ok(o.reasons.some(r => /\d+/.test(r)), 'reason carries real minute numbers');
  Store.setSetting('dailyCapMinutes', 240);
}

/* ---------------- overdue → at-risk ---------------- */
{
  clear();
  Store.addTask({ title: 'Late', project: 'Work', estimatedDuration: 60, deadline: D(-3) });
  const o = Projects.outlook('Work');
  eq(o.state, 'at-risk', 'overdue open task → at-risk');
  ok(o.reasons.some(r => /overdue/i.test(r)), 'overdue named in reasons');
  ok(o.reasons.some(r => /Late/.test(r)), 'reason names the overdue task');
}

/* ---------------- on-track: planned work fits before deadline ------- */
{
  clear();
  const t = Store.addTask({ title: 'Essay', project: 'English', estimatedDuration: 60,
    deadline: D(6) });
  Store.scheduleTasks([t.id]);
  const blocks = Store.findTask(t.id).blocks;
  ok(blocks.length > 0, 'on-track fixture: task got scheduled');
  const o = Projects.outlook('English');
  eq(o.state, 'on-track', 'scheduled work that fits → on-track');
  ok(o.reasons.some(r => /current plan fits/i.test(r)),
    'on-track reason cites the plan, not vibes');
}

/* ---------------- tight: unplanned remainder near a deadline -------- */
{
  clear();
  Store.addTask({ title: 'Soon', project: 'Soon', estimatedDuration: 120, minimumBlock: 25,
    deadline: D(1), blocks: [{ date: TODAY, start: 600, end: 630, done: false }] });
  const o = Projects.outlook('Soon');
  eq(o.state, 'tight', 'unscheduled remainder + deadline within 2 days → tight');
  ok(o.reasons.some(r => /no scheduled time/i.test(r)),
    'tight reason names the unscheduled remainder');
}

/* ---------------- summary ---------------- */
{
  clear();
  Store.addTask({ title: 'S1', project: 'S', estimatedDuration: 90, deadline: D(3),
    blocks: [{ date: TODAY, start: 540, end: 570, done: true }, { date: D(1), start: 540, end: 570, done: false }] });
  Store.addTask({ title: 'S2', project: 'S', estimatedDuration: 45, deadline: D(1) });
  const done = Store.addTask({ title: 'S3', project: 'S', estimatedDuration: 30, deadline: D(-1) });
  Store.setTaskCompleted(done.id, true);
  Store.addTask({ title: 'S4', project: 'S', estimatedDuration: 60,
    blocks: [{ date: D(20), start: 600, end: 660, done: false }] });      // beyond 7 days

  const s = Projects.summary('S');
  eq(s.name, 'S', 'summary names the project');
  eq(s.tasks.open.length, 3, 'open group: S1 S2 S4');
  eq(s.tasks.completed.length, 1, 'completed group: S3');
  const s1 = s.tasks.open.find(t => t.title === 'S1');
  eq(s1.remainingMin, 60, 'per-task remaining = 90 − 30 done');
  eq(s1.scheduledMin, 30, 'per-task scheduled = pending block');
  eq(s1.doneMin, 30, 'per-task done minutes');
  eq(s.upcomingDeadlines.map(d => d.title), ['S2', 'S1'],
    'upcoming deadlines sorted soonest first');
  eq(s.upcomingBlocks.map(b => b.title), ['S1', 'S1'],
    'next-7-day blocks exclude D(20); done-today block still listed (marked done)');
  eq(s.upcomingBlocks.map(b => b.date), [TODAY, D(1)], 'blocks sorted by date');
  eq(s.outlook.state, Projects.outlook('S').state, 'summary carries the outlook');
}

/* ---------------- nextDeadline sorting + overdue count -------------- */
{
  clear();
  Store.addTask({ title: 'X', project: 'P', estimatedDuration: 30, deadline: D(5) });
  Store.addTask({ title: 'Y', project: 'P', estimatedDuration: 30, deadline: D(1) });
  Store.addTask({ title: 'Z', project: 'P', estimatedDuration: 30, deadline: D(-2) });
  const e = Projects.list().find(x => x.name === 'P');
  eq(e.nextDeadline, D(-2), 'nextDeadline is the chronologically earliest, overdue included');
  eq(e.overdueCount, 1, 'overdueCount counts open past-deadline tasks');
  const sum = Projects.summary('P');
  eq(sum.upcomingDeadlines.map(d => d.title), ['Z', 'Y', 'X'], 'summary deadline order: earliest first');
}

/* ---------------- completed tasks owe nothing ---------------- */
{
  clear();
  const t = Store.addTask({ title: 'Done', project: 'P', estimatedDuration: 80, deadline: D(2) });
  Store.setTaskCompleted(t.id, true);
  const e = Projects.list().find(x => x.name === 'P');
  eq(e.openCount, 0, 'completed task not open');
  eq(e.remainingMin, 0, 'completed task owes 0');
  eq(e.nextDeadline, null, 'completed deadline not counted as upcoming');
  ok(e.completedMin >= 80, 'completed work reported at least at estimate');
}

/* ---------------- UI degrades in node ---------------- */
ok(typeof document === 'undefined', 'test env has no document');
eq(Projects.open('P'), null, 'open() no-ops without document');
eq(Projects.openIndex(), null, 'openIndex() no-ops without document');
ok(typeof Projects.open === 'function' && typeof Projects.openIndex === 'function',
  'UI methods exist as functions');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

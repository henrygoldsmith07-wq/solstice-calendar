'use strict';
/* Plan status — the ONE vocabulary for the scheduling intelligence.
   Level 1 states (On track / Tight / Needs adjustment / At risk) are derived
   from plain numbers by a pure function, so the mapping from engine truth to
   human words is pinned here. Honest uncertainty: an uncalibrated robustness
   index is never called a probability. */
require('../js/util.js');
require('../js/plan-status.js');
const PlanStatus = globalThis.PlanStatus;

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }
function contains(obj, re, l) {
  ok(re.test(JSON.stringify(obj)), `${l} (got ${JSON.stringify(obj)})`);
}

const base = {
  openTasks: 3, overdueCount: 0, overdueMin: 0, conflicts: 0,
  unscheduledMin: 0, deadlineSoon: 0, score: 88,
  feasibilityOk: true, feasibilityTop: null, repairReady: false, repairSummary: ''
};

/* empty plan: calm, no fake score */
{
  const d = PlanStatus.derive({ ...base, openTasks: 0 });
  eq(d.state, 'on-track', 'no tasks → on track');
  ok(/free|Add a task/i.test(d.headline + d.recommendation), 'empty plan says so in plain words');
}

/* everything healthy → On track, no reasons noise */
{
  const d = PlanStatus.derive(base);
  eq(d.state, 'on-track', 'healthy plan → On track');
  eq(d.reasons.length, 0, 'healthy plan has no problem reasons');
  eq(d.intervention, null, 'healthy plan needs no intervention');
}

/* low robustness alone → Tight, never At risk */
{
  const d = PlanStatus.derive({ ...base, score: 60 });
  eq(d.state, 'tight', 'low robustness alone → Tight');
}

/* unscheduled work → Tight with an honest headline */
{
  const d = PlanStatus.derive({ ...base, unscheduledMin: 45 });
  eq(d.state, 'tight', 'unscheduled work → Tight');
  contains(d.headline, /45m/, 'headline names the unscheduled minutes');
}

/* overdue with no repair available → At risk */
{
  const d = PlanStatus.derive({ ...base, overdueCount: 2, overdueMin: 50, repairReady: false });
  eq(d.state, 'at-risk', 'overdue blocks without a repair → At risk');
  contains(d.reasons.join(' '), /2 blocks/, 'reasons name the overdue count');
}

/* overdue WITH a ready repair → Needs adjustment (the intervention state) */
{
  const d = PlanStatus.derive({ ...base, overdueCount: 1, overdueMin: 25, repairReady: true,
    repairSummary: 'Physics ran 25 min long.' });
  eq(d.state, 'needs-adjustment', 'fixable problem → Needs adjustment');
  eq(d.intervention, 'repair', 'needs-adjustment exposes the repair intervention');
  contains(d.recommendation, /confirm/i, 'recommendation says nothing changes without confirmation');
}

/* infeasible horizon → Needs adjustment when a repair is ready, At risk otherwise */
{
  const top = { deadline: '2026-06-04', deficitMin: 40 };
  const fixable = PlanStatus.derive({ ...base, feasibilityOk: false, feasibilityTop: top,
    repairReady: true, repairSummary: 'move Chemistry' });
  eq(fixable.state, 'needs-adjustment', 'infeasible + repair → Needs adjustment');
  const stuck = PlanStatus.derive({ ...base, feasibilityOk: false, feasibilityTop: top, repairReady: false });
  eq(stuck.state, 'at-risk', 'infeasible without a repair → At risk');
  contains(stuck.recommendation, /by hand|free up/i, 'at-risk recommendation tells the user what to do');
}

/* conflicts alone are a hard problem */
{
  const d = PlanStatus.derive({ ...base, conflicts: 1 });
  eq(d.state, 'at-risk', 'a clash with a fixed event is never "Tight"');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

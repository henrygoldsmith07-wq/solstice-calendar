'use strict';
/* RepairExplain — the plain-English before/after repair proposal.
   The repair experience promises: name the problem, show what changes,
   explain WHY this repair was chosen. Every "why" claim must be true of
   the actual change-set — invented benefits are a honesty bug. */
require('../js/util.js');
require('../js/repair-explain.js');
const RepairExplain = globalThis.RepairExplain;

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

/* a small plan context: Physics 16:00–17:00, Chemistry 17:15–18:15, Maths 19:00–20:00 */
const ctx = {
  dayWindow: { start: 8 * 60, end: 21 * 60 },
  tasks: [
    { id: 'phys', title: 'Physics', blocks: [{ date: '2026-06-01', start: 960, end: 1020, done: false }] },
    { id: 'chem', title: 'Chemistry', blocks: [{ date: '2026-06-01', start: 1035, end: 1095, done: false }] },
    { id: 'maths', title: 'Maths', blocks: [{ date: '2026-06-01', start: 1140, end: 1200, done: false }] }
  ]
};

/* problem lines name the cause in plain words */
{
  ok(/running 25 min late/.test(RepairExplain.problemLine({ type: 'overrun', title: 'Physics', overrun: 25 })),
    'overrun problem is stated in plain English');
  ok(/clashes with a fixed commitment/.test(RepairExplain.problemLine({ type: 'collision', title: 'Chemistry' })),
    'collision problem is stated in plain English');
  ok(/does not fit before its deadline/.test(RepairExplain.problemLine({ type: 'infeasible', title: 'Maths' })),
    'infeasible problem is stated in plain English');
}

/* before/after: the unchanged blocks stay visible ("Maths unchanged") */
{
  const changes = [{
    kind: 'move', taskId: 'chem', idx: 0, _title: 'Chemistry',
    from: { date: '2026-06-01', start: 1035, end: 1095 },
    to: { date: '2026-06-01', start: 1055, end: 1115 }
  }];
  const ba = RepairExplain.beforeAfter(ctx, changes);
  const afterText = ba.after.map(r => r.text).join('\n');
  ok(/Chemistry/.test(afterText), 'after shows the moved block');
  ok(/Maths/.test(afterText), 'after keeps unchanged blocks visible on the day');
  const chemRow = ba.after.find(r => /Chemistry/.test(r.text));
  ok(chemRow && chemRow.changed === true, 'the moved block is marked as changing');
  const mathsRow = ba.after.find(r => /Maths/.test(r.text));
  ok(mathsRow && mathsRow.changed === false, 'Maths is shown unchanged');
  ok(ba.before.some(r => /Chemistry/.test(r.text)), 'before shows the original time');
}

/* why(): every claim is checked against the change-set */
{
  const oneMove = [{ kind: 'move', taskId: 'chem', idx: 0,
    from: { date: '2026-06-01', start: 1035, end: 1095 },
    to: { date: '2026-06-01', start: 1055, end: 1115 } }];
  const why = RepairExplain.why(ctx, oneMove, { type: 'overrun', title: 'Physics', overrun: 25, deadline: '2026-06-02' });
  ok(why.some(w => /one block/.test(w)), 'single-block repair says it moves only one block');
  ok(why.some(w => /fixed calendar events/.test(w)), 'task-only repair says no fixed events move');
  ok(why.some(w => /working hours/.test(w)), 'in-window repair says it stays inside working hours');
  ok(why.some(w => /deadline/.test(w)), 'deadline repair mentions the deadline it protects');

  const twoMoves = [...oneMove, { kind: 'move', taskId: 'maths', idx: 0,
    from: { date: '2026-06-01', start: 1140, end: 1200 },
    to: { date: '2026-06-01', start: 1160, end: 1220 } }];
  const why2 = RepairExplain.why(ctx, twoMoves, { type: 'collision', title: 'Chemistry' });
  ok(why2.some(w => /2 blocks/.test(w)), 'multi-block repair states its real size');
  ok(!why2.some(w => /one block/.test(w)), 'multi-block repair never claims "one block"');

  /* out-of-window move must NOT claim it respects working hours */
  const lateMove = [{ kind: 'move', taskId: 'maths', idx: 0,
    from: { date: '2026-06-01', start: 1140, end: 1200 },
    to: { date: '2026-06-01', start: 1260, end: 1320 } }];
  const why3 = RepairExplain.why(ctx, lateMove, { type: 'late', title: 'Maths' });
  ok(!why3.some(w => /working hours/.test(w)), 'an out-of-window move never claims working-hours compliance');

  /* event-touching repair must not claim "no fixed events move" */
  const evMove = [{ kind: 'event_move', eventId: 'e1',
    from: { date: '2026-06-01', start: 600 }, to: { date: '2026-06-01', start: 660, end: 720 } }];
  const why4 = RepairExplain.why(ctx, evMove, { type: 'collision', title: 'Physics' });
  ok(!why4.some(w => /No fixed calendar events move/.test(w)), 'event moves never claim fixed events are untouched');
}

/* render() assembles the full proposal payload */
{
  const repair = {
    problem: { type: 'overrun', title: 'Physics', overrun: 25 },
    changes: [{ kind: 'move', taskId: 'chem', idx: 0,
      from: { date: '2026-06-01', start: 1035, end: 1095 },
      to: { date: '2026-06-01', start: 1055, end: 1115 } }],
    robustnessBefore: 72, robustnessAfter: 74, delta: 2
  };
  const view = RepairExplain.render(repair, ctx);
  ok(/Physics is running 25 min late/.test(view.problem), 'render names the problem');
  ok(view.before.length > 0 && view.after.length > 0, 'render carries before and after rows');
  ok(view.reasons.length > 0, 'render carries the why-reasons');
  eq(view.delta, 2, 'render reports the robustness delta');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

'use strict';
require('../js/util.js');
require('../js/planning.js');
require('../js/monitor.js');

const Monitor = globalThis.Monitor;
let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) pass++;
  else { fail++; console.error('✗ ' + label); }
};

const today = '2026-09-22';
const tomorrow = '2026-09-23';

// Corrupt persisted/learned numeric values must never inject NaN into the
// feasibility allocator. Invalid reliability falls back to the neutral 1.0;
// invalid usable capacity is conservative (zero).
{
  const result = Monitor.analyze({
    today,
    days: [today, tomorrow],
    usableByDay: { [today]: 120, [tomorrow]: 'not-a-number' },
    reliabilityByDay: { [today]: NaN, [tomorrow]: Infinity },
    tasks: [{ id: 't', title: 'Task', deadline: tomorrow, owedMin: 180 }]
  });
  ok(result.top && Number.isFinite(result.top.deficitMin), 'non-finite learned inputs produce a finite risk');
  ok(result.top && result.top.deficitMin === 60, 'invalid reliability is neutral while invalid capacity is zero');
}

// Invalid task debt is treated as zero rather than poisoning all later EDF
// arithmetic. This is recovery behavior for malformed legacy rows.
{
  const result = Monitor.analyze({
    today,
    days: [today],
    usableByDay: { [today]: 60 },
    reliabilityByDay: {},
    tasks: [{ id: 'bad', title: 'Legacy', deadline: today, owedMin: NaN }]
  });
  ok(result.ok, 'invalid task debt cannot create a NaN feasibility result');
}

// Infinity is a legitimate representation of an unbounded cap and must not be
// converted to zero by the hardening path.
{
  const risks = Monitor.overbookRisks([
  ]);
  ok(Array.isArray(risks), 'overbook API remains stable');
  const result = Monitor.analyze({
    today,
    days: [], usableByDay: {}, reliabilityByDay: {}, tasks: [],
    overbook: [{ date: today, loadMin: 600, capMin: Infinity }]
  });
  ok(result.ok, 'unbounded cap remains unbounded');
}

// Persisted/imported collection fields can be structurally corrupt. The live
// monitor must degrade to empty inputs rather than throw and take the health UI
// down with it. Valid collections alongside a malformed one still participate.
{
  let result;
  let threw = false;
  try {
    result = Monitor.analyze({
      today,
      days: { [today]: true },
      usableByDay: { [today]: 60 },
      reliabilityByDay: {},
      tasks: { bad: { id: 'bad', deadline: today, owedMin: 120 } },
      overbook: 'not-an-array'
    });
  } catch (e) { threw = true; }
  ok(!threw, 'malformed collection fields cannot crash monitor analysis');
  ok(result && result.ok && result.risks.length === 0, 'malformed collections degrade to empty inputs');

  result = Monitor.analyze({
    today,
    days: [today], usableByDay: { [today]: 60 }, reliabilityByDay: {},
    tasks: [{ id: 'valid', title: 'Valid', deadline: today, owedMin: 120 }],
    overbook: { date: today, loadMin: 999, capMin: 0 }
  });
  ok(result.top && result.top.deficitMin === 60, 'valid task risks survive malformed overbook collection');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

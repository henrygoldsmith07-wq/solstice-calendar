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

// Robustness is presentation data consumed as a normalized confidence score.
// Corrupt persisted values must not leak NaN/Infinity or out-of-range values
// into UI calculations such as percentages and progress indicators.
{
  const base = { today, days: [], usableByDay: {}, reliabilityByDay: {}, tasks: [] };
  ok(Monitor.analyze({ ...base, robustness: NaN }).robustness === null,
    'NaN robustness is discarded');
  ok(Monitor.analyze({ ...base, robustness: Infinity }).robustness === null,
    'infinite robustness is discarded');
  ok(Monitor.analyze({ ...base, robustness: 1.4 }).robustness === 1,
    'robustness above one is clamped');
  ok(Monitor.analyze({ ...base, robustness: -0.2 }).robustness === 0,
    'negative robustness is clamped');
  ok(Monitor.analyze({ ...base, robustness: '0.75' }).robustness === 0.75,
    'legacy numeric-string robustness remains compatible');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

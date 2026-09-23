'use strict';
/* Regression: corrupt persisted task dates must not poison feasibility analysis. */
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'planning.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U;
const Monitor = globalThis.Monitor;

let pass = 0, fail = 0;
const ok = (condition, label) => {
  if (condition) pass++;
  else { fail++; console.error('✗ ' + label); }
};
const eq = (actual, expected, label) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`); }
};

const today = '2026-09-24';
const tomorrow = U.addDays(today, 1);
const base = {
  today,
  days: [today, tomorrow],
  usableByDay: { [today]: 0, [tomorrow]: 0 },
  reliabilityByDay: {},
  overbook: []
};

// Impossible and malformed deadlines are persisted-input corruption, not real
// scheduling constraints. They must not manufacture risks or crash Planning.
const mixed = Monitor.analyze({
  ...base,
  tasks: [
    { id: 'bad1', title: 'Impossible', deadline: '2026-02-30', owedMin: 600 },
    { id: 'bad2', title: 'Malformed', deadline: 'not-a-date', owedMin: 600 },
    { id: 'good', title: 'Valid', deadline: tomorrow, owedMin: 60 }
  ]
});
ok(!mixed.ok, 'valid sibling still produces a feasibility risk');
eq(mixed.risks.length, 1, 'invalid deadlines do not manufacture extra risks');
ok(mixed.top && mixed.top.taskIds.includes('good'), 'valid task remains in the top risk');
ok(!mixed.top.taskIds.includes('bad1') && !mixed.top.taskIds.includes('bad2'), 'corrupt tasks are excluded from risk identity');

// A corrupt gate should recover to today rather than making otherwise usable
// capacity disappear behind a nonsensical lexical date.
const badGate = Monitor.analyze({
  ...base,
  usableByDay: { [today]: 60, [tomorrow]: 0 },
  tasks: [{ id: 'gate', title: 'Gate', deadline: tomorrow, earliestStart: '2026-99-99', owedMin: 60 }]
});
ok(badGate.ok, 'invalid earliestStart falls back to today');
eq(badGate.risks.length, 0, 'recovered gate can use today capacity');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

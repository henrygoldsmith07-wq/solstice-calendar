'use strict';
/* Regression: malformed persisted risk metadata must never take down Monitor.analyze(). */
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'planning.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Monitor = globalThis.Monitor;

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) pass++;
  else { fail++; console.error('✗ ' + label); }
}
function eq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`);
  }
}

const today = U.today();
const base = { today, days: [], usableByDay: {}, reliabilityByDay: {}, tasks: [], robustness: null };

{
  let result;
  try {
    result = Monitor.analyze({
      ...base,
      overbook: [{ date: today, loadMin: 120, capMin: 60, taskIds: { bad: true }, titles: 'Physics' }]
    });
    ok(true, 'malformed risk metadata does not throw');
  } catch (err) {
    ok(false, 'malformed risk metadata does not throw: ' + err.message);
  }
  if (result) {
    eq(result.top.taskIds, [], 'malformed taskIds degrade to an empty list');
    eq(result.top.titles, [], 'non-array titles degrade to an empty list');
    ok(result.headline.includes('the remaining work'), 'headline falls back to neutral copy');
    eq(result.top.deficitMin, 60, 'risk calculation remains intact');
  }
}

{
  const result = Monitor.analyze({
    ...base,
    overbook: [{
      date: today, loadMin: 100, capMin: 50,
      taskIds: ['a', 7, null, 'b'], titles: ['Physics', null, 42, 'Chemistry']
    }]
  });
  eq(result.top.taskIds, ['a', 'b'], 'invalid task IDs are removed');
  eq(result.top.titles, ['Physics', 'Chemistry'], 'invalid titles are removed');
  ok(result.headline.includes('Physics + Chemistry'), 'valid titles still render normally');
}

console.log(`monitor-risk-metadata: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

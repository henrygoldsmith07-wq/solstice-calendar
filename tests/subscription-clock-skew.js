'use strict';

require('../js/subscriptions.js');
const Subs = globalThis.Subs;

let pass = 0;
let fail = 0;
function eq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`);
  }
}

const now = Date.UTC(2026, 8, 23, 3, 0, 0);
const minute = 60000;
const subs = [
  { id: 'elapsed', enabled: true, refreshMinutes: 15, lastFetched: now - 20 * minute },
  { id: 'recent', enabled: true, refreshMinutes: 15, lastFetched: now - 5 * minute },
  { id: 'future', enabled: true, refreshMinutes: 15, lastFetched: now + 6 * 60 * minute },
  { id: 'corrupt', enabled: true, refreshMinutes: 15, lastFetched: 'not-a-timestamp' },
  { id: 'manual-future', enabled: true, refreshMinutes: 0, lastFetched: now + 6 * 60 * minute },
  { id: 'disabled-future', enabled: false, refreshMinutes: 15, lastFetched: now + 6 * 60 * minute }
];

eq(
  Subs.due(subs, now).map(sub => sub.id),
  ['elapsed', 'future', 'corrupt'],
  'future/corrupt lastFetched cannot freeze automatic subscription refreshes'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

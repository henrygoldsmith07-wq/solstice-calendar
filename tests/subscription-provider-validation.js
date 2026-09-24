'use strict';

let fetchCalls = 0;
let replacements = 0;
const statuses = [];

globalThis.fetch = async () => {
  fetchCalls++;
  throw new Error('network should not be reached');
};
globalThis.ICS = { parse: () => ({ events: [] }) };
require('../js/subscriptions.js');
const Subs = globalThis.Subs;

const deps = {
  replaceSubscriptionEvents() { replacements++; return 0; },
  setSubStatus(id, status) { statuses.push({ id, status }); }
};

(async () => {
  const result = await Subs.syncOne({
    id: 'legacy-import',
    provider: 'ics-urll',
    url: 'https://calendar.example/feed.ics'
  }, deps);

  if (result.ok !== false || !/Unknown subscription provider: ics-urll/.test(result.error || '')) {
    throw new Error('unknown provider must return an explicit sync error');
  }
  if (fetchCalls !== 0) throw new Error('unknown provider must not fall back to an ICS network request');
  if (replacements !== 0) throw new Error('unknown provider must not replace subscription events');
  if (statuses.length !== 1 || statuses[0].id !== 'legacy-import' ||
      !/Unknown subscription provider: ics-urll/.test(statuses[0].status.lastStatus || '')) {
    throw new Error('unknown provider error must be persisted to subscription status');
  }

  console.log('4 passed, 0 failed');
})().catch(err => { console.error(err); process.exit(1); });

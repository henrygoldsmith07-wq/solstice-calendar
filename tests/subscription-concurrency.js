'use strict';
/* Regression: overlapping refresh triggers for one subscription must share
   a single provider request. Otherwise an older, slower response can land
   last and replace newer feed contents with stale events. */

require('../js/subscriptions.js');
const Subs = globalThis.Subs;

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
}

(async () => {
  const provider = Subs.PROVIDERS['ics-url'];
  const original = provider.fetchEvents;
  let release;
  let calls = 0;
  let replacements = 0;
  const deps = {
    replaceSubscriptionEvents(_id, events) { replacements++; return events.length; },
    setSubStatus() {}
  };

  provider.fetchEvents = async () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  };

  const sub = { id: 'race-sub', provider: 'ics-url', url: 'https://example.test/feed.ics' };
  const first = Subs.syncOne(sub, deps);
  const second = Subs.syncOne(sub, deps);
  eq(calls, 1, 'concurrent refreshes issue one provider request');

  release({ status: 200, events: [{ id: 'fresh' }], etag: 'v2' });
  const results = await Promise.all([first, second]);
  eq(results, [{ ok: true, count: 1 }, { ok: true, count: 1 }],
    'concurrent callers share the refresh result');
  eq(replacements, 1, 'shared refresh replaces subscription events once');

  provider.fetchEvents = async () => { calls++; return { status: 304, events: null, etag: 'v2' }; };
  const after = await Subs.syncOne(sub, deps);
  eq([calls, after.unchanged], [2, true], 'in-flight guard is released after completion');

  provider.fetchEvents = original;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

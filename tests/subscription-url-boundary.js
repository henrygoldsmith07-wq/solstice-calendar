'use strict';
/* Regression: imported/persisted subscription URLs must stay on the
   browser's intended HTTP(S) fetch boundary and must not embed credentials. */

globalThis.Store = {};
globalThis.ICS = { parse: () => ({ events: [] }) };
require('../js/subscriptions.js');
const Subs = globalThis.Subs;

let pass = 0, fail = 0;
function ok(value, label) {
  if (value) pass++;
  else { fail++; console.error('✗ ' + label); }
}

(async () => {
  const calls = [];
  Subs._setFetch(async url => {
    calls.push(url);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' };
  });

  const status = [];
  const deps = {
    replaceSubscriptionEvents: () => 0,
    setSubStatus: (id, patch) => status.push({ id, patch })
  };

  for (const [url, message] of [
    ['data:text/calendar,BEGIN:VCALENDAR%0AEND:VCALENDAR', 'HTTP or HTTPS'],
    ['file:///tmp/private.ics', 'HTTP or HTTPS'],
    ['javascript:alert(1)', 'HTTP or HTTPS'],
    ['not a url', 'Invalid subscription URL'],
    ['https://user:secret@example.test/calendar.ics', 'must not contain credentials']
  ]) {
    const before = calls.length;
    const result = await Subs.syncOne({ id: 'bad-' + before, provider: 'ics-url', url }, deps);
    ok(!result.ok && result.error.includes(message), `rejects ${url.split(':')[0]} boundary violation`);
    ok(calls.length === before, 'rejects before any network request');
  }

  const good = await Subs.syncOne({ id: 'good', provider: 'ics-url', url: 'https://example.test/calendar.ics' }, deps);
  ok(good.ok, 'ordinary HTTPS subscription still syncs');
  ok(calls.length === 1 && calls[0] === 'https://example.test/calendar.ics', 'valid URL reaches fetch unchanged');
  ok(status.filter(x => x.patch.lastStatus.startsWith('error:')).length === 5,
    'each rejected URL persists a clear error status');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

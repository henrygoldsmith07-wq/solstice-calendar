'use strict';
/* Regression: one slow subscription must not head-of-line block other due feeds. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

let pass = 0, fail = 0;
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }
function eq(a, e, l) { ok(JSON.stringify(a) === JSON.stringify(e), l); }

const replaced = [];
const statuses = [];
const context = {
  console,
  Promise,
  URL,
  AbortController,
  TextEncoder,
  setTimeout,
  clearTimeout,
  Store: {
    replaceSubscriptionEvents(id, events) { replaced.push(id); return events.length; },
    setSubStatus(id, status) { statuses.push({ id, status }); }
  },
  ICS: { parse() { return { events: [{ id: 'event' }] }; } }
};
context.globalThis = context;
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/subscriptions.js'), 'utf8'), context);

(async () => {
  const started = [];
  const releases = new Map();
  context.Subs._setFetch(url => {
    started.push(url);
    return new Promise(resolve => releases.set(url, () => resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'
    })));
  });

  const subs = [
    { id: 'slow', url: 'https://slow.example/feed.ics', enabled: true, refreshMinutes: 15, lastFetched: 0 },
    { id: 'fast', url: 'https://fast.example/feed.ics', enabled: true, refreshMinutes: 15, lastFetched: 0 }
  ];
  const pending = context.Subs.syncDue(subs, Date.now());

  await Promise.resolve();
  eq(started, ['https://slow.example/feed.ics', 'https://fast.example/feed.ics'],
    'syncDue starts every due feed without waiting for the first');

  releases.get('https://fast.example/feed.ics')();
  // Let the resolved fetch continue through response validation + parsing.
  // The assertion is about independence from the slow feed, not microtask count.
  await new Promise(resolve => setImmediate(resolve));
  ok(replaced.includes('fast'), 'later fast feed can complete while earlier feed is still pending');
  ok(!replaced.includes('slow'), 'slow feed remains independently pending');

  releases.get('https://slow.example/feed.ics')();
  const results = await pending;
  eq(results.map(r => r.id), ['slow', 'fast'], 'results retain due-subscription order');
  ok(results.every(r => r.ok && r.count === 1), 'both refresh results are preserved');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

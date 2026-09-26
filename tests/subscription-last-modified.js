'use strict';

const path = require('path');
const ROOT = path.join(__dirname, '..');

globalThis.ICS = {
  parse(text) {
    return { events: [{ id: text }] };
  }
};
require(path.join(ROOT, 'js', 'subscriptions.js'));
const Subs = globalThis.Subs;

let pass = 0;
let fail = 0;
function ok(value, label) {
  if (value) pass++;
  else { fail++; console.error('✗ ' + label); }
}
function eq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else {
    fail++;
    console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`);
  }
}

(async () => {
  const requests = [];
  const responses = [
    {
      status: 200,
      lastModified: 'Wed, 23 Sep 2026 10:00:00 GMT',
      text: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'
    },
    { status: 304, lastModified: 'Thu, 24 Sep 2026 10:00:00 GMT' },
    { status: 304, lastModified: null }
  ];

  Subs._setFetch(async (url, init) => {
    requests.push({ url, headers: init.headers });
    const response = responses.shift();
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      headers: {
        get(name) {
          if (name.toLowerCase() === 'last-modified') return response.lastModified;
          return null;
        }
      },
      text: async () => response.text
    };
  });

  const replacements = [];
  const statuses = [];
  const deps = {
    replaceSubscriptionEvents(id, events, meta) {
      replacements.push({ id, events, meta });
      return events.length;
    },
    setSubStatus(id, meta) { statuses.push({ id, meta }); }
  };

  const original = 'Tue, 22 Sep 2026 10:00:00 GMT';
  const sub = {
    id: 'feed-1',
    url: 'https://calendar.example/feed.ics',
    lastModified: original
  };

  const refreshed = await Subs.syncOne(sub, deps);
  ok(refreshed.ok && refreshed.count === 1, '200 refresh succeeds');
  eq(requests[0].headers['If-Modified-Since'], original,
    'stored Last-Modified validator is sent as If-Modified-Since');
  eq(replacements[0].meta.lastModified, 'Wed, 23 Sep 2026 10:00:00 GMT',
    '200 response persists its Last-Modified validator');

  const rotated = { ...sub, lastModified: replacements[0].meta.lastModified };
  const unchanged = await Subs.syncOne(rotated, deps);
  ok(unchanged.ok && unchanged.unchanged, '304 remains a successful unchanged refresh');
  eq(statuses[0].meta.lastModified, 'Thu, 24 Sep 2026 10:00:00 GMT',
    '304 response can rotate the Last-Modified validator');
  eq(replacements.length, 1, '304 never replaces subscription events');

  const stable = { ...sub, lastModified: 'Fri, 25 Sep 2026 10:00:00 GMT' };
  await Subs.syncOne(stable, deps);
  eq(statuses[1].meta.lastModified, stable.lastModified,
    '304 without Last-Modified preserves the previous validator');
  eq(replacements.length, 1, 'validator-only refresh still leaves events untouched');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});

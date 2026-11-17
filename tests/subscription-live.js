'use strict';
/* Real HTTP fetch through Subs.syncOne against a local .ics endpoint.
   The mocks in the other subscription suites inject fetch; this one exercises
   the actual network path, ETag/304 handling and parser boundary end to end. */
require('fake-indexeddb/auto');
require('../js/util.js');
require('../js/tz.js');
require('../js/recurrence.js');
require('../js/ics.js');
require('../js/subscriptions.js');
const http = require('http');
const Subs = globalThis.Subs;

const FEED = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
  'BEGIN:VEVENT', 'UID:live-1@test', 'DTSTART:20261201T090000', 'DTEND:20261201T100000',
  'SUMMARY:Live event one', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:live-2@test', 'DTSTART;VALUE=DATE:20261202',
  'SUMMARY:Live all-day', 'END:VEVENT',
  'END:VCALENDAR'
].join('\r\n');
const ETAG = 'W/"live-v1"';

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

(async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/feed.ics') {
      if (req.headers['if-none-match'] === ETAG) {
        res.writeHead(304, { Connection: 'close' }); return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/calendar', ETag: ETAG, Connection: 'close' });
      return res.end(FEED);
    }
    res.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' });
    res.end('<html>not a calendar</html>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  try {
    let replaced = null;
    const statuses = [];
    const deps = {
      replaceSubscriptionEvents(id, events, info) { replaced = { id, events, info }; return events.length; },
      setSubStatus(id, patch) { statuses.push(patch); }
    };
    const sub = { id: 'live-sub', provider: 'ics-url', url: base + '/feed.ics' };

    const first = await Subs.syncOne(sub, deps);
    ok(first.ok && first.count === 2, 'real HTTP feed imports both events (got ' + JSON.stringify(first) + ')');
    ok(replaced && replaced.events.length === 2, 'both parsed events reach the replace hook');
    ok(replaced.events.some(e => e.title === 'Live event one'), 'timed event title survived the real fetch');
    ok(replaced.events.some(e => e.title === 'Live all-day' && e.start == null), 'all-day event survived');
    ok(replaced.info.etag === ETAG, 'ETag is captured from the real response');

    const second = await Subs.syncOne({ ...sub, etag: ETAG }, deps);
    ok(second.ok && second.unchanged === true, 'If-None-Match 304 is treated as unchanged');
    ok(statuses.some(s => s.lastStatus === 'unchanged'), '304 status is persisted');
    ok(replaced.events.length === 2, 'a 304 never replaces existing subscription events');

    const bad = await Subs.syncOne({ ...sub, url: base + '/bad.ics' }, deps);
    ok(!bad.ok && /Invalid iCalendar feed/.test(bad.error || ''), 'non-ICS HTTP response is rejected');
    ok(statuses.some(s => /Invalid iCalendar feed/.test(s.lastStatus || '')), 'invalid feed error is persisted');
  } finally {
    await new Promise(r => server.close(r));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})().catch(e => { console.error(e); process.exit(1); });

'use strict';

require('../js/subscriptions.js');
const Subs = globalThis.Subs;

let pass = 0;
let fail = 0;
function ok(value, label) {
  if (value) pass++;
  else { fail++; console.error('✗ ' + label); }
}

const MAX = 5 * 1024 * 1024;
const sub = { id: 'large-feed', provider: 'ics-url', url: 'https://example.test/calendar.ics' };

function deps() {
  const calls = { replaced: 0, statuses: [] };
  return {
    calls,
    api: {
      replaceSubscriptionEvents() { calls.replaced++; return 0; },
      setSubStatus(id, status) { calls.statuses.push({ id, status }); }
    }
  };
}

(async () => {
  let parsed = 0;
  globalThis.ICS = { parse() { parsed++; return { events: [] }; } };

  {
    let readBody = 0;
    Subs._setFetch(async () => ({
      status: 200,
      ok: true,
      headers: { get(name) { return name.toLowerCase() === 'content-length' ? String(MAX + 1) : null; } },
      async text() { readBody++; return 'BEGIN:VCALENDAR\r\nEND:VCALENDAR'; }
    }));
    const d = deps();
    const result = await Subs.syncOne(sub, d.api);
    ok(!result.ok && /too large/i.test(result.error), 'oversized Content-Length is rejected');
    ok(readBody === 0, 'known oversized body is not read');
    ok(parsed === 0, 'known oversized body is not parsed');
    ok(d.calls.replaced === 0, 'known oversized feed cannot replace existing events');
  }

  {
    Subs._setFetch(async () => ({
      status: 200,
      ok: true,
      headers: { get() { return null; } },
      async text() { return 'x'.repeat(MAX + 1); }
    }));
    const d = deps();
    const result = await Subs.syncOne(sub, d.api);
    ok(!result.ok && /too large/i.test(result.error), 'oversized decoded body is rejected without Content-Length');
    ok(parsed === 0, 'oversized decoded body is not parsed');
    ok(d.calls.replaced === 0, 'oversized decoded feed cannot replace existing events');
  }

  {
    Subs._setFetch(async () => ({
      status: 200,
      ok: true,
      headers: { get() { return null; } },
      async text() { return 'BEGIN:VCALENDAR\r\nEND:VCALENDAR'; }
    }));
    const d = deps();
    const result = await Subs.syncOne(sub, d.api);
    ok(result.ok, 'normal-sized feed still syncs');
    ok(parsed === 1, 'normal-sized feed reaches the parser');
    ok(d.calls.replaced === 1, 'normal-sized feed still replaces subscription events');
  }

  console.log(`${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch(err => { console.error(err); process.exitCode = 1; });

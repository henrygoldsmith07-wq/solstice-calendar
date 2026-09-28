'use strict';

require('../js/subscriptions.js');
const Subs = globalThis.Subs;

(async () => {
  let pass = 0;
  const ok = (cond, label) => {
    if (!cond) throw new Error('FAIL: ' + label);
    pass++;
  };

  const sub = { id: 'feed-1', provider: 'ics-url', url: 'https://example.test/calendar.ics' };
  let replacements = 0;
  let status = null;
  const deps = {
    replaceSubscriptionEvents() { replacements++; return 0; },
    setSubStatus(id, patch) { status = { id, ...patch }; }
  };

  globalThis.ICS = {
    parse(text) {
      ok(text.includes('BEGIN:VCALENDAR'), 'only validated calendar text reaches parser');
      return { events: [] };
    }
  };

  Subs._setFetch(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => '<html><body>Sign in required</body></html>'
  }));
  const bad = await Subs.syncOne(sub, deps);
  ok(bad.ok === false, 'non-ICS 200 response is rejected');
  ok(/Invalid iCalendar feed/.test(bad.error), 'rejection explains invalid feed');
  ok(replacements === 0, 'non-ICS response cannot replace existing subscription events');
  ok(status && /Invalid iCalendar feed/.test(status.lastStatus), 'invalid response persists error status');

  Subs._setFetch(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'empty-v1' },
    text: async () => '\uFEFFBEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'
  }));
  const empty = await Subs.syncOne(sub, deps);
  ok(empty.ok === true && empty.count === 0, 'valid empty calendar remains a successful refresh');
  ok(replacements === 1, 'valid empty calendar may intentionally clear subscription events');

  console.log(`subscription content validation: ${pass} passed`);
})().catch(err => {
  console.error(err.stack || err);
  process.exitCode = 1;
});

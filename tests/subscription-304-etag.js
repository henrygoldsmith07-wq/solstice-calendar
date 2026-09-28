'use strict';

/* Regression: RFC 9110 permits a 304 response to carry updated validator
   metadata. A subscription must adopt that ETag without replacing events so
   the next conditional request uses the current validator. */

let replaced = 0;
let statusPatch = null;
let requestHeaders = null;

globalThis.ICS = { parse() { throw new Error('304 must not parse a body'); } };
globalThis.Store = {
  replaceSubscriptionEvents() { replaced++; },
  setSubStatus(_id, patch) { statusPatch = patch; }
};

require('../js/subscriptions.js');
const Subs = globalThis.Subs;

Subs._setFetch(async (_url, init) => {
  requestHeaders = init.headers;
  return {
    ok: false,
    status: 304,
    headers: { get: name => name.toLowerCase() === 'etag' ? '"v2"' : null },
    text: async () => { throw new Error('304 body must not be read'); }
  };
});

(async () => {
  const sub = { id: 'feed', url: 'https://example.test/calendar.ics', etag: '"v1"' };
  const result = await Subs.syncOne(sub);

  if (!result.ok || !result.unchanged) throw new Error('304 should be reported unchanged');
  if (requestHeaders['If-None-Match'] !== '"v1"') throw new Error('request must send prior ETag');
  if (replaced !== 0) throw new Error('304 must not replace subscription events');
  if (!statusPatch || statusPatch.etag !== '"v2"') throw new Error('304 must persist the rotated ETag');
  if (statusPatch.lastStatus !== 'unchanged') throw new Error('304 status must remain unchanged');

  console.log('subscription 304 ETag regression passed');
})().catch(err => { console.error(err); process.exit(1); });

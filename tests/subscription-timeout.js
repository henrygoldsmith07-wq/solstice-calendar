'use strict';

const assert = require('assert');
require('../js/subscriptions.js');

const Subs = globalThis.Subs;

(async () => {
  const statuses = [];
  let aborted = false;

  Subs._setFetchTimeout(10);
  Subs._setFetch((_url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  }));

  const result = await Subs.syncOne(
    { id: 'hung-feed', provider: 'ics-url', url: 'https://example.test/calendar.ics' },
    {
      replaceSubscriptionEvents() {
        throw new Error('timed-out fetch must not replace subscription events');
      },
      setSubStatus(_id, status) { statuses.push(status); }
    }
  );

  assert.equal(aborted, true, 'hung request should be aborted');
  assert.deepEqual(result, { ok: false, error: 'Subscription request timed out' });
  assert.deepEqual(statuses, [{ lastStatus: 'error: Subscription request timed out' }]);

  console.log('subscription timeout regression passed');
})().catch(err => {
  console.error(err);
  process.exit(1);
});

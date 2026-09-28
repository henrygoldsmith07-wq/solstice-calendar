'use strict';
/* Regression: successful runtime cache writes must be attached to the fetch
   event lifetime so the browser cannot terminate the worker before put(). */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

let pass = 0, fail = 0;
function ok(value, label) {
  if (value) pass++;
  else { fail++; console.error('✗ ' + label); }
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

(async () => {
  const listeners = {};
  const put = deferred();
  let putStarted = false;
  const context = {
    URL,
    Response,
    Promise,
    console,
    self: {
      location: { origin: 'https://calendar.test' },
      clients: { claim: async () => {} },
      skipWaiting() {},
      addEventListener(type, handler) { listeners[type] = handler; }
    },
    caches: {
      async open() {
        return {
          addAll: async () => {},
          put() { putStarted = true; return put.promise; }
        };
      },
      async keys() { return []; },
      async delete() { return true; },
      async match() { return undefined; }
    },
    async fetch() {
      return { ok: true, clone() { return { cachedCopy: true }; } };
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8'), context);

  let responsePromise;
  const lifetime = [];
  const event = {
    request: { method: 'GET', url: 'https://calendar.test/js/app.js' },
    respondWith(promise) { responsePromise = Promise.resolve(promise); },
    waitUntil(promise) { lifetime.push(Promise.resolve(promise)); }
  };

  listeners.fetch(event);
  const response = await responsePromise;
  ok(response && response.ok, 'successful network response is returned immediately');
  ok(putStarted, 'successful response starts a runtime cache write');
  ok(lifetime.length === 1, 'cache write is registered with fetch-event waitUntil');

  let settled = false;
  lifetime[0].then(() => { settled = true; });
  await Promise.resolve();
  ok(!settled, 'event lifetime remains pending while CacheStorage.put is pending');

  put.resolve();
  await lifetime[0];
  ok(settled, 'event lifetime completes after CacheStorage.put commits');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });

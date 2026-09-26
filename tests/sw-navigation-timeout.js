'use strict';
/* Regression: a network-first service worker must not leave document
   navigations pending forever when the network stalls. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (value, label) => {
  if (value) pass++;
  else { fail++; console.error('✗ ' + label); }
};

const listeners = {};
let timeoutMs = null;
let fetchSignal = null;
const shell = new Response('<!doctype html><title>Solstice</title>', {
  status: 200, headers: { 'content-type': 'text/html' }
});

const context = {
  URL, Response, AbortController, Promise,
  self: {
    location: { origin: 'https://calendar.example' },
    clients: { claim: async () => {} },
    skipWaiting: () => {},
    addEventListener(type, fn) { listeners[type] = fn; }
  },
  caches: {
    open: async () => ({ addAll: async () => {}, put: async () => {} }),
    keys: async () => [],
    delete: async () => true,
    async match(key) {
      return key === './index.html' ? shell.clone() : undefined;
    }
  },
  setTimeout(fn, ms) {
    timeoutMs = ms;
    queueMicrotask(fn);
    return 1;
  },
  clearTimeout() {},
  fetch(req, options = {}) {
    fetchSignal = options.signal || null;
    if (!fetchSignal) return Promise.resolve(new Response('asset', { status: 200 }));
    return new Promise((resolve, reject) => {
      const failOnAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (fetchSignal.aborted) failOnAbort();
      else fetchSignal.addEventListener('abort', failOnAbort, { once: true });
    });
  }
};
vm.createContext(context);
vm.runInContext(source, context, { filename: 'sw.js' });

async function dispatch(request) {
  let responsePromise;
  listeners.fetch({
    request,
    respondWith(p) { responsePromise = Promise.resolve(p); },
    waitUntil(p) { void Promise.resolve(p); }
  });
  return responsePromise;
}

(async () => {
  const response = await dispatch({
    method: 'GET', url: 'https://calendar.example/week',
    mode: 'navigate', destination: 'document'
  });
  ok(timeoutMs === 8000, 'document navigation gets the bounded 8s network deadline');
  ok(fetchSignal && fetchSignal.aborted, 'stalled document fetch is actively aborted');
  ok(response && response.status === 200, 'timeout falls back to the cached app shell');
  ok((await response.text()).includes('Solstice'), 'offline shell body is returned after timeout');

  timeoutMs = null;
  fetchSignal = 'unset';
  const asset = await dispatch({
    method: 'GET', url: 'https://calendar.example/js/app.js',
    mode: 'same-origin', destination: 'script'
  });
  ok(timeoutMs === null, 'ordinary subresource fetch keeps normal network semantics');
  ok(fetchSignal === null, 'ordinary subresource fetch is not given a navigation abort signal');
  ok(await asset.text() === 'asset', 'ordinary subresource response is unchanged');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

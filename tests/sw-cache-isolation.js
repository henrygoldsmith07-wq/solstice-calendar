'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) pass++;
  else { fail++; console.error(`✗ ${label}`); }
}

function harness(fetchImpl, swHref) {
  const listeners = {};
  const puts = [];
  const matches = [];
  const cachedResponse = new Response('cached shell');
  const caches = {
    open: async () => ({
      add: async () => {},
      put: async (req) => { puts.push(req.url); }
    }),
    keys: async () => [],
    delete: async () => true,
    match: async req => {
      const key = typeof req === 'string' ? req : req.url;
      matches.push(key);
      return key === './index.html' || key.endsWith('/js/app.js') ? cachedResponse.clone() : undefined;
    }
  };
  const self = {
    location: { origin: 'https://calendar.example', href: swHref || 'https://calendar.example/sw.js' },
    clients: { claim: async () => {} },
    skipWaiting: () => {},
    addEventListener: (type, fn) => { listeners[type] = fn; }
  };
  const context = vm.createContext({ self, caches, fetch: fetchImpl, URL, Response, Set });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8'), context);
  return { listeners, puts, matches };
}

async function request(h, url, options = {}) {
  let responsePromise;
  h.listeners.fetch({
    request: {
      url,
      method: 'GET',
      mode: options.mode || 'cors',
      destination: options.destination || ''
    },
    respondWith: p => { responsePromise = Promise.resolve(p); }
  });
  return responsePromise;
}

(async () => {
  {
    const h = harness(async () => new Response('{"private":"calendar data"}', { status: 200 }));
    const res = await request(h, 'https://calendar.example/api/sync');
    ok(res.status === 200, 'same-origin API response is returned normally');
    await new Promise(resolve => setImmediate(resolve));
    ok(h.puts.length === 0, 'successful API response is never written to CacheStorage');
  }

  {
    const h = harness(async () => { throw new Error('offline'); });
    const res = await request(h, 'https://calendar.example/api/sync');
    ok(res.status === 503, 'offline API request fails explicitly instead of serving stale data');
    ok(h.matches.length === 0, 'offline API request never reads CacheStorage');
  }

  {
    const h = harness(async req => new Response(`network:${req.url}`, { status: 200 }));
    await request(h, 'https://calendar.example/js/app.js');
    await new Promise(resolve => setImmediate(resolve));
    ok(h.puts.includes('https://calendar.example/js/app.js'), 'explicit shell asset still refreshes its cached copy');
  }

  {
    const h = harness(async () => { throw new Error('offline'); });
    const res = await request(h, 'https://calendar.example/js/app.js');
    ok((await res.text()) === 'cached shell', 'offline shell asset still falls back to CacheStorage');
    ok(h.matches.some(x => x.endsWith('/js/app.js')), 'shell fallback reads the requested cached asset');
  }

  {
    // A static site can be hosted under a subpath (GitHub Pages does this by
    // default). Shell URLs must resolve against the service worker's own URL,
    // not the origin root, or none of the precached assets match requests.
    const h = harness(async () => new Response('ok', { status: 200 }),
      'https://calendar.example/solstice/sw.js');
    await request(h, 'https://calendar.example/solstice/js/app.js');
    await new Promise(resolve => setImmediate(resolve));
    ok(h.puts.includes('https://calendar.example/solstice/js/app.js'),
      'subpath-hosted shell asset is recognised and cached');
    ok(!h.puts.includes('https://calendar.example/js/app.js'),
      'subpath host does not cache from the origin root');
  }

  {
    // One failed precache fetch must not reject install and discard the whole
    // offline shell; every other asset is still attempted.
    const listeners = {};
    let attempted = 0;
    const context = {
      self: {
        location: { origin: 'https://calendar.example' },
        clients: { claim: async () => {} },
        skipWaiting() {},
        addEventListener: (type, fn) => { listeners[type] = fn; }
      },
      caches: {
        open: async () => ({
          add: async path => {
            attempted++;
            if (path.includes('styles.css')) throw new Error('temporary 404');
          }
        }),
        keys: async () => [],
        delete: async () => true,
        match: async () => undefined
      },
      console: { warn() {} },
      URL, Response, Promise, Set
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8'), context);
    let install;
    listeners.install({ waitUntil: p => { install = Promise.resolve(p); } });
    await install;
    ok(attempted > 1, 'precache continues past one failing shell asset');
    ok(true, 'install resolves instead of rejecting on a single asset failure');
  }

  console.log(`Service-worker cache isolation: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})().catch(err => { console.error(err); process.exit(1); });

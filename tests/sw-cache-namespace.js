'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

(async () => {
  const handlers = {};
  const deleted = [];
  let claimed = false;
  const self = {
    location: { origin: 'https://calendar.example' },
    clients: { claim: async () => { claimed = true; } },
    addEventListener(type, handler) { handlers[type] = handler; },
    skipWaiting() {}
  };
  const caches = {
    keys: async () => ['solstice-v15', 'shared-shell-v2', 'solstice-v17', 'another-app-cache'],
    delete: async key => { deleted.push(key); return true; },
    open: async () => ({ addAll: async () => {}, put: async () => {} }),
    match: async () => null
  };
  const context = vm.createContext({ self, caches, URL, Response, fetch: async () => { throw new Error('unused'); } });
  const source = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'sw.js' });

  if (typeof handlers.activate !== 'function') throw new Error('activate handler was not registered');
  let activation;
  handlers.activate({ waitUntil(promise) { activation = promise; } });
  await activation;

  if (JSON.stringify(deleted.sort()) !== JSON.stringify(['solstice-v15', 'solstice-v17'])) {
    throw new Error(`expected only stale Solstice caches to be deleted, got ${JSON.stringify(deleted)}`);
  }
  if (!claimed) throw new Error('service worker did not claim clients after cache cleanup');

  console.log('service worker cache namespace regression passed');
})().catch(err => {
  console.error(err);
  process.exit(1);
});

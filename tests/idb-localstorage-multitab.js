'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const source = fs.readFileSync(__dirname + '/../js/idb.js', 'utf8');
const shared = {};
const localStorage = {
  getItem(k) { return Object.prototype.hasOwnProperty.call(shared, k) ? shared[k] : null; },
  setItem(k, v) { shared[k] = String(v); },
  removeItem(k) { delete shared[k]; }
};

function tab() {
  const context = { console, localStorage, Promise, JSON, Object, Array, Error };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'idb.js' });
  return context.IDB;
}

(async () => {
  const a = await tab().init();
  const b = await tab().init();
  assert.strictEqual(a.mode, 'ls');
  assert.strictEqual(b.mode, 'ls');

  const revA = (await a.getMeta()).rev || 0;
  const revB = (await b.getMeta()).rev || 0;
  assert.strictEqual(revA, revB, 'tabs begin from the same revision');

  await a.write([{ store: 'events', puts: [{ id: 'from-a', title: 'A' }] }], revA);

  let stale = null;
  try {
    await b.write([{ store: 'events', puts: [{ id: 'from-b', title: 'B' }] }], revB);
  } catch (e) { stale = e; }
  assert(stale, 'stale tab must be rejected');
  assert.strictEqual(stale.code, 'stale-rev');

  const persisted = JSON.parse(localStorage.getItem('solstice.idb'));
  assert(persisted.stores.events['from-a'], 'newer tab data remains persisted');
  assert(!persisted.stores.events['from-b'], 'stale write does not overwrite shared storage');

  console.log('4 passed, 0 failed');
})().catch(e => { console.error(e); process.exit(1); });

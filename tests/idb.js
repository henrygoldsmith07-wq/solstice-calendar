'use strict';
/* IndexedDB storage-layer tests: node tests/idb.js
   Uses fake-indexeddb. Covers fresh schema creation at v4, the v1 → v2
   legacy localStorage import (events/tasks/calendars split, task.blocks
   moved to scheduleBlocks, fired reminders migrated, UI prefs returned
   to localStorage), and the structural upgrade ladder v2 → v3 → v4
   (date index, planner default backfill, syncState/history stores). */

require('fake-indexeddb/auto');
const fs = require('fs');
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'idb.js']) require(ROOT + '/js/' + f);
const IDB = globalThis.IDB;

globalThis.localStorage = {
  s: {},
  getItem(k) { return k in this.s ? this.s[k] : null; },
  setItem(k, v) { this.s[k] = String(v); },
  removeItem(k) { delete this.s[k]; },
  clear() { this.s = {}; }
};
const LS = globalThis.localStorage;

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

function wipeDB() {
  return new Promise(res => {
    const r = indexedDB.deleteDatabase(IDB.NAME);
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
}

async function rawOpen(version, onUpgrade) {
  return new Promise((res, rej) => {
    const rq = indexedDB.open(IDB.NAME, version);
    rq.onupgradeneeded = () => onUpgrade && onUpgrade(rq.result, rq.transaction, rq.oldVersion);
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}

(async () => {

  /* ---------------- scenario A: legacy v1 import ---------------- */

  await wipeDB();
  LS.clear();
  LS.setItem('solstice.v1', JSON.stringify({
    events: [{ id: 'e1', uid: 'e1', calId: 'c1', title: 'Legacy event',
      date: '2026-09-01', start: 600, end: 660, exdates: [], overrides: {} }],
    cals: [{ id: 'c1', name: 'Old cal', color: '#123456', visible: true }],
    tasks: [{
      id: 'tk1', uid: 'tk1', title: 'Legacy task', estimatedDuration: 90,
      priority: 'med', energyLevel: 'medium', schedulingMode: 'auto',
      dependencies: [], blocks: [
        { date: '2026-09-02', start: 600, end: 660, done: true },
        { date: '2026-09-03', start: 600, end: 660, done: false }
      ]
    }],
    settings: { theme: 'dark', time24: true, dailyCapMinutes: 300 }
  }));
  LS.setItem('solstice.fired', JSON.stringify(['rem-1', 'rem-2']));

  IDB._reset();
  const drvA = await IDB.init();

  const events = await drvA.getAll('events');
  eq(events.map(e => e.id), ['e1'], 'v1 import: events carried over');

  const tasks = await drvA.getAll('tasks');
  eq(tasks.length, 1, 'v1 import: task imported');
  ok(!('blocks' in tasks[0]), 'v1 import: blocks stripped from task rows');

  const blocks = (await drvA.getAll('scheduleBlocks')).sort((a, b) => a.i - b.i);
  eq(blocks.length, 2, 'v1 import: blocks split into scheduleBlocks');
  eq(blocks.map(b => b.done), [true, false], 'v1 import: done flags preserved');
  eq(blocks[0].taskId, 'tk1', 'v1 import: block keyed to task');

  const rems = await drvA.getAll('reminders');
  eq(rems.map(r => r.id).sort(), ['rem-1', 'rem-2'], 'v1 import: fired reminders migrated');

  const settingsRows = await drvA.getAll('settings');
  const settingsMap = Object.fromEntries(settingsRows.map(r => [r.key, r.value]));
  eq(settingsMap.dailyCapMinutes, 300, 'import: non-pref setting kept in IDB');
  ok(settingsMap.theme === undefined, 'import: UI pref NOT stored in IDB');
  eq(LS.getItem('solstice.prefs') && JSON.parse(LS.getItem('solstice.prefs')).theme,
    'dark', 'import: UI pref written back to solstice.prefs');
  ok(LS.getItem('solstice.v1') === null, 'import: legacy blob removed after success');
  ok(LS.getItem('solstice.fired') === null, 'import: legacy fired set removed');

  const metaA = await drvA.getMeta();
  eq(metaA.schemaVersion, IDB.VERSION, 'fresh/import path stamps latest schemaVersion');
  drvA.close && drvA.close();

  /* ---------------- scenario B: v2 → v3 → v4 → v5 → v6 upgrades ---------------- */

  await wipeDB();
  // hand-craft a "v2" database: core stores only, no indexes/stores from v3+
  const db2 = await rawOpen(2, (db, tx) => {
    db.createObjectStore('events', { keyPath: 'id' });
    db.createObjectStore('calendars', { keyPath: 'id' });
    db.createObjectStore('tasks', { keyPath: 'id' });
    db.createObjectStore('settings', { keyPath: 'key' });
    db.createObjectStore('reminders', { keyPath: 'id' });
    db.createObjectStore('scheduleBlocks', { keyPath: ['taskId', 'i'] });
    tx.objectStore('settings').put({ key: 'meta', value: { schemaVersion: 2 } });
    tx.objectStore('scheduleBlocks').put({ taskId: 't9', i: 0, date: '2027-01-04', start: 540, end: 600, done: false });
  });
  db2.close();

  IDB._reset();
  const drvB = await IDB.init();

  const metaB = await drvB.getMeta();
  eq(metaB.schemaVersion, IDB.VERSION, 'upgrade ladder lands at latest version');

  // v3 structural: byDate index exists and is queryable
  const idxOk = await new Promise(res => {
    const rq = indexedDB.open(IDB.NAME);
    rq.onsuccess = () => {
      const dbx = rq.result;
      try {
        const tx = dbx.transaction('scheduleBlocks', 'readonly');
        const idx = tx.objectStore('scheduleBlocks').index('byDate');
        const g = idx.getAll('2027-01-04');
        g.onsuccess = () => { dbx.close(); res(g.result.length === 1 && g.result[0].taskId === 't9'); };
        g.onerror = () => { dbx.close(); res(false); };
      } catch (e) { dbx.close(); res(false); }
    };
    rq.onerror = () => res(false);
  });
  ok(idxOk, 'v3: byDate index created and functional');

  const settingsB = Object.fromEntries(
    (await drvB.getAll('settings')).map(r => [r.key, r.value]));
  eq(settingsB.dailyCapMinutes, 240, 'v3: planner default backfilled (cap)');
  eq(settingsB.breakAfterMinutes, 90, 'v3: planner default backfilled (break after)');

  // v4 structural: syncState + history exist
  const storesV4 = await new Promise(res => {
    const rq = indexedDB.open(IDB.NAME);
    rq.onsuccess = () => {
      const dbx = rq.result;
      res({ sync: dbx.objectStoreNames.contains('syncState'), hist: dbx.objectStoreNames.contains('history') });
      dbx.close();
    };
    rq.onerror = () => res({});
  });
  ok(storesV4.sync && storesV4.hist, 'v4: syncState + history stores added');

  // v5 structural: subscriptions store exists
  const hasSubs = await new Promise(res => {
    const rq = indexedDB.open(IDB.NAME);
    rq.onsuccess = () => {
      const dbx = rq.result;
      res(dbx.objectStoreNames.contains('subscriptions'));
      dbx.close();
    };
    rq.onerror = () => res(false);
  });
  ok(hasSubs, 'v5: subscriptions store added');

  // v6 structural: analytics store exists
  const hasAnalytics = await new Promise(res => {
    const rq = indexedDB.open(IDB.NAME);
    rq.onsuccess = () => {
      const dbx = rq.result;
      res(dbx.objectStoreNames.contains('analytics'));
      dbx.close();
    };
    rq.onerror = () => res(false);
  });
  ok(hasAnalytics, 'v6: analytics store added');

  // v7 structural: predictions (backtest ledger) store exists
  const hasPredictions = await new Promise(res => {
    const rq = indexedDB.open(IDB.NAME);
    rq.onsuccess = () => {
      const dbx = rq.result;
      res(dbx.objectStoreNames.contains('predictions'));
      dbx.close();
    };
    rq.onerror = () => res(false);
  });
  ok(hasPredictions, 'v7: predictions store added');

  // history write round-trip through the driver
  await drvB.write([{ store: 'history', puts: [{ seq: 1, label: 'x', state: '{}' }] }]);
  eq((await drvB.getAll('history')).length, 1, 'history store writable via driver');

  /* ---------------- scenario C: scheduleBlocks dels land ----------------
     The Store's diff layer addresses block rows with 'taskId|i' strings
     while the IndexedDB store uses the array keyPath [taskId, i]. A shrunk
     block list must delete the stale rows — otherwise they resurrect as
     ghost blocks on the next reload. */
  await drvB.write([{ store: 'scheduleBlocks', puts: [
    { taskId: 'ghost', i: 0, date: '2026-09-11', start: 540, end: 600, done: false },
    { taskId: 'ghost', i: 1, date: '2026-09-11', start: 600, end: 630, done: false }
  ] }]);
  eq((await drvB.getAll('scheduleBlocks')).filter(b => b.taskId === 'ghost').length,
    2, 'scheduleBlocks: two rows written');
  await drvB.write([{ store: 'scheduleBlocks',
    puts: [{ taskId: 'ghost', i: 0, date: '2026-09-11', start: 540, end: 630, done: true }],
    dels: ['ghost|1'] }]);
  const ghostRows = (await drvB.getAll('scheduleBlocks')).filter(b => b.taskId === 'ghost');
  eq(ghostRows.length, 1, 'scheduleBlocks: stale string-keyed del removes the row');
  eq(ghostRows[0] && ghostRows[0].done, true, 'scheduleBlocks: surviving row is the updated one');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

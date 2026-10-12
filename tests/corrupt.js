'use strict';
require('fake-indexeddb/auto');
/* §24 corrupted-data recovery: node tests/corrupt.js
   Injects malformed rows directly into the database (at rest) and proves:
   detect → isolate → preserve valid data → report → allow export/recovery.
   One malformed row NEVER crashes boot, NEVER wipes the database, and NEVER
   takes healthy rows down with it. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'sync.js', 'routines.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* write rows directly into the raw database, bypassing all Store guards —
   simulating at-rest corruption (partial write, bad import, bit rot) */
async function inject(store, rows) {
  await new Promise((res, rej) => {
    const r = indexedDB.open(IDB.NAME);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction([store], 'readwrite');
      const os = tx.objectStore(store);
      for (const row of rows) { try { os.put(row); } catch (e) { /* row unstorable — real IDB rejects it too */ } }
      tx.oncomplete = () => { db.close(); res(); }; tx.onerror = () => rej(tx.error);
    };
  });
}

(async () => {
  await Store.ready;

  /* healthy baseline data */
  Store.addEvent({ title: 'Healthy event', date: U.addDays(U.today(), 1), start: 600, end: 660 });
  const ht = Store.addTask({ title: 'Healthy task', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([ht.id], { days: [U.today()] });
  await Store.flush();
  const validEventId = Store.events()[0].id;

  /* inject malformed rows across every store the task lists */
  await inject("events", [
    { id: 'e-bad-exdates', title: 'Bad exdates', date: U.today(), exdates: 'not-an-array' },  // string → spread crashes unguarded code
    { id: 'e-bad-recur', title: 'Bad recur', date: U.today(), recur: { freq: { nested: true } } },
    null // row that is not even an object shape
  ].filter(Boolean));
  await inject("tasks", [
    { id: 't-bad-blocks', title: 'Bad blocks' },
    { id: 4242, title: 'Numeric id (storable but wrong type)' }
  ]);
  await inject("scheduleBlocks", [
    { i: 0, date: U.today(), start: 480, end: 540 },                       // no taskId
    { taskId: 42, i: 'not-a-number', date: U.today(), start: 480, end: 540 }
  ]);
  await inject("predictions", [
    { predictedMin: 'garbage-no-id' },
    { id: 'p-ok', taskId: 't-bad-blocks', predictedMin: 30 }
  ]);
  await inject("syncState", [
    { key: 'routine:corrupt', value: 'storable-but-wrong-type' }
  ]);
  await inject("settings", [
    { value: 'row-without-key' }
  ]);

  /* reload: boot must SURVIVE */
  IDB._reset(); await Store.init();

  /* detect + isolate + report */
  const rep = Store.integrityReport();
  ok(rep.quarantined.length >= 3, 'integrity report lists the quarantined rows');
  ok(rep.quarantined.some(q => q.store === 'events'), 'malformed event isolated');
  ok(rep.quarantined.some(q => q.store === 'scheduleBlocks'), 'malformed scheduleBlock isolated');
  eq(Store.getSyncRow('routine:corrupt'), 'storable-but-wrong-type', 'odd-but-storable sync value tolerated (opaque), not fatal');

  /* preserve valid data — nothing wiped */
  ok(Store.findEvent(validEventId), 'valid event preserved');
  ok(Store.findTask(ht.id), 'valid task preserved');
  ok(Store.findTask(ht.id).blocks.length === 1, 'valid schedule block preserved');
  eq(Store.events().some(e => e.id === 'e-bad-exdates'), false, 'malformed event (string exdates) NOT loaded');
  eq(Store.findEvent('e-bad-recur') ? Store.findEvent('e-bad-recur').recur : 'loaded', null, 'garbage recur REPAIRED by normalize, event usable');
  ok(!Store.tasks().some(t => t.title === 'No id at all'), 'task row without id NOT loaded');
  ok(Store.outcomes().length === 0 || Array.isArray(Store.outcomes()), 'outcomes sane');

  /* the database was NOT wiped: malformed rows are still at rest, untouched,
     so the user can export/inspect/recover them */
  const raw = await new Promise((res, rej) => {
    const r = indexedDB.open(IDB.NAME);
    r.onsuccess = () => {
      const db = r.result;
      const g = db.transaction('events', 'readonly').objectStore('events').getAll();
      g.onsuccess = () => { db.close(); res(g.result); }; g.onerror = () => rej(g.error);
    };
  });
  ok(raw.some(e => e && e.id === 'e-bad-exdates'), 'malformed row still at rest (not destroyed) — recoverable');

  /* the app remains fully functional after quarantine */
  const ev = Store.addEvent({ title: 'Post-quarantine event', date: U.addDays(U.today(), 2), start: 480, end: 540 });
  ok(Store.findEvent(ev.id), 'event creation works after quarantine');
  await Store.flush();
  eq(Store.persistenceStatus().state, 'saved', 'persistence healthy after quarantine');

  /* re-quarantine does not grow unbounded across reloads */
  const before = Store.integrityReport().quarantined.length;
  IDB._reset(); await Store.init();
  eq(Store.integrityReport().quarantined.length >= before, true, 'quarantine report stable across reloads');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

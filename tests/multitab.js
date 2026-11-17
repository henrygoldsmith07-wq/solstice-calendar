'use strict';
require('fake-indexeddb/auto');
/* §6/§7 multi-tab safety: node tests/multitab.js
   Proves: a tab that drifted behind a newer commit is REJECTED on write
   (no silent last-write-win), can rebase and continue safely; commits are
   broadcast so clean tabs adopt newer state; remote commits while dirty
   flag staleness instead of overwriting; active execution sessions are
   single-owner across tabs. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
process.on('unhandledRejection', e => { fail++; console.error('✗ unhandled rejection:', e && (e.stack || e.message || e)); });
function eq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

async function reload() { IDB._reset(); await Store.init(); }
const reset = () => Store.tx('reset', () => {
  Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0;
  if (Store.predictions().length) Store.predictions().length = 0; Store._persistence.reset();
});

/* Write a meta rev directly into fake-indexeddb — simulates another tab that
   committed newer state through the same database. */
async function externalBumpRev(extraRows) {
  await new Promise((res, rej) => {
    const r = indexedDB.open(IDB.NAME);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction(['settings', 'tasks'], 'readwrite');
      const st = tx.objectStore('settings');
      const g = st.get('meta');
      g.onsuccess = () => {
        const meta = (g.result && g.result.value) || {};
        st.put({ key: 'meta', value: { ...meta, rev: (meta.rev || 0) + 5 } });
      };
      for (const row of (extraRows || [])) tx.objectStore('tasks').put(row);
      tx.oncomplete = () => { db.close(); res(); }; tx.onerror = () => rej(tx.error);
    };
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
await Store.ready;

/* ---------- 1. stale tab: write from an old revision is rejected ---------- */
{
  reset();
  const t = Store.addTask({ title: 'Mine', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await Store.flush();
  await externalBumpRev();           // another tab commits rev+5
  Store.updateTask(t.id, { title: 'Mine v2' });
  let staleErr = null;
  try { await Store.flush(); fail++; console.error('✗ stale write resolved (should reject)'); }
  catch (e) { staleErr = e; pass++; }
  ok(staleErr && /stale/i.test(staleErr.message), 'stale write rejected with explicit staleness');
  eq(Store.persistenceStatus().stale, true, 'persistenceStatus reports stale=true');
  eq(Store.persistenceStatus().state, 'error', 'persistence state is error while stale');
  ok(Store.findTask(t.id).title === 'Mine v2', 'memory change retained (never lost, never half-written)');
  eq(Store.retryPersistence().catch(() => {}).constructor, Promise, 'retryPersistence exposes a promise that will not silently overwrite');
  let rejected = false;
  await Store.retryPersistence().catch(() => { rejected = true; });
  ok(rejected, 'retryPersistence REFUSES to overwrite newer state (reload/rebase instead)');
  await externalBumpRev();           // ensure the external state is still the newer one
  await reload();
  ok(Store.findTask(t.id).title !== 'Mine v2', 'external newer state was NOT clobbered by the stale tab');
}

/* ---------- 2. rebase: stale tab adopts newer state, then writes safely ---------- */
{
  await reload();                    // clean tab (test 1 left it dirty — a dirty tab correctly refuses to rebase)
  await externalBumpRev([{ id: 'ext1', title: 'From other tab', estimatedDuration: 30, minimumBlock: 30, maximumBlock: 30, deadline: U.addDays(U.today(), 5) }]);
  await Store.rebase();
  ok(Store.findTask('ext1'), 'rebase adopts the other tab\'s committed task');
  eq(Store.persistenceStatus().stale, false, 'stale flag cleared after rebase');
  const t = Store.addTask({ title: 'After rebase', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await Store.flush();
  eq(Store.persistenceStatus().state, 'saved', 'writes succeed again after rebase');
  await reload();
  ok(Store.findTask('ext1') && Store.findTask(t.id), 'both tabs\' data coexists in storage — no overwrite');
}

/* ---------- 3. commit broadcast: clean tab auto-rebases on remote commit ---------- */
{
  reset();
  const chan = new BroadcastChannel('solstice-sync');
  const got = [];
  chan.onmessage = e => { if (e.data && e.data.type === 'commit') got.push(e.data.rev); };
  const t = Store.addTask({ title: 'Broadcast', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await Store.flush();
  await sleep(30);
  ok(got.length >= 1, 'successful commit is broadcast to other tabs');
  ok(Store.persistenceStatus().state === 'saved' && Store.findTask(t.id), 'local state saved and retained');
  chan.close();
}

/* ---------- 4. remote commit while clean → auto-rebase pulls remote row ---------- */
{
  reset();
  await Store.flush();               // ensure our baseline is current
  await externalBumpRev([{ id: 'ext2', title: 'Pulled by broadcast', estimatedDuration: 30, minimumBlock: 30, maximumBlock: 30, deadline: U.addDays(U.today(), 5) }]);
  const diskRev = await new Promise((res, rej) => {
    const r = indexedDB.open(IDB.NAME);
    r.onsuccess = () => {
      const db = r.result;
      const g = db.transaction('settings', 'readonly').objectStore('settings').get('meta');
      g.onsuccess = () => { db.close(); res((g.result && g.result.value && g.result.value.rev) || 0); };
      g.onerror = () => rej(g.error);
    };
  });
  const chan = new BroadcastChannel('solstice-sync');
  chan.postMessage({ type: 'commit', rev: diskRev }); // what the other tab would announce
  await sleep(50);
  ok(Store.findTask('ext2'), 'clean tab auto-rebases and sees the remote task');
  chan.close();
  // and the tab can still write afterwards (adopted rev matches disk — no stale lockout)
  const t = Store.addTask({ title: 'Post-rebase', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await Store.flush();
  eq(Store.persistenceStatus().state, 'saved', 'post-rebase write saves cleanly');
  ok(Store.findTask(t.id), 'post-rebase task retained');
}

/* ---------- 5. §7 single-owner execution session ---------- */
{
  reset();
  const t = Store.addTask({ title: 'OneOwner', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today()] });
  await Store.flush();
  const chan = new BroadcastChannel('solstice-sync');
  let conflictEvent = null;
  const eventLog = [];
  Store.onSessionEvent(e => { if (e.kind === 'conflict') conflictEvent = e; eventLog.push(e); });
  const waitFor = (pred, ms) => new Promise(res => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (eventLog.some(pred)) { clearInterval(iv); res(true); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); res(false); }
    }, 5);
  });
  // another tab claims the session
  chan.postMessage({ type: 'session', kind: 'start', key: t.id + '|0', owner: 'tab-other' });
  await waitFor(e => e.kind === 'remote-start' && e.owner === 'tab-other', 2000);
  const start1 = Store.startBlock(t.id, 0);
  eq(start1, null, 'start is refused while another tab owns the session');
  ok(conflictEvent, 'conflict surfaced to listeners (UI can tell the user)');
  eq(Store.sessionState(t.id, 0) && Store.sessionState(t.id, 0).running, false, 'no duplicate local timer started');
  // owner releases → start now works
  chan.postMessage({ type: 'session', kind: 'stop', key: t.id + '|0' });
  await waitFor(e => e.kind === 'remote-stop', 2000);
  const start2 = Store.startBlock(t.id, 0);
  ok(start2 && start2.startedAt != null, 'start succeeds once the remote session is released');
  // tie-break: a THIRD tab with a lower tabId claims while we run → we yield
  chan.postMessage({ type: 'session', kind: 'start', key: t.id + '|0', owner: 'tab-00000000' });
  await waitFor(e => e.kind === 'remote-start' && e.owner === 'tab-00000000', 2000);
  const st = Store.sessionState(t.id, 0);
  ok(st && !st.running, 'lower-tabId owner wins; local run banked its time (no two timers)');
  chan.postMessage({ type: 'session', kind: 'stop', key: t.id + '|0' });
  chan.close();
  Store._persistence.setFault(null);
}

/* ---------- 6. stale Pause/Resume are no-ops (no ghost running state) ---------- */
{
  reset();
  const t = Store.addTask({ title: 'StaleUI', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today()] });
  await Store.flush();
  // This section pins session semantics, not placement: guarantee a persisted
  // block so a slow/loaded scheduler cannot turn the assertions into a flake.
  if (!(t.blocks || []).length) {
    Store.applyChanges([{ kind: 'add', taskId: t.id, block: { date: U.today(), start: 600, end: 660 } }]);
    await Store.flush();
  }
  ok(!!(t.blocks || []).length, 'session fixture has a block to run');
  Store.startBlock(t.id, 0);
  Store.completeBlock(t.id, 0);       // other tab finished it; after rebase b.done
  eq(Store.pauseBlock(t.id, 0), null, 'Pause on a finished block is a no-op');
  eq(Store.resumeBlock(t.id, 0), null, 'Resume on a finished block is a no-op');
  ok(Store.sessionState(t.id, 0).done, 'session reflects completion, not running');
}

/* ---------- 7. claim-lease test hook is honest about its inputs ----------
   Store._claims exists so browser tests can prove a crashed owner's claim
   expires without sleeping out the real 30s production lease. Two ways that
   hook can quietly lie: reading the override with `||` (so a requested 0ms
   lease silently becomes 30s), and accepting negative/NaN values that would
   expire every live claim on the next tick. Both are locked here. */
{
  eq(Store._claims.ttlMs, 30000, 'default lease is the production 30s TTL');
  try {
    Store._claims.setTiming({ ttlMs: 0, sweepMs: 50 });
    eq(Store._claims.ttlMs, 0, 'a requested 0ms lease is honoured, not replaced by the 30s default');
  } finally {
    Store._claims.reset();
  }
  eq(Store._claims.ttlMs, 30000, 'reset restores the production TTL');
  for (const bad of [{ ttlMs: -1 }, { ttlMs: NaN }, { ttlMs: Infinity }, { sweepMs: 0 }, { sweepMs: -5 }]) {
    let threw = false;
    try { Store._claims.setTiming(bad); } catch (e) { threw = e instanceof RangeError; }
    ok(threw, `invalid claim timing ${JSON.stringify(bad)} is rejected at the call site`);
    Store._claims.reset();
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

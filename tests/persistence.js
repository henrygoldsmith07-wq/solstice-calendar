'use strict';
require('fake-indexeddb/auto');
/* Persistence durability & fault injection: node tests/persistence.js
   Proves: a failed IndexedDB write retains the dirty rows + pending history,
   does NOT advance the persisted baseline, does NOT silently resolve flush(),
   keeps the change in memory, and a safe retry lands the EXACT intended state
   with no silent loss, no duplicate rows and no ghost blocks. */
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
function eq(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected ${JSON.stringify(expected)}\n   actual   ${JSON.stringify(actual)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

async function reload() { IDB._reset(); await Store.init(); }
function state() { return Store.persistenceStatus().state; }
const reset = () => Store.tx('reset', () => {
  Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0;
  if (Store.predictions().length) Store.predictions().length = 0; Store._persistence.reset();
});
async function expectReject(p, label) {
  try { await p; fail++; console.error('✗ ' + label + ' (flush resolved, expected reject)'); return null; }
  catch (e) { pass++; return e; }
}

(async () => {
await Store.ready;

/* ---------- 1. generic write failure keeps the row; retry lands it ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(ops => { if (fail) throw new Error('quota exceeded'); });
  const t = Store.addTask({ title: 'Durable', estimatedDuration: 60, minimumBlock: 60,
    maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  const err1 = await expectReject(Store.flush(), 'flush rejects while persistence fails');
  ok(err1 && err1.name === 'PersistenceError', 'flush rejects with a typed PersistenceError');
  ok(Store.findTask(t.id), 'change stays in memory after a failed write');
  eq(state(), 'error', 'persistence state is error');
  fail = false;
  await Store.retryPersistence();
  eq(state(), 'saved', 'retry recovers to saved');
  await reload();
  eq(Store.findTask(t.id) && Store.findTask(t.id).title, 'Durable', 'task durably persisted after retry');
  eq(Store.tasks().filter(x => x.id === t.id).length, 1, 'no duplicate rows from retries');
  Store._persistence.setFault(null);
}

/* ---------- 2. failed delete must still land (no ghost row) ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const t = Store.addTask({ title: 'Goner', estimatedDuration: 60, minimumBlock: 60,
    maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today(), U.addDays(U.today(), 1)] });
  await Store.flush();
  const id = t.id;
  // inject a failure targeting the scheduleBlocks delete specifically
  let fail = true;
  Store._persistence.setFault(ops => {
    if (fail && ops.some(o => o.store === 'scheduleBlocks' && (o.dels || []).length)) throw new Error('delete failed');
  });
  Store.removeTask(id);
  const err = await expectReject(Store.flush(), 'failed delete surfaces on flush');
  ok(err, 'delete failure does not silently resolve');
  fail = false;
  await Store.retryPersistence();
  await reload();
  eq(Store.findTask(id), undefined, 'deleted task is gone after retry');
  const ghosts = Store.expand(U.today(), U.addDays(U.today(), 6), { all: true }).filter(o => o.isTask && o.id === id);
  eq(ghosts.length, 0, 'no ghost schedule-block rows survive the failed delete');
  Store._persistence.setFault(null);
}

/* ---------- 3. multiple edits while failing → only final state persists ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('storage unavailable'); });
  const t1 = Store.addTask({ title: 'Keep', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.updateTask(t1.id, { title: 'Keep renamed' });
  const t2 = Store.addTask({ title: 'Drop', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.removeTask(t2.id);
  const err = await expectReject(Store.flush(), 'coalesced edits surface the failure');
  ok(err, 'flush rejected while failing');
  fail = false;
  await Store.retryPersistence();
  await reload();
  const titles = Store.tasks().map(t => t.title).sort();
  eq(titles, ['Keep renamed'], 'after recovery only the exact final state is persisted');
  Store._persistence.setFault(null);
}

/* ---------- 4. first attempt fails, second succeeds (bounded backoff) ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let n = 0;
  Store._persistence.setFault(() => { if ((n++) === 0) throw new Error('transient abort'); });
  const t = Store.addTask({ title: 'Transient', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  const err = await expectReject(Store.flush(), 'first attempt rejects');
  ok(err && n >= 1, 'first attempt failed and reported');
  await Store.retryPersistence();   // second attempt now succeeds (fault spent)
  eq(state(), 'saved', 'second attempt recovers to saved');
  await reload();
  eq(Store.findTask(t.id) && Store.findTask(t.id).title, 'Transient', 'transient failure still persisted');
  Store._persistence.setFault(null);
}

/* ---------- 5. pending history is retained, not duplicated on retry ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(ops => {
    if (fail && ops.some(o => o.store === 'history')) throw new Error('history write failed');
  });
  const t = Store.addTask({ title: 'Histo', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  const err = await expectReject(Store.flush(), 'history-write failure surfaces');
  ok(err, 'failed history write rejects flush');
  fail = false;
  await Store.retryPersistence();
  await reload();
  ok(Store.findTask(t.id), 'data persisted despite earlier history failure');
  Store._persistence.setFault(null);
}

/* ---------- 6. timer session state durability across failure ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const t = Store.addTask({ title: 'Timer', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today(), U.addDays(U.today(), 1)] });
  await Store.flush();
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('storage down'); });
  Store.startBlock(t.id, 0);
  const err = await expectReject(Store.flush(), 'startBlock write surfaces failure');
  ok(err, 'start under failing storage rejects flush');
  fail = false;
  await Store.retryPersistence();
  await reload();
  const b = Store.findTask(t.id).blocks[0];
  ok(b.startedAt != null, 'active session timer state persisted across the failure + retry');
  Store._persistence.setFault(null);
}

/* ---------- 7. truthful: never resolves saved before IDB confirms ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let confirmed = false;
  Store._persistence.setFault(() => {
    if (!confirmed) throw new Error('not yet'); // fails until baseline matches → then clears
  });
  const t = Store.addTask({ title: 'Truthful', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  try { await Store.flush(); ok(false, 'should not resolve while storage rejects'); }
  catch (e) { ok(Store.persistenceStatus().unsaved === true, 'failed flush reports unsaved=true (never false-saved)'); }
  confirmed = true;
  await Store.retryPersistence();
  eq(state(), 'saved', 'recovers to saved once writes confirm');
  Store._persistence.setFault(null);
}

/* ---------- 8. named fault classes: transaction abort / quota exceeded ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const abortErr = new Error('The transaction was aborted'); abortErr.name = 'AbortError';
  Store._persistence.setFault(() => { throw abortErr; });
  const t = Store.addTask({ title: 'Abort', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  const e1 = await expectReject(Store.flush(), 'AbortError surfaces on flush');
  ok(e1 && /abort/i.test(e1.message), 'abort cause is preserved in the error chain');
  Store._persistence.setFault(() => { const q = new Error('quota'); q.name = 'QuotaExceededError'; throw q; });
  Store.updateTask(t.id, { title: 'Abort+Quota' });
  const e2 = await expectReject(Store.flush(), 'QuotaExceededError surfaces on flush');
  ok(e2 && /quota/i.test(e2.message), 'quota cause is preserved');
  ok(Store.findTask(t.id).title === 'Abort+Quota', 'memory retains the newest edit through both failures');
  Store._persistence.setFault(null);
  await Store.retryPersistence();
  await reload();
  eq(Store.findTask(t.id) && Store.findTask(t.id).title, 'Abort+Quota', 'named-failure class still recovers exactly');
}

/* ---------- 9. failed PUT (row write) and failed schedule-block write ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(ops => { if (fail && ops.some(o => o.store === 'tasks' && (o.puts || []).length)) throw new Error('put rejected'); });
  const t = Store.addTask({ title: 'PutFail', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await expectReject(Store.flush(), 'failed put surfaces on flush');
  fail = false;
  await Store.retryPersistence();
  ok(Store.findTask(t.id), 'failed put retried and landed');
  // schedule-block PUT failure specifically
  fail = true;
  Store._persistence.setFault(ops => { if (fail && ops.some(o => o.store === 'scheduleBlocks' && (o.puts || []).length)) throw new Error('block write failed'); });
  Store.scheduleTasks([t.id], { days: [U.today()] });
  await expectReject(Store.flush(), 'schedule-block write failure surfaces');
  ok(Store.findTask(t.id).blocks.length === 1, 'schedule block retained in memory across the failure');
  fail = false;
  await Store.retryPersistence();
  await reload();
  eq(Store.findTask(t.id).blocks.length, 1, 'schedule block durably persisted after retry');
  Store._persistence.setFault(null);
}

/* ---------- 10. no duplicate history rows across retries ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('dup check'); });
  Store.addTask({ title: 'HistDup', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await expectReject(Store.flush(), 'history-failure flush rejects');
  fail = false;
  await Store.retryPersistence();
  await Store.flush();
  await reload();
  const hrows = await new Promise((res, rej) => {
    const r = indexedDB.open(IDB.NAME);
    r.onsuccess = () => {
      const db = r.result;
      const g = db.transaction('history', 'readonly').objectStore('history').getAll();
      g.onsuccess = () => { db.close(); res(g.result); }; g.onerror = () => rej(g.error);
    };
  });
  const seqs = hrows.map(h => h.seq);
  eq(seqs.length, new Set(seqs).size, 'no duplicate history seq rows in IndexedDB after retry');
  Store._persistence.setFault(null);
}

/* ---------- 11. undo survives failure → retry → reload ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const t = Store.addTask({ title: 'Undoable', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  await Store.flush();
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('undo blocked'); });
  Store.removeTask(t.id);
  await expectReject(Store.flush(), 'delete-undo write failure surfaces');
  fail = false;
  Store.undo();
  await Store.retryPersistence();
  await reload();
  ok(Store.findTask(t.id), 'undo restores the task and it persists after retry+reload');
  Store._persistence.setFault(null);
}

/* ---------- 12. repair application (block move) survives failure ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const t = Store.addTask({ title: 'Repair', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today()] });
  await Store.flush();
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('repair blocked'); });
  Store.moveTaskBlock(t.id, 0, { start: 13 * 60 });
  await expectReject(Store.flush(), 'repair (block move) write failure surfaces');
  fail = false;
  await Store.retryPersistence();
  await reload();
  eq(Store.findTask(t.id).blocks[0].start, 13 * 60, 'applied repair persisted exactly after retry+reload');
  Store._persistence.setFault(null);
}

/* ---------- 13. subscription update durability ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('sub blocked'); });
  const s = Store.addSub({ provider: 'google', remoteCalendarId: 'c@example.com', name: 'Work', color: '#3366cc' });
  await expectReject(Store.flush(), 'subscription write failure surfaces');
  fail = false;
  await Store.retryPersistence();
  await reload();
  ok(Store.getSubs().some(x => x.remoteCalendarId === 'c@example.com'), 'subscription persisted after retry+reload');
  // update path too
  fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('sub update blocked'); });
  Store.updateSub(s.id, { name: 'Work renamed' });
  await expectReject(Store.flush(), 'subscription update failure surfaces');
  fail = false;
  await Store.retryPersistence();
  await reload();
  eq(Store.getSub(s.id) && Store.getSub(s.id).name, 'Work renamed', 'subscription update persisted exactly');
  Store._persistence.setFault(null);
}

/* ---------- 14. prediction/outcome recording durability ---------- */
{
  reset();
  Store._persistence.setRetryDelay(0);
  const t = Store.addTask({ title: 'Learn', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3) });
  Store.scheduleTasks([t.id], { days: [U.today()] });
  await Store.flush();
  let fail = true;
  Store._persistence.setFault(() => { if (fail) throw new Error('learning blocked'); });
  Store.addPrediction({ id: U.uid(), taskId: t.id, predictedMin: 60, ts: Date.now() });
  Store.recordOutcome(t, 75);
  await expectReject(Store.flush(), 'prediction/outcome write failure surfaces');
  fail = false;
  await Store.retryPersistence();
  await reload();
  ok(Store.predictions().length >= 1, 'prediction persisted after retry+reload');
  ok(Store.outcomes().some(o => o.actualMin === 75), 'outcome persisted after retry+reload');
  Store._persistence.setFault(null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

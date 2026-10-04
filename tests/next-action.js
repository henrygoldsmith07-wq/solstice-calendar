'use strict';
require('fake-indexeddb/auto');
/* §20 Missed work is the next action: node tests/next-action.js
 *
 * "What should I do now?" has one honest answer when a planned block has
 * already come and gone unfinished: that block — not whatever happens to
 * start later. Today.nextUp() used to drop any block whose end had passed
 * (`b.end <= now`), so an overdue 10:00 block disappeared from the focus card
 * and the surface pointed at a *future* block instead. The user was then
 * told to start something new while the work they had already committed to sat
 * unfinished and invisible.
 *
 * This suite pins the corrected ordering:
 *   running session          → first, always
 *   started-but-unfinished   → next, ahead of every not-yet-started block,
 *                              and flagged so the card can say it is late
 *   paused session           → next, ahead of future blocks
 *   future block             → chronological, as before
 *   completed / done blocks  → never offered
 */
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)},
  removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js', 'store.js','planning.js','ledger.js','recovery.js','monitor.js','today.js'])
  require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Today = globalThis.Today;

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };

(async () => {
  await Store.ready;
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0;
    Store.outcomes().length = 0; if (Store.predictions().length) Store.predictions().length = 0; });
  Store.setSetting('holidays', false);

  const TODAY = U.today(), D = n => U.addDays(TODAY, n);

  // A task with an explicit block on a chosen day/minute, so the ordering
  // under test is fully determined.
  const withBlock = (title, date, start, end) => {
    const t = Store.addTask({ title, estimatedDuration: end - start, minimumBlock: 15,
      maximumBlock: end - start, schedulingMode: 'auto', deadline: D(5) });
    Store.tx('sandbox', () => {
      const task = Store.findTask(t.id);
      task.blocks = [{ date, start, end, done: false }];
    });
    return t.id;
  };

  /* fix the clock at 15:00 so a 10:00 block is unambiguously in the past */
  U.nowMin = () => 15 * 60;

  /* ---------- an overdue, unfinished block is the next action ---------- */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const late = withBlock('Overdue revision', TODAY, 10 * 60, 11 * 60);   // missed
    const later = withBlock('Evening task', TODAY, 19 * 60, 20 * 60);      // future
    const { first } = Today.nextUp();
    ok(first != null, 'a next action is offered');
    eq(first.taskId, late, 'the already-started, unfinished block is the next action — not a future block');
    ok(first.startedLate === true, 'the next action is flagged as already late');
    const t = Store.findTask(first.taskId);
    ok(Today.whyThis(t, first).indexOf('already passed') !== -1,
      'the reason shown says the slot has already passed (truthful, not "next in your plan")');
  }

  /* ---------- several missed blocks: the earliest comes first ---------- */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const a = withBlock('Missed 09:00', TODAY, 9 * 60, 10 * 60);
    const b = withBlock('Missed 11:00', TODAY, 11 * 60, 12 * 60);
    const { first } = Today.nextUp();
    eq(first.taskId, a, 'with two missed blocks the earliest is offered first');
  }

  /* ---------- a running session still wins over missed work ---------- */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const missed = withBlock('Missed revision', TODAY, 10 * 60, 11 * 60);
    const live = withBlock('Running task', TODAY, 14 * 60, 15 * 60);
    Store.startBlock(live, 0);
    const { first } = Today.nextUp();
    eq(first.taskId, live, 'an in-progress session is always the current task');
  }

  /* ---------- a future block is offered when nothing has been missed ---- */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const evening = withBlock('Evening task', TODAY, 19 * 60, 20 * 60);
    const tomorrow = withBlock('Tomorrow task', D(1), 9 * 60, 10 * 60);
    const { first } = Today.nextUp();
    eq(first.taskId, evening, 'with nothing missed, the next block is the chronologically next one');
    ok(first.startedLate !== true, 'a future block is not flagged as late');
    void tomorrow;
  }

  /* ---------- completed and done blocks are never offered ------------- */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const doneTask = withBlock('Finished work', TODAY, 10 * 60, 11 * 60);
    Store.tx('sandbox', () => { Store.findTask(doneTask).blocks[0].done = true; });
    const future = withBlock('Future work', TODAY, 18 * 60, 19 * 60);
    const { first } = Today.nextUp();
    eq(first.taskId, future, 'a completed block is never offered as the next action');
  }

  /* ---------- nothing pending → no next action (no crash) ------------ */
  {
    Store.tx('sandbox', () => { Store.tasks().length = 0; });
    const { first, second } = Today.nextUp();
    eq(first, null, 'an empty plan offers no next action rather than crashing');
    eq(second, null, 'and no "next after this" either');
  }

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
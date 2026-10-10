'use strict';
require('fake-indexeddb/auto');
/* Inbox & Projects tests: node tests/inbox.js / tests/projects.js companion.
   Fast capture reuses the real NLP parser, items persist as durable rows,
   scheduling goes through the real Store APIs, and the project feasibility
   verdict is derived from the SHARED engine (deadlineSafe), never local maths. */

globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js','store.js','planning.js','ledger.js','recovery.js','monitor.js',
  'nlp.js','inbox.js','projects.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Store = globalThis.Store, Inbox = globalThis.Inbox, Projects = globalThis.Projects;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };

(async () => {
await Store.ready;
Store.tx('sandbox', () => {
  Store.events().length = 0;
  Store.tasks().length = 0;
  Store.outcomes().length = 0;
  for (const k of Object.keys(Store.allSyncRows())) if (k.startsWith('inbox:')) Store.delSyncRow(k);
});
Store.setSetting('holidays', false);

const TODAY = U.today();

/* ---------------- capture: the real parser extracts the fields ------- */
{
  const { item, preview } = Inbox.capture('Physics past paper before Friday 90 min');
  ok(/Physics/i.test(item.title), 'capture extracts the title');
  ok(item.deadline && /^\d{4}-\d{2}-\d{2}$/.test(item.deadline), 'capture extracts a deadline');
  eq(item.durationMin, 90, 'capture extracts the duration');
  eq(item.status, 'new', 'captured items start un-scheduled');
  ok(preview && typeof preview === 'object', 'capture returns the parse preview for confirm-or-edit');

  const saved = Inbox.save(item);
  ok(Inbox.list().some(i => i.id === saved.id), 'saved items persist via syncState and re-list');
  eq(Inbox.count(), 1, 'count() counts only new items');

  // edit-before-confirm is allowed
  Inbox.update(saved.id, { title: 'Physics past paper (edited)', durationMin: 60 });
  eq(Inbox.list().find(i => i.id === saved.id).durationMin, 60, 'the extraction stays editable');
}

/* ---------------- schedule now: real tasks, honest leftovers -------- */
{
  const it = Inbox.add('Chemistry flashcards before Sunday 45 min');
  const r = Inbox.scheduleNow(it.id);
  ok(r.ok && r.task, 'scheduleNow creates a real task');
  ok(Store.findTask(r.task.id), 'the task exists in the Store');
  eq(Inbox.list().find(i => i.id === it.id).status, 'scheduled', 'the item is marked scheduled');
  ok(r.unscheduledMin >= 0, 'unscheduled remainder is reported, never hidden');

  const all = Inbox.scheduleAll();
  ok(Array.isArray(all), 'bulk schedule works');
  eq(Inbox.count(), 0, 'no new items left after scheduling all');
}

/* ---------------- archive / restore / delete ----------------------- */
{
  const it = Inbox.add('Random thought 30 min');
  Inbox.archive(it.id);
  eq(Inbox.list().find(i => i.id === it.id).status, 'archived', 'items archive');
  Inbox.restore(it.id);
  eq(Inbox.list().find(i => i.id === it.id).status, 'new', 'items restore');
  Inbox.remove(it.id);
  ok(!Inbox.list().some(i => i.id === it.id), 'items delete');
}

/* ---------------- projects: aggregation + shared feasibility ------- */
{
  Store.tx('seed project tasks', () => {
    Store.tasks().length = 0;
    for (let i = 0; i < 3; i++) {
      Store.addTask({
        title: 'PJ ' + i, project: 'Physics', estimatedDuration: 60,
        minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(TODAY, 2)
      });
    }
    Store.addTask({ title: 'PJ done', project: 'Physics', estimatedDuration: 30, completed: true });
    Store.addTask({ title: 'PJ huge', project: 'Chemistry', estimatedDuration: 600,
      minimumBlock: 60, maximumBlock: 120, deadline: U.addDays(TODAY, 1) });
  });
  for (const t of Store.tasks()) if (t.schedulingMode === 'auto') Store.scheduleTasks([t.id]);

  ok(Projects.names().includes('Physics'), 'projects derive from task.project');
  const s = Projects.summary('Physics');
  ok(s.remainingMin > 0, 'remaining work is aggregated');
  eq(s.completedCount, 1, 'completed work is counted');
  ok(s.upcoming.length === 3, 'upcoming deadlines are listed');
  ok(['on-track','at-risk','off-track','no-deadline'].includes(s.verdict.state), 'verdict uses the shared vocabulary');
  ok(typeof s.verdict.text === 'string' && s.verdict.text.length > 10, 'verdict explains itself in a sentence');

  const chem = Projects.summary('Chemistry');
  ok(chem.verdict.state === 'off-track' || chem.verdict.state === 'at-risk',
    'a deadline the shared engine cannot meet is never called on-track');

  // rename is explicit, confirmed and undoable
  const r = Projects.rename('Physics', 'A-level Physics');
  ok(r.ok && r.count === 4, 'rename reports how many tasks it would change');
  ok(Projects.names().includes('A-level Physics'), 'rename applies');
  r.undo();
  ok(Projects.names().includes('Physics'), 'rename undoes to the original name');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();

'use strict';
require('fake-indexeddb/auto');
/* Inbox — fast capture: type "Physics past paper before Friday 90 min",
   get title/deadline/duration extracted, confirm or edit, then schedule
   into the real planning engine, make recurring, or archive.
   Capturing NEVER creates a task — pressing Schedule is the confirmation. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] },
  clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store-events.js', 'store.js', 'planning.js', 'ledger.js', 'nlp.js', 'routines.js', 'inbox.js'])
  require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Inbox = globalThis.Inbox, Routines = globalThis.Routines;

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

(async () => {
  await Store.ready;
  Store.tx('sandbox', () => { Store.tasks().length = 0; });
  Store.setSetting('holidays', false);

  /* ---- parse: the reference phrase from the product spec ---- */
  {
    const p = Inbox.parse('Physics past paper before Friday 90 min');
    ok(/Physics past paper/i.test(p.title), 'parse extracts the title');
    ok(p.deadline && U.dowOf(p.deadline) === 5, 'parse finds the upcoming Friday');
    ok(p.deadline > U.today(), 'the deadline is in the future');
    eq(p.estimatedDuration, 90, 'parse extracts the 90-minute duration');
    eq(p.found, { deadline: true, duration: true }, 'found maps honestly reports what the text contained');
  }

  /* ---- parse: no duration / no deadline is never invented ---- */
  {
    const p = Inbox.parse('Read chapter 4');
    eq(p.found.duration, false, 'no duration in text → found.duration is false');
    eq(p.found.deadline, false, 'no deadline in text → found.deadline is false');
    ok(p.estimatedDuration > 0, 'a sensible default duration is used, with found=false');
    eq(p.deadline, null, 'no deadline is invented');
  }

  /* ---- parse: @project tag ---- */
  {
    const p = Inbox.parse('Revise kinetics @Chemistry 45 min');
    eq(p.project, 'Chemistry', 'parse extracts the project tag');
    eq(p.estimatedDuration, 45, 'duration parses with a project tag present');
  }

  /* ---- capture round-trip ---- */
  {
    const item = Inbox.add('Physics past paper before Friday 90 min');
    ok(item && item.id, 'add returns the captured item');
    eq(item.status, 'new', 'captured items start open');
    ok(Inbox.items().some(x => x.id === item.id), 'the item is listed');
    ok(Inbox.count() >= 1, 'count() counts open items');

    Inbox.update(item.id, { estimatedDuration: 120 });
    eq(Inbox.items().find(x => x.id === item.id).fields.estimatedDuration, 120,
      'update edits the extracted fields');

    Inbox.setProject(item.id, 'A-level Physics');
    eq(Inbox.items().find(x => x.id === item.id).fields.project, 'A-level Physics',
      'setProject assigns a project');

    Inbox.archive(item.id);
    ok(!Inbox.items().some(x => x.id === item.id && x.status === 'new'),
      'archived items leave the open list');

    const other = Inbox.add('Tidy desk 15 min');
    Inbox.remove(other.id);
    ok(!Inbox.items().some(x => x.id === other.id), 'remove deletes the item');
  }

  /* ---- persistence: the row survives a re-read (durable syncState) ---- */
  {
    const id = Inbox.add('Persist me before Friday 30 min').id;
    const row = Store.getSyncRow('inbox:v1');
    ok(row && Array.isArray(row.items), 'inbox state lives in the durable syncState store');
    ok(row.items.some(x => x.id === id), 'the captured item is in the persisted row');
  }

  /* ---- schedule: the explicit confirmation that creates the task ---- */
  {
    const before = Store.tasks().length;
    const item = Inbox.add('Write essay before Friday 60 min');
    const t = Inbox.schedule(item.id);
    ok(t && t.id, 'schedule returns the created task');
    eq(Store.tasks().length, before + 1, 'schedule creates exactly one task');
    ok(/Write essay/i.test(t.title), 'the task carries the captured title');
    eq(t.estimatedDuration, 60, 'the task carries the captured duration');
    eq(t.schedulingMode, 'auto', 'scheduled tasks join the planning engine');
    ok(!Inbox.items().some(x => x.id === item.id), 'the inbox item is consumed');
  }

  /* ---- capture alone never creates a task ---- */
  {
    const before = Store.tasks().length;
    const item = Inbox.add('Not yet a task 20 min');
    eq(Store.tasks().length, before, 'capturing creates no task until the user confirms');
    Inbox.remove(item.id);
  }

  /* ---- recurring conversion ---- */
  {
    const item = Inbox.add('Gym session 45 min');
    const rt = Inbox.toRoutine(item.id, { frequency: 3, period: 'week' });
    ok(rt && rt.id, 'toRoutine creates a routine');
    ok(Routines.listRoutines().some(r => r.id === rt.id), 'the routine is registered');
    ok(!Inbox.items().some(x => x.id === item.id), 'the inbox item is consumed');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

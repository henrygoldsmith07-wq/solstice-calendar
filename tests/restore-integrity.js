'use strict';
/* Backup restore is the one path where arbitrary external JSON enters the
   store. These tests lock the contract that a restore never silently loses a
   row: salvageable rows are normalised into valid, VISIBLE events, and
   unsalvageable ones are quarantined and surfaced via integrityReport() —
   the same detect → isolate → report contract corrupted at-rest rows already
   have (§24). Previously imported rows were stored verbatim, so a row missing
   `id`/`date` was persisted but never rendered and never exported. */
require('fake-indexeddb/auto');
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store-events.js', 'store.js', 'planning.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store;
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
/* Deliberately the UNFILTERED-BY-HIDDEN-CALENDARS path used by the week/month
   views (expand() with no opts). expand(..., {all:true}) bypasses the calendar
   visibility filter, so asserting through it would hide a restored row that is
   stored but invisible to the user — the exact failure this suite exists for. */
const visible = (d) => Store.expand(U.addDays(d, -1), U.addDays(d, 7)).length;

(async () => {
  await Store.ready;

  /* ---------- 1. a faithful round-trip is lossless and visible ---------- */
  {
    Store.replaceData({ events: [], cals: [], settings: {}, tasks: [], subs: [] });
    const ev = Store.addEvent({ title: 'Round trip', date: U.addDays(FIXED_TODAY, 2), start: 600, end: 660 });
    await Store.flush();
    const backup = JSON.parse(JSON.stringify(Store.getData()));

    Store.replaceData({});
    eq(Store.events().length, 0, 'cleared before restore');

    const r = Store.replaceData(backup);
    eq(r.quarantined, 0, 'a faithful restore quarantines nothing');
    eq(Store.events().length, 1, 'the event is restored');
    eq(Store.events()[0].id, ev.id, 'identity is preserved through a round-trip');
    eq(Store.events()[0].date, U.addDays(FIXED_TODAY, 2), 'date is preserved');
    eq(visible(FIXED_TODAY), 1, 'a restored event is actually rendered');
  }

  /* ---------- 2. salvageable rows are repaired, not lost ---------- */
  {
    Store.replaceData({
      events: [{ date: U.addDays(FIXED_TODAY, 3), start: 540, end: 600, title: 'no id/uid' },
        { id: 'e-badrecur', date: U.addDays(FIXED_TODAY, 1), title: 'bad recur', recur: { freq: 'NOPE' } }],
      cals: [], settings: {}, tasks: [], subs: []
    });
    eq(Store.events().length, 2, 'rows missing id/uid are kept, not dropped');
    ok(!!Store.events()[0].id, 'a missing id is regenerated on restore');
    eq(Store.events()[0].uid, Store.events()[0].id, 'uid defaults to id');
    eq(Store.events()[1].recur, null, 'an invalid RRULE freq is normalised away');
    eq(visible(FIXED_TODAY), 2, 'both repaired rows are rendered');
  }

  /* ---------- 2b. a restored row is attached to a REAL calendar ----------
     Regression: an earlier version of restoreEvent defaulted a missing calId to
     the literal 'personal'. No calendar is ever created with that id (seed()
     uses random U.uid() ids), so the row was stored but filtered out of every
     normal expand() — invisible in week/month views. Assert the calendar
     actually exists AND that the row shows up on the real view path. */
  {
    Store.replaceData({
      events: [{ date: U.addDays(FIXED_TODAY, 4), start: 540, end: 600, title: 'no calId' },
        { id: 'ghost-cal', calId: 'deleted-calendar-xyz', date: U.addDays(FIXED_TODAY, 4), start: 660, end: 720, title: 'stale calId' }],
      cals: [], settings: {}, tasks: [], subs: []
    });
    const ids = Store.cals().map(c => c.id);
    ok(Store.events().every(e => ids.includes(e.calId)),
      'every restored event points at a calendar that actually exists');
    ok(!Store.events().some(e => e.calId === 'personal'),
      'no restored event is attached to the non-existent "personal" id');
    eq(visible(FIXED_TODAY), 2, 'rows with a missing OR stale calId are both visible on the real view path');
  }

  /* ---------- 3. unplaceable rows are reported, never silently dropped ---------- */
  {
    const r = Store.replaceData({
      events: [{ title: 'legacy row, no date' }, { id: 'x', date: 'not-a-date', title: 'bad date' },
        { id: 'good', date: U.addDays(FIXED_TODAY, 2), start: 600, end: 660, title: 'good' }],
      cals: [], settings: {}, tasks: [], subs: []
    });
    eq(r.quarantined, 2, 'unplaceable rows are counted as quarantined');
    eq(Store.events().length, 1, 'only the usable row is stored');
    eq(Store.events()[0].id, 'good', 'valid data around a bad row survives');
    const q = Store.integrityReport().quarantined.filter(x => /restore/.test(x.reason || ''));
    ok(q.length >= 2, 'every dropped row is surfaced through integrityReport()');
    ok(q.some(x => x.store === 'events'), 'the quarantine report names the store');
  }

  /* ---------- 4. hostile / non-object input cannot corrupt the store ---------- */
  {
    const t = (label, payload) => { let threw = false; try { Store.replaceData(payload); } catch (e) { threw = true; } ok(!threw, label + ' does not throw'); };
    t('null', null);
    t('undefined', undefined);
    t('a string', 'nope');
    t('a number', 42);
    t('an array of junk', { events: [null, 1, 'x', [], {}], tasks: [null, 5], cals: [], settings: {} });
    eq(Store.events().length, 0, 'junk rows leave the store empty rather than poisoned');
    eq(Store.tasks().length, 0, 'junk task rows leave the store empty rather than poisoned');
  }

  /* ---------- 5. tasks are normalised on restore too ---------- */
  {
    const r = Store.replaceData({
      events: [], cals: [], settings: {}, subs: [],
      tasks: [{ id: 't-a', title: 'no blocks' }, { title: 'no id' }]
    });
    eq(r.quarantined, 0, 'salvageable tasks are kept');
    eq(Store.tasks().length, 2, 'both tasks restored');
    ok(Store.tasks().every(t => !!t.id), 'every restored task has an id');
    ok(Store.tasks().every(t => typeof t.estimatedDuration === 'number' && t.estimatedDuration > 0),
      'restored tasks get sane default durations');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

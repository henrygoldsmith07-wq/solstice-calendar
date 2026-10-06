'use strict';
require('fake-indexeddb/auto');
/* §21/§22 adaptive recurring task intent: node tests/routines.js
   Proves: routines are flexible intent stored durably; occurrences are
   ordinary tasks generated through the authoritative scheduler; the §22
   example (Gym target 3, completed 1, Friday missed, Sat/Sun left) recommends
   ONE spacing-safe session instead of two back-to-back clones; settings
   changes prune stale pending occurrences without duplicates; local-only
   mode is untouched. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'nlp.js', 'routines.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store, Routines = globalThis.Routines;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Freeze the calendar clock: every assertion below is about routine PERIOD
   arithmetic (week boundaries, remaining horizon, catch-up spacing), so it must
   not depend on which weekday the suite happens to run on. A mid-week anchor
   keeps a full weekly period available and deterministic. */
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const today = U.today();
async function reload() { IDB._reset(); await Store.init(); }
const reset = () => Store.tx('reset', () => {
  Store.events().length = 0; Store.tasks().length = 0;
  for (const k of Object.keys(Store.allSyncRows())) if (k.startsWith('routine:')) Store.delSyncRow(k);
});

(async () => {
  await Store.ready;

  /* ---------- 1. routine persists durably and normalizes ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Read 30 min most evenings', frequency: 5, durationMin: 30, windowStart: 19 * 60, windowEnd: 22 * 60 });
    ok(Routines.getRoutine(r.id), 'routine stored');
    eq(Routines.getRoutine(r.id).period, 'week', 'default period is week');
    await reload();
    ok(Routines.getRoutine(r.id) && Routines.getRoutine(r.id).title === 'Read 30 min most evenings', 'routine survives reload (durable)');
  }

  /* ---------- 2. occurrences generated through the authoritative scheduler ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Biology revision', frequency: 2, durationMin: 45, minSpacingDays: 0 });
    const rep = Routines.materialize(r, today);
    /* In-period generation is deliberately bounded by the days that remain in
       the period. With a frozen mid-week anchor a 2x/week routine always has
       room for both occurrences, so the target is asserted outright — the
       expectation no longer has to be computed from the wall clock. */
    const daysLeft = Math.round((new Date(Routines.periodEndOf(today, r) + 'T12:00:00Z')
      - new Date(today + 'T12:00:00Z')) / 86400000) + 1;
    ok(daysLeft >= 2, 'anchor leaves room for the full weekly target');
    eq(rep.created, 2, 'deficit creates the full target inside the current period');
    const occ = Store.tasks().filter(t => t.routineId === r.id);
    eq(occ.length, 2, 'occurrences are ordinary tasks with routineId');
    ok(occ.every(t => t.blocks && t.blocks.length <= 1), 'scheduler owns placement (single block per occurrence, placement may defer to capacity)');
    eq(Routines.materialize(r, today).created, 0, 'no-op when nothing changed');
    eq(Store.tasks().filter(t => t.routineId === r.id).length, 2, 're-materialize does NOT duplicate occurrences');
    // done ones count toward the target
    Store.completeBlock(occ[0].id, 0);
    const rep2 = Routines.materialize(r, today);
    eq(rep2.created, 0, 'completed occurrence counts; deficit shrinks');
    eq(Store.tasks().filter(t => t.routineId === r.id).length, 2, 'no duplicate after completion');
  }

  /* ---------- 3. §22 worked example: missed Friday, Sat/Sun left → ONE catch-up ---------- */
  {
    reset();
    // Saturday of the current ISO week
    const dow = (new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7;   // Mon=0
    const monday = U.addDays(today, -dow);
    const saturday = U.addDays(monday, 5);
    const sunday = U.addDays(monday, 6);
    const friday = U.addDays(monday, 4);
    // pin "today" to Saturday by making deficit/catchUp run with today=saturday
    const r = Routines.setRoutine({ title: 'Gym', frequency: 3, durationMin: 60, minSpacingDays: 1 });
    // one completed session earlier in the week (Monday)
    const done1 = Store.addTask({ title: 'Gym', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60,
      deadline: U.addDays(monday, 1), routineId: r.id, routineKey: Routines.periodKeyOf(saturday, r) });
    Store.tx('Seed done session', () => {
      done1.blocks = [{ date: monday, start: 7 * 60, end: 8 * 60, done: true, actualMin: 60 }];
    });
    // create a missed-occurrence scenario: target 3, done 1, pending 0, remaining days Sat+Sun
    const eqDeficit = Routines.deficit(r, saturday);
    eq(eqDeficit, 2, 'deficit is 2 (3 target − 1 done)');
    // horizon = the rest of the CURRENT period (next week gets a fresh target)
    const horizon = Math.round((new Date(Routines.periodEndOf(saturday, r) + 'T12:00:00Z') - new Date(saturday + 'T12:00:00Z')) / 86400000) + 1;
    const plan = Routines.catchUpPlan(r, saturday, horizon);
    eq(plan.length, 1, 'recommends exactly ONE additional session (Sun blocked by spacing, Sat safe)');
    eq(plan[0], saturday, 'first pick is Saturday (the next spacing-safe day)');
    ok(!plan.includes(friday), 'missed Friday is NOT blindly cloned');
    const rep = Routines.materialize(r, saturday);
    eq(rep.created, 1, 'materialize creates only the safe catch-up');
    const blocks = Store.tasks().filter(t => t.routineId === r.id && !t.completed)
      .flatMap(t => t.blocks || []).map(b => b.date).sort();
    eq(blocks.filter(d => d >= saturday).length, 1, 'one future session placed, not two back-to-back');
  }

  /* ---------- 4. recovery 'none' → no catch-ups ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Admin before Sunday', frequency: 1, recovery: 'none' });
    const rep = Routines.materialize(r, today);
    eq(rep.created, 1, 'first occurrence created normally');
    const occ = Store.tasks().find(t => t.routineId === r.id);
    Store.removeTaskBlock(occ.id, 0);                       // simulate miss by removing the plan
    const rep2 = Routines.materialize(r, today);
    eq(rep2.created, 0, "recovery 'none' does not chase misses");
  }

  /* ---------- 5. settings change: stale pending pruned, no duplicates ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Gym', frequency: 3, durationMin: 60 });
    Routines.materialize(r, today);
    /* the frozen mid-week anchor leaves the whole weekly target reachable */
    eq(Store.tasks().filter(t => t.routineId === r.id).length, 3, 'baseline occurrences within period');
    // change settings (version bumps)
    const r2 = Routines.setRoutine({ ...r, frequency: 2 });
    Routines.materialize(r2, today);
    const pend = Store.tasks().filter(t => t.routineId === r.id && !(t.blocks || []).every(b => b.done));
    eq(pend.length, 2, 'old-version pending pruned and target respected (no duplicates)');
    // frequency lowered below open count → extras trimmed
    const r3 = Routines.setRoutine({ ...r, frequency: 1 });
    Routines.materialize(r3, today);
    eq(Store.tasks().filter(t => t.routineId === r.id).length, 1, 'target 1 → exactly one open occurrence');
  }

  /* ---------- 6. delete routine removes pending occurrences, keeps done ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Stretch', frequency: 2, durationMin: 20 });
    Routines.materialize(r, today);
    const occ = Store.tasks().filter(t => t.routineId === r.id);
    /* 2x/week against a mid-week anchor: one done, one still pending. Asserting
       the precondition explicitly means the case below can never silently
       degrade into a single-occurrence no-op. */
    eq(occ.length, 2, 'routine materialized a done + pending pair');
    Store.completeBlock(occ[0].id, 0);
    const doneId = occ[0].id;
    const pendingId = occ[1].id;
    ok(!!Store.findTask(pendingId), 'pending occurrence exists before removal');
    Routines.removeRoutine(r.id);
    ok(!Routines.listRoutines().some(x => x.id === r.id), 'routine row removed');
    ok(!Store.findTask(pendingId), 'pending occurrence removed with the routine');
    ok(Store.findTask(doneId), 'completed occurrence (real history) is kept');
  }

  /* ---------- 7. summary reports adherence for calibration ---------- */
  {
    reset();
    const r = Routines.setRoutine({ title: 'Gym', frequency: 3 });
    Routines.materialize(r, today);
    const occ = Store.tasks().filter(t => t.routineId === r.id);
    Store.completeBlock(occ[0].id, 0);
    const s = Routines.summary(r, today);
    eq(s.target, 3, 'summary target');
    eq(s.done, 1, 'summary done');
    eq(s.adherence, 1 / 3, 'summary adherence');
  }


  /* ---------- 8. quick-add routine-intent parsing (NLP) ---------- */
  {
    const N = globalThis.NLP;
    eq(N.parseRoutineIntent("Gym 3x/week"), { title: "Gym", frequency: 3, period: "week", durationMin: null }, "Gym 3x/week");
    eq(N.parseRoutineIntent("Run 5x per week"), { title: "Run", frequency: 5, period: "week", durationMin: null }, "5x per week");
    eq(N.parseRoutineIntent("Admin twice a month"), { title: "Admin", frequency: 2, period: "month", durationMin: null }, "twice a month");
    eq(N.parseRoutineIntent("Read 30 min most evenings"), { title: "Read", durationMin: 30, frequency: 5, period: "week" }, "most evenings");
    ok(N.parseRoutineIntent("Lunch with Sam tomorrow") === null, "plain events do not match");
    // end-to-end through the same path quick-add uses
    const parsed = N.parseRoutineIntent("Stretch 2x/week");
    const r8 = Routines.setRoutine({ ...parsed, durationMin: 20 });
    const rep8 = Routines.materialize(r8, today);
    ok(rep8.created >= 1, "parsed intent materializes sessions");
  }

  /* ---------- 9. backup replacement is complete and reversible ---------- */
  {
    reset();
    const cal = Store.cals()[0];
    Store.events().push(Store.normalize({
      id: 'before-event', uid: 'before-event', calId: cal.id, title: 'Before restore',
      date: today, start: 600, end: 660, recur: null, exdates: [], overrides: {}
    }));
    Store.outcomes().splice(0, Store.outcomes().length, { id: 'before-outcome', actualMin: 30 });
    Store.predictions().splice(0, Store.predictions().length, { id: 'before-prediction', predictedMin: 30 });
    Store.getSubs().splice(0, Store.getSubs().length, { id: 'before-sub', name: 'Before subscription' });
    Store.tx('Backup baseline settings', () => { Store.settings().defaultDur = 35; });
    const originalRoutine = Routines.setRoutine({
      id: 'rt-before', title: 'Before routine', frequency: 2, version: 4
    });
    const previousRoutines = Routines.listRoutines().map(x => JSON.parse(JSON.stringify(x)));

    const imported = {
      events: [Store.normalize({
        id: 'backup-event', uid: 'backup-event', calId: cal.id, title: 'From backup',
        date: U.addDays(today, 1), start: 480, end: 540, recur: null, exdates: [], overrides: {}
      })],
      tasks: [],
      cals: JSON.parse(JSON.stringify(Store.cals())),
      settings: { ...Store.settings(), defaultDur: 95 },
      outcomes: [{ id: 'backup-outcome', actualMin: 95 }],
      predictions: [{ id: 'backup-prediction', predictedMin: 90 }],
      subs: [{ id: 'backup-sub', name: 'Backup subscription' }]
    };

    Store.replaceData(imported);
    eq(Store.events().map(e => e.id), ['backup-event'], 'backup restore replaces events');
    eq(Store.settings().defaultDur, 95, 'backup restore replaces settings');
    eq(Store.outcomes().map(x => x.id), ['backup-outcome'], 'backup restore replaces outcomes');
    eq(Store.predictions().map(x => x.id), ['backup-prediction'], 'backup restore replaces predictions');
    eq(Store.getSubs().map(x => x.id), ['backup-sub'], 'backup restore replaces subscriptions');
    const exported = Store.getData();
    ok(Array.isArray(exported.outcomes) && Array.isArray(exported.predictions) && Array.isArray(exported.subs),
      'backup snapshot includes auxiliary persisted collections');

    Store.undo();
    eq(Store.events().some(e => e.id === 'before-event'), true, 'undo restores pre-backup events');
    eq(Store.settings().defaultDur, 35, 'undo restores pre-backup settings');
    eq(Store.outcomes().map(x => x.id), ['before-outcome'], 'undo restores pre-backup outcomes');
    eq(Store.predictions().map(x => x.id), ['before-prediction'], 'undo restores pre-backup predictions');
    eq(Store.getSubs().map(x => x.id), ['before-sub'], 'undo restores pre-backup subscriptions');

    Store.setSyncRow('rmat:stale-guard', { at: Date.now() });
    const importedRoutine = {
      id: 'rt-imported', title: 'Imported routine', frequency: 3, durationMin: 40,
      period: 'week', version: 7, createdAt: 12345
    };
    Routines.replaceRoutines([importedRoutine]);
    ok(!Routines.listRoutines().some(x => x.id === originalRoutine.id),
      'routine restore replaces old definitions instead of merging');
    eq(Routines.getRoutine('rt-imported').version, 7,
      'routine restore preserves the backed-up version');
    ok(!Store.getSyncRow('rmat:stale-guard'),
      'routine restore clears stale materialization guards');

    Routines.replaceRoutines(previousRoutines);
    eq(Routines.listRoutines().map(x => x.id), ['rt-before'],
      'explicit restore undo can reinstate the previous routine set');
    eq(Routines.getRoutine('rt-before').version, previousRoutines[0].version,
      'explicit restore undo preserves previous routine version');
  }

  /* ---------- 10. §29 preferred time-of-day window flows to the task ---------- */
  {
    reset();
    const r = Routines.setRoutine({
      title: 'Morning revision', frequency: 3, durationMin: 60,
      preferredStart: '07:30', preferredEnd: '09:00'
    });
    const g = Routines.getRoutine(r.id);
    eq(g.preferredStart, 7 * 60 + 30, 'string "07:30" normalises to minutes');
    eq(g.preferredEnd, 9 * 60, '"09:00" normalises to minutes');
    /* minute values pass through too */
    const r2 = Routines.setRoutine({ title: 'Evening', frequency: 2, durationMin: 30, preferredStart: 17 * 60, preferredEnd: 18 * 60 });
    eq(Routines.getRoutine(r2.id).preferredStart, 17 * 60, 'numeric minutes pass through');

    const rep = Routines.materialize(r, today);
    ok(rep.created > 0, 'routine with a preferred window still materialises');
    const occ = Store.tasks().filter(t => t.routineId === r.id);
    ok(occ.length && occ.every(t => Array.isArray(t.preferredTimes) && t.preferredTimes.length
      && t.preferredTimes[0].f === 450 && t.preferredTimes[0].t === 540),
      'each materialised task carries preferredTimes the scheduler already honours');

    /* a routine with no preference must NOT invent one — backward compatible */
    const r3 = Routines.setRoutine({ title: 'Anytime', frequency: 1, durationMin: 30 });
    const g3 = Routines.getRoutine(r3.id);
    ok(g3.preferredStart == null && g3.preferredEnd == null, 'no preference stays null');
    Routines.materialize(r3, today);
    ok(Store.tasks().filter(t => t.routineId === r3.id).every(t => t.preferredTimes == null),
      'no preferredTimes attached when none was set');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

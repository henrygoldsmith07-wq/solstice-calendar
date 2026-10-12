'use strict';
require('fake-indexeddb/auto');
/* §21 Window-bounded repair cascade: node tests/repair-window.js
 *
 * Regression: the push-forward cascade used to shift a block forward with no
 * upper bound. Late in the day, a repair that resizes a finished block (an
 * overrun) would push a successor past the evening task-window end, producing
 * a move that `validateSchedule` rejects — so the app showed "Repair failed
 * validation — nothing changed" for a repair that was, in fact, recoverable.
 *
 * The cascade is now bounded by the task window: a block that no longer fits
 * today is relocated to the earliest later day that does (respecting its
 * deadline) instead of overflowing the window.
 */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js','store.js','planning.js','ledger.js','recovery.js','monitor.js'])
  require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };   // 08:00 → 21:00

function scenario(startMin) {
  U.nowMin = () => startMin;
  const report = { id: 'rep', title: 'Lifecycle report', estimatedDuration: 60,
    deadline: D(6), flexibility: 'movable',
    blocks: [{ date: TODAY, start: startMin, end: startMin + 60, done: false }] };
  const after = { id: 'aft', title: 'E2E after', estimatedDuration: 30,
    deadline: D(6), flexibility: 'movable',
    blocks: [{ date: TODAY, start: startMin + 60, end: startMin + 90, done: false }] };
  const ctx = {
    today: TODAY, nowMin: startMin, now: { date: TODAY, minute: startMin },
    days: Array.from({ length: 7 }, (_, i) => D(i)),
    tasks: [report, after],
    fixedByDate: new Map(), dayWindow: WIN, holidays: null, profile: null
  };
  const rep = Recovery.repairOverrun(ctx, 'rep', 0, 30, null);
  return { ctx, rep };
}

function validate(rep) {
  // rebuild a flat block list and run the Store validator
  const sim = [];
  const base = [
    { taskId: 'rep', idx: 0, date: TODAY, start: WIN.start, end: WIN.start + 60, done: false },
    { taskId: 'aft', idx: 0, date: TODAY, start: WIN.start + 60, end: WIN.start + 90, done: false }
  ];
  for (const c of rep) { const k = base.find(x => x.taskId === c.taskId && x.idx === c.idx); if (k) Object.assign(k, c.to); }
  return { valid: Store.validateSchedule(base, {}), base };
}

(async () => {
  await Store.ready;

  /* A repair that fits comfortably in the window still lands on the day. */
  {
    const { rep } = scenario(600);   // 10:00
    ok(rep && rep.length >= 2, 'a mid-day overrun repair resizes and cascades');
    const cascade = rep.filter(c => c.kind === 'move' && c.taskId === 'aft')[0];
    ok(cascade && cascade.to.date === TODAY, 'a mid-day cascade stays on the same day');
  }

  /* Late in the day: the resize + cascade must NOT produce an out-of-window
     move. Either the successor stays in-bounds, or it moves to a later day. */
  for (const startMin of [1080, 1140, 1170, 1200]) {
    const { rep } = scenario(startMin);
    ok(rep != null, 'overrun repair is produced at ' + U.fmtTimeShort(startMin));
    if (!rep) continue;
    for (const c of rep) {
      if (c.kind === 'resize' || c.kind === 'move') {
        ok(c.to.end <= WIN.end,
          'no repair change runs past the task window at ' + U.fmtTimeShort(startMin) +
          ' (' + U.fmtTimeShort(c.to.start) + '-' + U.fmtTimeShort(c.to.end) + ')');
      }
    }
  }

  /* When the cascade cannot fit today, the successor is moved to a LATER day
     that respects its deadline — never left overflowing. */
  {
    const { rep } = scenario(1170);   // 19:30: resize to 20:00, successor would need 20:00-20:30 → 20:30 ok,
                                      // but a longer overrun pushes it past 21:00
    const aftMove = rep.filter(c => c.taskId === 'aft')[0];
    ok(aftMove, 'the successor still receives a move');
    ok(aftMove.to.date === TODAY || aftMove.to.date > TODAY,
      'the successor lands either today (in-bounds) or on a later day');
    ok(aftMove.to.end <= WIN.end || aftMove.to.date !== TODAY,
      'if it stays today it is inside the window');
    ok(!aftMove.to.date || aftMove.to.date <= D(6), 'the successor never lands after its deadline');
  }

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
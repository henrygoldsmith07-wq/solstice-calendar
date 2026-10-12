'use strict';
/* §30 The simulator's recovery card hands off to a real repair; it never invents one.
 * node tests/simulator-repair-handoff.js
 *
 * The simulator's recovery card shows a Monte-Carlo lens estimate. To act on it
 * the user needs the ENGINE's repair — the same smallest-safe-repair Today's
 * intervention card offers. This suite pins that handoff contract:
 *
 *   1. Today.reviewRepair exists.
 *   2. It opens the review modal EXACTLY when Recovery finds an actionable
 *      repair for the same context (no guessing, no second engine).
 *   3. Reviewing NEVER mutates the plan — the user asked to look, not to change.
 *   4. With no Recovery available it reports 'unavailable' instead of throwing.
 *
 * today.js is a browser module, so this boots the real app in jsdom (same
 * harness as tests/simulator-truth.js) and evaluates modules in page order. */
require('fake-indexeddb/auto');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  .replace(/<script src="js\/[^"]+"><\/script>\s*/g, '');

const vc = new VirtualConsole();
vc.on('jsdomError', () => { /* css parse noise */ });

const dom = new JSDOM(html, {
  url: 'http://localhost/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole: vc,
  beforeParse(window) {
    window.matchMedia = window.matchMedia || (q => ({
      matches: false, media: q,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}
    }));
    if (!window.CSS || !window.CSS.escape) {
      window.CSS = window.CSS || {};
      window.CSS.escape = s => String(s).replace(/[^a-zA-Z0-9_-]/g, c => '\\' + c);
    }
  }
});

const window = dom.window;
for (const f of ['boot.js', 'credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js',
  'planning.js', 'analytics.js', 'learning.js', 'explain.js', 'idb.js', 'holidays.js', 'store.js',
  'ledger.js', 'recovery.js', 'monitor.js', 'plan-status.js', 'advisor.js', 'projects.js', 'simulator.js',
  'today.js']) {
  window.eval(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'));
}

/* Stand in for the presentation layer the hook talks to: capture toasts and
   capture the repair handed to the review modal, without opening real DOM. */
const toasts = [];
const opened = [];
window.UI = { toast: (...a) => { toasts.push(a); } };
window.RepairUI = { open: r => { opened.push(r); return { close() {} }; } };

const U = window.U, Store = window.Store, Today = window.Today, Recovery = window.Recovery;
const Planning = window.Planning, Learning = window.Learning, Monitor = window.Monitor;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, e, l) => {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
};
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
U.nowMin = () => 9 * 60;

function reset() {
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0; });
  Store.setSetting('holidays', false);
  toasts.length = 0; opened.length = 0;
}

/* Rebuild the SAME context the hook builds, so the expectation is derived from
   the engine rather than hard-coded. */
function engineRepair() {
  const status = Monitor ? Store.monitorStatus() : null;
  const rctx = (Planning && Store.repairContext)
    ? Store.repairContext(status && status.daysList, status && status.profile) : null;
  const ctx = rctx || Today.recoveryCtx(TODAY);
  const repair = Recovery.smallestSafeRepair(ctx);
  const actionable = !!(repair && repair.changes && repair.changes.some(c => c.kind !== 'note'));
  return { repair, actionable };
}

(async () => {
  await Store.ready;

  /* ---------- 1. the hook exists ---------- */
  ok(typeof Today.reviewRepair === 'function', 'Today.reviewRepair is exported');

  /* ---------- 2. handoff mirrors the engine, and reviewing never mutates ---------- */
  {
    reset();
    Store.addTask({ title: 'Essay', estimatedDuration: 60, minimumBlock: 30, deadline: D(2) });
    Store.scheduleTasks(null);
    const before = JSON.stringify(Store.tasks());
    const { actionable } = engineRepair();
    const result = Today.reviewRepair();
    ok(result && typeof result === 'object', 'reviewRepair returns a status object');
    eq(result.opened, actionable, 'opens the review exactly when the engine has an actionable repair');
    eq(opened.length, actionable ? 1 : 0, 'RepairUI.open called only for an actionable repair');
    if (actionable) {
      ok(opened[0] && opened[0].valid === true, 'the handed-off repair is validated by Recovery');
      ok(opened[0].changes.some(c => c.kind !== 'note'), 'the handed-off repair has actionable changes');
    } else {
      ok(result.reason === 'nothing-to-repair' || result.reason === 'no-safe-repair',
        'a non-actionable plan reports an explicit reason');
    }
    eq(JSON.stringify(Store.tasks()), before, 'reviewing a repair never mutates the plan');
  }

  /* ---------- 3. a real conflict produces a real, handed-off repair ---------- */
  {
    reset();
    Store.addEvent({ title: 'Hard meeting', date: TODAY, start: 17 * 60, end: 17 * 60 + 30 });
    const t = Store.addTask({ title: 'Conflicted task', estimatedDuration: 60, minimumBlock: 30 });
    t.blocks = [{ date: TODAY, start: 17 * 60 + 10, end: 18 * 60 + 10, done: false }];
    const before = JSON.stringify(Store.tasks());
    const { actionable } = engineRepair();
    const result = Today.reviewRepair();
    eq(result.opened, actionable, 'conflict handoff still mirrors the engine exactly');
    eq(JSON.stringify(Store.tasks()), before, 'a conflicting plan is still not mutated by reviewing');
    if (actionable) {
      const moves = opened[0].changes.filter(c => c.kind === 'move' || c.kind === 'resize');
      ok(moves.length >= 1, 'the handed-off repair actually moves/resizes something');
      ok(opened[0].problem && opened[0].problem.type,
        'the repair names the problem it is solving (' + (opened[0].problem || {}).type + ')');
      /* §30 regression: callers hand blocks carrying `_title` (from the detected
         problem), so an emit site reading only `blk.title` produced a move whose
         label was undefined — which rendered as "undefined 5:10pm → 5:30pm" in
         the very review this handoff opens. */
      ok(moves.every(m => typeof m._title === 'string' && m._title.length),
        'every handed-off move carries a task title');
      ok(!/undefined/.test(opened[0].summary || ''),
        'the repair summary never renders a literal "undefined"');
    }
  }

  /* ---------- 4. over-committed plan: no repair is invented if none is safe ---- */
  {
    reset();
    for (let i = 0; i < 14; i++) {
      Store.addTask({ title: 'Heavy ' + i, estimatedDuration: 180, minimumBlock: 60, deadline: D(1) });
    }
    Store.scheduleTasks(null);
    const before = JSON.stringify(Store.tasks());
    const { actionable } = engineRepair();
    const result = Today.reviewRepair();
    eq(result.opened, actionable, 'an over-committed plan mirrors the engine (no invented repair)');
    eq(JSON.stringify(Store.tasks()), before, 'over-committed plan is not mutated by reviewing');
  }

  /* ---------- 5. no Recovery -> honest 'unavailable', never a throw ---------- */
  {
    reset();
    const saved = window.Recovery;
    try {
      window.Recovery = undefined;
      const result = Today.reviewRepair();
      eq(result.opened, false, 'missing Recovery does not open anything');
      eq(result.reason, 'unavailable', 'missing Recovery reports unavailable');
      eq(opened.length, 0, 'missing Recovery opens no modal');
    } finally {
      window.Recovery = saved;
    }
  }

  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

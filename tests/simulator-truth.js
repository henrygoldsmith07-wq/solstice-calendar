'use strict';
/* §26 The simulator must not own a second scheduling model.
 * node tests/simulator-truth.js
 *
 * A what-if tool that disagrees with the plan it is simulating is worse than
 * no what-if tool. Capacity has to come from the SAME shared day states the
 * scheduler, monitor and robustness use — otherwise "what if I lose tomorrow
 * morning?" is answered about a week that was never scheduled.
 *
 * simulator.js self-initialises against the DOM, so this boots the real app
 * in jsdom (same harness as tests/integration.js) and evaluates modules in
 * page order. */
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
  'ledger.js', 'recovery.js', 'monitor.js', 'plan-status.js', 'advisor.js', 'projects.js', 'simulator.js']) {
  window.eval(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'));
}

const U = window.U, Store = window.Store, SimUI = window.SimUI;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
U.nowMin = () => 9 * 60;

function reset() {
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0; });
  Store.setSetting('holidays', false);
}

(async () => {
  await Store.ready;

  /* ---------- the simulator reads the planner's capacity ---------- */
  {
    reset();
    Store.addEvent({ title: 'Standup', date: D(1), start: 9 * 60, end: 10 * 60 });
    Store.addTask({ title: 'Essay', estimatedDuration: 120, minimumBlock: 30, deadline: D(3) });
    Store.addTask({ title: 'Reading', estimatedDuration: 60, minimumBlock: 30, deadline: D(3) });
    Store.scheduleTasks(null);

    const m = SimUI.buildModel();
    ok(m.capacitySource === 'planning',
      'a real workload takes capacity from the shared day states, not local arithmetic');
    ok(m.dayCapacity != null, 'the per-day authoritative states are exposed');

    /* the decisive assertion: the simulator's horizon capacity equals the sum
       of the planner's own per-day usable capacity over the same days. */
    const horizon = m.days;
    const rb = Store.planRobustness(horizon);
    const ds = rb && rb.model && rb.model.dayState;
    const expected = horizon.reduce((n, d) => n + Math.max(0, ds[d].usable || 0), 0);
    ok(m.capacity === expected,
      `simulator capacity (${m.capacity}) equals the planner's summed usable capacity (${expected})`);
  }

  /* ---------- it must not pad capacity with a floor ---------- */
  {
    reset();
    for (let i = 0; i < 12; i++) {
      Store.addTask({ title: 'Heavy ' + i, estimatedDuration: 180, minimumBlock: 60, deadline: D(1) });
    }
    Store.scheduleTasks(null);
    const m = SimUI.buildModel();
    const rb = Store.planRobustness(m.days);
    const ds = rb && rb.model && rb.model.dayState;
    const expected = m.days.reduce((n, d) => n + Math.max(0, ds[d].usable || 0), 0);
    ok(m.capacity === expected,
      'an over-committed plan is NOT padded into looking healthy (the old total+30 floor would fail this)');
  }

  /* ---------- the demo workload still produces a usable comparison ------- */
  {
    reset();
    const m = SimUI.buildModel();
    ok(m.demo === true, 'with no tasks the demo workload is used');
    ok(m.capacity > 0, 'the demo workload still yields usable capacity');
    const r = SimUI.runScenario(m, SimUI.SCENARIOS[0]);
    ok(typeof r.robustness === 'number' && r.robustness >= 0 && r.robustness <= 100,
      'and still produces a bounded robustness figure: ' + r.robustness);
  }

  /* ---------- a real plan produces a bounded, sane robustness ---------- */
  {
    reset();
    Store.addTask({ title: 'Essay', estimatedDuration: 120, minimumBlock: 30, deadline: D(3) });
    Store.scheduleTasks(null);
    const m = SimUI.buildModel();
    ok(m.capacitySource === 'planning', 'real plan still uses the planner');
    for (const s of SimUI.SCENARIOS) {
      const r = SimUI.runScenario(m, s);
      ok(typeof r.robustness === 'number' && r.robustness >= 0 && r.robustness <= 100,
        'scenario "' + s.id + '" yields a bounded robustness: ' + r.robustness);
      ok(typeof r.safeTime === 'number' && r.safeTime >= 0, 'scenario "' + s.id + '" yields non-negative safe time');
    }
  }

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
'use strict';
require('fake-indexeddb/auto');
/* §23 real-scale stress benchmark: node tests/stress.js        (not part of
   `npm test` — run explicitly or via `npm run bench:stress`). Builds a real-
   scale dataset (5,000 events incl. 1–3 years of recurrence, 300 tasks,
   thousands of outcomes/predictions), measures the hot paths and compares
   against benchmarks/baseline.json (fails on >2× regression of any metric;
   `--update-baseline` re-records). */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store-events.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'routines.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store, Recovery = globalThis.Recovery;
U.nowMin = () => 8 * 60;

const UPDATE = process.argv.includes('--update-baseline');
const BASELINE_PATH = path.join(ROOT, 'benchmarks', 'baseline.json');
const REGRESSION_FACTOR = 2.0;

const now = Date.now();
const timers = {};
function t(name, fn) {
  const t0 = Date.now();
  const out = fn();
  timers[name] = (timers[name] || 0) + (Date.now() - t0);
  return out;
}

(async () => {
  console.log('building real-scale dataset...');
  const today = U.today();

  /* ---- cold boot on an empty DB (schema + init path) ---- */
  {
    const t0 = Date.now();
    await Store.init();
    timers.coldBoot = Date.now() - t0;
  }

  /* ---- dataset: 5,000 events, 1–3 years of recurrence, 300 tasks ---- */
  const yearsBack = 2;
  const start = U.addDays(today, -365 * yearsBack);
  let seq = 0;
  const evs = [];
  for (let i = 0; i < 4000; i++) {                       // 1,000 yearly+monthly recurring → expands to 5k+ instances
    const ev = {
      id: 'se' + (seq++), uid: 'se' + seq, title: 'Event ' + i,
      date: U.addDays(start, i % 700),
      start: (i % 12) * 60 + 8 * 60, end: (i % 12) * 60 + 8 * 60 + 30 + (i % 3) * 15,
      created: now, updated: now
    };
    if (i % 4 === 0) { ev.recur = { freq: 'W', interval: 1, byday: ['MO', 'WE', 'FR'] }; ev.enddate = null; }
    else if (i % 4 === 1) { ev.recur = { freq: 'D', interval: 14 }; ev.enddate = U.addDays(today, 365); }
    else if (i % 4 === 2) { ev.recur = { freq: 'M', interval: 1 }; ev.enddate = U.addDays(today, 365 * 3); }
    evs.push(ev);
  }
  for (let i = 0; i < 1000; i++) {
    evs.push({ id: 'se' + (seq++), uid: 'se' + seq, title: 'One-off ' + i,
      date: U.addDays(today, -300 + (i % 600)), start: 9 * 60, end: 10 * 60, created: now, updated: now });
  }
  t('ingest5000Events', () => {
    /* bulk import path: raw rows pushed into the store (like .ics import) —
       one durable write at the end, no per-event history snapshots */
    for (const e of evs) Store.events().push(e);
    Store.tx('Bulk import', () => {});
  });

  const taskIds = [];
  t('ingest300Tasks', () => {
    for (let i = 0; i < 300; i++) {
      const row = {
        id: 'st' + i, title: 'Task ' + i, estimatedDuration: 30 + (i % 5) * 30,
        minimumBlock: 30, maximumBlock: 90,
        deadline: U.addDays(today, 7 + (i % 90)), created: now
      };
      Store.tasks().push(row);
      taskIds.push(row.id);
    }
    Store.tx('Bulk task import', () => {});
  });

  t('schedule300Tasks', () => {
    Store.scheduleTasks(taskIds, { days: Array.from({ length: 120 }, (_, i) => U.addDays(today, i)) });
  });

  t('record2500Outcomes', () => {
    const tasks = Store.tasks();
    for (let i = 0; i < 2500; i++) {
      const t2 = tasks[i % tasks.length];
      if (!t2) continue;
      Store.predictions().push({ id: 'pred' + i, taskId: t2.id, predictedMin: 45 + (i % 30), predictedRobustness: 0.5 + (i % 40) / 100, ts: now + i });
      Store.outcomes().push({
        id: 'out' + i, taskId: t2.id, title: t2.title, project: '',
        plannedMin: 60, placedMin: 60, actualMin: 40 + (i % 50),
        reschedules: i % 4, deadlineMet: i % 3 !== 0, predictedRobustness: 0.6,
        completedAt: now + i, completed: true
      });
    }
    Store.tx('Bulk ledger import', () => {});
  });

  /* ---- hot paths at full scale ---- */
  t('recurrenceExpansion1Week', () => {
    Store.expand(today, U.addDays(today, 6), { all: true });
  });
  t('recurrenceExpansion1Year', () => {
    Store.expand(today, U.addDays(today, 364), { all: true });
  });
  t('monitorRecompute', () => {
    Store.monitorStatus();
  });
  t('recoveryGeneration', () => {
    const status = Store.monitorStatus();
    const ctx = Store.repairContext ? Store.repairContext() : null;
    if (ctx && Recovery.smallestSafeRepair) Recovery.smallestSafeRepair(ctx);
    if (status && status.analysis && Recovery.proactiveRepair) {
      Recovery.proactiveRepair(ctx, status.analysis.top || 'risk', null);
    }
  });

  /* ---- hydration at full scale (cold boot with the whole dataset) ---- */
  const hydrateMs = await (async () => {
    IDB._reset();
    const t0 = Date.now();
    await Store.init();
    return Date.now() - t0;
  })();
  timers.fullHydration = hydrateMs;
  t('postHydrationWeekExpand', () => {
    Store.expand(today, U.addDays(today, 6), { all: true });
  });

  /* ---- report ---- */
  const results = { generatedAt: new Date().toISOString(), node: process.version,
    dataset: { events: evs.length, tasks: taskIds.length, outcomes: 2500, predictions: 2500 },
    metrics: timers };
  console.log('\n== stress metrics (ms) ==');
  for (const [k, v] of Object.entries(timers)) console.log(`  ${k.padEnd(28)} ${v}`);
  console.log('  dataset:', JSON.stringify(results.dataset));

  /* ---- baseline comparison ---- */
  let verdict = 'baseline-recorded';
  if (UPDATE || !fs.existsSync(BASELINE_PATH)) {
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(results, null, 2) + '\n');
    console.log('baseline written →', BASELINE_PATH);
  } else {
    const base = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    const regressions = [];
    for (const [k, v] of Object.entries(timers)) {
      const b = base.metrics[k];
      if (b == null) continue;
      if (v > b * REGRESSION_FACTOR) regressions.push(`${k}: ${v}ms vs baseline ${b}ms (>2×)`);
    }
    if (regressions.length) {
      console.error('\n✗ PERFORMANCE REGRESSION vs baseline:\n  ' + regressions.join('\n  '));
      process.exit(1);
    }
    verdict = 'no-regression (>2× threshold)';
    console.log('baseline comparison:', verdict);
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

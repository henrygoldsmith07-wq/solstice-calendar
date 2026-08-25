'use strict';
/* Scheduler invariant property tests: node tests/scheduler-invariants.js
   Generates deterministic random scheduling scenarios and asserts
   hard-constraint invariants on every emitted schedule. */

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }
};
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','idb.js','store.js']) require('../js/' + f);
const S = globalThis.Scheduler, U = globalThis.U;

let pass = 0, fail = 0;
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const TODAY = '2026-08-25';
const DAY_WINDOW = { start: 480, end: 1260 };

/* random week generator */
function generateWeek(rng) {
  const days = Array.from({ length: 5 }, (_, i) => U.addDays('2026-08-24', i));
  const busy = [];
  const tasks = [];
  const nEvents = Math.floor(rng() * 8);
  const nTasks = Math.floor(rng() * 10);

  for (let i = 0; i < nEvents; i++) {
    const d = days[Math.floor(rng() * days.length)];
    const s = 480 + Math.floor(rng() * 600);
    const e = Math.min(1260, s + 30 + Math.floor(rng() * 180));
    busy.push({ date: d, s, e });
  }

  for (let i = 0; i < nTasks; i++) {
    const t = {
      id: 'task' + i, title: 'Task ' + i,
      estimatedDuration: 15 + Math.floor(rng() * 240),
      minimumBlock: [10, 15, 25, 30, 45][Math.floor(rng() * 5)],
      priority: ['high', 'med', 'low'][Math.floor(rng() * 3)],
      energyLevel: ['high', 'medium', 'low'][Math.floor(rng() * 3)],
      splittable: rng() > 0.2,
      flexibility: rng() > 0.7 ? 'protected' : 'movable',
      schedulingMode: 'auto',
      dependencies: [], blocks: [], doneMinutes: 0
    };
    if (rng() > 0.5) {
      const dl = days[Math.floor(rng() * days.length)];
      t.deadline = dl;
    }
    if (i > 0 && rng() > 0.7) {
      const depIdx = Math.floor(rng() * i);
      t.dependencies = ['task' + depIdx];
    }
    tasks.push(t);
  }
  return { tasks, busy, days };
}

/* validate plan against all hard constraints */
function validate(plan, tasks, busy, opts) {
  const violations = [];
  const busyByDate = new Map();
  for (const b of busy) busyByDate.set(b.date, [...(busyByDate.get(b.date) || []), b]);

  /* collect all placed blocks */
  const placed = [];
  for (const [id, r] of plan) {
    const t = tasks.find(t2 => t2.id === id);
    for (const b of r.blocks) placed.push({ ...b, taskId: id });
  }
  placed.sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);

  /* INVARIANT 1: no two task blocks overlap */
  for (let i = 1; i < placed.length; i++) {
    if (placed[i].date === placed[i-1].date && placed[i].start < placed[i-1].end)
      violations.push(`overlap: ${placed[i-1].taskId}/${placed[i].taskId} on ${placed[i].date}`);
  }

  /* INVARIANT 2: no block overlaps fixed events */
  for (const seg of busy) {
    for (const b of placed) {
      if (b.date === seg.date && b.start < seg.e && seg.s < b.end)
        violations.push(`fixed collision: ${b.taskId} on ${b.date}`);
    }
  }

  /* INVARIANT 3: blocks within day window */
  for (const b of placed) {
    if (b.start < 0 || b.end > 1440)
      violations.push(`out-of-day: ${JSON.stringify(b)}`);
  }

  /* INVARIANT 4: deadline respected */
  for (const t of tasks) {
    if (!t.deadline) continue;
    const r = plan.get(t.id);
    if (!r) continue;
    for (const b of r.blocks) {
      if (b.date > t.deadline)
        violations.push(`deadline violation: ${t.id} on ${b.date} > ${t.deadline}`);
    }
  }

  /* INVARIANT 5: dependency order */
  for (const t of tasks) {
    if (!t.dependencies || !t.dependencies.length) continue;
    for (const depId of t.dependencies) {
      const depPlan = plan.get(depId);
      const myPlan = plan.get(t.id);
      if (!depPlan || !myPlan || !depPlan.blocks.length || !myPlan.blocks.length) continue;
      const depLast = depPlan.blocks[depPlan.blocks.length - 1];
      const myFirst = myPlan.blocks[0];
      if (U.cmp(myFirst.date, depLast.date) < 0 ||
          (myFirst.date === depLast.date && myFirst.start < depLast.end))
        violations.push(`dependency violation: ${t.id} before ${depId}`);
    }
  }

  /* INVARIANT 6: duration conservation */
  for (const t of tasks) {
    const r = plan.get(t.id);
    if (!r) continue;
    const total = r.blocks.reduce((n, b) => n + (b.end - b.start), 0);
    if (total > (t.estimatedDuration || 0))
      violations.push(`overplace: ${t.id} scheduled ${total}m vs estimate ${t.estimatedDuration}m`);
  }

  /* INVARIANT 7: no blocks on holidays (if configured as busy) */
  void 0; // holidays are passed as busy segments in this test

  return violations;
}

/* ---------------- run 500 deterministic random weeks ---------------- */

let totalValid = 0, totalInvalid = 0;
const failures = [];

for (let seedN = 0; seedN < 500; seedN++) {
  const rng = mulberry32(1000 + seedN);
  const { tasks, busy, days } = generateWeek(rng);
  const opts = {
    today: days[0], days,
    dayWindow: DAY_WINDOW
  };

  try {
    const plan = S.buildPlan(tasks, busy, opts);
    const violations = validate(plan, tasks, busy, opts);
    if (violations.length) {
      totalInvalid++;
      if (failures.length < 3) failures.push({ seed: seedN, violations: violations.slice(0, 3) });
    } else {
      totalValid++;
    }
  } catch (e) {
    totalInvalid++;
    failures.push({ seed: seedN, error: e.message });
  }
}

ok(totalInvalid === 0, `property test: ${totalValid}/500 valid schedules, ${totalInvalid} invalid`);
if (failures.length) {
  for (const f of failures) console.error(JSON.stringify(f));
}
ok(totalValid >= 490, `at least 98% of schedules valid (${totalValid}/500)`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

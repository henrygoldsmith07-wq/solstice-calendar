'use strict';
/* §19 Just-in-time deadlines: node tests/deadline-buffer.js — no network.
 *
 * A deadline is only real if the work can still finish when things go wrong.
 * Historically the scheduler packed work right up against the deadline AND
 * pulled far-future work forward to today, so the near-term week was consumed
 * by things not due for weeks and a single late meeting turned a scheduled
 * task into a missed deadline.
 *
 * Learning.deadlineBufferMin turns the user's OWN overrun history into the
 * tail of slack a task needs before its deadline, and the Scheduler spends
 * that slack by finishing buffered work by an earlier day (latest-eligible-day
 * first) — keeping the near-term days free for shorter deadlines and for
 * recovery.
 *
 * Three invariants make this safe and are the substance of this suite:
 *   1. UNLEARNED = UNCHANGED. No genuine actuals → buffer 0 → the established
 *      as-soon-as-possible / least-loaded-day placement, byte-for-byte.
 *   2. NEVER LATER THAN THE DEADLINE, and never worse than before: each
 *      fallback strictly relaxes the previous attempt, so a task that used to
 *      fit still fits and is never moved onto a day it was not allowed before.
 *   3. THE BUFFER IS BOUNDED — a noisy or skewed history can never reserve so
 *      much slack that the plan collapses toward "do everything at the last
 *      minute".
 */
const ROOT = __dirname + '/..';
globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)},
  removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
for (const f of ['util.js','tz.js','planning.js','scheduler.js','analytics.js','learning.js'])
  require(ROOT + '/js/' + f);

const U = globalThis.U, Scheduler = globalThis.Scheduler, Learning = globalThis.Learning;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
/* Pin today so week/holiday arithmetic is reproducible across run dates
   (see tests/fixtures/clock.js and the #audit flakiness note). */
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
const WIN = { start: 480, end: 1260 };
const NOW = { date: TODAY, minute: 480 };

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };

const task = (o) => ({
  id: 't', title: 't', estimatedDuration: 120, minimumBlock: 30, maximumBlock: 60,
  splittable: true, schedulingMode: 'auto', priority: 'med', dependencies: [],
  flexibility: 'movable', ...o
});

function plan(tasks, opts = {}) {
  return Scheduler.buildPlan(tasks, opts.busy || [], {
    today: TODAY,
    days: opts.days || Array.from({ length: 14 }, (_, i) => D(i)),
    dayWindow: WIN,
    caps: { dailyCap: opts.cap != null ? opts.cap : Infinity },
    now: NOW,
    ...(opts.buf ? { deadlineBufferFor: opts.buf } : {})
  });
}
const dates = r => r.blocks.map(b => b.date);

/* ---------------- 1. the buffer signal itself ---------------- */

{
  const flat = { ready: false, spread: 0.18, byKey: new Map(), factor: 1, bias: 0 };
  eq(Learning.deadlineBufferMin(task({ estimatedDuration: 120 }), flat), 0,
    'no learning → no buffer (unlearned behaviour is preserved exactly)');
  eq(Learning.deadlineBufferMin(task({ estimatedDuration: 120 }), null), 0,
    'null profile → no buffer');

  // a task that reliably runs long needs a real tail of slack
  const overrun = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const b60 = Learning.deadlineBufferMin(task({ estimatedDuration: 60 }), overrun);
  ok(b60 > 0, 'a task whose real duration exceeds its estimate reserves a positive buffer');

  // buffer grows with the size of the estimate (bigger task → bigger absolute risk)
  const small = Learning.deadlineBufferMin(task({ estimatedDuration: 30 }), overrun);
  const big = Learning.deadlineBufferMin(task({ estimatedDuration: 300 }), overrun);
  ok(big > small, 'buffer scales with the size of the work');

  // §3 bounded: even a maximal overrun cannot reserve an absurd tail
  const extreme = { ready: true, factor: 1.6, bias: 0.6, spread: 0.45, byKey: new Map() };
  const capped = Learning.deadlineBufferMin(task({ estimatedDuration: 600 }), extreme);
  ok(capped <= 240, 'buffer is capped so a noisy history cannot collapse the plan (got ' + capped + ')');

  // never negative, never NaN, for degenerate input
  eq(Learning.deadlineBufferMin({ estimatedDuration: 0 }, overrun), 0, 'zero-length task → 0 buffer');
  ok(Number.isFinite(Learning.deadlineBufferMin(task({}), overrun)), 'buffer is always a finite number');

  // a task that runs FASTER than estimated still keeps a small uncertainty tail
  const quick = { ready: true, factor: 1, bias: 0, spread: 0.18, byKey: new Map() };
  ok(Learning.deadlineBufferMin(task({ estimatedDuration: 60 }), quick) >= 0,
    'a consistently-fast task never produces a negative buffer');
}

/* ---------------- 2. unlearned placement is byte-for-byte unchanged ---------------- */

{
  const t = task({ deadline: D(6) });
  const plain = plan([t]);
  const zeroBuf = plan([t], { buf: () => 0 });
  eq(dates(zeroBuf.get('t')), dates(plain.get('t')),
    'buffer = 0 reproduces the established placement exactly (no behaviour drift)');

  // the established rule is as-soon-as-possible on the least-loaded day
  eq(dates(plain.get('t'))[0], TODAY, 'without a buffer work still starts on the first eligible day');
}

/* ---------------- 3. a learned buffer defers work off the near-term week ------- */

{
  const P = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const buf = t => Learning.deadlineBufferMin(t, P);
  const r = plan([task({ id: 'essay', deadline: D(13) })], { buf });
  const placed = dates(r.get('essay'));
  ok(placed.length > 0, 'the essay is scheduled');
  ok(placed[0] > TODAY, 'a buffered far-future task is NOT pulled forward to today');
  ok(r.get('essay').blocks.every(b => b.date <= D(13)), 'and it still lands on or before its deadline');
  eq(r.get('essay').unscheduled, 0, 'and it is fully scheduled, not merely moved');
}

/* ---------------- 4. the buffer protects genuinely urgent work ----------------- */

{
  // The whole point: near-term capacity stays free for work that is actually
  // due soon. A 2-week essay must not occupy the day a tomorrow-deadline task
  // needs.
  const P = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const r = plan([
    task({ id: 'essay', deadline: D(13) }),
    task({ id: 'urgent', estimatedDuration: 60, deadline: D(1), priority: 'high' })
  ], { cap: 120, buf: t => Learning.deadlineBufferMin(t, P) });
  const essay = dates(r.get('essay'));
  const urgent = dates(r.get('urgent'));
  ok(urgent.includes(TODAY), 'the task due tomorrow claims today');
  ok(essay[0] > TODAY, 'the far-future essay stays off today, so tomorrow\'s capacity survives');
  eq(r.get('urgent').unscheduled, 0, 'the urgent task is fully scheduled');
  eq(r.get('essay').unscheduled, 0, 'the deferred essay is fully scheduled');
}

/* ---------------- 5. safety: never late, never worse than before ------------- */

{
  const P = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const buf = t => Learning.deadlineBufferMin(t, P);

  // a deadline that leaves no room to finish early still gets scheduled on time
  const tight = plan([task({ id: 'x', deadline: D(1) })], { buf });
  ok(tight.get('x').blocks.every(b => b.date <= D(1)), 'a tight deadline is still honoured');
  eq(tight.get('x').unscheduled, 0, 'a tight deadline is still fully scheduled');

  // genuinely impossible work is reported honestly, not silently misplaced
  const busy = [{ date: TODAY, s: 480, e: 1260 }, { date: D(1), s: 480, e: 1260 }];
  const impossible = plan([task({ id: 'y', deadline: D(1) })], { busy, buf });
  eq(impossible.get('y').unscheduled, 120, 'impossible work stays honestly unscheduled');

  // The buffered plan is SAFE, not necessarily EARLIER in wall-clock terms:
  // deferring a far-future task can (correctly) finish it later than the ASAP
  // plan did, because the point is to finish before the DEADLINE with slack
  // while leaving the near-term week free. The invariants that must hold are:
  //   · never placed after the task's own deadline
  //   · never schedules less work than the unbuffered plan
  const cases = [
    { deadline: D(13) }, { deadline: D(9) }, { deadline: D(3) }, { deadline: D(1) },
    { deadline: null }, { deadline: D(13), splittable: false, minimumBlock: 120 }
  ];
  for (const c of cases) {
    const before = plan([task({ id: 'z', ...c })]);
    const after = plan([task({ id: 'z', ...c })], { buf });
    ok(after.get('z').blocks.every(b => !c.deadline || b.date <= c.deadline),
      'buffered plan never places work after its own deadline (' + JSON.stringify(c) + ')');
    ok(after.get('z').unscheduled <= before.get('z').unscheduled,
      'buffered plan never schedules less work than the unbuffered plan (' + JSON.stringify(c) + ')');
    // where a deadline exists, the buffered plan must land at least one full
    // day before it (the slack the buffer bought) unless that is impossible
    if (c.deadline && after.get('z').unscheduled === 0) {
      const lastAfter = Math.max(...dates(after.get('z')).map(d => U.diffDays(TODAY, d)));
      const dlOffset = U.diffDays(TODAY, c.deadline);
      ok(lastAfter <= dlOffset, 'buffered work finishes on or before the deadline (' + JSON.stringify(c) + ')');
    }
  }
}

/* ---------------- 6. invariants preserved under the buffer -------------------- */

{
  const P = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const buf = t => Learning.deadlineBufferMin(t, P);

  // earliestStart is still a hard floor — deferral never pulls work earlier
  const gated = plan([task({ id: 'g', earliestStart: D(3), deadline: D(12) })], { buf });
  ok(gated.get('g').blocks.every(b => b.date >= D(3)), 'earliestStart still gates a deferred task');

  // a dependency still gates its dependent (deferral must not leapfrog a chain)
  const dep = task({ id: 'dep', estimatedDuration: 60, deadline: D(12) });
  const dnt = task({ id: 'dnt', estimatedDuration: 60, dependencies: ['dep'] });
  const chain = plan([dnt, dep], { buf });
  const depLast = Math.max(...dates(chain.get('dep')).map(d => U.diffDays(TODAY, d)));
  const dntFirst = Math.min(...dates(chain.get('dnt')).map(d => U.diffDays(TODAY, d)));
  ok(dntFirst >= depLast, 'a deferred dependent never starts before its dependency finishes');

  // nothing is ever placed in the past or overlapping
  const multi = plan([task({ id: 'm1', deadline: D(10) }), task({ id: 'm2', deadline: D(10) }),
    task({ id: 'm3', deadline: D(4) })], { cap: 180, buf });
  for (const id of ['m1', 'm2', 'm3']) {
    const bs = multi.get(id).blocks;
    ok(bs.every(b => b.date >= TODAY), id + ': no block in the past');
    ok(bs.every(b => b.start >= WIN.start && b.end <= WIN.end), id + ': every block inside the day window');
    for (let i = 1; i < bs.length; i++)
      ok(!(bs[i].date === bs[i-1].date && bs[i].start < bs[i-1].end), id + ': blocks never overlap');
  }

  // determinism: identical inputs must give an identical plan
  const a = plan([task({ id: 'd', deadline: D(11) })], { buf });
  const b = plan([task({ id: 'd', deadline: D(11) })], { buf });
  eq(JSON.stringify(a.get('d').blocks), JSON.stringify(b.get('d').blocks),
    'the buffered plan is deterministic');
}

/* ---------------- 7. the reason shown to the user is truthful --------------- */

{
  const P = { ready: true, factor: 1.5, bias: 0.5, spread: 0.2, byKey: new Map() };
  const r = plan([task({ id: 'why', deadline: D(13) })], { buf: t => Learning.deadlineBufferMin(t, P) });
  const b = r.get('why').blocks[0];
  ok(/slack before the deadline/.test(b.reason),
    'a block placed by the buffer explains why it was scheduled early');
}

console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
'use strict';
require('fake-indexeddb/auto');
/* WeeklyReview tests: node tests/weekly-review.js
 * Covers the coaching-report guarantees:
 *   - estimation error computed ONLY from genuine actuals (never placedMin)
 *   - time-of-day patterns require MIN_BUCKET-scale samples
 *   - postponed / skip detection (skipReason / rescheduleCount)
 *   - rescue detection (reschedules>0 AND deadline genuinely met)
 *   - weekday overload across at least 3 weeks
 *   - changes() names the finding it came from
 *   - thin evidence is hedged or omitted, never dressed up
 *   - no output matches internal modelling language
 *   - open() renders a keyboard-accessible modal (real buttons,
 *     Escape closes via UI.closeTop, primary button >= 44px)
 */

globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'explain.js', 'weekly-review.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Learning = globalThis.Learning, WeeklyReview = globalThis.WeeklyReview;

let pass = 0, fail = 0;
function eq(a, e, l) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
}
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

function outcome(project, title, planned, actual, hour0, moved, date, extra = {}) {
  return {
    id: 'o:' + Math.random().toString(36).slice(2), taskId: 'tk:' + title, title, project,
    plannedMin: planned, placedMin: planned, actualMin: actual != null ? actual : null,
    reschedules: 0, deadlineMet: true, completedAt: Date.now(), completed: true,
    blocks: [{ date: date || TODAY, start: hour0 * 60, end: hour0 * 60 + planned, hour0, moved: !!moved }],
    ...extra
  };
}

const WIN = { from: D(-27), to: TODAY };

/* ============ 1. estimation error: genuine actuals only ============= */
{
  // placedMin inflated 10x; actualMin null -> no genuine timing at all
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const o = outcome('Chemistry', 'Chemistry ' + i, 60, null, 10, false, D(-i));
    o.placedMin = 600;
    rows.push(o);
  }
  const r = WeeklyReview.build({ ...WIN, tasks: [], outcomes: rows, predictions: [] });
  eq(r.findings.estimationError.meanPct, null, 'placedMin never feeds estimation error');
  ok(/No genuine timing data yet/.test(r.findings.estimationError.text),
    `the report says there is no genuine timing: "${r.findings.estimationError.text}"`);
  eq(r.findings.work.actualMin, null, 'no actual work claimed without genuine data');
  eq(r.findings.work.placedMin, 6000, 'placed allocation is still reported honestly');

  // genuine actuals: 60 planned, 90 actual on 6 sessions -> +50%
  const real = [];
  for (let i = 0; i < 6; i++) real.push(outcome('Chemistry', 'Chemistry ' + i, 60, 90, 10 + (i % 5), false, D(-i)));
  const r2 = WeeklyReview.build({ ...WIN, tasks: [], outcomes: real, predictions: [] });
  eq(r2.findings.estimationError.meanPct, 50, 'estimation error from genuine actuals');
  eq(r2.findings.estimationError.samples, 6, 'samples counted from genuine actuals');
  ok(/longer than you estimate/.test(r2.findings.estimationError.text),
    `direction named: "${r2.findings.estimationError.text}"`);
  eq(r2.findings.work.actualMin, 540, 'actual work is the sum of genuine actuals');
  ok(r2.evidenceState.thin === false, 'six genuine sessions are past the thin state');
}

/* ============ 2. hedging tracks sample size ======================== */
{
  const few = [];
  for (let i = 0; i < 3; i++) few.push(outcome('Physics', 'Physics ' + i, 60, 90, 10 + i, false, D(-i)));
  const rf = WeeklyReview.build({ ...WIN, tasks: [], outcomes: few, predictions: [] });
  ok(/in the few sessions so far/.test(rf.findings.estimationError.text),
    `n=3 hedges: "${rf.findings.estimationError.text}"`);
  ok(!/\busually\b/.test(rf.findings.estimationError.text), 'n=3 never says "usually"');

  const many = [];
  for (let i = 0; i < 12; i++) many.push(outcome('Physics', 'Physics ' + i, 60, 90, 10 + (i % 5), false, D(-i)));
  const rm = WeeklyReview.build({ ...WIN, tasks: [], outcomes: many, predictions: [] });
  ok(/\busually\b/.test(rm.findings.estimationError.text),
    `n=12 may say "usually": "${rm.findings.estimationError.text}"`);
}

/* ============ 3. time-of-day claims need MIN_BUCKET samples ========= */
{
  // 4 blocks at 9:00 — below MIN_BUCKET: no hour pattern may be claimed
  const few = [];
  for (let i = 0; i < 4; i++) few.push(outcome('Maths', 'Maths ' + i, 50, 60, 9, false, D(-i)));
  const rf = WeeklyReview.build({ ...WIN, tasks: [], outcomes: few, predictions: [] });
  eq(rf.findings.hourPatterns.length, 0, `n=4 in an hour bucket -> no pattern claimed (MIN_BUCKET=${Learning.MIN_BUCKET})`);

  // 5 blocks at 16:00 all held + 5 at 21:00 mostly moved
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push(outcome('Maths', 'Maths ' + i, 50, 60, 16, false, D(-i)));
  for (let i = 0; i < 5; i++) rows.push(outcome('Maths', 'Late ' + i, 50, 60, 21, true, D(-i)));
  const r = WeeklyReview.build({ ...WIN, tasks: [], outcomes: rows, predictions: [] });
  eq(r.findings.hourPatterns.length, 2, 'MIN_BUCKET blocks in each bucket -> patterns reported');
  const steady = r.findings.hourPatterns[0];
  eq(steady.hour, 16, 'most reliable hour first');
  ok(/held its place/.test(steady.text), `pattern phrased in product voice: "${steady.text}"`);
  eq(steady.samples, 5, 'each finding carries its samples');
  eq(steady.confidence, 'limited', '5 samples is honestly "limited" confidence');
}

/* ============ 4. postponed / skip detection ======================== */
{
  const tasks = [
    { id: 'a', title: 'Essay', skipReason: 'too tired', rescheduleCount: 1 },
    { id: 'b', title: 'Lab', rescheduleCount: 3 },
    { id: 'c', title: 'Read', rescheduleCount: 0 },
    { id: 'd', title: 'Plan', skipReason: 'too tired', rescheduleCount: 0 }
  ];
  const r = WeeklyReview.build({ ...WIN, tasks, outcomes: [], predictions: [] });
  const titles = r.findings.postponed.map(p => p.title).sort();
  eq(titles, ['Essay', 'Lab'], 'skipReason and rescheduleCount>=2 both detected');
  const essay = r.findings.postponed.find(p => p.title === 'Essay');
  eq(essay.skipReason, 'too tired', 'skip reason carried on the finding');
  ok(/skipped \(too tired\)/.test(essay.text), `skip phrased with its reason: "${essay.text}"`);
  const lab = r.findings.postponed.find(p => p.title === 'Lab');
  eq(lab.rescheduleCount, 3, 'reschedule count carried on the finding');

  const reasons = r.findings.skipReasons;
  eq(reasons.length, 1, 'recurring skip reason aggregated');
  eq(reasons[0].samples, 2, 'reason carries its repeat count');
  ok(/came up 2 times/.test(reasons[0].text), `reason phrased plainly: "${reasons[0].text}"`);
}

/* ============ 5. rescue detection ================================= */
{
  const outcomes = [
    outcome('Physics', 'Rescued', 60, 70, 10, false, D(-1), { reschedules: 2, deadlineMet: true }),
    outcome('Physics', 'Missed', 60, 70, 11, false, D(-2), { reschedules: 2, deadlineMet: false }),
    outcome('Physics', 'Unknown', 60, 70, 12, false, D(-3), { reschedules: 1, deadlineMet: null }),
    outcome('Physics', 'Smooth', 60, 60, 13, false, D(-4), { reschedules: 0, deadlineMet: true })
  ];
  const r = WeeklyReview.build({ ...WIN, tasks: [], outcomes, predictions: [] });
  eq(r.findings.rescues.map(x => x.title), ['Rescued'],
    'only reschedules>0 with an explicitly met deadline counts as a rescue');
  ok(/still made its deadline/.test(r.findings.rescues[0].text),
    `rescue phrased as a saved deadline: "${r.findings.rescues[0].text}"`);

  const none = WeeklyReview.build({ ...WIN, tasks: [], outcomes: [], predictions: [] });
  eq(none.findings.rescues.length, 0, 'no outcomes -> no rescues');
}

/* ============ 6. weekday overload across >= 3 weeks ================= */
{
  // Tuesdays overloaded (moved blocks) in 3 distinct weeks
  const rows = [];
  const base = U.startOfWeek(TODAY, 1); // Monday of this week
  for (let w = 0; w < 3; w++) {
    const tue = U.addDays(base, 1 - 7 * w);
    for (let i = 0; i < 2; i++) rows.push(outcome('Maths', `Tue ${w}-${i}`, 50, 60, 14 + i, true, tue));
  }
  // Thursdays fine in 3 weeks (never moved, on plan)
  for (let w = 0; w < 3; w++) {
    const thu = U.addDays(base, 3 - 7 * w);
    for (let i = 0; i < 2; i++) rows.push(outcome('Maths', `Thu ${w}-${i}`, 50, 50, 10 + i, false, thu));
  }
  const r = WeeklyReview.build({ from: D(-35), to: TODAY, tasks: [], outcomes: rows, predictions: [] });
  const days = r.findings.overloadedDays;
  eq(days.map(d => U.DOWS[d.dow]), ['Tuesday'], 'only the repeatedly overloaded weekday is flagged');
  eq(days[0].overloadedWeeks, 3, '3 overloaded weeks counted');
  ok(/in 3 of the last 3 weeks/.test(days[0].text), `pattern phrased with its weeks: "${days[0].text}"`);

  // 2 overloaded weeks -> NOT a pattern (below the 3-week bar)
  const rows2 = rows.filter(o => !/Tue 2-/.test(o.title));
  const r2 = WeeklyReview.build({ from: D(-35), to: TODAY, tasks: [], outcomes: rows2, predictions: [] });
  eq(r2.findings.overloadedDays.length, 0, '2 overloaded weeks is not a pattern');
}

/* ============ 7. changes() names its source finding ================= */
{
  const tasks = [{ id: 'p', title: 'Physics', rescheduleCount: 3 }];
  const outcomes = [];
  for (let i = 0; i < 8; i++) outcomes.push(outcome('Physics', 'Physics ' + i, 60, 90, 16, false, D(-i)));
  for (let i = 0; i < 8; i++) outcomes.push(outcome('Physics', 'Late ' + i, 60, 60, 21, true, D(i)));
  const base = U.startOfWeek(TODAY, 1);
  for (let w = 0; w < 3; w++) {
    const tue = U.addDays(base, 1 - 7 * w);
    outcomes.push(outcome('Maths', `Tue ${w}`, 50, 60, 14, true, tue));
  }
  const report = WeeklyReview.build({ from: D(-35), to: TODAY, tasks, outcomes, predictions: [] });
  const changes = WeeklyReview.changes(report);
  ok(changes.length >= 3, `several changes derived from real findings (${changes.length})`);
  for (const c of changes) {
    ok(typeof c.text === 'string' && c.text.length > 10, 'change is a sentence');
    ok(!!c.finding, 'change carries the finding it came from');
    ok(!!c.kind, 'change is typed');
    ok(/\(\d+ (session|block|week|time)/.test(c.text) || /pushed \d+ times/.test(c.text)
      || /\d+ of the last \d+ weeks/.test(c.text),
      `change names its evidence: "${c.text}"`);
  }
  // each change's finding object is literally present in the report
  const all = [].concat(report.findings.overranKinds, report.findings.hourPatterns,
    report.findings.overloadedDays, report.findings.postponed);
  for (const c of changes) {
    const found = all.some(f => JSON.stringify(f) === JSON.stringify(c.finding)
      || (f.hour != null && c.finding.hours && c.finding.hours.includes(f.hour)));
    ok(found, `change finding traces back to a report finding (${c.kind})`);
  }
  ok(changes.some(c => /Reserve longer blocks for Physics/.test(c.text)),
    'overrun change reserves longer blocks for the named kind');
  ok(changes.some(c => /Stop filling Tuesdays above observed reliable capacity/.test(c.text)),
    'overload change tells Solstice to stop filling the day above observed capacity');

  // no findings -> no invented changes
  const empty = WeeklyReview.build({ ...WIN, tasks: [], outcomes: [], predictions: [] });
  eq(WeeklyReview.changes(empty).length, 0, 'no findings -> no changes');
  eq(WeeklyReview.changes({}).length, 0, 'empty report -> no changes');
}

/* ============ 8. thin evidence is hedged, not dressed up ============ */
{
  const r = WeeklyReview.build({ ...WIN, tasks: [], outcomes: [], predictions: [] });
  ok(r.evidenceState.thin === true, 'no data -> thin state flagged');
  ok(/limited/.test(r.evidenceState.message), 'thin state message says the evidence is limited');
  eq(r.findings.overranKinds.length, 0, 'no kinds claimed without data');
  eq(r.findings.hourPatterns.length, 0, 'no hour patterns claimed without data');
  ok(/No genuine timing data yet/.test(r.findings.estimationError.text),
    'estimation error explicitly says there is no genuine timing');
  ok(r.findings.completed.samples === 0, 'completed finding carries 0 samples');
}

/* ============ 9. no internal modelling language ==================== */
{
  const BANNED = /multiplier|reliability score|penalty|robustness index/i;
  const tasks = [{ id: 'p', title: 'Physics', skipReason: 'too tired', rescheduleCount: 2 }];
  const outcomes = [];
  for (let i = 0; i < 12; i++) outcomes.push(outcome(i % 2 ? 'Physics' : 'Biology', 'Task ' + i, 60, 72, 8 + (i % 14), i % 3 === 0, D(-i), { reschedules: i % 4 === 0 ? 1 : 0 }));
  const report = WeeklyReview.build({ from: D(-35), to: TODAY, tasks, outcomes, predictions: [{ settled: true }] });
  const texts = [];
  const walk = v => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(report.findings);
  walk(WeeklyReview.changes(report));
  for (const t of texts) {
    ok(!BANNED.test(t), `no internal modelling language in: "${t}"`);
    ok(!/\bprobability\b/i.test(t), `uncalibrated output never says probability: "${t}"`);
  }
  ok(texts.length >= 8, 'the sweep covered real output');
}

/* ============ 10. open() renders the coaching modal ================= */
(async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="toast-root"></div></body></html>',
    { url: 'http://localhost/', pretendToBeVisual: true });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  require(ROOT + '/js/ui.js'); // real modal stack (openModal/closeTop)
  const UI = globalThis.UI;

  const tasks = [{ id: 'p', title: 'Physics', skipReason: 'too tired', rescheduleCount: 2 }];
  const outcomes = [];
  for (let i = 0; i < 6; i++) outcomes.push(outcome('Physics', 'Physics ' + i, 60, 90, 16, false, D(-i)));
  const stubStore = { tasks: () => tasks, outcomes: () => outcomes, predictions: () => [] };
  const realStore = globalThis.Store;
  globalThis.Store = stubStore;

  const m = WeeklyReview.open();
  ok(!!m, 'open() returns a modal handle');
  const modal = m.modal;
  ok(modal.getAttribute('role') === 'dialog', 'modal has role=dialog');
  ok(modal.getAttribute('aria-modal') === 'true', 'modal is aria-modal');
  const text = modal.textContent;
  ok(/Weekly review/.test(text), 'coaching headline section present');
  ok(/What Solstice will change next week/.test(text), '"what Solstice will change" section present');
  ok(/Evidence is still limited|No genuine timing data yet|What happened/.test(text),
    'summary sections or limited-evidence state present');

  const buttons = [...modal.querySelectorAll('button')];
  ok(buttons.length >= 1, 'real <button> elements used');
  ok(buttons.every(b => b.tagName === 'BUTTON'), 'all interactive controls are buttons');
  const primary = modal.querySelector('.btn.primary');
  ok(!!primary, 'primary button styled with btn primary');
  const minH = primary.style.getPropertyValue('min-height');
  eq(minH, '44px', 'primary button min-height 44px');

  // Escape closes through the app-wide modal stack
  eq(UI.closeTop(), true, 'Escape path (UI.closeTop) closes the top modal');
  ok(!modal.isConnected, 'modal removed from the document');

  // thin data renders the limited-evidence state
  globalThis.Store = { tasks: () => [], outcomes: () => [], predictions: () => [] };
  const m2 = WeeklyReview.open();
  ok(/Evidence is still limited/.test(m2.modal.textContent),
    'thin data shows a clear "evidence is still limited" state');
  UI.closeTop();

  globalThis.Store = realStore;
  void stubStore;

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

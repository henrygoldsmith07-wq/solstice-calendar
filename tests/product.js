'use strict';
require('fake-indexeddb/auto');
/* Product-layer tests: node tests/product.js
   The unified PlanStatus concept, the plain-English Explain layer, and the
   Weekly Review's evidence discipline. Measurement integrity is a PRODUCT
   rule here, not just an engine one: weak evidence must never be dressed up
   as strong, and unknown actuals must never become invented work. */

globalThis.localStorage = {
  s: {}, getItem(k){return k in this.s?this.s[k]:null}, setItem(k,v){this.s[k]=String(v)}, removeItem(k){delete this.s[k]}, clear(){this.s={}}
};
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js','store.js','planning.js','ledger.js','recovery.js','monitor.js',
  'explain.js','plan-status.js','weekly-review.js']) require(ROOT+'/js/'+f);
const U = globalThis.U, Store = globalThis.Store, Explain = globalThis.Explain,
  PlanStatus = globalThis.PlanStatus, WeeklyReview = globalThis.WeeklyReview;

U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a,e,l)=>{ if(JSON.stringify(a)===JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c,l)=>{ if(c) pass++; else { fail++; console.error('✗ '+l); } };

(async () => {
await Store.ready;
Store.tx('sandbox', () => {
  Store.events().length = 0;
  Store.tasks().length = 0;
  Store.outcomes().length = 0;
  if (Store.predictions().length) Store.predictions().length = 0;
});
Store.setSetting('holidays', false);

const TODAY = U.today();
const D = n => U.addDays(TODAY, n);

/* ---------------- Explain: honesty scales with evidence -------------- */

eq(Explain.evidence(0), 'limited', 'no evidence is limited');
eq(Explain.evidence(3), 'limited', '3 sessions is limited');
eq(Explain.evidence(8), 'moderate', '8 sessions is moderate');
eq(Explain.evidence(30), 'strong', '30 sessions is strong');

ok(/limited/i.test(Explain.evidencePhrase(3)), 'weak evidence phrase admits it is limited');
ok(!/limited/i.test(Explain.evidencePhrase(40)), 'strong evidence is not labelled limited');

const dur = Explain.durationSentence(1.2, 12, 'Your Biology tasks');
ok(/20% longer/.test(dur), 'duration translation states the real percentage');
ok(/Biology/.test(dur), 'duration translation names what it noticed');

const rel = Explain.reliabilitySentence(0.9, 3, 'in the afternoon');
ok(/usually complete/.test(rel), 'high reliability reads as usually');
ok(/limited/i.test(rel), 'thin sample is admitted inside the sentence');

const dens = Explain.densitySentence(0.7, 20);
ok(/meetings/.test(dens), 'density translation talks about meetings, not penalties');

const P = { ready: true, n: 20, genuineActuals: 12, factor: 1.18,
  byKey: new Map([['Physics', { n: 4, factor: 1.22 }]]),
  hourReliability: new Map([[16, 0.9], [22, 0.4]]),
  reliabilityEvidence: { hour: new Map([[16, { total: 10 }], [22, { total: 9 }]]) },
  densitySensitivity: 0.6, overrunPatterns: [] };
const insights = Explain.profile(P);
ok(insights.length >= 2, 'profile produces several plain-English insights');
ok(insights.every(i => i.title && i.body), 'every insight carries a title and body');
ok(insights.every(i => ['limited','moderate','strong'].includes(i.confidence)), 'every insight carries its confidence');

/* ---------------- PlanStatus: ONE concept, progressive ------------- */

{
  const empty = PlanStatus.status();
  eq(empty.state.id, 'no-plan', 'no tasks → No plan yet');
}
{
  const t = Store.addTask({ title: 'PS calm', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: D(3) });
  Store.scheduleTasks([t.id]);
  const st = PlanStatus.status();
  ok(['on-track','tight'].includes(st.state.id), 'a scheduled task with room is calm, not alarming');
  ok(typeof st.reason === 'string' && st.reason.length > 5, 'level-2 reason is a plain sentence');
  const rows = PlanStatus.detailRows(st);
  ok(Array.isArray(rows) && rows.length >= 1, 'level-3 detail rows exist');
  ok(rows.every(r => r.label && r.value), 'detail rows carry label and value');
}
{
  // a genuinely infeasible demand → Needs adjustment with a specific reason
  Store.addTask({ id: 'ps-huge', title: 'PS huge', estimatedDuration: 60 * 12, minimumBlock: 60,
    maximumBlock: 240, deadline: D(1) });
  Store.scheduleTasks(['ps-huge']);
  const st = PlanStatus.status();
  ok(['at-risk','needs-adjustment','tight'].includes(st.state.id), 'impossible demand is not "on track"');
  ok(!/robustness index|multiplier|penalty/i.test(st.reason), 'the reason never uses engine language');
}
Store.tx('cleanup', () => {
  for (const id of ['ps-huge']) Store.removeTask(id);
});

/* ---------------- WeeklyReview: evidence discipline ------------------ */

{
  const mkOutcome = (id, plannedMin, actualMin, opts = {}) => {
    Store.tx('seed outcome', () => {
      Store.outcomes().push({
        id: 'out-' + id, taskId: 'task-' + id, title: opts.title || ('WR ' + id),
        project: opts.project || 'Physics', plannedMin, placedMin: plannedMin,
        actualMin, reschedules: opts.reschedules || 0,
        deadlineMet: true, predictedRobustness: null,
        completedAt: Date.now(), completed: true,
        blocks: opts.blocks || [{ date: D(-1), start: 16 * 60, end: 17 * 60, hour0: 16, moved: false }]
      });
    });
  };

  // three Physics tasks that all ran long → an estimation finding + commitment
  for (let i = 0; i < 3; i++) mkOutcome('phys' + i, 60, 90, { project: 'Physics' });

  const r = WeeklyReview.analyze(D(-6), TODAY);
  ok(r.insights.length >= 2, 'review produces insights from real data');
  const est = r.insights.find(i => i.id === 'estimation');
  ok(!!est, 'estimation error insight appears');
  if (est) ok(/50% longer|longer than/.test(est.body), 'estimation insight states the direction');
  const change = r.changes.find(c => /Physics/.test(c.title + c.body));
  ok(!!change, 'a Physics commitment appears when evidence supports it');
  if (change) ok(/limited|logged sessions/i.test(change.body + (change.confidence === 'limited' ? ' limited' : '')),
    'commitment wording is evidence-aware');

  // unknown actuals must never become invented effort
  mkOutcome('unknown1', 60, null);
  mkOutcome('unknown2', 60, null);
  const r2 = WeeklyReview.analyze(D(-6), TODAY);
  const est2 = r2.insights.find(i => i.id === 'estimation');
  ok(!!est2, 'estimation insight still exists');
  const n2 = (est2 && est2.n) || 0;
  eq(n2, 3, 'null-actual rows never contribute to estimation evidence');

  // weak evidence: a single outcome cannot produce strong claims
  Store.tx('clear outcomes', () => { Store.outcomes().length = 0; });
  mkOutcome('solo', 60, 45);
  const r3 = WeeklyReview.analyze(D(-6), TODAY);
  ok(r3.insights.every(i => i.confidence !== 'strong' || (i.n || 0) >= 8),
    'no insight claims strong confidence on a tiny sample');
  const thin = r3.insights.find(i => i.id === 'thin');
  ok(!!thin, 'the review admits when evidence is thin');

  // analyze is deterministic and read-only
  const before = JSON.stringify(Store.outcomes());
  const a1 = WeeklyReview.analyze(D(-6), TODAY);
  const a2 = WeeklyReview.analyze(D(-6), TODAY);
  eq(JSON.stringify(a1), JSON.stringify(a2), 'analyze is deterministic');
  eq(JSON.stringify(Store.outcomes()), before, 'analyze never mutates outcomes');

  // shouldPrompt: false once this week is reviewed
  Store.setSyncRow('weekly:lastReviewed', U.isoWeek(TODAY));
  eq(WeeklyReview.shouldPrompt(TODAY), false, 'reviewed week does not re-prompt');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();

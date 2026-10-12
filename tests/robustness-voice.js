'use strict';
require('fake-indexeddb/auto');
/* §23 Robustness in plain language + scheduling explainability.
 * node tests/robustness-voice.js
 *
 * The product promise is that Solstice explains itself without inventing
 * certainty. These assertions pin that: every sentence must be derived from
 * the authoritative model, must never appear when the model cannot support it,
 * and must never dress a bare index up as a probability. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/../js/';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js','analytics.js','learning.js',
  'idb.js','holidays.js','planning.js','ledger.js','explain.js'])
  require(ROOT + f);
const U = globalThis.U, Learning = globalThis.Learning, Explain = globalThis.Explain;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, b, l) => { if (a === b) pass++; else { fail++; console.error('✗ ' + l + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); } };

const D = n => U.addDays(U.today(), n);
const mkModel = (over = {}) => ({
  days: [D(0), D(1), D(2), D(3)],
  window: { start: 480, end: 1260 },
  capacity: 600,
  total: 300,
  fixedByDate: new Map(),
  tasks: [{ id: 'a', estimate: 60, placedMin: 60, deadline: D(2), deadlineSafe: true, lastDate: D(1) }],
  dayState: {
    [D(0)]: { reliable: 120, remainingClock: 300, longestFree: 120, freeSegmentCount: 1 },
    [D(1)]: { reliable: 60, remainingClock: 300, longestFree: 60, freeSegmentCount: 1 },
    [D(2)]: { reliable: 30, remainingClock: 300, longestFree: 30, freeSegmentCount: 1 }
  },
  ...over
});

/* ---------- headroom is the model's own capacity-minus-need ---------- */
{
  const m = mkModel();
  const r = Learning.robustnessOf(m, null, null);
  ok(r.bufferMin === r.capacity - r.need,
    'bufferMin is exactly capacity - need, not a separately invented number');
  ok(typeof r.bufferMin === 'number' && Number.isFinite(r.bufferMin), 'bufferMin is a finite number');
}

{
  /* A genuinely over-committed plan must be able to report a NEGATIVE buffer.
     Note: when dayState is present the model derives capacity from the SHARED
     day states (not from `capacity`), so the squeeze has to be expressed
     there — which is exactly the point of routing both through one model. */
  const m = mkModel({ dayState: {
    [D(0)]: { reliable: 20, remainingClock: 300, longestFree: 20 },
    [D(1)]: { reliable: 10, remainingClock: 300, longestFree: 10 },
    [D(2)]: { reliable: 0, remainingClock: 300, longestFree: 0 }
  } });
  const r = Learning.robustnessOf(m, null, null);
  ok(r.bufferMin < 0, 'an over-committed plan reports negative headroom rather than hiding it');
}

/* ---------- band vocabulary: one word, reused everywhere ---------- */
{
  eq(Explain.bandWord(95), 'Looks resilient', 'a very high index reads as resilient');
  eq(Explain.bandWord(80), 'Worth protecting', 'a healthy index reads as worth protecting');
  eq(Explain.bandWord(30), 'Needs more room', 'a low index reads as needing room');
  eq(Explain.bandWord(NaN), '', 'no index produces no word, never a guess');
}

/* ---------- "how much trouble can this day take" ---------- */
{
  /* the delay is sized from the model's own median longest free run, so a
     60-minute typical gap yields a 30-minute unit rather than an invented one */
  const rb = { bufferMin: 45, model: mkModel() };
  const s = Explain.absorbSentence(rb);
  ok(/absorb about/.test(s), 'a positive buffer is expressed as a delay the plan can absorb: ' + s);
  ok(/30-minute delay/.test(s), 'the delay is sized from the model\'s own free runs: ' + s);

  /* a day of short gaps yields a short, matching unit */
  const scrap = Explain.absorbSentence({ bufferMin: 30, model: mkModel({ dayState: {
    [D(0)]: { reliable: 60, remainingClock: 300, longestFree: 20 },
    [D(1)]: { reliable: 60, remainingClock: 300, longestFree: 20 },
    [D(2)]: { reliable: 30, remainingClock: 300, longestFree: 20 }
  } }) });
  ok(/15-minute delay/.test(scrap), 'scraped-together days yield a short unit: ' + scrap);

  eq(Explain.absorbSentence({ bufferMin: 0 }), 'There is no room for a delay — this plan is already over-committed.',
    'zero buffer says so outright');
  ok(/over-committed/.test(Explain.absorbSentence({ bufferMin: -20 })),
    'negative buffer says the plan is over-committed');
  eq(Explain.absorbSentence({}), '', 'no headroom data yields no sentence, not a vague one');
  eq(Explain.absorbSentence(null), '', 'a null readout yields no sentence');
}

/* ---------- buffer in plain words ---------- */
{
  eq(Explain.bufferPhrase({ bufferMin: 42 }), 'You have 42 min of buffer', 'buffer reads as "you have X min"');
  eq(Explain.bufferPhrase({ bufferMin: -18 }), 'You are 18 min over capacity', 'a shortfall reads honestly');
  eq(Explain.bufferPhrase({}), '', 'no headroom data yields no buffer claim');
}

/* ---------- the fragile day, from the SHARED day states ---------- */
{
  const f = Explain.fragileDay({ model: mkModel() });
  ok(f != null, 'a day with very little spare capacity is flagged');
  eq(f.date, D(2), 'the tightest remaining day is the one reported');
  ok(/fragile/.test(f.text) && /30 min/.test(f.text),
    'the fragile day names its spare capacity: ' + (f && f.text));

  const roomy = Explain.fragileDay({ model: mkModel({ dayState: {
    [D(0)]: { reliable: 300, remainingClock: 300, longestFree: 300 },
    [D(1)]: { reliable: 240, remainingClock: 300, longestFree: 240 },
    [D(2)]: { reliable: 200, remainingClock: 300, longestFree: 200 }
  } }) });
  eq(roomy, null, 'a comfortable plan is never told it is fragile');

  const done = Explain.fragileDay({ model: mkModel({ dayState: {
    [D(0)]: { reliable: 0, remainingClock: 0, longestFree: 0 }
  } }) });
  eq(done, null, 'a fully booked past day is not reported as fragile');

  eq(Explain.fragileDay({}), null, 'no model yields no fragility claim');
  eq(Explain.fragileDay(null), null, 'null yields no fragility claim');
}

/* ---------- the past can never be called fragile ---------- */
{
  const past = U.addDays(U.today(), -1);
  const f = Explain.fragileDay({ model: mkModel({ days: [past, D(0)], dayState: {
    [past]: { reliable: 0, remainingClock: 500, longestFree: 0 },
    [D(0)]: { reliable: 400, remainingClock: 400, longestFree: 400 }
  } }) });
  eq(f, null, 'yesterday being empty never raises a false alarm');
}

/* ---------- placement reasons, re-voiced ---------- */
{
  eq(Explain.whySentence(''), '', 'an unplaced block has no reason to show');
  eq(Explain.whySentence(null), '', 'a null reason yields nothing');
  const s = Explain.whySentence('due Thu Oct 9 · learned ~68m (you average longer than 40m) · scheduled early to leave slack before the deadline');
  ok(/^Due Thu Oct 9/.test(s), 'the reason opens as a sentence');
  ok(/68m/.test(s) && /40m/.test(s), 'it keeps the learned-duration detail: ' + s);
  ok(/slack before the deadline/.test(s), 'it keeps the buffer rationale: ' + s);
  ok(/,$/.test(s) === false, 'no stray comma before the full stop');
}

console.log(pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
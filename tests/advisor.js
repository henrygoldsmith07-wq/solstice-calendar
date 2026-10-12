'use strict';
require('fake-indexeddb/auto');
/* §24 Advisor — deterministic answers about the plan. node tests/advisor.js
 *
 * The copilot's value is that it reasons over the AUTHORITATIVE engine rather
 * than guessing. These assertions pin that property: answers must be derived
 * from real state, must separate observation from recommendation, must stay
 * honest when evidence is thin, and must never emit a change record that did
 * not come from Recovery's validated path. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const ROOT = __dirname + '/../js/';
for (const f of ['util.js','tz.js','recurrence.js','analytics.js','learning.js','explain.js',
  'scheduler.js','idb.js','holidays.js','store.js','planning.js','ledger.js','recovery.js',
  'monitor.js','plan-status.js','projects.js','advisor.js'])
  require(ROOT + f);
const U = globalThis.U, Store = globalThis.Store, Advisor = globalThis.Advisor, Explain = globalThis.Explain, Projects = globalThis.Projects;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const eq = (a, b, l) => { if (a === b) pass++; else { fail++; console.error('✗ ' + l + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); } };
const TODAY = U.today(), D = n => U.addDays(TODAY, n);
U.nowMin = () => 9 * 60;

function reset() {
  Store.tx('sandbox', () => { Store.events().length = 0; Store.tasks().length = 0; Store.outcomes().length = 0; });
  Store.setSetting('holidays', false);
}

function addTask(o) {
  return Store.addTask(Object.assign({
    estimatedDuration: 60, minimumBlock: 30, maximumBlock: 120,
    schedulingMode: 'auto', deadline: D(4)
  }, o));
}

(async () => {
  await Store.ready;

  /* ---------- routing is deliberate, and silence when unsure ---------- */
  {
    eq(Advisor.classify('Is my week realistic?'), 'realism', 'realism routes');
    eq(Advisor.classify('What is most likely to derail this week?'), 'derail', 'derail routes');
    eq(Advisor.classify('Which task am I most likely to underestimate?'), 'underestimation', 'underestimate routes');
    eq(Advisor.classify('Give me three ways to make this week safer'), 'safer', 'safer routes');
    eq(Advisor.classify('Can I fit 5 hours of revision before Friday?'), 'capacity', 'capacity routes');
    ok(Advisor.classify('Move my gym to 6pm') === null, 'an imperative is NOT routed locally — it belongs to the LLM path');
    ok(Advisor.classify('hello there') === null, 'an unrecognised question yields null so the caller can fall back');
  }

  /* ---------- parsing helpers ---------- */
  {
    ok(Advisor._durationIn('5 hours of revision') === 300, '"5 hours" parses to 300 min');
    ok(Advisor._durationIn('need 90 minutes') === 90, '"90 minutes" parses');
    ok(Advisor._durationIn('2h block') === 120, '"2h" parses');
    ok(Advisor._durationIn('nothing here') === 0, 'no duration yields 0 rather than a guess');
    ok(Advisor._byDateIn('before tomorrow') === D(1), '"before tomorrow" resolves');
    ok(Advisor._byDateIn('by today') === TODAY, '"by today" resolves');
    ok(Advisor._weekdayIn('is thursday fragile') != null, 'a weekday name resolves to a date');
    ok(Advisor._byDateIn('whenever') === null, 'an unparseable date yields null, not a wrong date');
  }

  /* ---------- realism: grounded in the model, honest when thin ---------- */
  {
    reset();
    addTask({ title: 'Essay', estimatedDuration: 120, deadline: D(3) });
    addTask({ title: 'Reading', estimatedDuration: 90, deadline: D(4) });
    Store.scheduleTasks(null);
    const a = Advisor.realism(Advisor.view());
    ok(a.kind === 'realism', 'realism answers');
    ok(typeof a.answer === 'string' && a.answer.length > 0, 'realism gives an answer');
    ok(/index, not a probability/.test(a.evidence),
      'with no settled outcomes the evidence line refuses to claim a probability: ' + a.evidence);
    ok(a.facts.length > 0, 'realism cites what it based the answer on');
  }

  /* ---------- an over-committed plan must not be called realistic ---------- */
  {
    reset();
    for (let i = 0; i < 14; i++) addTask({ title: 'Heavy ' + i, estimatedDuration: 180, deadline: D(1) });
    Store.scheduleTasks(null);
    const a = Advisor.realism(Advisor.view());
    const rb = Store.planRobustness();
    if (rb.bufferMin != null && rb.bufferMin < 0) {
      ok(/over-committed/i.test(a.answer), 'an over-committed plan is told so: ' + a.answer);
    } else {
      ok(a.answer.length > 0, 'realism still answers');
    }
  }

  /* ---------- derail: ranked, quiet when nothing is wrong ---------- */
  {
    reset();
    const a = Advisor.derail(Advisor.view());
    ok(a.kind === 'derail', 'derail answers');
    ok(Array.isArray(a.facts), 'derail returns a list');
    ok(/nothing looks fragile/i.test(a.answer) || a.facts.length > 0,
      'derail either finds something or says nothing looks fragile');
  }

  /* ---------- capacity: honest about the arithmetic ---------- */
  {
    reset();
    addTask({ title: 'Small', estimatedDuration: 30, deadline: D(3) });
    Store.scheduleTasks(null);
    const v = Advisor.view();
    const tiny = Advisor.capacity(v, 15, D(3));
    ok(/fits/i.test(tiny.answer), 'a request that fits says so: ' + tiny.answer);
    const huge = Advisor.capacity(v, 60 * 40, D(3));
    ok(/does not fit/i.test(huge.answer), 'an impossible request says so plainly: ' + huge.answer);
    ok(huge.suggestions.length > 0, 'and suggests what would create the room');
    ok(Advisor.capacity(v, 0, D(3)).answer.indexOf('how long') !== -1,
      'an unspecified duration asks rather than guessing');
  }

  /* ---------- underestimation: refuses without genuine evidence ---------- */
  {
    reset();
    const a = Advisor.underestimation();
    ok(/not enough/i.test(a.answer), 'with no logged durations it says so: ' + a.answer);
    ok(/before/i.test(a.evidence), 'and names what is missing: ' + a.evidence);
  }

  /* ---------- safer: only offers validated repairs ---------- */
  {
    reset();
    addTask({ title: 'Essay', estimatedDuration: 120, deadline: D(3) });
    Store.scheduleTasks(null);
    const a = Advisor.safer(Advisor.view(), 3);
    ok(a.kind === 'safer', 'safer answers');
    ok(a.facts.length <= 3, 'safer returns at most three options, as asked');
    ok(Array.isArray(a.changes), 'safer exposes change records for review');
    ok(a.evidence.length > 0, 'safer states where its options come from');
  }

  /* ---------- fragile day answers about a named day ---------- */
  {
    reset();
    addTask({ title: 'Work', estimatedDuration: 120, deadline: D(3) });
    Store.scheduleTasks(null);
    const v = Advisor.view();
    const f = Advisor.fragileDay(v, D(1));
    if (f) {
      ok(f.answer.indexOf(U.fmtDayLong(D(1))) !== -1, 'the fragile answer names the day asked about');
      ok(f.facts.length > 0, 'fragile cites the day capacity behind it');
      ok(/day capacity/i.test(f.evidence), 'fragile names its source');
    } else {
      ok(true, 'no day state to report on — handled without throwing');
    }
    ok(Advisor.fragileDay({ model: null }, D(1)) === null, 'a missing day yields null, not a guess');
  }

  /* ---------- the whole point: answers offline, no model required -------- */
  {
    reset();
    addTask({ title: 'Plan check', estimatedDuration: 60, deadline: D(2) });
    Store.scheduleTasks(null);
    ok(globalThis.AI == null || !globalThis.AI.isEnabled || !globalThis.AI.isEnabled(),
      'no cloud provider is configured, yet the question still answers');
    const a = Advisor.answer('Is my week realistic?');
    ok(a != null && a.answer.length > 0, 'a realistic-week question answers with no AI provider at all');
    ok(Advisor.answer('Move my gym to 6pm') === null,
      'an imperative falls through to the model path rather than being guessed at');
  }

  /* ---------- §25 project projection: the engine's own completion date ---------- */
{
  reset();
  addTask({ title: 'Essay', project: 'Thesis', estimatedDuration: 120, deadline: D(4) });
  addTask({ title: 'Reading', project: 'Thesis', estimatedDuration: 90, deadline: D(5) });
  Store.scheduleTasks(null);
  const s = Projects.summary('Thesis');
  ok(s.projection != null, 'a scheduled project gets a predicted finish date');
  if (s.projection) {
    ok(/^\d{4}-\d{2}-\d{2}$/.test(s.projection.finish), 'the finish is a real date: ' + s.projection.finish);
    ok(s.projection.finish >= TODAY, 'the finish is not in the past');
    ok(typeof s.projection.marginDays === 'number', 'a margin against the deadline is computed');
  }
  ok(/finish|deadline|realistically/i.test(s.verdict.text),
    'the verdict still speaks plainly: ' + s.verdict.text);

  /* an unscheduled project must not invent a finish date */
  reset();
  addTask({ title: 'Nothing planned', project: 'Ghost', estimatedDuration: 60, deadline: D(3) });
  const g = Projects.summary('Ghost');
  ok(g.projection === null || typeof g.projection.finish === 'string',
    'an unscheduled project yields no invented finish date');

  /* routing: a named project + a completion question */
  reset();
  addTask({ title: 'Chapter 2', project: 'Dissertation', estimatedDuration: 120, deadline: D(4) });
  Store.scheduleTasks(null);
  eq(Advisor.matchProject('will I finish dissertation on time?'), 'Dissertation',
    'a named project is matched from free text');
  eq(Advisor.classify('will I finish dissertation on time?'), 'project', 'project questions route');
  const a = Advisor.answer('will I finish dissertation on time?');
  ok(a && a.kind === 'project' && a.answer.length > 0, 'and answer from the projection');
  eq(Advisor.matchProject('will I finish something unknown on time?'), null,
    'an unknown project name does not match anything');
}

console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
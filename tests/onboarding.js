'use strict';
require('fake-indexeddb/auto');
/* Onboarding tests: node tests/onboarding.js — no network.
   Covers the first-run flow's state machine end to end (jsdom): first-run
   detection, 3–5 task enforcement before plan generation, duration
   clamping to normalizeTask's 5–600 range, deadlines only when provided,
   working hours written as minutes since midnight, real plan generation
   through Store.scheduleTasks + Store.monitorStatus, the completion
   marker flipping shouldRun() off, and the "every write goes through
   Store" contract (no direct event mutation). */

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  .replace(/<script src="js\/[^"]+"><\/script>\s*/g, '');

const vc = new VirtualConsole();
vc.on('jsdomError', () => { /* css parse noise etc. */ });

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

const window = dom.window, document = window.document;
for (const f of ['boot.js', 'credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'planning.js', 'analytics.js', 'learning.js',
                 'idb.js', 'holidays.js', 'store.js', 'ledger.js', 'recovery.js', 'monitor.js', 'nlp.js', 'ai.js', 'intent.js', 'subscriptions.js',
                 'ics.js', 'pressure.js', 'views.js', 'ui.js', 'ui-tasks.js', 'reminders.js',
                 'assistant.js', 'today.js', 'simulator.js', 'health.js', 'onboarding.js', 'app.js']) {
  window.eval(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'));
}

let pass = 0, fail = 0;
const eq = (a, e, label) => {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
};
const ok = (c, label) => { if (c) pass++; else { fail++; console.error(`✗ ${label}`); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const root = () => $('[data-onboarding="root"]');
const primary = () => root().querySelector('.modal-foot .btn.primary');
const fire = (el, type, opts = {}) => {
  const Ev = type.startsWith('key') ? window.KeyboardEvent : window.MouseEvent;
  el.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, ...opts }));
};

(async () => {
await sleep(200); // boot + IDB hydration

const U = window.U, Store = window.Store, Onboarding = window.Onboarding;

/* deterministic clock for the suite */
U.nowMin = () => 8 * 60;

/* "every write goes through Store": spy on every Store mutator so each
   store change during the flow is attributable to a public, user-triggered
   Store call. A direct mutation of Store.events()/Store.tasks() would land
   without bumping any counter. */
const calls = { addTask: 0, setSetting: 0, scheduleTasks: 0, addEvent: 0, updateEvent: 0, removeEvent: 0 };
for (const name of Object.keys(calls)) {
  const orig = Store[name].bind(Store);
  Store[name] = (...a) => { calls[name]++; return orig(...a); };
}
const snap = () => JSON.stringify(calls);

/* ---------------- A. shouldRun() ---------------- */

ok(Onboarding.shouldRun() === true, 'fresh empty store (boot sets firstRunDone only) is a first run');
{
  Store.addTask({ title: 'Pre-existing', estimatedDuration: 30 });
  ok(Onboarding.shouldRun() === false, 'existing task suppresses onboarding (never hijack a returning user)');
  Store.tx('sandbox', () => { Store.tasks().length = 0; });
}
{
  Store.addEvent({ calId: Store.cals()[0].id, title: 'Pre-existing event', date: U.today(), start: 600, end: 660 });
  ok(Onboarding.shouldRun() === false, 'existing event suppresses onboarding');
  Store.tx('sandbox', () => { Store.events().length = 0; });
}
Store.setSetting('onboardingDone', true);
ok(Onboarding.shouldRun() === false, 'shouldRun() is false once onboardingDone is set');
Store.setSetting('onboardingDone', false);
ok(Onboarding.shouldRun() === true, 'marker reset re-arms shouldRun() on an empty store');

/* ---------------- B. the flow ---------------- */

const before = snap();   // section A seeded store rows; from here on, deltas only
Onboarding.run();
ok(!!root(), 'run() opens the modal flow');
ok(root().closest('.modal').getAttribute('role') === 'dialog', 'flow is an aria dialog');
{
  const dots = root().querySelectorAll('[aria-label="Setup progress"] span[aria-hidden]');
  eq(dots.length, 5, 'step indicator lists every step');
  ok(root().querySelector('h2').textContent === 'Welcome to Solstice', 'step 1 is the pitch');
  ok(root().textContent.includes('Solstice automatically fits your tasks around your calendar and repairs your plan when the day changes.'),
    'pitch sentence shipped verbatim');
  ok(root().textContent.includes('Traditional calendars store your plan. Solstice helps your plan survive reality.'),
    'positioning line shipped verbatim');
}

/* Escape offers "Skip setup" and never closes behind the user's back */
fire(document.activeElement, 'keydown', { key: 'Escape' });
ok(!!root(), 'Escape does not close the flow directly');
ok(!!$('.modal.small') && $('.modal.small').textContent.includes('Skip setup'),
  'Escape offers a Skip setup confirm');
$('.modal.small .modal-foot .btn:not(.primary)').click();   // Cancel keeps the flow
ok(!!root(), 'canceling the skip keeps the flow open');
ok(Onboarding.shouldRun() === true, 'canceling the skip leaves shouldRun() armed');

/* step 2: optional calendar connect — the Skip button advances, nothing blocks */
primary().click();
ok(root().querySelector('h2').textContent === 'Connect your calendar (optional)', 'step 2 is the optional connect');
{
  const connect = root().querySelector('.btn.primary');
  ok(!!connect && connect.textContent === 'Connect a calendar', 'connect step offers the real sync UI button');
  ok(connect.getAttribute('aria-label') === 'Connect a calendar', 'connect button is labelled');
  ok(Onboarding.shouldRun() === true, 'connect step writes nothing to the store');
  [...root().querySelectorAll('.btn')].find(b => b.textContent === 'Skip for now').click();
}

/* step 3: working/studying hours → taskWindowStart/taskWindowEnd minutes */
ok(root().querySelector('h2').textContent === 'When do you work or study?', 'step 3 is working hours');
{
  const [startIn, endIn] = root().querySelectorAll('input[type="time"]');
  eq(startIn.value, U.toHHMM(Store.settings().taskWindowStart), 'start prefilled from current setting');
  eq(endIn.value, U.toHHMM(Store.settings().taskWindowEnd), 'end prefilled from current setting');
  const before = snap();
  endIn.value = startIn.value;
  primary().click();
  ok(!!root().querySelector('[role="alert"]').textContent.trim(), 'inverted hours are refused with an error');
  ok(snap() === before, 'refused hours write nothing to the store');
  startIn.value = '09:30';
  endIn.value = '18:45';
  fire(startIn, 'keydown', { key: 'Enter' });  // Enter advances from a field
}
ok(root().querySelector('h2').textContent === "What's on your plate?", 'Enter advances from a field to the task step');
eq(Store.settings().taskWindowStart, 9 * 60 + 30, 'taskWindowStart written as minutes since midnight');
eq(Store.settings().taskWindowEnd, 18 * 60 + 45, 'taskWindowEnd written as minutes since midnight');

/* step 4: 3–5 tasks in one compact repeating row form */
ok(!!$('.modal:not(.small)'), 'flow modal is full-width (not the small confirm)');
{
  const inputs = () => $$('.modal:not(.small) input[aria-label="Task title"]');
  eq(inputs().length, 3, 'the form starts with 3 task rows');
  const addBtn = [...root().querySelectorAll('.btn')].find(b => b.textContent.includes('Add another task'));
  const rm = () => $$('.modal:not(.small) button[aria-label="Remove this task row"]');

  /* enforcement BEFORE plan generation: no scheduleTasks may happen here */
  const before = snap();
  primary().click();   // 0 filled rows → rejected
  ok(!!root().querySelector('[role="alert"]').textContent.trim(), 'fewer than 3 tasks is refused before generation');
  ok(root().querySelector('h2').textContent === "What's on your plate?", 'refusal keeps us on the task step');
  ok(calls.scheduleTasks === 0, 'no plan generation happens before 3 tasks exist');
  ok(snap() === before, 'refusal performs no store writes');

  /* fill the three rows with wildly rough inputs */
  const titles = inputs();
  titles[0].value = 'Finish the lab report';
  titles[1].value = 'Read chapter 4';
  titles[2].value = 'Plan the group meeting';
  const dates = $$('.modal:not(.small) input[type="date"]');
  const durs = $$('.modal:not(.small) input[type="number"]');
  const prios = $$('.modal:not(.small) select');
  dates[0].value = U.addDays(U.today(), 3);     // only row 0 gets a deadline
  durs[0].value = '2';                          // below clamp
  durs[1].value = '10000';                      // above clamp
  durs[2].value = '90';
  prios[0].value = 'high';
  prios[1].value = 'low';
  prios[2].value = 'med';

  /* cap at 5 rows */
  addBtn.click(); addBtn.click(); addBtn.click();
  eq(inputs().length, 5, 'rows stop at 5');
  ok(addBtn.disabled === true, 'add is disabled at the 5-row cap');
  /* floor at 3 rows — drop the two empty trailing rows, not the filled ones */
  rm()[rm().length - 1].click(); rm()[rm().length - 1].click();
  eq(inputs().length, 3, 'rows cannot drop below 3');
  ok(rm()[0].disabled === true, 'remove is disabled at the 3-row floor');

  primary().click();   // 3 filled rows → accepted, plan step
}
ok(root().querySelector('h2').textContent === 'Your first plan', '3 filled tasks reach the plan step');

{
  const statusEl = root().querySelector('[data-plan-status]');
  ok(statusEl.textContent.includes('Building your plan'), 'brief building state shown first');
  ok(primary().disabled === true, 'Open Today is disabled while the plan builds');
  await sleep(1000);   // the build is a deliberate short beat

  /* the plan was generated by the real engine */
  const tasks = Store.tasks();
  eq(tasks.length, 3, 'exactly the 3 submitted tasks were created');
  eq(calls.addTask - JSON.parse(before).addTask, 3, 'every task went through Store.addTask');
  eq(calls.scheduleTasks - JSON.parse(before).scheduleTasks, 1, 'plan generated exactly once via Store.scheduleTasks');
  eq((calls.addEvent + calls.updateEvent + calls.removeEvent) -
     (JSON.parse(before).addEvent + JSON.parse(before).updateEvent + JSON.parse(before).removeEvent), 0,
     'no event was created or mutated in the flow');
  const byTitle = t => tasks.find(x => x.title === t);
  const withDl = byTitle('Finish the lab report');
  const noDl = byTitle('Read chapter 4');
  eq(withDl.deadline, U.addDays(U.today(), 3), 'deadline stored only when provided');
  eq(noDl.deadline, null, 'no deadline stored when the field was left empty');
  eq(withDl.estimatedDuration, 5, 'duration clamped up to normalizeTask minimum (5 min)');
  eq(noDl.estimatedDuration, 600, 'duration clamped down to normalizeTask maximum (600 min)');
  eq(byTitle('Plan the group meeting').estimatedDuration, 90, 'in-range duration kept as entered');
  eq(withDl.priority, 'high', 'importance high maps to priority high');
  eq(noDl.priority, 'low', 'importance low maps to priority low');
  const blocks = tasks.reduce((n, t) => n + (t.blocks ? t.blocks.length : 0), 0);
  ok(blocks > 0, 'scheduleTasks placed real blocks on the created tasks');

  /* monitorStatus really ran (its fingerprints land in the result copy) */
  const resultEl = root().querySelector('[data-plan-result]').textContent;
  ok(/Today is already watching a risk|No risks detected/.test(resultEl),
    'plan step runs Store.monitorStatus() and reports its analysis');
  ok(resultEl.includes('work block'), 'result names the placed blocks');

  /* honest uncertainty: when minutes remain unfitted the exact line ships */
  const unfitted = Store.tasks().reduce((n, t) => n + (t.unscheduled || 0), 0);
  if (unfitted > 0) {
    ok(resultEl.includes("some work doesn't fit yet — Solstice will keep repairing the plan"),
      'unfitted minutes surface the honest repair line');
    ok(resultEl.includes(`${unfitted} min of work doesn't fit yet.`), 'unfitted minutes are quantified');
  } else {
    ok(resultEl.includes('Everything fits within your working hours so far.'),
      'a fully fitted plan is reported honestly too');
  }
  ok(primary().disabled === false, 'Open Today enables once the plan is built');
}

/* ---------------- C. finish + completion marker ---------------- */

const beforeFinish = snap();
primary().click();
ok(!root(), 'Open Today closes the flow');
ok(window.Views.view() === 'today', 'landing surface is Today (Views.openToday())');
ok(Store.settings().onboardingDone === true, 'finishing sets the onboardingDone marker');
ok(Onboarding.shouldRun() === false, 'shouldRun() is false after the marker is set');
ok(calls.setSetting > 0 && snap() !== beforeFinish, 'the completion marker is persisted through Store');
Onboarding.run();
ok(!root(), 'run() is a no-op once the flow has completed');

/* ---------------- D. skip path + Store-only writes ---------------- */

Store.setSetting('onboardingDone', false);
Store.tx('sandbox', () => { Store.tasks().length = 0; Store.events().length = 0; });
ok(Onboarding.shouldRun() === true, 'store reset re-arms onboarding for the skip test');
Onboarding.run();
fire(document.activeElement, 'keydown', { key: 'Escape' });
$('.modal.small .modal-foot .btn.primary').click();   // confirm "Skip setup"
ok(!root(), 'Skip setup closes the flow');
ok(Store.settings().onboardingDone === true, 'Skip setup sets the completion marker (never trap the user)');
ok(Store.tasks().length === 0 && Store.events().length === 0, 'skipping creates no tasks and no events');

/* structural guard: the module never mutates the store's collections
   directly (Store.events()/Store.tasks() rows). Local UI arrays are fine. */
{
  const src = fs.readFileSync(path.join(ROOT, 'js', 'onboarding.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok(!/Store\.(events|tasks)\(\)[^\n;]*\.(push|splice)\b/.test(src) &&
     !/Store\.(events|tasks)\(\)[^\n;]*\.length\s*=\s*0/.test(src),
    'onboarding.js never mutates Store collections directly');
  ok(/Store\.(setSetting|addTask|scheduleTasks)\b/.test(src), 'onboarding.js writes only via Store APIs');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

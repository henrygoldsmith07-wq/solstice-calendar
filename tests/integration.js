'use strict';
/* DOM integration test: node tests/integration.js
   Boots the real app inside jsdom (modules evaluated in page order),
   then drives clicks / input / keyboard / pointer-drag events and
   asserts resulting app state. */

require('fake-indexeddb/auto');

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  .replace(/<script src="js\/[^"]+"><\/script>\s*/g, '');

const vc = new VirtualConsole();
vc.on('jsdomError', () => { /* css parse noise etc. */ });
vc.on('error', (...a) => console.error('[page error]', ...a));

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
/* boot.js first, in page order: it installs the window.__error collector that
   jsdom no longer runs for us, because the inline script it replaced is now a
   file (so the Content-Security-Policy can forbid inline script outright). */
for (const f of ['boot.js', 'credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'planning.js', 'analytics.js', 'learning.js',
                 'idb.js', 'holidays.js', 'store.js', 'ledger.js', 'recovery.js', 'monitor.js', 'nlp.js', 'ai.js', 'intent.js', 'subscriptions.js',
                 'ics.js', 'pressure.js', 'views.js', 'ui.js', 'ui-tasks.js', 'reminders.js',
                 'assistant.js', 'today.js', 'onboarding.js', 'app.js']) {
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
const fire = (el, type, opts = {}) => {
  const Ev = type.startsWith('key') ? window.KeyboardEvent : window.MouseEvent;
  el.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, ...opts }));
};

(async () => {
  await sleep(200); // boot + IDB hydration

  const U = window.U, Store = window.Store;
  const Views = window.Views, UI = window.UI, ICS = window.ICS;

  /* seed events so views have content. Stable ids let later assertions target a
     specific event by identity instead of relying on DOM order. */
  const cal0 = Store.cals()[0].id;
  function mk(o) {    const ev = Object.assign({
      id: U.uid(), uid: U.uid(), calId: cal0, title: '', location: '', notes: '',
      enddate: null, start: null, end: null, recur: null, exdates: [], overrides: {},
      reminder: null
    }, o);
    ev.uid = ev.uid || ev.id;
    ev.created = ev.updated = Date.now();
    Store.events().push(Store.normalize(ev));
    return ev;
  }

  const ws0 = U.startOfWeek(U.today(), 0);
  mk({ id: 'ev-standup', title: 'Team standup', date: U.addDays(ws0, 1), start: 555, end: 570,
       recur: { freq: 'W', interval: 1, byday: ['MO','TU','WE','TH','FR'] }, reminder: 5 });
  mk({ id: 'ev-design', title: 'Design review', date: U.addDays(ws0, 3), start: 600, end: 660 });
  mk({ id: 'ev-camping', title: 'Camping trip', date: U.addDays(ws0, 5), enddate: U.addDays(ws0, 6), start: null, end: null });

  /* ---------- A. boot ---------- */
  ok(!window.__errors.length, 'no boot errors: ' + window.__errors.join('; '));
  eq(document.documentElement.dataset.appReady, 'true', 'boot publishes an explicit ready contract');
  // first run lands on Today (the home / execution surface)
  ok(!!$('.today'), 'first-run default view is Today');
  ok(!!$('.today-robust'), 'Today shows the robustness meter on boot');
  Views.setView('week'); Views.render();
  ok($$('#view .evt').length > 0, 'week view renders event blocks');
  ok($$('.bar').length > 0, 'all-day banner rendered');
  ok($$('.minical-day').length >= 35, 'mini calendar rendered');
  ok(!!$('.m-nav') && !!$('#fab-plus') && !!$('#btn-search-toggle'),
    'mobile chrome present (hidden on desktop via CSS)');
  ok($$('#cal-list .cal-row').length >= 4, 'calendar list rendered');
  ok($$('#upcoming button').length > 0, 'up-next list rendered');
  /* Derive the expected week range from the view's own anchor instead of
     hard-coding a month: a literal month name made this assertion silently
     wrong for ~10 months of the year. Asserting exact equality against
     U.fmtRange is strictly stronger than accepting either the long or the
     abbreviated month form, and using the rendered anchor (not U.today())
     keeps it correct after the view has been navigated. */
  {
    const ws = U.startOfWeek(Views.anchor(), Store.settings().weekStart);
    eq($('#view-title').textContent, U.fmtRange(ws, U.addDays(ws, 6)),
      'week title matches the rendered anchor week');
  }

  /* ---------- B. view switching ---------- */
  $$('#view-switch button').find(b => b.textContent === 'Month').click();
  ok($$('.mcell').length >= 35, 'month view cells');
  $$('#view-switch button').find(b => b.textContent === 'Year').click();
  ok($$('.ymonth').length === 12, 'year view has 12 months');
  $$('#view-switch button').find(b => b.textContent === 'Agenda').click();
  ok($$('.ag-item').length > 0, 'agenda items rendered');
  $$('#view-switch button').find(b => b.textContent === 'Week').click();
  ok($$('#view .evt').length > 0, 'back to week view');

  /* ---------- C. quick add ---------- */
  const qa = $('#qa-input');
  qa.value = 'Board review tomorrow 2-3pm @ War Room';
  fire(qa, 'input');
  await sleep(50);
  ok(!$('#qa-preview').hidden, 'quick-add preview visible');
  fire(qa, 'keydown', { key: 'Enter' });
  await sleep(50);
  ok(!!Store.events().find(e => e.title === 'Board review'), 'quick-add created event');
  ok(qa.value === '', 'quick-add input cleared');
  ok($$('.toast').length > 0, 'toast shown after quick add');

  const taskCount0 = Store.tasks().length;
  qa.value = 'task Deep work 120m min 30m max 60m';
  fire(qa, 'input');
  await sleep(120);
  ok(!$('#qa-preview').hidden, 'task quick-add preview visible');
  fire(qa, 'keydown', { key: 'Enter' });
  await sleep(120);
  const quickTask = Store.tasks()[taskCount0];
  ok(Store.tasks().length === taskCount0 + 1 && !!quickTask, 'task quick-add created exactly one task');
  if (quickTask) {
    eq([quickTask.minimumBlock, quickTask.maximumBlock], [30, 60],
      'task quick-add persists parsed minimum/maximum block constraints');
  }

  const taskCount1 = Store.tasks().length;
  qa.value = 'task Default block task 80m';
  fire(qa, 'input');
  await sleep(120);
  fire(qa, 'keydown', { key: 'Enter' });
  await sleep(120);
  const defaultTask = Store.tasks()[taskCount1];
  ok(Store.tasks().length === taskCount1 + 1 && !!defaultTask,
    'default task quick-add created exactly one task');
  if (defaultTask) {
    eq([defaultTask.minimumBlock, defaultTask.maximumBlock], [25, 80],
      'task quick-add without explicit maximum uses estimated duration');
  }

  /* ---------- C2. read-only quick-add intent ---------- */
  {
    const AI = window.AI;
    const tomorrow = U.addDays(U.today(), 1);
    mk({ title: 'Early tomorrow fixture', date: tomorrow, start: 480, end: 540 });
    const beforeCount = Store.events().length;
    AI.setMode('openrouter');
    AI.setKey('openrouter', 'k');
    AI.clearClassifyCache();
    AI._setFetch(async () => ({
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content:
        JSON.stringify({ intent: 'query-calendar', confidence: 0.98 }) } }] })
    }));
    qa.value = 'What am I doing tomorrow?';
    fire(qa, 'keydown', { key: 'Enter' });
    await sleep(100);
    eq(Store.events().length, beforeCount,
      'read-only calendar query never creates an accidental all-day event');
    ok(!!$('.modal') && $('.modal h2').textContent.trim() === 'Answer',
      'read-only intent opens an answer modal');
    ok($('.modal').textContent.includes('Early tomorrow fixture'),
      'whole-day calendar answer includes early-morning events');
    ok(!$$('.modal .modal-foot button').some(b => /^Apply/.test(b.textContent.trim())),
      'answer modal has no Apply action');
    const closeAnswer = $$('.modal .modal-foot button').find(b => b.textContent.trim() === 'Close');
    ok(!!closeAnswer, 'answer modal exposes Close instead of proposal controls');
    if (closeAnswer) { closeAnswer.click(); await sleep(20); }
    AI.setMode('local');
    AI.clearClassifyCache();
  }

  /* ---------- D. create via modal ---------- */
  $('#btn-create').click();
  ok(!!$('.modal'), 'create modal opened');
  ok(!!$('.modal input[list="solstice-tz-list"]'), 'editor exposes timezone selector');
  const titleIn = $('.modal input[type="text"]');
  titleIn.value = 'Modal made event';
  fire(titleIn, 'input');
  $$('.modal .modal-foot .btn').find(b => b.textContent === 'Create').click();
  await sleep(50);
  ok(!!Store.events().find(e => e.title === 'Modal made event'), 'modal create saved');
  ok(!$('.modal'), 'modal closed after save');

  /* ---------- E. popover + delete single occurrence ---------- */
  Views.setView('week'); Views.goToday();
  $$('.toast').forEach(t => t.remove());
  /* Target the seeded event by identity. Selecting the first `.evt` was unsafe:
     scheduled tasks render with the same class and their click opens the TASK
     popover, which never populates the normal event UI.currentOcc. The data-key
     attribute is the stable semantic identity for a rendered occurrence. */
  const evtBlock = id => $$('#view .evt').find(b => b.dataset.key.startsWith(id + '|'));
  const openBlock = async id => {
    const b = evtBlock(id);
    if (!b) return null;
    fire(b, 'pointerdown', { button: 0, clientX: 10, clientY: 10 });
    fire(window, 'pointerup', { clientX: 10, clientY: 10 });
    await sleep(30);
    return b;
  };
  ok($$('#view .evt').length > 0, 'week has blocks for popover test');
  ok(!!evtBlock('ev-design'), 'seeded non-recurring event rendered as a block');
  await openBlock('ev-design');
  ok(!!$('.pop'), 'popover opened on click');
  {
    const occ = UI.currentOcc;
    ok(!!occ, 'popover tracks occurrence');
    ok(!!occ && occ.id === 'ev-design' && !occ.isTask,
      'popover opened the intended event, not a scheduled task', occ && occ.key);
    if (occ && !occ.isTask) {
      const delBtn = $$('.pop-actions button').find(b => b.textContent === 'Delete');
      ok(!!delBtn, 'popover offers Delete');
      delBtn.click(); await sleep(30);
      ok(!Store.findEvent(occ.id), 'non-recurring deleted');
      // undo via labelled toast button
      const undoBtn = $$('.toast button').find(b => b.textContent === 'Undo');
      ok(!!undoBtn, 'undo affordance offered for the delete');
      if (undoBtn) { undoBtn.click(); await sleep(30); }
      ok(!!Store.findEvent('ev-design'), 'undo restores the deleted event');
    }
  }
  $$('.toast').forEach(t => t.remove());

  /* recurring occurrence: deleting one instance must add an exdate, not remove
     the whole series. Uses its own seeded identity. */
  await openBlock('ev-standup');
  {
    const occ = UI.currentOcc;
    ok(!!occ && occ.isRec && occ.id === 'ev-standup',
      'recurring popover tracks the series occurrence', occ && occ.key);
    if (occ && occ.isRec) {
      const delBtn = $$('.pop-actions button').find(b => b.textContent === 'Delete');
      delBtn.click(); await sleep(30);
      const thisBtn = $$('.scope-opts button').find(b => b.dataset.scope === 'this');
      ok(!!thisBtn, 'scope dialog opened with This event');
      thisBtn.click(); await sleep(30);
      const ev2 = Store.findEvent(occ.id);
      ok(!!ev2 && ev2.exdates.includes(occ.baseDate), 'exdate added for deleted occurrence');
      ok(!!ev2, 'series itself survives single-occurrence delete');
    }
  }
  $$('.toast').forEach(t => t.remove());

  /* ---------- F. drag & drop ---------- */
  Store.events().length = 0;
  const wk0 = U.startOfWeek(U.today(), 0);
  Store.events().push(Store.normalize({
    id: 'sing1', uid: 'sing1', calId: cal0, title: 'Single',
    date: U.addDays(wk0, 2), start: 600, end: 660,
    recur: null, exdates: [], overrides: {}
  }));
  Store.events().push(Store.normalize({
    id: 'drag1', uid: 'drag1', calId: cal0, title: 'DragMe',
    date: U.addDays(wk0, -7), start: 555, end: 585,
    recur: { freq: 'W', interval: 1, byday: ['SU'] }, exdates: [], overrides: {}
  }));
  Views.goTo(wk0); Views.setView('week');

  const proto = window.HTMLElement.prototype;
  proto.getBoundingClientRect = function () {
    if (this.classList && this.classList.contains('gv-cols')) {
      return { top: 200, left: 100, width: 980, height: 24 * 48, right: 1080, bottom: 200 + 24 * 48 };
    }
    return { top: 0, left: 0, width: 100, height: 20, right: 100, bottom: 20 };
  };

  const singBlock = $$('#view .evt').find(b => b.dataset.key.startsWith('sing1'));
  ok(!!singBlock, 'single event block rendered for drag');
  if (singBlock) {
    const startX = 100 + 2.5 * (980 / 7);
    const startY = 200 + (600 / 60) * 48;
    const endX = 100 + 4.5 * (980 / 7);
    const endY = 200 + (780 / 60) * 48;
    fire(singBlock, 'pointerdown', { button: 0, clientX: startX, clientY: startY });
    fire(window, 'pointermove', { clientX: endX, clientY: endY });
    fire(window, 'pointerup', { clientX: endX, clientY: endY });
    await sleep(30);
    const now = () => Store.events().find(e => e.id === 'sing1') || {};
    eq([now().date, now().start], [U.addDays(wk0, 4), 780], 'drag moved to Thursday 13:00');
    Store.undo(); await sleep(30);
    eq([now().date, now().start], [U.addDays(wk0, 2), 600], 'undo restored drag');
  }

  /* ---------- G. search ---------- */
  const qi = $('#q-input');
  qi.value = 'DragMe';
  fire(qi, 'input');
  await sleep(300);
  ok($$('.q-row').length >= 1, 'search found DragMe');
  qi.value = ''; fire(qi, 'input'); await sleep(250);
  ok($('#q-results').hidden, 'search panel hides on clear');

  /* ---------- H. theme ---------- */
  const themeBefore = document.documentElement.dataset.theme;
  $('#btn-theme').click();
  ok(document.documentElement.dataset.theme !== themeBefore, 'theme toggled');

  /* ---------- I. ICS export ---------- */
  const ics = ICS.exportString('test');
  ok(ics.startsWith('BEGIN:VCALENDAR'), 'ics export header');
  ok(ics.split('\r\n').every(l => l.length <= 75), 'ics folding');

  /* ---------- J. Today execution surface + Start ---------- */
  const U2 = window.U, Store2 = window.Store;
  // Isolate Today execution from tasks created by the quick-add tests above.
  for (const task of Store2.tasks().slice()) Store2.removeTask(task.id);
  ok($('#btn-simulator .sim-launch-label') && $('#btn-simulator .sim-launch-label').textContent.trim() === 'Robustness',
    'simulator launch button relabelled to Robustness');
  const tmrw = U2.addDays(U2.today(), 1);
  const dtask = Store2.addTask({ title: 'Study session', project: 'Study', estimatedDuration: 60, minimumBlock: 60, deadline: U2.addDays(U2.today(), 3) });
  Store2.scheduleTasks([dtask.id]);
  const b0 = Store2.findTask(dtask.id).blocks[0];
  Store2.applyChanges([{ kind: 'move', taskId: dtask.id, idx: 0,
    from: { date: b0.date, start: b0.start, end: b0.end }, to: { date: tmrw, start: 540, end: 600 } }]);
  window.Views.setView('today'); window.Views.render();
  await sleep(30);
  ok(!!$('.today'), 'Today surface rendered');
  const scoreTxt = $('.today-robust .tr-score b') ? +$('.today-robust .tr-score b').textContent : NaN;
  ok(scoreTxt >= 0 && scoreTxt <= 100, 'Today shows a 0-100 robustness score');
  ok(/not a probability|On-time success/i.test($('.today-robust .tr-meta').textContent),
    'Today frames the number honestly (index vs calibrated probability)');
  ok($('.today-next .tn-title') && $('.today-next .tn-title').textContent === 'Study session',
    'Today surfaces the next task');
  ok(!!$('.today-next .tn-start'), 'Today offers a Start action');
  $('.today-next .tn-start').click(); await sleep(20);
  ok(Store2.findTask(dtask.id).blocks[0].active === true, 'Start begins a measured session');
  // running session offers Pause + Finish (+ Skip)
  const btnTexts = () => $$('.today-next .tn-controls .btn').map(b => b.textContent.trim());
  ok(btnTexts().includes('Pause'), 'running session shows Pause');
  ok(btnTexts().includes('Finish'), 'running session shows Finish');
  ok(btnTexts().includes('Skip'), 'session shows Skip');
  ok(!!$('.today-eod'), 'end-of-day review is present');
  // Pause → shows Resume
  $$('.today-next .tn-controls .btn').find(b => b.textContent.trim() === 'Pause').click(); await sleep(20);
  ok(Store2.sessionState(dtask.id, 0).running === false, 'Pause stops the clock');
  ok($$('.today-next .tn-controls .btn').map(b => b.textContent.trim()).includes('Resume'), 'paused session shows Resume');
  // Skip opens a reason chooser and returns the minutes to the plan
  $$('.today-next .tn-controls .btn').find(b => b.textContent.trim() === 'Skip').click(); await sleep(20);
  const skipBtn = $$('.skip-btn');
  ok(skipBtn.length >= 2, 'Skip asks for a reason (no fabricated time)');
  if (skipBtn.length) { skipBtn[0].click(); await sleep(20); }
  ok(Store2.findTask(dtask.id).skipReason || Store2.findTask(dtask.id).blocks.length === 0,
    'Skip unschedules the session and records a reason');
  // existing calendar views preserved
  window.Views.setView('week'); window.Views.render();
  ok($$('#view .evt').length >= 0 && !!$('.gv-cols'), 'week calendar view still renders after Today');

  /* ---------- K. no literal "null" text from nullable children ---------- */
  {
    /* Today timeline rows: a task block that is upcoming and not active used
       to append two null children via native append(), rendering "nullnull". */
    const t2 = Store2.addTask({ title: 'Timeline row', estimatedDuration: 30, minimumBlock: 30, deadline: U2.addDays(U2.today(), 2) });
    const task2 = Store2.findTask(t2.id);
    task2.blocks = [{ date: U2.today(), start: 1380, end: 1440, done: false }];
    window.Views.setView('today'); window.Views.render();
    await sleep(30);
    const rows = $$('.ttl-item');
    ok(rows.length >= 1, 'Today timeline renders a row for an upcoming task block');
    ok(rows.every(r => !/\bnull\b/.test(r.textContent)), 'Today timeline rows contain no literal "null" text');
    ok(rows.some(r => r.textContent.includes('Timeline row')), 'Today timeline row names the task');
    ok(rows.every(r => r.querySelector('.ttl-title') && r.querySelector('.ttl-time')), 'Today timeline row keeps its title and time cells');

    /* Event editor: switching Ends back to Never used to replaceChildren(null)
       → a literal "null" text node in the Ends amount field. */
    $('#btn-create').click();
    await sleep(20);
    const modal = $('.modal');
    ok(!!modal, 'create modal opened for repeat-ends check');
    if (modal) {
      const selects = $$('.modal select');
      const recSel = selects.find(s => [...s.options].some(o => o.value === 'custom'));
      ok(!!recSel, 'repeat recipe select present');
      if (recSel) {
        recSel.value = 'custom'; fire(recSel, 'change'); await sleep(10);
        const endsSel = selects.find(s => [...s.options].some(o => o.value === 'never') && [...s.options].some(o => o.value === 'until'));
        ok(!!endsSel, 'Ends select present in custom repeat panel');
        if (endsSel) {
          endsSel.value = 'count'; fire(endsSel, 'change'); await sleep(10);
          endsSel.value = 'never'; fire(endsSel, 'change'); await sleep(10);
          const panel = endsSel.closest('.frow');
          const endsField = panel && panel.children[2];
          ok(!!endsField && !/\bnull\b/.test(endsField.textContent), 'Ends amount field shows no literal "null" text when set back to Never');
          ok(!!endsField && endsField.querySelectorAll('input').length === 0, 'Ends amount field holds no input when Never is selected');
        }
      }
      const cancel = $$('.modal .modal-foot .btn').find(b => b.textContent.trim() === 'Cancel');
      if (cancel) { cancel.click(); await sleep(20); }
    }
  }

  /* ---------- M. onboarding: the blocker question, its payoff, the hours clamp ---------- */
  {
    Store.setSetting('onboardingDone', false);
    window.Onboarding.start();
    await sleep(30);
    eq($('.ob-title').textContent, 'What are you planning for?', 'onboarding opens on the goal question, not a sales screen');
    eq($$('.ob-dot').length, 7, 'onboarding progress shows every screen');
    eq($$('.ob-choice').length, 4, 'the goal question offers four answers');
    $$('.ob-choice')[0].click();
    await sleep(20);
    eq($('.ob-title').textContent, 'What is getting in the way?', 'the blocker question follows the goal question');
    eq($$('.ob-choice').length, 4, 'the blocker question offers four answers');
    $$('.ob-choice')[0].click();
    await sleep(20);
    eq($('.ob-title').textContent, 'Here is how Solstice handles it', 'the answer opens its payoff screen');
    ok(/re-plans/.test($('.ob-sub').textContent), 'the payoff names the feature that answers the answer');
    eq($$('.ob-peek-row').length, 3, 'the payoff previews the product');
    $$('.ob-nav .btn.primary').pop().click();
    await sleep(20);
    eq($('.ob-title').textContent, 'Bring your calendar (optional)', 'the payoff continues into the calendar step');
    $$('.ob-nav .btn.primary').pop().click();
    await sleep(20);
    ok(/When do you usually work/.test($('.ob-title').textContent), 'the hours step follows the calendar step');
    const hrSelects = $$('.ob-hours select');
    hrSelects[0].value = String(21 * 60); fire(hrSelects[0], 'change'); await sleep(10);
    eq(hrSelects[1].value, String(23 * 60), 'a late start keeps the end select on a real option');
    ok([...hrSelects[1].options].some(o => o.value === hrSelects[1].value), 'the end select shows a matching option');
    ok([...hrSelects[0].options].every(o => +o.value <= 22 * 60), 'the From select stops an hour before the day ends so the window cannot be empty');
    hrSelects[0].value = String(9 * 60); fire(hrSelects[0], 'change'); await sleep(10);
    hrSelects[1].value = String(9 * 60 + 30); fire(hrSelects[1], 'change'); await sleep(10);
    eq(hrSelects[1].value, String(10 * 60), 'the To select mirrors the clamped value instead of showing a shorter window');
    hrSelects[0].value = String(21 * 60); fire(hrSelects[0], 'change'); await sleep(10);
    $$('.ob-nav .btn.primary').pop().click();
    await sleep(20);
    eq($('.ob-title').textContent, 'What needs doing?', 'the tasks step follows the hours step');
    $('.ob-add input[type="text"]').value = 'Onboarding essay';
    $$('.ob-add .btn').pop().click();
    await sleep(20);
    eq($$('.ob-task-row').length, 1, 'a task can be added during onboarding');
    const planBtn = $$('.ob-nav .btn.primary').pop();
    ok(/Plan 1 task/.test(planBtn.textContent), 'the plan button names the task count');
    planBtn.click();
    await sleep(40);
    eq($('.ob-title').textContent, 'Your first plan is ready', 'onboarding ends on the generated plan');
    $$('.ob-nav .btn.primary').pop().click();
    await sleep(40);
    eq(Store.settings().onboardingDone, true, 'finishing onboarding marks it done');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

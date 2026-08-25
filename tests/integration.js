'use strict';
/* DOM integration test: node tests/integration.js
   Boots the real app inside jsdom (modules evaluated in page order),
   then drives clicks / input / keyboard / pointer-drag events and
   asserts resulting app state. */

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
  .replace(/<script src="js\/[^"]+"><\/script>\s*/g, ''); // we eval modules ourselves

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
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'idb.js', 'store.js', 'nlp.js', 'ai.js', 'subscriptions.js', 'ics.js', 'views.js', 'ui.js', 'app.js']) {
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
  await sleep(100);

  /* ---------- A. boot ---------- */
  ok(!window.__errors.length, 'no boot errors: ' + window.__errors.join('; '));
  ok($$('#view .evt').length > 0, 'week view renders event blocks');
  ok($$('.bar').length > 0, 'all-day banner rendered');
  ok($$('.minical-day').length >= 35, 'mini calendar rendered');
  ok(!!$('.m-nav') && !!$('#fab-plus') && !!$('#btn-search-toggle'),
    'mobile chrome present (hidden on desktop via CSS)');
  ok($$('#cal-list .cal-row').length === 5, 'calendar list has 5 rows (3 + Holidays + Tasks)');
  ok($$('#upcoming button').length > 0, 'up-next list rendered');
  ok(/August 2026|August \d+/.test($('#view-title').textContent), 'title shows August');

  /* ---------- B. view switching ---------- */
  $$('#view-switch button').find(b => b.textContent === 'Month').click();
  ok($$('.mcell').length >= 35, 'month view cells');
  ok($$('.chip').length + $$('.mo-bar').length > 0, 'month chips/bars rendered');
  $$('#view-switch button').find(b => b.textContent === 'Year').click();
  eq($$('.ymonth').length, 12, 'year view has 12 months');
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
  ok(/Tomorrow 2pm – 3pm/.test($('#qa-preview').textContent), 'preview summary correct');
  fire(qa, 'keydown', { key: 'Enter' });
  await sleep(50);
  const br = window.Store.events().find(e => e.title === 'Board review');
  ok(!!br, 'quick add created event');
  if (br) eq([br.date, br.start, br.end, br.location],
    [window.U.addDays(window.U.today(), 1), 840, 900, 'War Room'], 'quick add fields');
  ok(qa.value === '', 'quick add input cleared');
  ok($$('.toast').length > 0, 'toast shown after quick add');

  /* ---------- D. create via modal ---------- */
  $('#btn-create').click();
  ok($('.modal'), 'create modal opened');
  const titleIn = $('.modal input[type="text"]');
  ok(!!titleIn, 'modal has title input');
  ok(!!$('.modal input[list="solstice-tz-list"]'), 'editor exposes timezone selector');
  titleIn.value = 'Modal made event';
  fire(titleIn, 'input');
  $$('.modal .modal-foot .btn').find(b => b.textContent === 'Create').click();
  await sleep(50);
  const mm = window.Store.events().find(e => e.title === 'Modal made event');
  ok(!!mm, 'modal create saved');
  ok(!$('.modal'), 'modal closed after save');

  /* ---------- E. popover + delete single occurrence ---------- */
  window.Views.setView('week');
  window.Views.goToday();
  $$('.toast').forEach(t => t.remove()); // stale toasts would steal the Undo click
  const weekEvts = () => $$('#view .evt');
  ok(weekEvts().length > 0, 'week has blocks for popover test');
  const block = weekEvts()[0];
  const occKey = block.dataset.key;
  fire(block, 'pointerdown', { button: 0, clientX: 10, clientY: 10 });
  fire(window, 'pointerup', { clientX: 10, clientY: 10 });
  await sleep(30);
  ok(!!$('.pop'), 'event popover opened on click');
  ok($('.pop .pop-title'), 'popover shows title');
  const occ = window.UI.currentOcc;
  ok(!!occ, 'popover tracks occurrence');
  if (occ && occ.isRec) {
    // recurring → Delete → scope dialog → This event
    $$('.pop-actions button').find(b => b.textContent === 'Delete').click();
    await sleep(30);
    const thisBtn = $$('.scope-opts button').find(b => b.dataset.scope === 'this');
    ok(!!thisBtn, 'scope dialog opened with This event');
    const ev = window.Store.findEvent(occ.id);
    thisBtn.click();
    await sleep(30);
    ok(ev.exdates.includes(occ.baseDate), 'exdate added for deleted occurrence');
    ok(!$$('.pop').length, 'popover closed');
  } else if (occ) {
    $$('.pop-actions button').find(b => b.textContent === 'Delete').click();
    await sleep(30);
    ok(!window.Store.findEvent(occ.id), 'non-recurring event deleted');
    ok($$('.toast').length > 0, 'delete toast with undo');
    // select by label, not index: any toast raised between the clear above and
    // here would otherwise put its own action button first
    const undoBtn = $$('.toast button').find(b => b.textContent === 'Undo');
    undoBtn && undoBtn.click();
    ok(!!window.Store.findEvent(occ.id), 'undo restored event');
  }

  /* ---------- F. drag & drop: move occurrence to another day ---------- */
  $$('.toast').forEach(t => t.remove()); // clear stale toasts
  window.Store.events().length = 0; // clean slate for geometry test
  const calId = window.Store.cals()[0].id;
  const wk0 = window.U.startOfWeek(window.U.today(), 0);
  window.Store.events().push(window.Store.normalize({
    id: 'sing1', uid: 'sing1', calId, title: 'Single',
    date: window.U.addDays(wk0, 2), start: 600, end: 660,
    recur: null, exdates: [], overrides: {}
  }));
  // weekly Sunday series starting the PREVIOUS week → this week's occurrence
  // is a non-base slot, so dragging it must open the scope dialog
  window.Store.events().push(window.Store.normalize({
    id: 'drag1', uid: 'drag1', calId, title: 'DragMe',
    date: window.U.addDays(wk0, -7), start: 555, end: 585,
    recur: { freq: 'W', interval: 1, byday: ['SU'] }, exdates: [], overrides: {}
  }));
  window.Views.goTo(wk0);
  window.Views.setView('week');

  // deterministic geometry: .gv-cols at (100,200), 980px wide, hour height 48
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
    const startX = 100 + 2.5 * (980 / 7);           // Wednesday column center-ish (idx 2)
    const startY = 200 + (600 / 60) * 48;           // exactly at block top (10:00)
    const endX = 100 + 4.5 * (980 / 7);             // drop on Thursday (idx 4)
    const endY = 200 + (780 / 60) * 48;             // 13:00
    fire(singBlock, 'pointerdown', { button: 0, clientX: startX, clientY: startY });
    fire(window, 'pointermove', { clientX: endX, clientY: endY });
    fire(window, 'pointerup', { clientX: endX, clientY: endY });
    await sleep(30);
    const now = () => window.Store.events().find(e => e.id === 'sing1') || {};
    eq([now().date, now().start], [window.U.addDays(wk0, 4), 780], 'drag moved event to Thursday 13:00');
    ok(!$('.drag-ghost'), 'drag ghost removed');
    ok(!$('.drag-time-chip'), 'time chip removed');
    window.Store.undo();
    await sleep(30);
    eq([now().date, now().start], [window.U.addDays(wk0, 2), 600], 'undo restored drag');
  }

  /* recurring occurrence drag → scope dialog → override */
  const recBlock = $$('#view .evt').find(b => b.dataset.key.startsWith('drag1'));
  ok(!!recBlock, 'recurring block rendered');
  if (recBlock) {
    fire(recBlock, 'pointerdown', { button: 0, clientX: 100 + 0.5 * (980 / 7), clientY: 200 + (555 / 60) * 48 + 5 });
    fire(window, 'pointermove', { clientX: 100 + 1.5 * (980 / 7), clientY: 200 + (600 / 60) * 48 });
    fire(window, 'pointerup', { clientX: 100 + 1.5 * (980 / 7), clientY: 200 + (600 / 60) * 48 });
    await sleep(30);
    const thisBtn = $$('.scope-opts button').find(b => b.dataset.scope === 'this');
    ok(!!thisBtn, 'scope dialog for recurring drag');
    if (thisBtn) {
      const ev = window.Store.findEvent('drag1');
      thisBtn.click();
      await sleep(30);
      ok(ev.overrides && ev.overrides[wk0], 'override stored for slot ' + wk0);
      eq(ev.overrides[wk0].start, 600, 'override time 10:00');
      eq(ev.overrides[wk0].date, window.U.addDays(wk0, 1), 'override moved to Monday');
    }
  }

  /* ---------- G. search ---------- */
  const qi = $('#q-input');
  qi.value = 'DragMe';
  fire(qi, 'input');
  await sleep(300); // debounce
  ok($$('.q-row').length >= 1, 'search found DragMe');
  ok(/DragMe/.test($('.q-row .q-title').innerHTML), 'search row shows title');
  qi.value = 'zzz-nothing-xyz';
  fire(qi, 'input');
  await sleep(300);
  ok($('.q-empty'), 'search empty state');
  qi.value = '';
  fire(qi, 'input');
  await sleep(250);
  ok($('#q-results').hidden, 'search panel hides on clear');

  /* ---------- H. theme ---------- */
  const before = document.documentElement.dataset.theme;
  $('#btn-theme').click();
  const after = document.documentElement.dataset.theme;
  ok(before !== after, `theme toggled ${before} → ${after}`);
  eq(window.Store.settings().theme, after, 'theme persisted in settings');

  /* ---------- I. calendar visibility ---------- */
  window.Views.setView('week');
  const withAll = $$('#view .evt').length;
  const workDot = $$('#cal-list .cal-row')[0].querySelector('.cal-dot');
  workDot.click();
  await sleep(30);
  const without = $$('#view .evt').length;
  ok(without < withAll, `toggling calendar hides events (${withAll} → ${without})`);
  workDot.click();
  await sleep(30);
  eq($$('#view .evt').length, withAll, 'toggling back restores events');

  /* ---------- K. edit modal on occurrence + save 'this' ---------- */
  // deterministic target: the restored 'Single' event (non-recurring → Save closes directly)
  const anyBlock = $$('#view .evt').find(b => b.dataset.key.startsWith('sing1')) || $$('#view .evt')[0];
  if (anyBlock) {
    fire(anyBlock, 'pointerdown', { button: 0, clientX: 5, clientY: 5 });
    fire(window, 'pointerup', { clientX: 5, clientY: 5 });
    await sleep(30);
    const editBtn = $$('.pop-actions button').find(b => b.textContent === 'Edit');
    ok(!!editBtn, 'popover has Edit');
    editBtn.click();
    await sleep(30);
    ok($('.modal'), 'edit modal opened from popover');
    const t = $('.modal input[type="text"]');
    t.value = t.value + ' ✏️';
    const save = $$('.modal .modal-foot .btn').find(b => b.textContent === 'Save');
    save.click();
    await sleep(30);
    ok(!$('.modal'), 'edit modal closed on save');
  }

  /* ---------- L. ICS export contains events ---------- */
  const ics = window.ICS.exportString('test');
  ok(ics.startsWith('BEGIN:VCALENDAR'), 'ics export header');
  ok(ics.includes('SUMMARY:DragMe'), 'ics export includes event');
  ok(ics.split('\r\n').every(l => l.length <= 75), 'ics folding');

  /* ---------- final error sweep ---------- */
  eq(window.__errors, [], 'no page errors accumulated');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

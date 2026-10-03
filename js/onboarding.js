'use strict';
/* ------------------------------------------------------------------ *
 * Onboarding — the first-run flow for a brand-new Solstice user.
 *
 * A short, working tour that ENDS in a real plan:
 *   1. pitch + positioning
 *   2. optional calendar connect (never blocking)
 *   3. working/studying hours → taskWindowStart/taskWindowEnd
 *   4. 3–5 real tasks in one compact repeating row form
 *   5. the first generated plan (Store.scheduleTasks), honestly reported
 *   6. land on Today (Views.openToday)
 *
 * It demonstrates the product rather than explaining its machinery: no
 * scheduling internals, no advanced controls. Every write goes through
 * Store and every mutation sits behind an explicit user action. Escape
 * offers "Skip setup" at any point and sets the completion marker, so
 * the user is never trapped and a returning user is never hijacked.
 *
 * Public API (globalThis.Onboarding):
 *   shouldRun() — true only for a first-run store (no 'onboardingDone'
 *                 marker AND no existing tasks/events)
 *   run()       — open the full-width modal flow (UI.openModal)
 *   done()      — Store.setSetting('onboardingDone', true)
 * ------------------------------------------------------------------ */
const Onboarding = (() => {
  const MIN_TASKS = 3, MAX_TASKS = 5;
  const MIN_DUR = 5, MAX_DUR = 600;
  const STEPS = 5;
  const BUILD_MS = 600;

  const PITCH = 'Solstice automatically fits your tasks around your calendar and repairs your plan when the day changes.';
  const POSITION = 'Traditional calendars store your plan. Solstice helps your plan survive reality.';
  const UNFITTED_LINE = "some work doesn't fit yet — Solstice will keep repairing the plan";

  const TITLES = [
    'Welcome to Solstice',
    'Connect your calendar (optional)',
    'When do you work or study?',
    "What's on your plate?",
    'Your first plan'
  ];

  /* ---------------- flow state (reset by every run()) ---------------- */
  let modal = null;            // UI.openModal handle while the flow is open
  let step = 0;
  let headTitle = null, indicator = null, body = null, foot = null;
  const stepEls = [];
  let startIn = null, endIn = null, hoursErr = null;
  let rowHost = null, addRowBtn = null, tasksErr = null;
  const rows = [];
  let createdIds = [];
  let planBuilt = false;

  /* ---------------- first-run detection + completion ---------------- */

  function shouldRun() {
    const s = Store.settings();
    return !s.onboardingDone && Store.tasks().length === 0 && Store.events().length === 0;
  }

  function done() {
    Store.setSetting('onboardingDone', true);
  }

  /* ---------------- step builders ---------------- */

  function welcomeEl() {
    return U.el('div', null,
      U.el('p', { style: 'font-size:15px;line-height:1.5;margin:4px 0 14px' }, PITCH),
      U.el('p', { style: 'color:var(--text-dim);line-height:1.5;margin:0' }, POSITION));
  }

  function connectEl() {
    return U.el('div', null,
      U.el('p', { style: 'line-height:1.5;margin:4px 0' },
        'Solstice works without a calendar. Connect one and your plan is fitted around real events — you can also do this later.'),
      U.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:14px' },
        U.el('button', {
          class: 'btn primary', style: 'min-height:44px',
          'aria-label': 'Connect a calendar',
          onclick: () => { if (globalThis.UI && UI.openSyncManager) UI.openSyncManager(); }
        }, 'Connect a calendar'),
        U.el('button', {
          class: 'btn', style: 'min-height:44px',
          'aria-label': 'Skip calendar setup for now',
          onclick: () => next()
        }, 'Skip for now')));
  }

  function hoursEl() {
    const s = Store.settings();
    startIn = U.el('input', { type: 'time', 'aria-label': 'Morning start time' });
    endIn = U.el('input', { type: 'time', 'aria-label': 'Evening end time' });
    startIn.value = U.toHHMM(s.taskWindowStart != null ? s.taskWindowStart : 8 * 60);
    endIn.value = U.toHHMM(s.taskWindowEnd != null ? s.taskWindowEnd : 21 * 60);
    hoursErr = U.el('p', { role: 'alert', style: 'color:var(--danger);margin:10px 0 0;min-height:1em' }, '');
    return U.el('div', null,
      U.el('p', { style: 'line-height:1.5;margin:4px 0 12px' },
        'Solstice fits your tasks into the hours you actually work or study.'),
      U.el('div', { class: 'frow c2' },
        U.el('div', { class: 'field' }, U.el('label', null, 'Morning start'), startIn),
        U.el('div', { class: 'field' }, U.el('label', null, 'Evening end'), endIn)),
      hoursErr);
  }

  function makeRow() {
    const title = U.el('input', {
      type: 'text', 'aria-label': 'Task title', placeholder: 'e.g. Finish the lab report',
      style: 'flex:1;min-width:0;width:100%;max-width:320px'
    });
    const date = U.el('input', {
      type: 'date', 'aria-label': 'Deadline (optional)', style: 'width:100%;min-width:0;max-width:320px'
    });
    const dur = U.el('input', {
      type: 'number', min: '5', max: '600', step: '5', 'aria-label': 'Rough duration in minutes',
      placeholder: 'min', style: 'width:100%;min-width:0;max-width:320px'
    });
    dur.value = '60';
    const prio = U.el('select', { 'aria-label': 'Importance', style: 'width:100%;min-width:0;max-width:320px' },
      U.el('option', { value: 'high' }, 'High'),
      U.el('option', { value: 'med' }, 'Medium'),
      U.el('option', { value: 'low' }, 'Low'));
    prio.value = 'med';
    const remove = U.el('button', {
      class: 'btn', 'aria-label': 'Remove this task row', style: 'min-height:44px;padding:8px 12px',
      onclick: () => {
        const i = rows.findIndex(r => r.root === root);
        if (i >= 0 && rows.length > MIN_TASKS) rows.splice(i, 1);
        renderRows();
      }
    }, '\u00d7');
    const root = U.el('div', { class: 'set-row', style: 'flex-direction:column;align-items:stretch;gap:8px;min-width:0' },
      U.el('div', { style: 'display:flex;gap:6px;min-width:0' }, title, remove),
      U.el('div', { style: 'display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px' }, date, dur, prio));
    return { root, title, date, dur, prio, remove };
  }

  function renderRows() {
    rowHost.replaceChildren(...rows.map(r => r.root));
    for (const r of rows) r.remove.disabled = rows.length <= MIN_TASKS;
    addRowBtn.disabled = rows.length >= MAX_TASKS;
  }

  function tasksEl() {
    rowHost = U.el('div', { style: 'display:flex;flex-direction:column;gap:10px;min-width:0' });
    addRowBtn = U.el('button', {
      class: 'btn', style: 'min-height:44px', 'aria-label': 'Add another task',
      onclick: () => { if (rows.length < MAX_TASKS) rows.push(makeRow()); renderRows(); }
    }, '+ Add another task');
    tasksErr = U.el('p', { role: 'alert', style: 'color:var(--danger);margin:10px 0 0;min-height:1em' }, '');
    if (!rows.length) for (let i = 0; i < MIN_TASKS; i++) rows.push(makeRow());
    const el = U.el('div', null,
      U.el('p', { style: 'line-height:1.5;margin:4px 0 12px' },
        `Add ${MIN_TASKS} to ${MAX_TASKS} things on your plate right now — rough estimates are fine.`),
      rowHost,
      U.el('div', { style: 'margin-top:10px' }, addRowBtn),
      tasksErr);
    renderRows();
    return el;
  }

  function planEl() {
    return U.el('div', null,
      U.el('p', { 'data-plan-status': '1', 'aria-live': 'polite', style: 'font-size:15px;margin:4px 0' },
        'Building your plan…'),
      U.el('div', { 'data-plan-result': '1', style: 'line-height:1.5' }));
  }

  function stepEl(i) {
    if (!stepEls[i]) {
      stepEls[i] = [welcomeEl, connectEl, hoursEl, tasksEl, planEl][i]();
    }
    return stepEls[i];
  }

  /* ---------------- step actions ---------------- */

  function parseTime(v) {
    return /^\d{2}:\d{2}$/.test(v || '') ? U.fromHHMM(v) : null;
  }

  function applyHours() {
    const s = parseTime(startIn.value), e = parseTime(endIn.value);
    if (s == null || e == null || e <= s) {
      hoursErr.textContent = 'The evening end needs to be after the morning start.';
      return false;
    }
    hoursErr.textContent = '';
    Store.setSetting('taskWindowStart', s);
    Store.setSetting('taskWindowEnd', e);
    return true;
  }

  function collectTasks() {
    const out = [];
    for (const r of rows) {
      const title = r.title.value.trim();
      if (!title) continue;
      const t = {
        title,
        estimatedDuration: U.clamp(Math.round(parseInt(r.dur.value, 10) || 60), MIN_DUR, MAX_DUR),
        priority: r.prio.value || 'med'
      };
      const dl = r.date.value;
      if (/^\d{4}-\d{2}-\d{2}$/.test(dl)) t.deadline = dl;
      out.push(t);
    }
    return out;
  }

  function applyTasks() {
    const list = collectTasks();
    if (list.length < MIN_TASKS || list.length > MAX_TASKS) {
      tasksErr.textContent =
        `Add between ${MIN_TASKS} and ${MAX_TASKS} tasks to build your first plan (you have ${list.length}).`;
      return false;
    }
    tasksErr.textContent = '';
    createdIds = list.map(t => Store.addTask(t).id);
    return true;
  }

  function buildPlan() {
    const statusEl = stepEls[4].querySelector('[data-plan-status]');
    const resultEl = stepEls[4].querySelector('[data-plan-result]');
    statusEl.textContent = 'Building your plan…';
    setTimeout(() => {
      const results = Store.scheduleTasks(createdIds.slice());
      let mon = null;
      try { mon = Store.monitorStatus(); } catch (e) { mon = null; }
      const openBtn = foot.querySelector('.btn.primary');
      if (!results.length) {
        statusEl.textContent = 'Solstice could not build a plan just now.';
        resultEl.replaceChildren(
          U.el('p', { style: 'margin:8px 0' },
            'Your tasks are saved — open Today and Solstice will build the plan from there.'));
        if (openBtn) openBtn.removeAttribute('disabled');
        return;
      }
      const blocks = results.reduce((n, r) => n + r.scheduled, 0);
      const unfittedMin = results.reduce((n, r) => n + r.unscheduled, 0);
      statusEl.textContent = 'Your first plan is ready.';
      resultEl.replaceChildren(
        U.el('p', { style: 'margin:8px 0' },
          `Placed ${blocks} work block${blocks === 1 ? '' : 's'} across the next 7 days.`));
      if (unfittedMin > 0) {
        resultEl.append(
          U.el('p', { style: 'margin:8px 0' }, `${unfittedMin} min of work doesn't fit yet.`),
          U.el('p', { style: 'margin:8px 0;font-weight:600' }, UNFITTED_LINE));
      } else {
        resultEl.append(
          U.el('p', { style: 'margin:8px 0' }, 'Everything fits within your working hours so far.'));
      }
      if (mon && mon.analysis) {
        resultEl.append(U.el('p', { style: 'margin:8px 0;color:var(--text-dim)' },
          mon.analysis.ok
            ? 'No risks detected right now — Today keeps watching and repairs the plan when the day changes.'
            : `Today is already watching a risk: ${String(mon.analysis.headline || '').split('\n')[0]}`));
      }
      if (openBtn) openBtn.removeAttribute('disabled');
    }, BUILD_MS);
  }

  function next() {
    if (step === 2 && !applyHours()) return;
    if (step === 3) {                   // the plan step is terminal
      if (!applyTasks()) return;
      goStep(4);
      return;
    }
    if (step < 3) goStep(step + 1);
  }

  function back() {
    if (step > 0 && step < 4) goStep(step - 1);
  }

  function finish() {
    done();
    const m = modal;
    modal = null;
    if (m) m.close();
    if (globalThis.Views && Views.openToday) Views.openToday();
  }

  function skipSetup() {
    done();
    const m = modal;
    modal = null;
    if (m) m.close();
  }

  function offerSkip() {
    if (!globalThis.UI || !UI.confirmModal) { skipSetup(); return; }
    UI.confirmModal({
      title: 'Skip setup?',
      body: 'Skip setup for now — Solstice is ready to use whenever you are.',
      confirmLabel: 'Skip setup',
      onConfirm: () => skipSetup()
    });
  }

  /* ---------------- rendering ---------------- */

  function renderIndicator() {
    indicator.replaceChildren();
    for (let i = 0; i < STEPS; i++) {
      indicator.append(U.el('span', {
        'aria-hidden': 'true',
        style: `width:8px;height:8px;border-radius:50%;background:${i === step ? 'var(--accent)' : 'var(--border)'}`
      }));
    }
    indicator.append(U.el('span', null, `Step ${step + 1} of ${STEPS}`));
  }

  function renderFoot() {
    foot.replaceChildren();
    if (step > 0 && step < 4) {
      foot.append(U.el('button', { class: 'btn', style: 'min-height:44px', onclick: back }, 'Back'));
    }
    if (step < 3) {
      foot.append(U.el('button', { class: 'btn primary', style: 'min-height:44px', onclick: next }, 'Next'));
    } else if (step === 3) {
      foot.append(U.el('button', { class: 'btn primary', style: 'min-height:44px', onclick: next }, 'Build my plan'));
    } else {
      foot.append(U.el('button', {
        class: 'btn primary', style: 'min-height:44px', disabled: 'disabled',
        'aria-label': 'Open Today', onclick: finish
      }, 'Open Today'));
    }
  }

  function focusFirst() {
    const f = body.querySelector('input, select, textarea') || foot.querySelector('button:not([disabled])');
    if (f && typeof f.focus === 'function') f.focus();
  }

  function goStep(i) {
    step = i;
    headTitle.textContent = TITLES[step];
    renderIndicator();
    body.replaceChildren(stepEl(step));
    renderFoot();
    if (step === 4 && !planBuilt) { planBuilt = true; buildPlan(); }
    focusFirst();
  }

  /* ---------------- the flow ---------------- */

  function run() {
    if (modal || !shouldRun()) return;
    step = 0;
    createdIds = [];
    planBuilt = false;
    stepEls.length = 0;
    rows.length = 0;

    headTitle = U.el('h2', null, TITLES[0]);
    indicator = U.el('div', {
      'aria-label': 'Setup progress',
      style: 'display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-dim)'
    });
    body = U.el('div', { class: 'modal-body' });
    foot = U.el('div', { class: 'modal-foot' });
    const content = U.el('div', { 'data-onboarding': 'root' },
      U.el('div', { class: 'modal-head' }, headTitle, indicator),
      body, foot);

    modal = UI.openModal(content);

    /* Escape never closes silently: it offers "Skip setup" (which closes
       and sets the completion marker). Capturing on the scrim keeps the
       app-level Escape handler from closing the flow behind the user's
       back — never trap, but never lose the offer either. */
    modal.scrim.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      offerSkip();
    }, true);

    /* Enter advances when focus is inside a field. */
    content.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      const t = e.target;
      if (!t || !t.tagName) return;
      const tag = String(t.tagName).toUpperCase();
      if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') return;
      e.preventDefault();
      next();
    });

    goStep(0);
  }

  return { shouldRun, run, done };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["Onboarding"] = Onboarding; }

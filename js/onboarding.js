'use strict';
/* ------------------------------------------------------------------ *
 * Onboarding — a completely new user reaches a useful plan in minutes.
 *
 * The flow demonstrates the product instead of explaining architecture:
 *   1. one-sentence promise
 *   2. optional calendar import/connect
 *   3. normal working/studying hours
 *   4. 3–5 real tasks (title / deadline / rough duration / importance)
 *   5. generate the first plan
 *   6. land on Today
 *
 * No calibration settings, reliability modelling or scheduling
 * parameters appear here — those live behind Settings. Every mutation
 * goes through Store so the whole onboarding stays undoable.
 * ------------------------------------------------------------------ */
const Onboarding = (() => {

  function shouldRun() {
    try {
      return !Store.settings().onboardingDone;
    } catch (e) { return false; }
  }

  /* ---------------- helpers ---------------- */

  function el(tag, cls, ...kids) {
    return U.el(tag, cls ? { class: cls } : {}, ...kids.filter(Boolean));
  }

  function stepShell(stepIndex, stepCount, title, subtitle) {
    const body = el('div', 'ob-body');
    body.append(
      el('div', 'ob-progress', ...Array.from({ length: stepCount }, (_, i) =>
        el('span', 'ob-dot' + (i <= stepIndex ? ' on' : '')))),
      el('h2', 'ob-title', title));
    if (subtitle) body.append(el('p', 'ob-sub', subtitle));
    return body;
  }

  const navRow = (backFn, nextFn, nextLabel, nextDisabled) => {
    const row = el('div', 'ob-nav');
    if (backFn) {
      const b = el('button', 'btn ghost', 'Back');
      b.addEventListener('click', backFn);
      row.append(b);
    }
    const n = el('button', 'btn primary', nextLabel || 'Continue');
    n.disabled = !!nextDisabled;
    if (nextFn) n.addEventListener('click', nextFn);
    row.append(n);
    return row;
  };

  /* ---------------- the flow ---------------- */

  function start() {
    let step = 0;
    const draft = {
      hours: { start: 9 * 60, end: 18 * 60 },
      tasks: []
    };
    const total = 5;

    const modal = UI.openModal(el('div', 'ob-wrap'));
    const renderStep = () => {
      const wrap = modal.modal.querySelector('.ob-wrap');
      wrap.replaceChildren();
      if (step === 0) wrap.append(step1(() => { step = 1; renderStep(); }));
      else if (step === 1) wrap.append(step2(draft, () => { step = 2; renderStep(); }, () => { step = 0; renderStep(); }));
      else if (step === 2) wrap.append(step3(draft, () => { step = 3; renderStep(); }, () => { step = 1; renderStep(); }));
      else if (step === 3) wrap.append(step4(draft, total, () => { step = 4; renderStep(); }, () => { step = 2; renderStep(); }));
      else wrap.append(step5(draft, modal));
    };
    renderStep();
    return modal;
  }

  /* 1. the promise */
  function step1(next) {
    const body = stepShell(0, 5, 'Welcome to Solstice',
      'Solstice automatically fits your tasks around your calendar and repairs your plan when the day changes.');
    const peek = el('div', 'ob-peek');
    peek.append(
      el('div', 'ob-peek-row', el('b', null, 'Now'), el('span', null, 'Physics revision · 60 min planned')),
      el('div', 'ob-peek-row', el('b', null, 'Next'), el('span', null, 'Chemistry · 17:15')),
      el('div', 'ob-peek-row', el('b', null, 'Status'), el('span', null, 'On track')));
    body.append(peek);
    body.append(navRow(null, next, 'Get started'));
    return body;
  }

  /* 2. optional calendar */
  function step2(draft, next, back) {
    const body = stepShell(1, 5, 'Bring your calendar (optional)',
      'Solstice works on its own. Connecting a calendar just means fewer surprises — you can skip this.');
    const opts = el('div', 'ob-cal-opts');
    const imp = el('button', 'btn', 'Import an .ics file');
    imp.addEventListener('click', () => {
      const f = U.$('#file-input');
      if (f) f.click();
    });
    const skip = el('button', 'btn primary', 'Continue without');
    skip.addEventListener('click', next);
    opts.append(imp, skip);
    body.append(opts);
    body.append(el('p', 'ob-note', 'Calendar subscriptions (read-only) and Google sign-in can be added later in Settings.'));
    body.append(navRow(back, next, 'Continue'));
    return body;
  }

  /* 3. working hours */
  function step3(draft, next, back) {
    const body = stepShell(2, 5, 'When do you usually work or study?',
      'Solstice plans inside these hours and keeps your evenings yours.');
    const mkSelect = (val, onChange) => {
      const sel = U.el('select');
      for (let m = 5 * 60; m <= 23 * 60; m += 30) {
        sel.append(U.el('option', { value: String(m) }, U.fmtTimeShort(m)));
      }
      sel.value = String(val);
      sel.addEventListener('change', () => onChange(+sel.value));
      return sel;
    };
    const row = el('div', 'ob-hours');
    const startSel = mkSelect(draft.hours.start, v => {
      draft.hours.start = v;
      if (draft.hours.end <= v) { draft.hours.end = Math.min(1440, v + 240); endSel.value = String(draft.hours.end); }
    });
    const endSel = mkSelect(draft.hours.end, v => { draft.hours.end = Math.max(v, draft.hours.start + 60); });
    row.append(el('label', null, 'From ', startSel), el('label', null, 'to ', endSel));
    body.append(row);
    body.append(navRow(back, () => {
      Store.setSetting('taskWindowStart', draft.hours.start);
      Store.setSetting('taskWindowEnd', draft.hours.end);
      next();
    }, 'Continue'));
    return body;
  }

  /* 4. 3–5 tasks */
  function step4(draft, total, next, back) {
    const body = stepShell(3, 5, 'What needs doing?',
      'Add 3–5 things on your mind — a deadline and rough time is enough. Solstice does the fitting.');
    const list = el('div', 'ob-tasks');

    const renderTasks = () => {
      list.replaceChildren();
      draft.tasks.forEach((t, i) => {
        const row = el('div', 'ob-task-row');
        row.append(el('span', 'ob-task-title', t.title));
        const meta = [];
        if (t.deadline) meta.push('due ' + U.fmtDayShort(t.deadline));
        meta.push(t.estimatedDuration + 'm');
        meta.push(t.priority === 'high' ? 'important' : t.priority === 'low' ? 'whenever' : 'normal');
        row.append(el('span', 'ob-task-meta', meta.join(' · ')));
        const rm = U.el('button', { class: 'btn ghost tiny', 'aria-label': `Remove ${t.title}` }, '×');
        rm.addEventListener('click', () => { draft.tasks.splice(i, 1); renderTasks(); syncNav(); });
        row.append(rm);
        list.append(row);
      });
    };

    const addRow = el('div', 'ob-add');
    const titleIn = U.el('input', { type: 'text', placeholder: 'e.g. Physics past paper', 'aria-label': 'Task title' });
    const durIn = U.el('input', { type: 'number', min: '5', step: '5', value: '60', 'aria-label': 'Rough duration in minutes' });
    const dueIn = U.el('input', { type: 'date', 'aria-label': 'Deadline (optional)' });
    const prioSel = U.el('select', { 'aria-label': 'Importance' },
      U.el('option', { value: 'med' }, 'Normal'),
      U.el('option', { value: 'high' }, 'Important'),
      U.el('option', { value: 'low' }, 'Whenever'));
    const addBtn = el('button', 'btn', 'Add');
    const doAdd = () => {
      const title = titleIn.value.trim();
      if (!title) { titleIn.focus(); return; }
      draft.tasks.push({
        title,
        deadline: /^\d{4}-\d{2}-\d{2}$/.test(dueIn.value) ? dueIn.value : null,
        estimatedDuration: Math.max(5, parseInt(durIn.value, 10) || 60),
        priority: prioSel.value
      });
      titleIn.value = ''; dueIn.value = ''; durIn.value = '60';
      renderTasks(); syncNav();
      titleIn.focus();
    };
    addBtn.addEventListener('click', doAdd);
    titleIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
    addRow.append(titleIn, durIn, dueIn, prioSel, addBtn);
    body.append(list, addRow, el('p', 'ob-note', 'You can always edit these later — nothing is final.'));

    const nav = navRow(back, () => {
      if (!draft.tasks.length) return;
      for (const t of draft.tasks) {
        const task = Store.addTask({
          title: t.title, deadline: t.deadline,
          estimatedDuration: t.estimatedDuration, priority: t.priority
        });
        Store.scheduleTasks([task.id]);
      }
      next();
    }, `Plan ${draft.tasks.length || ''} task${draft.tasks.length === 1 ? '' : 's'}`);
    const nextBtn = nav.querySelector('.btn.primary');
    const syncNav = () => {
      nextBtn.disabled = draft.tasks.length === 0;
      nextBtn.textContent = draft.tasks.length
        ? `Plan ${draft.tasks.length} task${draft.tasks.length === 1 ? '' : 's'}` : 'Add at least one task';
    };
    renderTasks(); syncNav();
    body.append(nav);
    setTimeout(() => titleIn.focus(), 40);
    return body;
  }

  /* 5. generate + land on Today */
  function step5(draft, modal) {
    const body = stepShell(4, 5, 'Your first plan is ready',
      'Solstice fitted your tasks around your day. Start the first session whenever you like — the plan adapts.');
    const status = globalThis.PlanStatus ? PlanStatus.status() : null;
    if (status) {
      body.append(el('div', 'ob-plan-status ' + status.state.id,
        el('b', null, status.state.label + ' — '), el('span', null, status.reason)));
    }
    body.append(navRow(null, () => {
      modal.close();
      Store.setSetting('onboardingDone', true);
      Store.setSetting('firstRunDone', true);
      if (globalThis.Views) Views.openToday();
    }, 'Take me to Today'));
    return body;
  }

  return { start, shouldRun };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Onboarding"] = Onboarding; }

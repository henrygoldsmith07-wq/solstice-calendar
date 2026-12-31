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

  /* Seven screens: promise, the blocker question, its payoff, calendar, hours,
     tasks, ready. Counted here so the progress dots always match. */
  const STEPS = 7;
  const LAST_MIN = 23 * 60;

  /* What's getting in the way → the feature that answers it. */
  const BLOCKERS = [
    { id: 'slips', label: 'My plan falls apart by lunchtime',
      payoff: 'Solstice re-plans the rest of the day the moment something slips.',
      rows: [['Now', 'Chemistry · moved to 16:10'], ['Why', 'A call overran by 45 minutes'], ['Status', 'On track']] },
    { id: 'late', label: 'I start too late',
      payoff: 'The next block sits on Today with a start time, so you know when to begin.',
      rows: [['Now', 'Physics revision · 60 min'], ['Start', '11:20 · in 5 minutes'], ['Status', 'On track']] },
    { id: 'plate', label: 'Too much on my plate',
      payoff: 'Big jobs are split into blocks that fit the hours you actually have.',
      rows: [['Essay', '3 × 45 min blocks'], ['Due', 'Friday 17:00'], ['Status', 'Fits with room to spare']] },
    { id: 'forget', label: 'I forget what I promised',
      payoff: 'Every deadline gets a block before it is due, with a reminder before it starts.',
      rows: [['Tax form', 'Blocked Thursday 10:00'], ['Reminder', '5 minutes before'], ['Status', 'On track']] }
  ];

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

  const backRow = backFn => {
    const row = el('div', 'ob-nav');
    if (backFn) {
      const b = el('button', 'btn ghost', 'Back');
      b.addEventListener('click', backFn);
      row.append(b);
    }
    return row;
  };

  /* ---------------- the flow ---------------- */

  function start() {
    let step = 0;
    const draft = {
      hours: { start: 9 * 60, end: 18 * 60 },
      tasks: []
    };
    const modal = UI.openModal(el('div', 'ob-wrap'));
    const go = next => { step = next; renderStep(); };
    const renderStep = () => {
      const wrap = modal.modal.querySelector('.ob-wrap');
      wrap.replaceChildren();
      if (step === 0) wrap.append(goalStep(draft, () => go(1)));
      else if (step === 1) wrap.append(blockerStep(draft, () => go(2), () => go(0)));
      else if (step === 2) wrap.append(payoffStep(draft, () => go(3), () => go(1)));
      else if (step === 3) wrap.append(step2(draft, () => go(4), () => go(2)));
      else if (step === 4) wrap.append(step3(draft, () => go(5), () => go(3)));
      else if (step === 5) wrap.append(step4(draft, STEPS, () => go(6), () => go(4)));
      else wrap.append(step5(draft, modal));
    };
    renderStep();
    return modal;
  }

  /* 1. what they are planning for — asked before anything is sold */
  const GOALS = ['Exams or study', 'Work projects', 'Freelance and clients', 'My own to-do list'];

  function goalStep(draft, next) {
    const body = stepShell(0, STEPS, 'What are you planning for?',
      'Solstice fits your tasks around your calendar. Pick the closest.');
    const list = el('div', 'ob-choices');
    for (const g of GOALS) {
      const btn = el('button', 'ob-choice', g);
      btn.addEventListener('click', () => { draft.goal = g; next(); });
      list.append(btn);
    }
    body.append(list);
    return body;
  }

  /* 2. what's holding them back — asked before anything is set up */
  function blockerStep(draft, next, back) {
    const body = stepShell(1, STEPS, 'What is getting in the way?',
      'Pick the one that sounds most like you.');
    const list = el('div', 'ob-choices');
    for (const b of BLOCKERS) {
      const btn = el('button', 'ob-choice', b.label);
      btn.addEventListener('click', () => { draft.blocker = b; next(); });
      list.append(btn);
    }
    body.append(list);
    body.append(backRow(back));
    return body;
  }

  /* 3. each answer gets its payoff — the quiz demos the product */
  function payoffStep(draft, next, back) {
    const b = draft.blocker || BLOCKERS[0];
    const body = stepShell(2, STEPS, 'Here is how Solstice handles it', b.payoff);
    const peek = el('div', 'ob-peek');
    for (const [k, v] of b.rows) {
      peek.append(el('div', 'ob-peek-row', el('b', null, k), el('span', null, v)));
    }
    body.append(peek);
    body.append(navRow(back, next, 'Continue'));
    return body;
  }

  /* 4. optional calendar */
  function step2(draft, next, back) {
    const body = stepShell(3, STEPS, 'Bring your calendar (optional)',
      'Optional — you can skip this.');
    const opts = el('div', 'ob-cal-opts');
    const imp = el('button', 'btn', 'Import an .ics file');
    imp.addEventListener('click', () => {
      const f = U.$('#file-input');
      if (f) f.click();
    });
    opts.append(imp);
    body.append(opts);
    body.append(el('p', 'ob-note', 'Add subscriptions or Google sign-in later in Settings.'));
    body.append(navRow(back, next, 'Skip for now'));
    return body;
  }

  /* 3. working hours */
  function step3(draft, next, back) {
    const body = stepShell(4, STEPS, 'When do you usually work or study?',
      'Solstice plans inside these hours.');
    const mkSelect = (val, onChange, maxMin) => {
      const sel = U.el('select');
      for (let m = 5 * 60; m <= (maxMin || LAST_MIN); m += 30) {
        sel.append(U.el('option', { value: String(m) }, U.fmtTimeShort(m)));
      }
      sel.value = String(val);
      sel.addEventListener('change', () => onChange(+sel.value));
      return sel;
    };
    const row = el('div', 'ob-hours');
    const startSel = mkSelect(draft.hours.start, v => {
      draft.hours.start = v;
      if (draft.hours.end <= v) { draft.hours.end = Math.min(LAST_MIN, v + 240); endSel.value = String(draft.hours.end); }
    }, LAST_MIN - 60);
    const endSel = mkSelect(draft.hours.end, v => {
      draft.hours.end = Math.max(v, draft.hours.start + 60);
      endSel.value = String(draft.hours.end);
    });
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
    const body = stepShell(5, STEPS, 'What needs doing?',
      'Add 3–5 tasks. A deadline and rough time is enough.');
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
    body.append(list, addRow);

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
    const body = stepShell(6, STEPS, 'Your first plan is ready',
      'Start the first session whenever you like.');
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

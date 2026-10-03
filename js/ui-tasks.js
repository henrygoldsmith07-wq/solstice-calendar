'use strict';
/* ------------------------------------------------------------------ *
 * TaskUI — sidebar panel, task editor modal, and calendar-block
 * popover for first-class tasks (unscheduled → scheduled → done).
 * ------------------------------------------------------------------ */
const TaskUI = (() => {


  const $ = (s, r = document) => r.querySelector(s);

  /* ---------------- helpers ---------------- */

  function progressOf(t) {
    let total = 0, done = 0;
    for (const b of t.blocks || []) { total += b.end - b.start; if (b.done) done += b.end - b.start; }
    return { doneMin: done, totalMin: Math.max(total, t.completed ? t.estimatedDuration : 0) };
  }

  function dueLabel(t) {
    if (!t.deadline) return '';
    const today = U.today();
    if (t.deadline === today) return 'due today';
    const d = U.diffDays(today, t.deadline);
    if (d < 0) return `${-d}d overdue`;
    if (d === 1) return 'due tomorrow';
    if (d <= 6) return 'due ' + U.DOWS_S[U.dowOf(t.deadline)];
    return 'due ' + U.fmtDayShort(t.deadline);
  }

  function schedLabel(t) {
    const bits = [];
    const nBlocks = (t.blocks || []).filter(b => !b.done).length;
    const p = progressOf(t);
    if (p.totalMin) bits.push(`${p.doneMin}/${Math.max(p.totalMin, t.estimatedDuration)}m`);
    else bits.push(`${t.estimatedDuration}m`);
    if (nBlocks) bits.push(nBlocks === 1 ? '1 block' : nBlocks + ' blocks');
    if (t.unscheduled > 0 && !t.completed) bits.push(`⚠ ${t.unscheduled}m won't fit`);
    return bits.join(' · ');
  }

  /* ---------------- sidebar panel ---------------- */

  function init() {
    const calSection = U.$('#cal-list') && U.$('#cal-list').closest('.sb-section');
    if (!calSection || U.$('#tasks-panel')) return;
    const sec = U.el('div', { class: 'sb-section', id: 'tasks-panel' },
      U.el('div', { class: 'sb-section-head' },
        U.el('span', null, 'Tasks'),
        U.el('button', { class: 'icon-btn', id: 'btn-projects', title: 'Projects' }, '☰'),
        U.el('button', { class: 'icon-btn', id: 'btn-weekly-review', title: 'Weekly review' }, '🗓'),
        U.el('button', { class: 'icon-btn', id: 'btn-insights', title: 'Planning insights' }, '📈'),
        U.el('button', { class: 'icon-btn', id: 'btn-add-task', title: 'New task' }, '+')),
      U.el('div', { class: 'plan-row' },
        U.el('button', { class: 'btn plan-btn', id: 'btn-plan-day', title: 'Fill today with the most pressing work (P)' }, 'Plan my day'),
        U.el('button', { class: 'btn plan-btn', id: 'btn-plan-week', title: 'Spread tasks across the next 7 days (Shift+P)' }, 'Plan my week'),
        U.el('button', { class: 'btn plan-btn', id: 'btn-inbox', title: 'Inbox — capture things to remember without planning them' }, 'Inbox')),
      U.el('div', { id: 'task-list' }));
    const up = U.$('#upcoming');
    if (up && up.closest('.sb-section')) up.closest('.sb-section').before(sec);
    else calSection.after(sec);
    $('#btn-add-task').addEventListener('click', () => openTaskModal());
    $('#btn-insights').addEventListener('click', () => openInsights());
    const wrBtn = $('#btn-weekly-review');
    if (wrBtn) wrBtn.addEventListener('click', () => {
      if (globalThis.WeeklyReview && WeeklyReview.open) WeeklyReview.open();
      else UI.toast('Weekly review is unavailable');
    });
    $('#btn-plan-day').addEventListener('click', () => runPlan('day'));
    $('#btn-plan-week').addEventListener('click', () => runPlan('week'));
    const inboxBtn = $('#btn-inbox');
    if (inboxBtn) {
      if (globalThis["Inbox"]) inboxBtn.addEventListener('click', () => Inbox.open());
      else inboxBtn.style.display = 'none';
    }
    const projBtn = $('#btn-projects');
    if (projBtn) {
      if (globalThis["Projects"] && Projects.openIndex) projBtn.addEventListener('click', () => Projects.openIndex());
      else projBtn.style.display = 'none';
    }
    render();
  }

  /* ---------------- planning insights (small, scheduler-focused) -------- */

  function openInsights() {
    const outcomes = Store.outcomes();
    const summary = globalThis["Analytics"] ? Analytics.summarize(outcomes) : { n: 0 };
    const lines = globalThis["Analytics"] ? Analytics.insights(summary) : [];

    const body = U.el('div', { class: 'modal-body' });
    for (const line of lines) {
      body.append(U.el('div', { class: 'ins-row' }, line));
    }
    const stats = U.el('div', { class: 'ins-stats' },
      `${summary.n} completed session${summary.n === 1 ? '' : 's'} tracked` +
      ` · calibration keys: ${summary.calibration.length}` +
      ` · hour buckets: ${summary.hourReliability.size}`);
    body.append(stats);

    const exportBtn = U.el('button', { class: 'btn' }, 'Export for Pulse');
    exportBtn.addEventListener('click', () => {
      ICS.download('solstice-planning-outcomes.json',
        JSON.stringify({ exported: new Date().toISOString(), outcomes }, null, 2),
        'application/json');
      UI.toast('Outcomes exported');
    });

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' },
        U.el('h2', null, 'Planning insights'),
        U.el('div', { class: 'prop-sub' },
          'Only patterns that improve scheduling. Fed back automatically.')),
      body,
      U.el('div', { class: 'modal-foot' },
        U.el('div', { class: 'left' }, exportBtn),
        U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    const m = UI.openModal(content);
  }

  function runPlan(scope, ids = null) {
    const changes = Store.proposeSchedule(ids, { scope });
    if (!changes.length) {
      UI.toast(scope === 'day' ? 'Today is already optimal' : 'Week already planned — nothing to change');
      return;
    }
    openProposalModal(scope === 'day' ? 'Day plan' : 'Week plan', changes);
  }

  /* ---------------- proposal review modal ----------------
     Never silently destroys the schedule: every automatic reschedule
     lands here first. Uncheck rows to reject individual changes;
     Apply commits only what stays checked — one undoable transaction. */

  function whenLabel(b) {
    const day = b.date === U.today() ? 'today'
      : b.date === U.addDays(U.today(), 1) ? 'tomorrow'
      : U.fmtDayShort(b.date);
    return `${day} ${U.fmtTimeShort(b.start)}–${U.fmtTimeShort(b.end)}`;
  }

  function describeChange(c) {
    if (c.kind === 'note') return { icon: 'i', text: c.text };
    if (c.kind === 'event_move') {
      if (c.create) return { icon: '+', text: c.label || `Create "${c.create.title}"` };
      const ev = Store.findEvent(c.eventId);
      const name = ev ? ev.title : 'Event';
      const from = (c.from && c.from.date && c.from.start != null)
        ? `${U.fmtDayShort(c.from.date)} ${U.fmtTimeShort(c.from.start)} \u2192 ` : '';
      const toTxt = `${U.fmtDayShort(c.to.date)} ${U.fmtTimeShort(c.to.start)}\u2013${U.fmtTimeShort(c.to.end)}`;
      return { icon: '\u21d2', text: `${name} \u00b7 ${from}${toTxt}${c.scope === 'this' ? ' (this occurrence)' : ''}` };
    }
    if (c.kind === 'event_exdate') {
      const ev = Store.findEvent(c.eventId);
      return { icon: '\u00d7', text: `Cancel "${ev ? ev.title : '?'}" on ${U.fmtDayShort(c.date)}` };
    }
    if (c.kind === 'event_delete') {
      const ev = Store.findEvent(c.eventId);
      return { icon: '\u00d7', text: `Delete "${ev ? ev.title : '?'}"` };
    }
    if (c.kind === 'event_create') {
      return { icon: '+', text: c.label || `Create "${c.title}"` };
    }
    if (c.kind === 'task_create') {
      return { icon: '+', text: c.label || `Create task "${c.title}"` };
    }
    const t = Store.findTask(c.taskId);
    const name = t ? t.title : 'Task';
    switch (c.kind) {
      case 'move': return { icon: '⇢', text: `${name} · ${whenLabel(c.from)} → ${whenLabel(c.to)}` };
      case 'resize': {
        const d = (c.to.end - c.to.start) - (c.from.end - c.from.start);
        return { icon: d > 0 ? '+' : '−', text: `${name} · ${whenLabel(c.from)} ${d > 0 ? '+' : '−'}${Math.abs(d)}m` };
      }
      case 'add': return { icon: '+', text: `${name} · new block ${whenLabel(c.block)}` };
      case 'remove': return { icon: '×', text: `${name} · drop ${whenLabel(c.block)}` };
    }
    void name;
  }

  function openProposalModal(titleIn, changes, extraNotes = []) {
    const actionable = changes.filter(c => c.kind !== 'note');
    const noteRows = [
      ...extraNotes.map(t2 => ({ icon: 'i', text: t2 })),
      ...changes.filter(c => c.kind === 'note').map(c => ({ icon: 'i', text: c.text }))
    ];

    /* §25 repair outcome instrumentation applies only to actionable repair
       proposals. Read-only answer dialogs must not alter calibration data. */
    let proposalId = null;
    try {
      if (actionable.length && globalThis.Calibration && Calibration.recordProposal) {
        proposalId = Calibration.recordProposal({
          trigger: titleIn, changes: actionable,
          taskIds: [...new Set(actionable.filter(c => c.taskId).map(c => c.taskId))]
        });
      }
    } catch (e) { /* instrumentation must never break the modal */ }
    const state = actionable.map(c => ({ c, on: true }));
    const listEl = U.el('div', { class: 'prop-list' });
    const renderListBase = function() {
      listEl.replaceChildren();
      for (const n of noteRows) {
        listEl.append(U.el('div', { class: 'prop-row note' },
          U.el('span', { class: 'prop-icon' }, 'i'),
          U.el('span', { class: 'prop-text' }, n.text)));
      }
      state.forEach((s, i) => {
        const { icon, text } = describeChange(s.c);
        const row = U.el('div', { class: 'prop-row' + (s.on ? '' : ' off') });
        const check = U.el('button', { class: 'tsk-check' + (s.on ? ' on' : '') }, s.on ? '✓' : '');
        check.addEventListener('click', e => {
          e.stopPropagation();
          s.on = !s.on;
          check.classList.toggle('on', s.on);
          check.textContent = s.on ? '✓' : '';
          row.classList.toggle('off', !s.on);
          syncBtn();
        });
        row.append(check, U.el('span', { class: 'prop-icon' }, icon), U.el('span', { class: 'prop-text' }, text));
        row.addEventListener('click', () => {
          s.on = !s.on;
          check.classList.toggle('on', s.on);
          check.textContent = s.on ? '✓' : '';
          row.classList.toggle('off', !s.on);
          syncBtn();
        });
        listEl.append(row);
      });
      if (!state.length && !noteRows.length) {
        listEl.append(U.el('div', { class: 'tsk-empty' }, 'Nothing to change.'));
      } else if (!state.some(s2 => s2.on)) {
        listEl.append(U.el('div', { class: 'tsk-empty' }, 'Nothing selected — nothing will change.'));
      }
    };
    let renderList = function() {
      renderListBase();
      syncBtn();
    };

    let m;
    const applyBtn = U.el('button', { class: 'btn primary' }, '');
    applyBtn.addEventListener('click', () => {
      const chosen = state.filter(s => s.on).map(s => s.c);
      m.close();
      if (!chosen.length) {
        try { if (proposalId && globalThis.Calibration) Calibration.recordProposal({ proposalId, accepted: false }); } catch (e) { /* noop */ }
        return;
      }
      try {
        if (proposalId && globalThis.Calibration) {
          Calibration.recordProposal({ proposalId, accepted: true, appliedAt: Date.now(),
            appliedChanges: chosen.length, taskIds: [...new Set(chosen.filter(c => c.taskId).map(c => c.taskId))] });
        }
      } catch (e) { /* noop */ }
      Store.applyChanges(chosen);
      UI.toast(`Applied ${chosen.length} change${chosen.length > 1 ? 's' : ''}`, {
        label: 'Undo', onClick: () => Store.undo()
      });
    });
    function syncBtn() {
      const n = state.filter(s => s.on).length;
      const all = n === state.length && n > 0;
      applyBtn.textContent = all ? 'Apply all' : (n ? `Apply ${n} change${n > 1 ? 's' : ''}` : 'Apply');
      applyBtn.style.display = state.length ? '' : 'none';
      applyBtn.disabled = !n;
    }
    renderList(); syncBtn();
    const reviewBtn = state.length ? U.el('button', { class: 'btn' }, 'Review') : null;
    if (reviewBtn) {
      reviewBtn.addEventListener('click', () => {
        listEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        UI.toast('Toggle rows to choose which changes to apply');
      });
    }
    const closeBtn = U.el('button', {
      class: state.length ? 'btn danger-text' : 'btn',
      onclick: () => m.close()
    }, state.length ? 'Cancel' : 'Close');
    const leftActions = U.el('div', { class: 'left' });
    if (reviewBtn) leftActions.append(reviewBtn);
    leftActions.append(closeBtn);
    const footer = U.el('div', { class: 'modal-foot' }, leftActions);
    if (state.length) footer.append(applyBtn);
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' },
        U.el('h2', null, state.length ? `${state.length} proposed change${state.length > 1 ? 's' : ''}` : 'Answer'),
        U.el('div', { class: 'prop-sub' }, titleIn)),
      U.el('div', { class: 'modal-body' }, listEl),
      footer);
    renderList();
    m = UI.openModal(content);
  }

  /* tiny inline svg so this module doesn't depend on ui.js internals */
  function iconSvgSync(name) {
    const paths = {
      repeat: '<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 014-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 01-4 4H3"/>'
    };
    return `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
  }

  function render() {
    const host = U.$('#task-list');
    if (!host) return;
    host.replaceChildren();
    const s = Store.settings();
    if (s.tasks === false) { host.style.display = 'none'; return; }
    host.style.display = '';

    const all = [...Store.tasks()];
    const openTasks = all.filter(t => !t.completed)
      .sort((a, b) =>
        cmp((a.deadline || '9999') , (b.deadline || '9999')) ||
        ({ high: 0, med: 1, low: 2 })[a.priority] - ({ high: 0, med: 1, low: 2 })[b.priority] ||
        String(a.id).localeCompare(String(b.id)));
    const doneCount = all.length - openTasks.length;

    for (const t of openTasks) {
      const row = U.el('div', { class: 'tsk-row' + (t.unscheduled > 0 ? ' warn' : '') });
      row.setAttribute('tabindex', '0');
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', `Edit task ${t.title}`);
      const check = U.el('button', { class: 'tsk-check', title: 'Mark complete' }, '');
      check.addEventListener('click', e => {
        e.stopPropagation();
        // prompt for actual duration — feeds analytics
        const dur = t.estimatedDuration || 60;
        const body2 = U.el('div', { class: 'modal-body' },
          U.el('p', { style: 'margin-bottom:12px;font-size:13px' }, `How long did “${t.title}” actually take?`),
          U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
            ...[dur, dur + 15, dur + 30].map(m3 =>
              U.el('button', { class: 'btn actual-btn' }, m3 + 'm')),
            U.el('button', { class: 'btn actual-btn' }, 'Skip')));
        const m3 = UI.openModal(body2);
        body2.querySelectorAll('.actual-btn').forEach((btn, i) => {
          btn.addEventListener('click', () => {
            m3.close();
            const vals = [dur, dur + 15, dur + 30, null];
            const actual = i < 3 ? vals[i] : null;
            Store.setTaskCompleted(t.id, true, actual);
            UI.toast(`“${t.title}” done 🎉`, { label: 'Undo', onClick: () => Store.undo() });
          });
        });
      });
      const main = U.el('div', { class: 'tsk-main' },
        U.el('div', { class: 'tsk-title' }, t.title),
        U.el('div', { class: 'tsk-meta' },
          [
            t.project ? '@' + t.project : '',
            t.location ? '\u{1F4CD} ' + t.location : '',
            dueLabel(t),
            schedLabel(t),
            t.schedulingMode === 'manual' ? 'manual'
              : (t.flexibility === 'protected' ? '🔒 protected' : '⇄ movable')
          ].filter(Boolean).join(' · ')));
      const act = U.el('button', { class: 'tsk-sched icon-btn', title: '(Re)plan this task' }, iconSvgSync('repeat'));
      act.addEventListener('click', e => {
        e.stopPropagation();
        runPlan('week', [t.id]);
      });
      row.append(check, main, act);
      row.addEventListener('click', () => openTaskModal({ task: t }));
      row.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTaskModal({ task: t }); }
      });
      host.append(row);
    }

    if (!openTasks.length) {
      host.append(U.el('div', { class: 'tsk-empty' },
        'No open tasks. Press “+” or type “task …” in quick add.'));
    }
    // clash warning — never silent
    const clashes = Store.findConflicts();
    if (clashes.length) {
      const warn = U.el('button', { class: 'prop-warn' },
        `⚠ ${clashes.length} block${clashes.length > 1 ? 's' : ''} clash with events — review`);
      warn.addEventListener('click', () => {
        const changes = Store.proposeConflictFix();
        if (changes.length) openProposalModal(`${changes.length} proposed change${changes.length > 1 ? 's' : ''} — fix clashes`, changes);
        else UI.toast('No automatic fix found — try moving them manually');
      });
      host.append(warn);
    }
    if (doneCount) {
      const more = U.el('button', { class: 'tsk-done-toggle' }, `${doneCount} completed`);
      more.addEventListener('click', () => openCompleted(all.filter(t => t.completed)));
      host.append(more);
    }
  }

  function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  function openCompleted(doneTasks) {
    const body = U.el('div', { class: 'modal-body' });
    for (const t of doneTasks.slice(-30)) {
      const row = U.el('div', { class: 'tsk-row' });
      const un = U.el('button', { class: 'tsk-check on', title: 'Reopen' }, '✓');
      un.addEventListener('click', () => { Store.setTaskCompleted(t.id, false); m.close(); render(); });
      row.append(un, U.el('div', { class: 'tsk-main' },
        U.el('div', { class: 'tsk-title done' }, t.title),
        U.el('div', { class: 'tsk-meta' }, schedLabel(t))));
      row.addEventListener('click', () => { m.close(); openTaskModal({ task: t }); });
      body.append(row);
    }
    const m = openModalSafe(U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Completed tasks')),
      body));
  }

  /* ---------------- editor modal ---------------- */

  function field(label, ctrl, cls) {
    return U.el('div', { class: 'field' + (cls ? ' ' + cls : '') }, U.el('label', null, label), ctrl);
  }

  function wrapFn(...children) { return U.el('div', { style: 'display:flex;gap:6px;align-items:center' }, ...children); }

function openTaskModal(opts = {}) {
    const t = opts.task ? JSON.parse(JSON.stringify(opts.task)) : null;

    const titleIn = U.el('input', { type: 'text', value: t ? t.title : '', placeholder: 'What needs doing?' });
    const projIn = U.el('input', { type: 'text', value: t ? (t.project || '') : '', placeholder: 'Optional', list: 'proj-list' });
    const dl = U.el('datalist', { id: 'proj-list' });
    [...new Set(Store.tasks().map(x => x.project).filter(Boolean))].forEach(p => dl.append(U.el('option', { value: p })));
    const deadlineIn = U.el('input', { type: 'date', value: (t && t.deadline) || '' });
    const estIn = U.el('input', { type: 'number', min: 5, max: 6000, step: 5, value: t ? t.estimatedDuration : 60, style: 'width:74px' });
    const prioSel = U.el('select');
    [['high', 'High'], ['med', 'Medium'], ['low', 'Low']].forEach(([v, l]) => prioSel.append(U.el('option', { value: v }, l)));
    prioSel.value = t ? t.priority : 'med';
    const earliestIn = U.el('input', { type: 'date', value: (t && t.earliestStart) || '' });
    const prefSel = U.el('select');
    prefSel.append(U.el('option', { value: '' }, 'Anytime'));
    [['06:00', '12:00', 'Morning'], ['12:00', '17:00', 'Afternoon'], ['17:00', '21:00', 'Evening']]
      .forEach(([f, l2, name]) => prefSel.append(U.el('option', { value: f + '-' + l2 }, name)));
    prefSel.value = t && t.preferredTimes && t.preferredTimes[0] ? t.preferredTimes[0].f + '-' + t.preferredTimes[0].t : '';
    const splitIn = U.el('input', { type: 'checkbox' });
    splitIn.checked = t ? t.splittable !== false : true;
    const minIn = U.el('input', { type: 'number', min: 5, max: 480, step: 5, value: t ? t.minimumBlock : 25, style: 'width:70px' });
    const maxIn = U.el('input', { type: 'number', min: 5, max: 6000, step: 5, value: t ? (t.maximumBlock || t.estimatedDuration) : 90, style: 'width:70px' });
    const energySel = U.el('select');
    [['high', 'Fresh / focused'], ['medium', 'Normal'], ['low', 'Low energy']].forEach(([v, l]) => energySel.append(U.el('option', { value: v }, l)));
    energySel.value = t ? t.energyLevel : 'medium';
    const schedSel = U.el('select');
    [['protected', 'Auto · protected 🔒'], ['movable', 'Auto · movable ⇄'], ['manual', 'Manual only']]
      .forEach(([v, l]) => schedSel.append(U.el('option', { value: v }, l)));
    schedSel.value = t
      ? (t.schedulingMode === 'manual' ? 'manual'
        : (t.flexibility === 'protected' ? 'protected' : 'movable'))
      : 'movable';
    const notesIn = U.el('textarea', { rows: 2 }, t ? (t.notes || '') : '');
    const locIn = U.el('input', { type: 'text', value: t ? (t.location || '') : '',
      placeholder: 'Optional', autocomplete: 'off' });

    const depWrap = U.el('div', { class: 'field full' });
    const depBox = U.el('div', { class: 'dep-chips' });
    const deps = new Set(t ? t.dependencies : []);
    function renderDeps() {
      depBox.replaceChildren();
      for (const other of Store.tasks()) {
        if (other.id === (t && t.id)) continue;
        if (!deps.has(other.id) && other.completed) continue;
        const chip = U.el('button', { type: 'button', class: deps.has(other.id) ? 'on' : '' },
          (deps.has(other.id) ? '✓ ' : '') + other.title.slice(0, 18));
        chip.addEventListener('click', () => {
          deps.has(other.id) ? deps.delete(other.id) : deps.add(other.id);
          renderDeps();
        });
        depBox.append(chip);
      }
      if (!depBox.children.length) depBox.append(U.el('span', { class: 'tsk-empty' }, 'No other tasks yet'));
    }
    renderDeps();
    depWrap.append(U.el('label', null, 'Depends on'), depBox);

    /* Progressive disclosure: the everyday fields first (title, project,
       deadline, effort, importance, notes). Power-user controls — energy,
       gating, preferred windows, block splitting, dependencies, location —
       sit behind one "More options" toggle so the default editor stays calm
       without removing any capability. */
    const moreWrap = U.el('div', { class: 'task-more', hidden: true },
      U.el('div', { class: 'frow c3' },
        field('Earliest start', earliestIn),
        field('Preferred time', prefSel),
        field('Scheduling', schedSel)),
      U.el('div', { class: 'frow c3' },
        field('Split into blocks', U.el('label', { class: 'check-row' }, splitIn, '')),
        field('Minimum block', minIn),
        field('Maximum block', maxIn)),
      U.el('div', { class: 'frow c3' },
        field('Energy', energySel)),
      depWrap,
      U.el('div', { class: 'frow' },
        field('Location', locIn, 'full')));
    const moreBtn = U.el('button', {
      type: 'button', class: 'btn ghost task-more-btn',
      'aria-expanded': 'false'
    }, 'More options');
    moreBtn.addEventListener('click', () => {
      const shown = !moreWrap.hidden;
      moreWrap.hidden = shown;
      moreBtn.setAttribute('aria-expanded', String(!shown));
      moreBtn.textContent = shown ? 'More options' : 'Fewer options';
    });

    const body = U.el('div', { class: 'modal-body' },
      U.el('div', { class: 'frow' }, field('Title', titleIn, 'full')),
      U.el('div', { class: 'frow c2' },
        field('Project', wrapFn(projIn, dl)),
        field('Deadline', deadlineIn)),
      U.el('div', { class: 'frow c2' },
        field('Total minutes', estIn),
        field('Priority', prioSel)),
      U.el('div', { class: 'frow' }, field('Notes', notesIn, 'full')),
      U.el('div', { class: 'frow' }, moreBtn),
      moreWrap);

    const foot = U.el('div', { class: 'modal-foot' });
    if (t) {
      foot.append(U.el('div', { class: 'left' },
        U.el('button', { class: 'btn danger-text' }, 'Delete')));
      foot.querySelector('.danger-text').addEventListener('click', () => {
        m.close(); Store.removeTask(t.id);
        UI.toast('Task deleted', { label: 'Undo', onClick: () => Store.undo() });
      });
    }
    foot.append(
      U.el('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      U.el('button', { class: 'btn primary' }, t ? 'Save' : 'Add task'));
    const saveBtn = foot.querySelector('.primary');
    saveBtn.addEventListener('click', save);

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, t ? 'Edit task' : 'New task')),
      body, foot);
    const m = openModalSafe(content);
    titleIn.focus();

    function collect() {
      const pref = prefSel.value ? prefSel.value.split('-').map(Number) : null;
      const mode = schedSel.value;
      return {
        title: titleIn.value.trim() || '(untitled task)',
        project: projIn.value.trim(),
        location: locIn.value.trim(),
        deadline: deadlineIn.value || null,
        earliestStart: earliestIn.value || null,
        estimatedDuration: Math.max(5, parseInt(estIn.value, 10) || 60),
        priority: prioSel.value,
        energyLevel: energySel.value,
        preferredTimes: pref ? [{ f: pref[0], t: pref[1] }] : null,
        splittable: splitIn.checked,
        minimumBlock: parseInt(minIn.value, 10) || 25,
        maximumBlock: parseInt(maxIn.value, 10) || null,
        schedulingMode: mode === 'manual' ? 'manual' : 'auto',
        flexibility: mode === 'protected' ? 'protected' : 'movable',
        dependencies: [...deps],
        notes: notesIn.value.trim()
      };
    }
    function save() {
      const f = collect();
      m.close();
      if (t) {
        Store.updateTask(t.id, f);
        if (f.schedulingMode === 'auto') Store.scheduleTasks([t.id], { scope: 'week' });
        UI.toast('Task saved');
      } else {
        const nt = Store.addTask(f);
        let n = 0;
        if (nt.schedulingMode === 'auto') { Store.scheduleTasks([nt.id], { scope: 'week' }); n = (Store.findTask(nt.id).blocks || []).length; }
        UI.toast(`Task added${n ? ` · ${n} block${n > 1 ? 's' : ''}` : ''}`, {
          label: 'Edit', onClick: () => openTaskModal({ task: Store.findTask(nt.id) })
        });
      }
    }
  }

  /* ---------------- block popover ---------------- */

  function openBlockPopover(occ, anchorEl) {
    const t = Store.findTask(occ.id);
    // reuse the generic popover shell via a minimal fake event flow:
    const pop = document.createElement('div');
    pop.className = 'pop';
    pop.style.setProperty('--ec', '#7048e8');
    const meta = U.el('div', { class: 'pop-meta' },
      U.el('div', null, U.el('span', { class: 'pm' },
        `${U.fmtDayShort(occ.date)} · ${U.fmtTimeShort(occ.start)} – ${U.fmtTimeShort(occ.end)} · ${U.fmtDur(occ.end - occ.start)}`)),
      t ? U.el('div', null, U.el('span', { class: 'pm' },
        [
          t.project ? '@' + t.project : '',
          dueLabel(t),
          schedLabel(t)
        ].filter(Boolean).join(' · '))) : null);
    pop.append(
      U.el('div', { class: 'pop-title', style: 'color:#7048e8' }, (occ.done ? '✓ ' : '') + occ.title),
      U.el('button', { class: 'icon-btn pop-close', 'aria-label': 'Close' }, '×'),
      meta);
    const actions = U.el('div', { class: 'pop-actions' });
    if (t) {
      if (!occ.done) {
        actions.append(U.el('button', {}, 'Done'));
        actions.lastChild.addEventListener('click', () => {
          closePop();
          const dur = occ.end - occ.start;
          const promptBody = U.el('div', { class: 'modal-body' },
            U.el('p', { style: 'margin-bottom:12px;font-size:13px' },
              `How long did \u201C${t.title}\u201D actually take?`),
            U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
              ...[dur, dur + 15, dur + 30].map(m2 =>
                U.el('button', { class: 'btn actual-btn' }, m2 + 'm')),
              U.el('button', { class: 'btn actual-btn' }, 'Skip')));
          const pm = UI.openModal(promptBody);
          promptBody.querySelectorAll('.actual-btn').forEach((btn, i) => {
            btn.addEventListener('click', () => {
              pm.close();
              const vals = [dur, dur + 15, dur + 30];
              const actual = i < 3 ? vals[i] : null;
              const result = Store.completeBlock(occ.id, occ.blockIdx, actual);
              // self-repair: if the block overran, propose cascade moves
              if (result && result.overrun > 0) {
                const repairChanges = Store.proposeOverrunRepair(occ.id, occ.blockIdx, result.overrun);
                if (repairChanges.length > 1) {
                  openProposalModal(
                    `${t.title} ran ${result.overrun}m over — ${repairChanges.length - 1} downstream block${repairChanges.length > 2 ? 's' : ''} affected`,
                    repairChanges);
                  return;
                }
              }
              if (result && result.taskCompleted) {
                UI.toast(`\u201C${t.title}\u201D complete \u{1F389}`, { label: 'Undo', onClick: () => Store.undo() });
              } else {
                UI.toast(`Block done${result && result.overrun ? ' (+${result.overrun}m over)' : ''}`);
              }
            });
          });
        });
      } else {
        actions.append(U.el('button', {}, 'Reopen'));
        actions.lastChild.addEventListener('click', () => {
          closePop(); Store.toggleTaskBlock(occ.id, occ.blockIdx);
        });
      }
      if (!occ.done) {
        actions.append(U.el('button', { title: 'Find another slot before the deadline' }, "Didn't finish"));
        actions.lastChild.addEventListener('click', () => {
          closePop();
          const changes = Store.proposeNotFinished(occ.id, occ.blockIdx);
          if (changes.length > 1) openProposalModal("Didn't finish — where should the rest go?", changes);
          else if (changes.length === 1) openProposalModal("Didn't finish", changes);
          else UI.toast('No alternative slot found before the deadline');
        });
      }
      actions.append(U.el('button', {}, 'Edit task'));
      actions.lastChild.addEventListener('click', () => { closePop(); openTaskModal({ task: t }); });
      actions.append(U.el('button', { class: 'danger', title: 'Remove this block' }, 'Unschedule'));
      actions.lastChild.addEventListener('click', () => {
        closePop(); Store.removeTaskBlock(occ.id, occ.blockIdx);
        UI.toast('Block removed', { label: 'Undo', onClick: () => Store.undo() });
      });
    }
    pop.append(actions);
    pop.querySelector('.pop-close').addEventListener('click', closePop);
    document.body.append(pop);
    positionPop(pop, anchorEl);
    function closePop() { pop.remove(); if (anchorEl) anchorEl.classList.remove('sel'); }
    const closer = e => { if (!pop.contains(e.target)) { closePop(); document.removeEventListener('pointerdown', closer, true); } };
    setTimeout(() => document.addEventListener('pointerdown', closer, true), 0);
  }

  function positionPop(pop, anchorEl) {
    const r = anchorEl ? anchorEl.getBoundingClientRect() : { left: innerWidth / 2, bottom: innerHeight / 2 };
    pop.style.visibility = 'hidden';
    requestAnimationFrame(() => {
      const pw = pop.offsetWidth, ph = pop.offsetHeight;
      let x = Math.min(Math.max(8, r.left), innerWidth - pw - 8);
      let y = r.bottom + 6;
      if (y + ph > innerHeight - 8) y = Math.max(8, r.top - ph - 6);
      pop.style.left = x + 'px'; pop.style.top = y + 'px'; pop.style.visibility = '';
    });
  }

  /* modal opener that reuses the app's modal stack */
  function openModalSafe(content, opts) {
    if (typeof UI !== 'undefined' && typeof UI.openModal === 'function') return UI.openModal(content, opts);
    const scrim = document.createElement('div');
    scrim.className = 'scrim';
    scrim.append(content);
    document.body.append(scrim);
    return { close: () => scrim.remove(), scrim };
  }

  render(); // initial paint if DOM already ready (module loads before boot)

  return { init, render, openTaskModal, openBlockPopover, openProposalModal, runPlan };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["TaskUI"] = TaskUI; }


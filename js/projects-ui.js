'use strict';
/* ------------------------------------------------------------------ *
 * ProjectsUI — the overview and per-project pages.
 * ------------------------------------------------------------------ */
const ProjectsUI = (() => {

  function open() {
    const modal = UI.openModal(U.el('div', { class: 'pj-wrap' }));
    const wrap = modal.modal.querySelector('.pj-wrap');
    renderOverview(wrap, () => modal.close());
    return modal;
  }

  function renderOverview(host, onClose) {
    host.replaceChildren();
    host.append(U.el('h2', { class: 'pj-title' }, 'Projects'));
    const names = Projects.names();
    if (!names.length) {
      host.append(U.el('div', { class: 'pj-empty' },
        'No projects yet. Set a project on a task (in the task editor) and it appears here.'));
    }
    for (const name of names) {
      const s = Projects.summary(name);
      const card = U.el('div', {
        class: 'pj-card ' + s.verdict.state, tabindex: '0', role: 'button',
        'aria-label': `Project ${name}, ${s.verdict.state}`
      });
      const meta = [];
      if (s.remainingMin) meta.push(U.fmtDur(s.remainingMin) + ' left');
      if (s.upcoming.length) meta.push('due ' + U.fmtDayShort(s.upcoming[0].deadline));
      if (s.scheduledCount) meta.push(`${U.fmtDur(s.scheduledMin)} scheduled this week`);
      if (s.completedCount) meta.push(`${s.completedCount} done`);
      card.append(
        U.el('div', { class: 'pj-card-head' },
          U.el('span', { class: 'pj-name' }, name),
          U.el('span', { class: 'pj-verdict ' + s.verdict.state }, verdictLabel(s.verdict.state))),
        U.el('div', { class: 'pj-meta' }, meta.join(' · ')),
        U.el('div', { class: 'pj-verdict-text' }, s.verdict.text));
      const openIt = e => {
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        if (e.type === 'keydown') e.preventDefault();
        renderProject(host, name, onClose);
      };
      card.addEventListener('click', openIt);
      card.addEventListener('keydown', openIt);
      host.append(card);
    }
    host.append(U.el('div', { class: 'pj-nav' },
      U.el('button', { class: 'btn primary', onclick: () => onClose && onClose() }, 'Close')));
    return host;
  }

  function verdictLabel(state) {
    return state === 'on-track' ? 'On track' :
      state === 'at-risk' ? 'Tight' :
        state === 'off-track' ? 'At risk' : 'No deadline';
  }

  function renderProject(host, name, onClose) {
    const s = Projects.summary(name);
    host.replaceChildren();
    host.append(
      U.el('button', { class: 'btn ghost pj-back', onclick: () => renderOverview(host, onClose) }, '← All projects'),
      U.el('h2', { class: 'pj-title' }, name),
      U.el('p', { class: 'pj-verdict-text ' + s.verdict.state }, s.verdict.text));

    const secs = [
      /* §25 the date the CURRENT PLAN predicts this finishes, next to the
         date it has to beat. Both come from the shared engine, so this row
         can never disagree with the schedule shown above it. */
      ['Likely finish', s.projection && s.projection.finish
        ? U.fmtDayLong(s.projection.finish)
          + (s.projection.due
            ? ` · ${s.projection.marginDays >= 0
              ? s.projection.marginDays + ' day' + (s.projection.marginDays === 1 ? '' : 's') + ' to spare'
              : Math.abs(s.projection.marginDays) + ' day' + (Math.abs(s.projection.marginDays) === 1 ? '' : 's') + ' late'}`
            : '')
        : 'Not enough of it is scheduled to predict a finish yet'],
      ['Remaining work', s.remainingMin ? U.fmtDur(s.remainingMin) + ' of work left' : 'Nothing left to plan'],
      ['Upcoming deadlines', s.upcoming.length
        ? s.upcoming.slice(0, 4).map(u => `${u.title} — ${U.fmtDayShort(u.deadline)}`).join('; ')
        : 'No upcoming deadlines'],
      ['Scheduled blocks', s.scheduledCount
        ? `${s.scheduledCount} block${s.scheduledCount === 1 ? '' : 's'} · ${U.fmtDur(s.scheduledMin)} this week`
        : 'Nothing scheduled yet'],
      ['Completed work', `${s.completedCount} task${s.completedCount === 1 ? '' : 's'} done` +
        (s.loggedEffortMin ? ` · ${U.fmtDur(s.loggedEffortMin)} logged` : ' · no logged effort yet')]
    ];
    for (const [label, value] of secs) {
      host.append(U.el('div', { class: 'pj-sec' },
        U.el('span', { class: 'pj-sec-label' }, label),
        U.el('span', { class: 'pj-sec-value' }, value)));
    }

    /* task list + quick actions */
    const list = U.el('div', { class: 'pj-tasks' });
    for (const t of s.tasks) {
      const row = U.el('div', {
        class: 'pj-task' + (t.completed ? ' done' : ''), tabindex: '0', role: 'button',
        'aria-label': `Task ${t.title}`
      });
      const meta = [];
      if (t.deadline) meta.push('due ' + U.fmtDayShort(t.deadline));
      meta.push(U.fmtDur(t.estimatedDuration));
      if ((+t.unscheduled || 0) > 0) meta.push(U.fmtDur(t.unscheduled) + ' needs a home');
      row.append(
        U.el('span', { class: 'pj-task-title' }, t.title),
        U.el('span', { class: 'pj-task-meta' }, meta.join(' · ')));
      const openTask = e => {
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        if (e.type === 'keydown') e.preventDefault();
        if (onClose) onClose();
        if (globalThis.TaskUI && TaskUI.openTaskModal) TaskUI.openTaskModal({ id: t.id, ...t });
      };
      row.addEventListener('click', openTask);
      row.addEventListener('keydown', openTask);
      list.append(row);
    }
    host.append(list);

    const actions = U.el('div', { class: 'pj-nav' });
    const schedAll = U.el('button', { class: 'btn' }, 'Schedule open tasks');
    schedAll.addEventListener('click', () => {
      const ids = s.tasks.filter(t => !t.completed).map(t => t.id);
      if (!ids.length) return;
      Store.scheduleTasks(ids);
      UI.toast(`Scheduled ${ids.length} task${ids.length === 1 ? '' : 's'}`, {
        label: 'Undo', onClick: () => Store.undo()
      });
      renderProject(host, name, onClose);
    });
    const renameBtn = U.el('button', { class: 'btn' }, 'Rename project');
    renameBtn.addEventListener('click', () => {
      const input = U.el('input', { type: 'text', class: 'pj-rename-input', value: name, 'aria-label': 'Project name' });
      const save = U.el('button', { class: 'btn primary' }, 'Save');
      const cancel = U.el('button', { class: 'btn ghost' }, 'Cancel');
      const finish = () => actions.replaceChildren(schedAll, renameBtn, close);
      const commit = () => {
        const to = input.value.trim();
        if (!to || to === name) { finish(); return; }
        const r = Projects.rename(name, to);
        if (r.ok) {
          UI.toast(`Renamed to “${to}” (${r.count} task${r.count === 1 ? '' : 's'})`, {
            label: 'Undo', onClick: () => { r.undo(); UI.toast('Rename undone'); }
          });
          renderOverview(host, onClose);
        } else finish();
      };
      save.addEventListener('click', commit);
      cancel.addEventListener('click', finish);
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.stopPropagation(); finish(); }
      });
      actions.replaceChildren(input, save, cancel);
      input.focus(); input.select();
    });
    const close = U.el('button', { class: 'btn primary', onclick: () => onClose && onClose() }, 'Close');
    actions.append(schedAll, renameBtn, close);
    host.append(actions);
    return host;
  }

  return { open, renderOverview, renderProject };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["ProjectsUI"] = ProjectsUI; }

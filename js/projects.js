'use strict';
/* ------------------------------------------------------------------ *
 * Projects — lightweight project organisation WITHOUT project
 * management. Projects are plain strings on tasks; this module only
 * AGGREGATES what the store already knows and renders a read-only page:
 *
 *   list()      one entry per project + the implicit '' -> 'No project'
 *   outlook()   can the CURRENT PLAN meet this project's deadlines?
 *   summary()   open/completed tasks, deadlines, next-7-day blocks
 *   open()      project page modal · openIndex() project cards
 *
 * HONESTY RULE (the core of outlook()): a feasibility claim must be
 * BACKED. The only basis is the shared forward-feasibility model
 * (Store.monitorStatus -> Planning — the same engine the scheduler and
 * recovery use), plus each task's unscheduled minutes and deadline
 * distance. When the evidence is thin — nothing open, no deadlines,
 * nothing planned yet — the answer is 'unknown' ("Not enough planned
 * yet to judge."). Never a fabricated 'on-track'.
 *
 * Read-only: nothing here mutates the store. The only writes are the
 * user's own edits, routed to TaskUI.openTaskModal exactly like the
 * sidebar does. Renders are U.el + inline style props only (no CSS
 * edits, no markup templates — style-src stays strict).
 * ------------------------------------------------------------------ */
const Projects = (() => {

  const DISPLAY_NONE = 'No project';
  const CHIP_STYLE = {
    'on-track': 'background:#e3f2e6;color:#1e6b34;',
    'tight': 'background:#fdf1d8;color:#8a6100;',
    'at-risk': 'background:#fbe2e2;color:#a12622;',
    'unknown': 'background:#ececec;color:#5b5b5b;'
  };
  const CHIP_LABEL = {
    'on-track': 'On track', 'tight': 'Tight',
    'at-risk': 'At risk', 'unknown': 'Unknown'
  };

  /* '' and the 'No project' label are the same bucket. A project a user
     literally names 'No project' lands in the bucket — documented edge. */
  const normKey = name => {
    const s = name == null ? '' : String(name).trim();
    return s === DISPLAY_NONE ? '' : s;
  };
  const displayOf = key => key || DISPLAY_NONE;

  const whenWords = (date, today) => {
    const d = U.diffDays(today, date);
    if (d === 0) return 'today';
    if (d === 1) return 'tomorrow';
    if (d === -1) return 'yesterday';
    return 'on ' + U.fmtDayShort(date);
  };

  const dueWords = (deadline, today) => {
    const d = U.diffDays(today, deadline);
    if (d < 0) return Math.abs(d) + 'd overdue';
    return 'due ' + whenWords(deadline, today);
  };

  /* Per-task minute maths — the one place the aggregation is defined.
     remaining  = estimate − done-block minutes, floored at 0 (an
                  over-done task owes nothing); completed tasks owe 0
     scheduled  = pending (not-done) block minutes
     doneMin    = done-block minutes
     completed  = completed tasks count at least their estimate as done
                  work (they may never have been blocked out)
     unschedMin = work with no home in the plan: the task's own
                  `unscheduled` when the planner stamped one, else
                  estimate − all block minutes (health.js convention) */
  function taskMinutes(t) {
    const est = Math.max(5, +t.estimatedDuration || 60);
    let doneMin = 0, pendingMin = 0, allMin = 0;
    for (const b of t.blocks || []) {
      const len = Math.max(0, (+b.end) - (+b.start));
      allMin += len;
      if (b.done) doneMin += len; else pendingMin += len;
    }
    const completed = !!t.completed;
    const stamped = t.unscheduled != null && Number.isFinite(+t.unscheduled);
    return {
      estimatedDuration: est,
      doneMin,
      scheduledMin: pendingMin,
      remainingMin: completed ? 0 : Math.max(0, est - doneMin),
      unscheduledMin: completed ? 0
        : Math.max(0, stamped ? +t.unscheduled : est - allMin),
      completedMin: completed ? Math.max(doneMin, est) : doneMin
    };
  }

  function groups() {
    const byKey = new Map();
    for (const t of Store.tasks()) {
      const key = normKey(t.project);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(t);
    }
    return byKey;
  }

  function list() {
    const today = U.today();
    const byKey = groups();
    const out = [];
    for (const [key, ts] of byKey) {
      let taskCount = 0, openCount = 0, remainingMin = 0, scheduledMin = 0,
        completedMin = 0, nextDeadline = null, overdueCount = 0;
      for (const t of ts) {
        taskCount++;
        const m = taskMinutes(t);
        completedMin += m.completedMin;
        if (t.completed) continue;
        openCount++;
        remainingMin += m.remainingMin;
        scheduledMin += m.scheduledMin;
        if (t.deadline) {
          if (!nextDeadline || t.deadline < nextDeadline) nextDeadline = t.deadline;
          if (t.deadline < today) overdueCount++;
        }
      }
      out.push({ name: displayOf(key), taskCount, openCount, remainingMin,
        scheduledMin, completedMin, nextDeadline, overdueCount });
    }
    if (!byKey.has('')) {
      out.push({ name: DISPLAY_NONE, taskCount: 0, openCount: 0, remainingMin: 0,
        scheduledMin: 0, completedMin: 0, nextDeadline: null, overdueCount: 0 });
    }
    out.sort((a, b) => {
      const ka = normKey(a.name), kb = normKey(b.name);
      if (!ka !== !kb) return ka ? -1 : 1;               // 'No project' bucket last
      return ka.localeCompare(kb);
    });
    return out;
  }

  /* ---------------- outlook: honest feasibility ---------------- */

  /* Risks from the SHARED forward-feasibility model, narrowed to this
     project's open tasks (risks carry taskIds/titles). Day-level
     'overbooked' risks name no tasks, so they are not attributed here. */
  function projectRisks(open, today) {
    let status = null;
    try {
      status = (globalThis.Store && Store.monitorStatus) ? Store.monitorStatus() : null;
    } catch (e) { status = null; }
    const risks = (status && status.analysis && status.analysis.risks) || [];
    const ids = new Set(open.map(t => t.id));
    const titles = new Set(open.map(t => t.title));
    /* Past-deadline risks are already stated as overdue sentences; keep only
       live ones so reasons never claim a deadline "can't fit by yesterday". */
    return risks.filter(r =>
      (!r.deadline || r.deadline >= today) &&
      ((r.taskIds || []).some(id => ids.has(id)) ||
       (r.titles || []).some(ti => titles.has(ti))));
  }

  function outlook(name) {
    const key = normKey(name);
    const today = U.today();
    const ts = groups().get(key) || [];
    const open = ts.filter(t => !t.completed);

    const unknown = extra => ({
      state: 'unknown',
      reasons: ['Not enough planned yet to judge.'].concat(extra ? [extra] : [])
    });

    if (!open.length) {
      return unknown(ts.length ? 'Everything in this project is done.' : null);
    }

    const withDl = open.filter(t => t.deadline);
    const nearest = withDl.length ? withDl.map(t => t.deadline).sort()[0] : null;
    const risks = projectRisks(open, today);
    const overdue = open.filter(t => t.deadline && t.deadline < today);
    const unschedMin = open.reduce((n, t) => n + taskMinutes(t).unscheduledMin, 0);
    const hasPlan = open.some(t => (t.blocks || []).length > 0);
    const reasons = [];

    for (const t of overdue.slice(0, 2)) {
      const m = taskMinutes(t);
      reasons.push(`“${t.title}” is overdue — its deadline was ${whenWords(t.deadline, today)} and about ${m.remainingMin} min of work remain.`);
    }
    if (overdue.length > 2) {
      reasons.push(`${overdue.length - 2} more open task${overdue.length - 2 === 1 ? ' is' : 's are'} past the deadline too.`);
    }
    for (const r of risks.slice(0, 2)) {
      const who = ((r.titles && r.titles.length ? r.titles : open.map(t => t.title)))
        .slice(0, 2).map(s => `“${s}”`).join(' and ');
      const need = Math.round(r.needMin || 0);
      const reliable = Math.round(r.reliableMin || 0);
      if (r.severity === 'high') {
        reasons.push(`The current plan can't fit ${who} by ${whenWords(r.deadline, today)} — about ${need} min of work remain against only ${reliable} reliable minutes.`);
      } else {
        reasons.push(`${who} ${who.includes(' and ') ? 'are' : 'is'} tight by ${whenWords(r.deadline, today)} — the plan holds only ${reliable} reliable minutes for about ${need} min of work.`);
      }
    }

    if (overdue.length) return { state: 'at-risk', reasons };
    if (risks.some(r => r.severity === 'high')) return { state: 'at-risk', reasons };
    const near = !!nearest && U.diffDays(today, nearest) <= 2;
    if (risks.length) return { state: 'tight', reasons };
    if (unschedMin > 0 && near) {
      reasons.push(`About ${unschedMin} min of this project's work still have no scheduled time, and the next deadline is ${whenWords(nearest, today)}.`);
      return { state: 'tight', reasons };
    }
    if (!nearest) return unknown('This project has no deadlines to check the plan against.');
    if (!hasPlan) return unknown('Nothing is scheduled in this project yet.');

    reasons.push(`The current plan fits this project's remaining work before its next deadline (${whenWords(nearest, today)}).`);
    if (unschedMin > 0) {
      reasons.push(`About ${unschedMin} min still have no scheduled time.`);
    } else {
      reasons.push('All open work already has scheduled time.');
    }
    return { state: 'on-track', reasons };
  }

  function summary(name) {
    const key = normKey(name);
    const today = U.today();
    const ts = groups().get(key) || [];
    const cmpTask = (a, b) =>
      ((a.deadline || '9999') < (b.deadline || '9999') ? -1 : (a.deadline || '9999') > (b.deadline || '9999') ? 1 : 0) ||
      String(a.title).localeCompare(String(b.title));
    const open = [], completed = [], upcomingDeadlines = [];
    for (const t of ts) {
      const m = taskMinutes(t);
      const overdue = !t.completed && !!t.deadline && t.deadline < today;
      const view = {
        id: t.id, title: t.title, project: t.project || '', deadline: t.deadline || null,
        priority: t.priority, completed: !!t.completed,
        estimatedDuration: m.estimatedDuration, remainingMin: m.remainingMin,
        scheduledMin: m.scheduledMin, doneMin: m.doneMin,
        unscheduledMin: m.unscheduledMin, overdue
      };
      (t.completed ? completed : open).push(view);
      if (!t.completed && t.deadline) {
        upcomingDeadlines.push({ taskId: t.id, title: t.title, deadline: t.deadline,
          daysOut: U.diffDays(today, t.deadline), remainingMin: m.remainingMin });
      }
    }
    open.sort(cmpTask);
    completed.sort(cmpTask);
    upcomingDeadlines.sort((a, b) =>
      (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0) ||
      String(a.title).localeCompare(String(b.title)));

    const end7 = U.addDays(today, 6);
    const upcomingBlocks = [];
    for (const t of ts) {
      for (const b of t.blocks || []) {
        if (b.date < today || b.date > end7) continue;
        upcomingBlocks.push({ taskId: t.id, title: t.title, date: b.date,
          start: +b.start, end: +b.end, done: !!b.done,
          minutes: Math.max(0, (+b.end) - (+b.start)) });
      }
    }
    upcomingBlocks.sort((a, b) =>
      (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
      a.start - b.start ||
      String(a.title).localeCompare(String(b.title)));

    return {
      name: displayOf(key),
      tasks: { open, completed },
      upcomingDeadlines,
      upcomingBlocks,
      outlook: outlook(name)
    };
  }

  /* ---------------- UI (no-op without a document) ---------------- */

  function hasDOM() { return typeof document !== 'undefined'; }

  function openModalSafe(content, opts) {
    if (typeof UI !== 'undefined' && typeof UI.openModal === 'function') return UI.openModal(content, opts);
    const scrim = U.el('div', { class: 'scrim' });
    scrim.append(content);
    document.body.append(scrim);
    return { close: () => scrim.remove(), scrim };
  }

  function chipFor(state) {
    return U.el('span', {
      style: CHIP_STYLE[state] + 'display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;'
    }, CHIP_LABEL[state] || state);
  }

  const HINT = 'font-size:12px;opacity:0.7;';
  const ROW = 'display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:6px 0;';
  const BTN = 'min-height:44px;';

  function section(title, ...kids) {
    return U.el('div', { style: 'margin-top:16px' },
      U.el('h3', { style: 'margin:0 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;opacity:0.65;' }, title),
      ...kids);
  }

  function line(text, hint) {
    return U.el('div', { style: ROW },
      U.el('div', { style: 'min-width:0;flex:1' },
        U.el('div', null, text),
        hint ? U.el('div', { style: HINT }, hint) : null));
  }

  function taskRow(view) {
    const today = U.today();
    const row = U.el('div', { class: 'tsk-row', style: ROW + 'cursor:pointer;' });
    row.setAttribute('tabindex', '0');
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `Edit task ${view.title}`);
    const edit = U.el('button', { class: 'btn', style: BTN }, 'Edit');
    const doEdit = e => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      const live = Store.findTask(view.id);
      if (live && globalThis.TaskUI && typeof TaskUI.openTaskModal === 'function') {
        TaskUI.openTaskModal({ task: live });
      }
    };
    edit.addEventListener('click', doEdit);
    row.addEventListener('click', () => doEdit());
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); doEdit(); }
    });
    const meta = `${U.fmtDur(view.remainingMin)} left · ${U.fmtDur(view.scheduledMin)} scheduled` +
      (view.deadline ? ` · ${dueWords(view.deadline, today)}` : ' · no deadline') +
      (view.priority === 'high' ? ' · high priority' : '');
    row.append(U.el('div', { style: 'min-width:0;flex:1' },
      U.el('div', { style: 'font-weight:600;' }, view.title),
      U.el('div', { style: HINT }, meta)), edit);
    return row;
  }

  function open(name) {
    if (!hasDOM()) return null;
    const s = summary(name);
    const today = U.today();
    const body = U.el('div', { class: 'modal-body' });

    body.append(U.el('div', { style: 'margin-bottom:4px;' },
      ...s.outlook.reasons.map(r => U.el('p', { style: 'margin:4px 0;font-size:13px;' }, r))));

    body.append(section(`Open tasks (${s.tasks.open.length})`,
      ...(s.tasks.open.length
        ? s.tasks.open.map(taskRow)
        : [U.el('div', { style: HINT }, 'No open tasks.')])));

    body.append(section('Upcoming deadlines',
      ...(s.upcomingDeadlines.length
        ? s.upcomingDeadlines.map(d => line(`“${d.title}” — ${dueWords(d.deadline, today)}`,
          `${U.fmtDur(d.remainingMin)} left`))
        : [U.el('div', { style: HINT }, 'No deadlines in this project.')])));

    body.append(section('Scheduled blocks · next 7 days',
      ...(s.upcomingBlocks.length
        ? s.upcomingBlocks.map(b => line(
          `${U.fmtDayShort(b.date)} · ${U.fmtTime(b.start)}–${U.fmtTime(b.end)} — “${b.title}”${b.done ? ' ✓' : ''}`,
          U.fmtDur(b.minutes)))
        : [U.el('div', { style: HINT }, 'Nothing scheduled in the next 7 days.')])));

    body.append(section(`Completed work (${s.tasks.completed.length})`,
      ...(s.tasks.completed.length
        ? s.tasks.completed.map(t => line(`“${t.title}” ✓`,
          `${U.fmtDur(t.doneMin)} done` + (t.deadline ? ` · was due ${U.fmtDayShort(t.deadline)}` : '')))
        : [U.el('div', { style: HINT }, 'Nothing completed yet.')])));

    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' },
        U.el('h2', null, s.name),
        U.el('div', { style: 'margin-top:6px;' }, chipFor(s.outlook.state))),
      body,
      U.el('div', { class: 'modal-foot' },
        U.el('button', { class: 'btn primary', style: BTN, onclick: () => m.close() }, 'Close')));
    const m = openModalSafe(content);
    return m;
  }

  function openIndex() {
    if (!hasDOM()) return null;
    const body = U.el('div', { class: 'modal-body' });
    for (const e of list()) {
      const o = outlook(e.name);
      const card = U.el('button', {
        class: 'btn',
        style: 'display:block;width:100%;text-align:left;min-height:44px;margin-bottom:8px;padding:10px 12px;box-sizing:border-box;'
      });
      card.addEventListener('click', () => { open(e.name); });
      card.append(
        U.el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;' },
          U.el('span', { style: 'font-weight:600;' }, e.name),
          chipFor(o.state)),
        U.el('div', { style: HINT + 'margin-top:4px;' },
          `${U.fmtDur(e.remainingMin)} remaining · ${U.fmtDur(e.scheduledMin)} scheduled · ${U.fmtDur(e.completedMin)} done` +
          (e.nextDeadline ? ` · next deadline ${U.fmtDayShort(e.nextDeadline)}` : ' · no deadline') +
          (e.overdueCount ? ` · ${e.overdueCount} overdue` : '')));
      body.append(card);
    }
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Projects')),
      body,
      U.el('div', { class: 'modal-foot' },
        U.el('button', { class: 'btn primary', style: BTN, onclick: () => m.close() }, 'Close')));
    const m = openModalSafe(content);
    return m;
  }

  return { list, outlook, summary, open, openIndex };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["Projects"] = Projects; }

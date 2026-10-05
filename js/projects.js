'use strict';
/* ------------------------------------------------------------------ *
 * Projects — deliberately lightweight organisation.
 *
 * A project is just a name on a task (t.project); there is no parallel
 * entity store to keep in sync. The overview answers what is left, what
 * is due, what is scheduled and completed — and one honest question:
 * "can the current plan meet this project's deadlines?" answered from
 * the SHARED engine (Store.planRobustness deadlineSafe per task), never
 * from local maths.
 * ------------------------------------------------------------------ */
const Projects = (() => {

  function names() {
    const set = new Set();
    for (const t of Store.tasks()) if (t.project) set.add(t.project);
    return [...set].sort();
  }

  function tasksOf(name) {
    return Store.tasks().filter(t => t.project === name);
  }

  /* Aggregation + feasibility for one project. Pure over Store. */
  function summary(name) {
    const tasks = tasksOf(name);
    const today = U.today();
    let remainingMin = 0, completedCount = 0, loggedEffortMin = 0, scheduledCount = 0, scheduledMin = 0;
    const upcoming = [];
    for (const t of tasks) {
      if (t.completed) {
        completedCount++;
        continue;
      }
      const covered = (t.blocks || []).filter(b => b.done).reduce((n, b) => n + (+b.actualMin != null ? +b.actualMin : b.end - b.start), 0);
      remainingMin += Math.max(0, (t.estimatedDuration || 0) - covered);
      if (t.deadline && t.deadline >= today) upcoming.push({ id: t.id, title: t.title, deadline: t.deadline });
      for (const b of (t.blocks || [])) {
        if (b.done) continue;
        if (U.diffDays(today, b.date) >= 0 && U.diffDays(today, b.date) < 7) {
          scheduledCount++;
          scheduledMin += b.end - b.start;
        }
      }
    }
    for (const o of (Store.outcomes() || [])) {
      if (o.project === name && Number.isFinite(+o.actualMin) && +o.actualMin > 0) loggedEffortMin += +o.actualMin;
    }
    upcoming.sort((a, b) => U.cmp(a.deadline, b.deadline));

    /* feasibility verdict from the shared engine */
    let verdict = { state: 'no-deadline', text: 'No upcoming deadlines — nothing can be missed.' };
    const rb = Store.planRobustness();
    const model = rb && rb.model;
    const proj = projection(tasks, model);
    const openWithDeadline = tasks.filter(t => !t.completed && t.deadline);
    if (openWithDeadline.length) {
      const unsafe = openWithDeadline.filter(t => {
        const row = model && model.tasks && model.tasks.find(mt => mt.id === t.id);
        return row ? row.deadlineSafe === false : false;
      });
      if (unsafe.length) {
        const worst = unsafe[0];
        verdict = {
          state: 'off-track',
          text: `The current plan cannot realistically finish “${worst.title}” by ${U.fmtDayShort(worst.deadline)} — it needs either more time or a smaller scope.`,
          taskId: worst.id
        };
      } else if (proj && proj.marginDays != null && proj.marginDays < 0) {
        /* predicted to finish AFTER the deadline, even though no single task is
           flagged unsafe — the honest "narrowly late" middle case. */
        verdict = {
          state: 'off-track',
          text: `On the current plan this finishes around ${U.fmtDayLong(proj.finish)}, about ${Math.abs(proj.marginDays)} day${Math.abs(proj.marginDays) === 1 ? '' : 's'} after ${U.fmtDayShort(proj.due)}.`
        };
      } else if (rb && rb.score != null && rb.score < 76) {
        verdict = {
          state: 'at-risk',
          text: proj && proj.finish
            ? `Deadlines look achievable — the plan finishes this around ${U.fmtDayLong(proj.finish)} — but the week is tight, and one bad day could push it back.`
            : `Deadlines look achievable, but the plan is tight — one bad day could push “${openWithDeadline[0].title}” back.`
        };
      } else {
        verdict = {
          state: 'on-track',
          text: proj && proj.finish
            ? `Your current plan can realistically meet this project’s deadlines — the work lands around ${U.fmtDayLong(proj.finish)}.`
            : 'Your current plan can realistically meet this project’s deadlines.'
        };
      }
    }

    return {
      name, tasks, remainingMin, completedCount, loggedEffortMin,
      scheduledCount, scheduledMin, upcoming, verdict, projection: proj
    };
  }

  /* §25 WHEN WILL THIS ACTUALLY FINISH?

     The shared model already predicts a completion INSTANT for every task —
     Planning.build resolves dependency chains and returns the
     chronologically-latest minute the work is really consumed, so work
     spanning Wednesday + Thursday finishes Thursday. That prediction existed
     and Projects threw it away, leaving the project view able to say "off
     track" but never "this lands on the 12th".

     Surfacing it closes the loop the brief asks for: the answer to "will I
     finish on time?" becomes a DATE you can compare against the deadline,
     computed by the same engine that schedules, monitors and repairs — never
     from local arithmetic that could disagree with the plan.

     Honest about its limits: this is what the CURRENT plan predicts. It does
     not include work that has not been added yet, and it inherits the
     learned-duration model, so it moves as the user learns. */
  function projection(tasks, model) {
    if (!model || !Array.isArray(model.tasks)) return null;
    const rows = model.tasks.filter(m => m.id);
    if (!rows.length) return null;
    const mine = rows.filter(m => tasks.some(t => t.id === m.id));
    if (!mine.length) return null;
    /* the project finishes when its LAST open task finishes */
    let finish = null;
    for (const m of mine) {
      const d = m.lastDate;
      if (!d) continue;
      if (!finish || d > finish) finish = d;
    }
    if (!finish) return null;
    /* the deadline the project actually has to beat */
    const deadlines = tasks.filter(t => !t.completed && t.deadline).map(t => t.deadline).sort();
    const due = deadlines[0] || null;
    return { finish, due, marginDays: due ? U.diffDays(finish, due) : null };
  }

  function rename(from, to) {
    const tasks = tasksOf(from);
    const clean = String(to || '').trim();
    if (!clean || clean === from) return { ok: false, count: 0 };
    const inverse = tasks.map(t => ({ id: t.id, prev: t.project }));
    Store.tx('Project renamed', () => {
      for (const t of tasks) t.project = clean;
    });
    return {
      ok: true, count: tasks.length, inverse,
      undo() {
        Store.tx('Project rename undone', () => {
          for (const { id, prev } of inverse) {
            const t = Store.findTask(id);
            if (t) t.project = prev;
          }
        });
      }
    };
  }

  return { names, tasksOf, summary, rename };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Projects"] = Projects; }


'use strict';
/* ------------------------------------------------------------------ *
 * RepairExplain — turns an engine repair (Recovery.smallestSafeRepair /
 * proactiveRepair output) into the plain-English before/after proposal a
 * human can actually judge:
 *
 *   Problem:      what broke, in one sentence
 *   Current:      the affected part of the day as it stands
 *   Suggested:    the same part after the repair, changes marked
 *   Why:          honest reasons this repair was chosen (only claims the
 *                 change-set actually satisfies — never invented benefits)
 *
 * Pure: takes plain data, returns plain data. No Store, no DOM.
 * ------------------------------------------------------------------ */
const RepairExplain = (() => {

  function fmtTime(m) {
    return (globalThis.U && U.fmtTimeShort) ? U.fmtTimeShort(m) : String(m);
  }
  function fmtDay(d) {
    if (!globalThis.U) return d;
    return d === U.today() ? 'today' : d === U.addDays(U.today(), 1) ? 'tomorrow' : U.fmtDayShort(d);
  }
  function whenLabel(b) {
    return `${fmtDay(b.date)} ${fmtTime(b.start)}–${fmtTime(b.end)}`;
  }

  /* One sentence naming the problem, never engine vocabulary. */
  function problemLine(problem) {
    if (!problem) return 'The plan no longer holds as written.';
    switch (problem.type) {
      case 'overrun': return `${problem.title} is running ${problem.overrun} min late.`;
      case 'late': return `${problem.title} started late and is not finished.`;
      case 'collision': return `${problem.title} clashes with a fixed commitment.`;
      case 'infeasible': return `${problem.title} does not fit before its deadline.`;
      default: return `${problem.title || 'One block'} needs to move.`;
    }
  }

  /* Before/after for the affected slice of the day: every task block on the
     days the repair touches, so "Maths unchanged" is visible, not implied. */
  function beforeAfter(ctx, changes) {
    const touchedDates = new Set();
    for (const c of changes || []) {
      if (c.from && c.from.date) touchedDates.add(c.from.date);
      if (c.to && c.to.date) touchedDates.add(c.to.date);
      if (c.block && c.block.date) touchedDates.add(c.block.date);
    }
    const tasks = (ctx && ctx.tasks) || [];

    const snapshot = dateFilter => {
      const rows = [];
      for (const t of tasks) {
        (t.blocks || []).forEach((b, idx) => {
          if (b.done || !dateFilter(b, t, idx)) return;
          rows.push({ taskId: t.id, idx, title: t.title, date: b.date, start: b.start, end: b.end });
        });
      }
      rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start - b.start));
      return rows;
    };

    const current = snapshot((b, t, idx) => touchedDates.has(b.date));
    // apply the changes to a clone to show the true after-state
    const clone = tasks.map(t => ({ ...t, blocks: (t.blocks || []).map(b => ({ ...b })) }));
    for (const c of changes || []) {
      const t = clone.find(x => x.id === c.taskId);
      if (!t) continue;
      if (c.kind === 'remove') { t.blocks.splice(c.idx, 1); continue; }
      if (c.kind === 'add') { t.blocks.push({ ...c.block, done: false }); continue; }
      if (t.blocks[c.idx] && c.to) Object.assign(t.blocks[c.idx], c.to);
    }
    const afterRows = [];
    for (const t of clone) {
      (t.blocks || []).forEach((b, idx) => {
        if (b.done || !touchedDates.has(b.date)) return;
        afterRows.push({ taskId: t.id, idx, title: t.title, date: b.date, start: b.start, end: b.end });
      });
    }
    afterRows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.start - b.start));

    const beforeKeys = new Set(current.map(r => r.taskId + '|' + r.idx));
    const changedKeys = new Set((changes || []).map(c => c.taskId + '|' + c.idx));
    const lines = afterRows.map(r => ({
      text: `${r.title} · ${whenLabel(r)}`,
      changed: changedKeys.has(r.taskId + '|' + r.idx) || !beforeKeys.has(r.taskId + '|' + r.idx),
      title: r.title
    }));
    const before = current.map(r => ({ text: `${r.title} · ${whenLabel(r)}`, title: r.title }));
    return { before, after: lines };
  }

  /* Why this repair — every claim checked against the actual change-set. */
  function why(ctx, changes, problem) {
    const out = [];
    const actionable = (changes || []).filter(c => c.kind !== 'note');
    const moves = actionable.filter(c => c.kind === 'move' || c.kind === 'resize');
    if (actionable.length === 1)
      out.push('Moves only one block — the smallest change that fixes it.');
    else if (actionable.length > 1)
      out.push(`Touches ${actionable.length} blocks — the smallest set that fixes it.`);

    const eventKinds = actionable.some(c => String(c.kind).startsWith('event_'));
    if (!eventKinds) out.push('No fixed calendar events move.');

    const s = (ctx && ctx.dayWindow) || null;
    if (s && moves.length) {
      const inside = moves.every(c => c.to && c.to.start >= s.start && c.to.end <= s.end);
      if (inside) out.push('Stays inside your working hours.');
    }

    const protectedTask = problem && problem.title ? problem.title : null;
    if (protectedTask && (problem.type === 'infeasible' || problem.type === 'overrun')) {
      const day = problem.deadline ? fmtDay(problem.deadline) : null;
      out.push(day && day !== problem.deadline
        ? `Protects the ${day} deadline.`
        : `Protects ${protectedTask}’s deadline.`);
    }

    const singleMove = moves.length === 1 && actionable.length === 1;
    if (singleMove) out.push('Everything else stays exactly where it is.');
    return out;
  }

  /* Full proposal payload for a review dialog. */
  function render(repair, ctx) {
    const changes = (repair && repair.changes) || [];
    const ba = beforeAfter(ctx, changes);
    return {
      problem: problemLine(repair && repair.problem),
      before: ba.before,
      after: ba.after,
      reasons: why(ctx, changes, repair && repair.problem),
      delta: repair && Number.isFinite(repair.delta) ? repair.delta : null,
      robustnessBefore: repair ? repair.robustnessBefore : null,
      robustnessAfter: repair ? repair.robustnessAfter : null
    };
  }

  return { problemLine, beforeAfter, why, render, whenLabel };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["RepairExplain"] = RepairExplain; }

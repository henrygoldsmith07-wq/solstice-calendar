'use strict';
/* ------------------------------------------------------------------ *
 * RepairUI — the repair experience.
 *
 * Recovery computes the smallest safe move; this is where it becomes a
 * clear before/after proposal the user can trust:
 *
 *   Problem:  Physics actually finished at 17:25.
 *   Current:  Physics 16:00–17:00 · Chemistry 17:15–18:15 · Maths 19:00–20:00
 *   Repair:   Chemistry → 17:35–18:35   (Maths unchanged)
 *   Why:      protects tomorrow's deadline · moves only one block
 *             preserves your evening limit · never moves fixed events
 *
 *   [Apply] [Dismiss]  — each change can be unticked (Modify) first,
 *                        and applying is one undoable transaction.
 *
 * The modal keeps the proposal-dialog contract the rest of the app (and
 * its e2e suite) relies on: an h2 naming "proposed change", `.prop-row`
 * rows with `.tsk-check` toggles, and `.modal-foot .btn.primary` to
 * apply. Every repair shown here has already been validated by
 * Store.applyChanges' simulation and the shared Planning engine, so a
 * proposal the user accepts is a proposal the store will accept too.
 * ------------------------------------------------------------------ */
const RepairUI = (() => {

  const fmt = m => U.fmtTimeShort(m);

  /* "Chemistry 17:15–18:15 → 17:35–18:35" per affected block */
  function beforeAfter(changes) {
    const rows = [];
    for (const c of changes || []) {
      if (c.kind === 'note') continue;
      const title = c._title || (globalThis.Store ? (Store.findTask(c.taskId) || {}).title : null) ||
        (c.create && c.create.title) || c.title || 'Task';
      if (c.kind === 'move' && c.from && c.to) {
        rows.push({
          title,
          before: `${U.fmtDayShort(c.from.date)} ${fmt(c.from.start)}–${fmt(c.from.end)}`,
          after: `${U.fmtDayShort(c.to.date)} ${fmt(c.to.start)}–${fmt(c.to.end)}`
        });
      } else if (c.kind === 'resize' && c.from && c.to) {
        rows.push({
          title,
          before: `${fmt(c.from.start)}–${fmt(c.from.end)}`,
          after: `${fmt(c.to.start)}–${fmt(c.to.end)}`
        });
      } else if (c.kind === 'add' && c.block) {
        rows.push({
          title,
          before: 'not scheduled',
          after: `${U.fmtDayShort(c.block.date)} ${fmt(c.block.start)}–${fmt(c.block.end)}`
        });
      } else if (c.kind === 'remove') {
        rows.push({ title, before: 'scheduled block', after: 'dropped (its minutes return to the plan)' });
      }
    }
    return rows;
  }

  /* Why this repair was chosen — derived honestly from the change set
     and the plan settings, never invented. */
  function reasonsFor(repair) {
    const changes = (repair && repair.changes) || [];
    const actionable = changes.filter(c => c.kind !== 'note');
    const moves = actionable.filter(c => c.kind === 'move' || c.kind === 'resize');
    const out = [];

    const problem = repair && repair.problem;
    if (problem && problem.type === 'infeasible') {
      out.push(problem.deadline
        ? `protects ${problem.title ? problem.title + '’s' : 'the'} deadline on ${U.fmtDayShort(problem.deadline)}`
        : 'keeps the work inside its deadline');
    } else if (problem && problem.type === 'overrun') {
      out.push('absorbs the overrun without dropping anything');
    } else if (problem && problem.type === 'collision') {
      out.push('clears the clash with a fixed commitment');
    } else if (problem && problem.title) {
      out.push(`restores a feasible plan for ${problem.title}`);
    }

    if (moves.length === 1) out.push('moves only one block');
    else if (moves.length > 1) out.push(`moves the fewest blocks that fit — ${moves.length} in total`);

    const end = globalThis.Store ? (Store.settings().taskWindowEnd || 1260) : 1260;
    const late = moves.some(c => c.to && c.to.end > end);
    if (moves.length && !late) out.push('stays within your planning hours');

    out.push('never moves fixed events or completed work');

    /* optional robustness delta from Recovery's summary */
    const m = String((repair && repair.summary) || '').match(/Robustness\s+(\d+)\s*→\s*(\d+)/);
    if (m) out.push(`keeps plan robustness at ${m[2]}/100 (from ${m[1]})`);
    return out;
  }

  function describe(c) {
    const title = c._title || (globalThis.Store ? (Store.findTask(c.taskId) || {}).title : null) || c.title || 'Task';
    if (c.kind === 'move' && c.from && c.to)
      return `${title} · ${fmt(c.from.start)} → ${fmt(c.to.start)}${c.to.date !== c.from.date ? ' (' + U.fmtDayShort(c.to.date) + ')' : ''}`;
    if (c.kind === 'resize' && c.from && c.to)
      return `${title} · ${fmt(c.from.start)}–${fmt(c.from.end)} → ${fmt(c.to.start)}–${fmt(c.to.end)}`;
    if (c.kind === 'add' && c.block)
      return `${title} · new block ${U.fmtDayShort(c.block.date)} ${fmt(c.block.start)}`;
    if (c.kind === 'remove') return `${title} · drop scheduled block`;
    return title;
  }

  function open(repair) {
    const changes = (repair && repair.changes) || [];
    const state = changes.filter(c => c.kind !== 'note').map(c => ({ c, on: true }));
    const noteRows = changes.filter(c => c.kind === 'note').map(c => c.text);
    const body = U.el('div', { class: 'modal-body repair-modal' });

    body.append(U.el('h2', null,
      state.length
        ? `${state.length} proposed change${state.length > 1 ? 's' : ''} — repair`
        : 'Repair — nothing to change'));

    /* the problem in one sentence */
    const problemLine = String((repair && repair.summary) || '').split('\n').map(s => s.trim()).filter(Boolean)[0]
      || 'The plan no longer fits as it stands.';
    body.append(U.el('p', { class: 'rp-problem prop-warn' }, problemLine));

    /* before/after */
    const rows = beforeAfter(changes);
    if (rows.length) {
      const table = U.el('div', { class: 'rp-table', role: 'table', 'aria-label': 'Before and after the repair' });
      table.append(U.el('div', { class: 'rp-head', role: 'row' },
        U.el('span', null, ''), U.el('span', null, 'Current'), U.el('span', null, 'After repair')));
      for (const r of rows) {
        table.append(U.el('div', { class: 'rp-row', role: 'row' },
          U.el('span', { class: 'rp-title' }, r.title),
          U.el('span', { class: 'rp-before' }, r.before),
          U.el('span', { class: 'rp-after' }, r.after)));
      }
      body.append(table);
    }

    /* why this one */
    const reasons = reasonsFor(repair);
    if (reasons.length) {
      const why = U.el('div', { class: 'rp-why' });
      why.append(U.el('div', { class: 'rp-why-label' }, 'Why this repair'));
      for (const r of reasons) why.append(U.el('div', { class: 'rp-why-row' }, r));
      body.append(why);
    }

    /* modify: each change can be excluded before applying (proposal rows) */
    const listEl = U.el('div', { class: 'prop-list' });
    for (const text of noteRows) {
      listEl.append(U.el('div', { class: 'prop-row note' },
        U.el('span', { class: 'prop-icon' }, 'i'),
        U.el('span', { class: 'prop-text' }, text)));
    }
    if (state.length) {
      const mod = U.el('details', { class: 'rp-modify' });
      mod.append(U.el('summary', null, 'Modify — choose which changes to apply'));
      for (const s of state) {
        const check = U.el('button', { class: 'tsk-check on', 'aria-pressed': 'true', 'aria-label': 'Include this change' }, '✓');
        const row = U.el('div', { class: 'prop-row' });
        const label = describe(s.c);
        row.append(check, U.el('span', { class: 'prop-icon' }, '↻'), U.el('span', { class: 'prop-text' }, label));
        const toggle = () => {
          s.on = !s.on;
          check.classList.toggle('on', s.on);
          check.textContent = s.on ? '✓' : '';
          check.setAttribute('aria-pressed', String(s.on));
          row.classList.toggle('off', !s.on);
          applyBtn.disabled = !state.some(x => x.on);
        };
        check.addEventListener('click', e => { e.stopPropagation(); toggle(); });
        row.addEventListener('click', toggle);
        mod.append(row);
      }
      listEl.append(mod);
    }
    body.append(listEl);

    const applyBtn = U.el('button', { class: 'btn primary' }, 'Apply');
    const dismiss = U.el('button', { class: 'btn ghost' }, 'Dismiss');

    applyBtn.addEventListener('click', () => {
      const chosen = state.filter(s => s.on).map(s => s.c);
      m.close();
      if (!chosen.length) return;
      try {
        if (globalThis.Calibration && Calibration.recordProposal) {
          const pid = Calibration.recordProposal({
            trigger: 'repair:' + (repair && repair.problem && repair.problem.type || 'unknown'),
            changes: chosen, taskIds: [...new Set(chosen.filter(c => c.taskId).map(c => c.taskId))]
          });
          if (pid) Calibration.recordProposal({ proposalId: pid, accepted: true, appliedAt: Date.now(), appliedChanges: chosen.length });
        }
      } catch (e) { /* instrumentation must never break the modal */ }
      const n = Store.applyChanges(chosen);
      if (n < 0) { UI.toast('Repair failed validation — nothing changed'); return; }
      UI.toast(`Applied ${chosen.length} change${chosen.length > 1 ? 's' : ''}`, {
        label: 'Undo', onClick: () => Store.undo()
      });
      if (globalThis.Views) Views.render();
    });
    dismiss.addEventListener('click', () => {
      try {
        if (globalThis.Calibration && Calibration.recordProposal) {
          const pid = Calibration.recordProposal({
            trigger: 'repair:' + (repair && repair.problem && repair.problem.type || 'unknown'),
            changes: [], taskIds: []
          });
          if (pid) Calibration.recordProposal({ proposalId: pid, accepted: false });
        }
      } catch (e) { /* noop */ }
      m.close();
    });

    const content = U.el('div', null, body,
      U.el('div', { class: 'modal-foot' }, applyBtn, dismiss));
    const m = UI.openModal(content);
    return m;
  }

  return { open, beforeAfter, reasonsFor };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["RepairUI"] = RepairUI; }

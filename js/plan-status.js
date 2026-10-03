'use strict';
/* ------------------------------------------------------------------ *
 * PlanStatus — ONE understandable concept for "is my plan OK?".
 *
 * Solstice has several sophisticated systems internally: schedule
 * robustness, pressure, plan health, forward feasibility, recovery,
 * simulation. This module keeps every one of them — but presents their
 * result through a single status with three disclosure levels:
 *
 *   Level 1  status: On track | Tight | At risk | Needs adjustment
 *   Level 2  reason: one plain-English sentence
 *   Level 3  detail: the metrics, drivers and diagnostics power users
 *            want (robustness index, feasibility risks, pressure),
 *            behind an explicit expansion.
 *
 * Pure over Store + Monitor + Learning outputs: no DOM, no mutation.
 * ------------------------------------------------------------------ */
const PlanStatus = (() => {

  const STATES = {
    'on-track':   { id: 'on-track',   label: 'On track',         color: 'var(--ok)',      icon: '✓' },
    'tight':      { id: 'tight',      label: 'Tight',            color: '#f08c00',        icon: '~' },
    'at-risk':    { id: 'at-risk',    label: 'At risk',          color: 'var(--danger)',  icon: '!' },
    'needs-adjustment': { id: 'needs-adjustment', label: 'Needs adjustment', color: 'var(--danger)', icon: '↻' },
    'no-plan':    { id: 'no-plan',    label: 'No plan yet',      color: 'var(--accent)',  icon: '·' }
  };

  const fmtDur = m => (globalThis.U ? U.fmtDur(Math.round(m)) : Math.round(m) + 'm');

  /* The one question the status answers: given what is scheduled and what
     reality has done to it, is the plan still going to make its promises? */
  function status(opts = {}) {
    const S = globalThis.Store;
    const today = S ? (globalThis.U ? U.today() : new Date().toISOString().slice(0, 10)) : null;
    const open = S ? S.tasks().filter(t => !t.completed) : [];
    const ifNoPlan = {
      state: STATES['no-plan'], score: null, reason: '',
      level2: 'Add a task and Solstice will fit it around your day and keep it realistic.',
      risks: [], drivers: [], repair: null, attention: false, meta: {}
    };
    if (!open.length) return ifNoPlan;

    const monitor = (S && S.monitorStatus) ? S.monitorStatus() : null;
    const analysis = monitor && monitor.analysis;
    const rb = (S && S.planRobustness) ? S.planRobustness() : null;
    const score = rb && rb.score != null ? rb.score : 50;

    /* execution drift: overdue blocks and unscheduled minutes on today */
    let overdue = 0, overdueMin = 0, unscheduledMin = 0;
    const now = (globalThis.U ? U.nowMin() : new Date().getHours() * 60);
    for (const t of open) {
      unscheduledMin += Math.max(0, +t.unscheduled || 0);
      for (const b of (t.blocks || [])) {
        if (b.done) continue;
        if (b.date < today || (b.date === today && b.end <= now)) { overdue++; overdueMin += b.end - b.start; }
      }
    }

    const infeasible = !!(analysis && !analysis.ok);
    const conflicts = (S && S.findConflicts) ? (S.findConflicts() || []) : [];
    const deficit = analysis && analysis.top ? analysis.top.deficitMin : 0;

    /* ---- state machine, worst-first ---- */
    let state;
    if (infeasible && deficit > 90) state = STATES['needs-adjustment'];
    else if (infeasible || conflicts.length || overdue >= 3) state = STATES['at-risk'];
    else if (overdue > 0 || unscheduledMin > 30 || score < 76) state = STATES['tight'];
    else state = STATES['on-track'];

    /* ---- level 2: one plain sentence, specific ---- */
    let reason;
    if (state === STATES['needs-adjustment']) {
      const r = analysis.top;
      const who = r.titles && r.titles.length ? r.titles.slice(0, 2).join(' and ') : 'Your remaining work';
      reason = `${who} need${r.titles && r.titles.length === 1 ? 's' : ''} more time than ${r.deadline === today ? 'today has left' : 'is left before ' + (globalThis.Monitor ? Monitor.dayLabel(r.deadline) : r.deadline)} — about ${fmtDur(deficit)} too much.`;
    } else if (state === STATES['at-risk']) {
      if (infeasible && analysis.top) reason = (analysis.headline || '').split('\n')[0] || 'A deadline is at risk.';
      else if (conflicts.length) reason = `${conflicts.length} planned block${conflicts.length === 1 ? '' : 's'} clash${conflicts.length === 1 ? 'es' : ''} with fixed commitments.`;
      else reason = `${overdue} block${overdue === 1 ? ' has' : 's have'} slipped and the day is drifting.`;
    } else if (state === STATES['tight']) {
      if (overdue > 0) reason = `${fmtDur(overdueMin)} of work is running late — catch up and the plan holds.`;
      else if (unscheduledMin > 30) reason = `${fmtDur(unscheduledMin)} of planned work still needs a home.`;
      else reason = 'Everything fits, but there is little slack — one overrun could push work back.';
    } else {
      reason = 'Everything fits with room to spare.';
    }

    /* ---- level 3 payload ---- */
    const drivers = [];
    if (rb && rb.drivers) {
      for (const d of rb.drivers.slice(0, 4)) {
        if (!d) continue;
        drivers.push(typeof d === 'string' ? d : (d.label || d.name || d.text || JSON.stringify(d)));
      }
    }

    return {
      state, score,
      reason,
      level2: reason,
      attention: state === STATES['at-risk'] || state === STATES['needs-adjustment'],
      risks: analysis ? analysis.risks : [],
      topRisk: analysis ? analysis.top : null,
      drivers,
      repair: null, /* filled by Today via Recovery when a repair exists */
      meta: {
        overdue, overdueMin, unscheduledMin,
        conflicts: conflicts.length,
        probability: rb ? rb.probability : null,
        calibrated: rb ? !!rb.calibrated : false,
        estimateLabel: rb ? rb.estimateLabel : null,
        mature: rb ? !!rb.mature : false,
        intervalLow: rb ? rb.intervalLow : null,
        intervalHigh: rb ? rb.intervalHigh : null
      },
      today
    };
  }

  /* One-line status for the top chrome (replaces the old health chip's score
     language with the single concept). */
  function chipText(st) {
    return st.state.label;
  }

  /* Level-3 row list for the disclosure panel: plain label + value pairs. */
  function detailRows(st) {
    const rows = [];
    const m = st.meta || {};
    if (st.score != null) {
      let val = `${st.score} / 100`;
      if (m.calibrated && m.mature) val += ` — about ${m.probability}% on-time historically`;
      else if (m.calibrated) val += ` — roughly ${m.probability}% on-time (range ${m.intervalLow}–${m.intervalHigh}%)`;
      else val += ' — an index, not yet a probability';
      rows.push({ label: 'Schedule robustness', value: val });
    }
    if (m.overdue) rows.push({ label: 'Running late', value: `${m.overdue} block${m.overdue === 1 ? '' : 's'} · ${fmtDur(m.overdueMin)}` });
    if (m.unscheduledMin) rows.push({ label: 'Unscheduled work', value: fmtDur(m.unscheduledMin) });
    if (m.conflicts) rows.push({ label: 'Clashes', value: `${m.conflicts} with fixed commitments` });
    for (const r of (st.risks || []).slice(0, 4)) {
      rows.push({
        label: globalThis.Monitor ? Monitor.dayLabel(r.deadline || r.date) : (r.deadline || r.date),
        value: `${(r.titles || []).slice(0, 2).join(' + ') || 'Work'} · ${fmtDur(r.needMin || 0)} needed, ${fmtDur(r.reliableMin || 0)} reliable`
      });
    }
    if (!rows.length) rows.push({ label: 'Nothing flagged', value: 'No metric needs your attention.' });
    return rows;
  }

  return { STATES, status, chipText, detailRows };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["PlanStatus"] = PlanStatus; }

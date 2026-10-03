'use strict';
/* ------------------------------------------------------------------ *
 * Plan status — ONE vocabulary for everything the engine knows about how
 * the plan is holding. Robustness, pressure, plan health, feasibility,
 * recovery and simulation all keep their own calculations internally; this
 * module collapses their OUTPUT into a single understandable concept:
 *
 *   Level 1  a simple state: On track · Tight · Needs adjustment · At risk
 *   Level 2  a plain-English reason + what to do about it
 *   Level 3  the detailed metrics / simulator / diagnostics (power users)
 *
 * derive() is pure and testable: it takes plain numbers and returns the
 * state. compute() gathers those numbers from Store and the engines.
 * Honest uncertainty is preserved verbatim: an uncalibrated robustness
 * index is never called a probability.
 * ------------------------------------------------------------------ */
const PlanStatus = (() => {

  const LABELS = {
    'on-track': 'On track',
    'tight': 'Tight',
    'needs-adjustment': 'Needs adjustment',
    'at-risk': 'At risk'
  };

  const fmtDur = m => (globalThis.U && U.fmtDur) ? U.fmtDur(Math.round(m)) : Math.round(m) + 'm';

  function bandLabel(score) {
    return score >= 90 ? 'Resilient' : score >= 76 ? 'Fair' : score >= 55 ? 'Fragile' : 'At risk';
  }
  function bandClass(score) {
    return score >= 90 ? 'low' : score >= 76 ? 'ok' : score >= 55 ? 'warn' : 'danger';
  }

  /* Honest wording for the robustness number. The word "probability" is used
     only when the relevant robustness band has enough LOCAL evidence; sparse
     data is a WIDE estimate, never a probability (inherited contract from
     Today.estimateLine — kept identical so nothing regresses in honesty). */
  function estimateLine(rb) {
    if (!rb) return '';
    const settled = ((globalThis.Store && Store.predictions && Store.predictions()) || [])
      .filter(p => p.settled).length;
    if (rb.probability == null || !rb.calibrated)
      return 'A robustness index (0–100), not a probability yet — keep logging outcomes.';
    const label = rb.estimateLabel || 'Historical success estimate';
    if (rb.mature)
      return `${label}: about ${rb.probability}% on-time (from the matched robustness band).`;
    return `${label}: about ${rb.probability}% on-time (range ${rb.intervalLow}–${rb.intervalHigh}%, ${settled} outcomes total — a probability needs enough outcomes near this exact robustness).`;
  }

  /* ---------------- Level 1 + 2: the pure derivation ---------------- */

  /**
   * derive(input) — pure.
   * input = {
   *   openTasks, overdueCount, overdueMin, conflicts, unscheduledMin,
   *   feasibilityOk, feasibilityTop, repairReady, repairSummary,
   *   deadlineSoon, score
   * }
   */
  function derive(input) {
    const openTasks = input.openTasks | 0;
    const overdueCount = input.overdueCount | 0;
    const overdueMin = Math.max(0, input.overdueMin || 0);
    const conflicts = input.conflicts | 0;
    const unscheduledMin = Math.max(0, input.unscheduledMin || 0);
    const deadlineSoon = input.deadlineSoon | 0;
    const score = Number.isFinite(input.score) ? input.score : null;

    const reasons = [];
    if (overdueCount) reasons.push(`${overdueCount} block${overdueCount === 1 ? '' : 's'} (${fmtDur(overdueMin)}) passed without finishing.`);
    if (conflicts) reasons.push(`${conflicts} task block${conflicts === 1 ? '' : 's'} clash${conflicts === 1 ? 'es' : ''} with a fixed commitment.`);
    if (unscheduledMin) reasons.push(`${fmtDur(unscheduledMin)} of estimated work has no place in the plan yet.`);
    if (!input.feasibilityOk && input.feasibilityTop) {
      const r = input.feasibilityTop;
      reasons.push(`${fmtDur(r.deficitMin || 0)} more work than reliable time before ${r.deadline || 'the deadline'}.`);
    }
    if (deadlineSoon && !overdueCount) reasons.push(`${deadlineSoon} task${deadlineSoon === 1 ? '' : 's'} due within a day.`);

    /* No plan at all — calm and honest, not a fake green score. */
    if (!openTasks) {
      return {
        state: 'on-track', label: LABELS['on-track'], tone: 'low',
        headline: 'Nothing is planned yet — you are free.',
        reasons: [], recommendation: 'Add a task and Solstice will fit it around your calendar.',
        intervention: null
      };
    }

    const hard = !input.feasibilityOk || conflicts > 0 || overdueCount > 0;
    if (hard) {
      if (input.repairReady) {
        return {
          state: 'needs-adjustment', label: LABELS['needs-adjustment'], tone: 'warn',
          headline: (input.repairSummary ? firstLine(input.repairSummary) + ' ' : '')
            + 'A repair is ready to review.',
          reasons, recommendation: 'Apply the suggested repair — nothing changes until you confirm it.',
          intervention: 'repair'
        };
      }
      return {
        state: 'at-risk', label: LABELS['at-risk'], tone: 'danger',
        headline: !input.feasibilityOk && input.feasibilityTop
          ? firstLine((globalThis.Monitor && Monitor.headline) ? Monitor.headline(input.feasibilityTop) : '')
            || 'The remaining work no longer fits before its deadline.'
          : conflicts
            ? 'A task block clashes with a fixed commitment and no safe move fits.'
            : 'Overdue work is stacking up and no safe automatic repair fits.',
        reasons, recommendation: 'Open the plan and move something by hand, or free up time before the deadline.',
        intervention: 'risk'
      };
    }

    const soft = unscheduledMin > 0 || deadlineSoon > 0 || (score != null && score < 76);
    if (soft) {
      const headline = unscheduledMin
        ? `${fmtDur(unscheduledMin)} of work does not fit yet — but nothing is at risk.`
        : deadlineSoon
          ? 'A deadline lands within a day and the plan has little room left.'
          : 'The plan is holding, with less room than usual.';
      return {
        state: 'tight', label: LABELS['tight'], tone: 'ok',
        headline, reasons,
        recommendation: unscheduledMin ? 'Keep the rest of today on time and the work will find a home.' : 'Protect the open time that is left.',
        intervention: null
      };
    }

    return {
      state: 'on-track', label: LABELS['on-track'], tone: 'low',
      headline: score != null && score >= 90
        ? 'Everything fits, with room for things to slip.'
        : 'Everything on today’s plan still fits.',
      reasons: [], recommendation: null, intervention: null
    };
  }

  function firstLine(s) { return String(s || '').split('\n')[0].trim(); }

  /* ---------------- Level 3: gather real inputs from Store ------------ */

  function collect() {
    const today = (globalThis.U && U.today) ? U.today() : new Date().toISOString().slice(0, 10);
    const now = (globalThis.U && U.nowMin) ? U.nowMin() : 0;
    const tomorrow = (globalThis.U && U.addDays) ? U.addDays(today, 1) : today;
    /* Guard every Store read: this module runs at script-parse time (the
       topbar chip renders before hydration), and Store.tasks() throws while
       the database is still null. A not-yet-hydrated store reads as an empty
       plan — honest, and it re-renders with real data the moment it lands. */
    let tasks = [];
    let conflicts = 0;
    let status = null;
    let rb = null;
    try { tasks = (globalThis.Store && Store.tasks) ? Store.tasks() : []; } catch (e) { tasks = []; }
    const open = tasks.filter(t => !t.completed);

    let overdueCount = 0, overdueMin = 0, unscheduledMin = 0, deadlineSoon = 0;
    for (const t of open) {
      const owed = Math.max(0, Number.isFinite(+t.unscheduled) ? +t.unscheduled : 0);
      unscheduledMin += owed;
      for (const b of (t.blocks || [])) {
        if (b.done) continue;
        const isPast = b.date < today || (b.date === today && (+b.end || 0) <= now);
        if (isPast) { overdueCount++; overdueMin += Math.max(5, (+b.end || 0) - (+b.start || 0)); }
      }
      if (t.deadline && t.deadline <= tomorrow) deadlineSoon++;
    }

    try { conflicts = (globalThis.Store && Store.findConflicts) ? (Store.findConflicts() || []).length : 0; } catch (e) { conflicts = 0; }

    try { status = (globalThis.Store && Store.monitorStatus) ? Store.monitorStatus() : null; } catch (e) { status = null; }
    const analysis = status && status.analysis;
    const feasibilityOk = analysis ? !!analysis.ok : true;

    try { rb = (globalThis.Store && Store.planRobustness) ? Store.planRobustness() : null; } catch (e) { rb = null; }

    return {
      today, now, openTasks: open.length,
      overdueCount, overdueMin, conflicts, unscheduledMin, deadlineSoon,
      feasibilityOk,
      feasibilityTop: (!feasibilityOk && analysis) ? analysis.top : null,
      feasibilityHeadline: (analysis && !analysis.ok) ? analysis.headline : '',
      score: rb && Number.isFinite(rb.score) ? rb.score : null,
      status, rb
    };
  }

  /**
   * compute(opts) — full plan status. opts may carry precomputed engine
   * results ({ status, repair, proactive }) so a caller that already ran
   * Recovery does not pay for it twice.
   */
  function compute(opts = {}) {
    const base = opts.collected || collect();
    let repair = opts.repair;
    let proactive = opts.proactive;
    if (repair === undefined || proactive === undefined) {
      /* Same pre-hydration guard as collect(): repairContext and the repair
         engines read the database directly, which is still null before
         hydration. An empty context means "no repair yet", not a crash. */
      let ctx = null;
      try {
        ctx = (globalThis.Store && Store.repairContext && globalThis.Recovery)
          ? Store.repairContext(base.status && base.status.daysList, base.status && base.status.profile)
          : null;
      } catch (e) { ctx = null; }
      if (ctx) {
        if (repair === undefined) {
          try { repair = Recovery.smallestSafeRepair(ctx); } catch (e) { repair = null; }
        }
        if (proactive === undefined && base.feasibilityTop) {
          try { proactive = Recovery.proactiveRepair(ctx, base.feasibilityTop, base.status && base.status.profile); } catch (e) { proactive = null; }
        }
      } else {
        repair = repair || null;
        proactive = proactive || null;
      }
    }

    const repairReady = !!(
      (proactive && proactive.changes && proactive.changes.length) ||
      (repair && repair.changes && repair.changes.length));
    const repairSummary = (proactive && proactive.summary) || (repair && repair.summary) || '';

    const d = derive({
      openTasks: base.openTasks,
      overdueCount: base.overdueCount, overdueMin: base.overdueMin,
      conflicts: base.conflicts, unscheduledMin: base.unscheduledMin,
      deadlineSoon: base.deadlineSoon, score: base.score,
      feasibilityOk: base.feasibilityOk,
      feasibilityTop: base.feasibilityTop,
      repairReady, repairSummary
    });

    return Object.assign(d, {
      collected: base, repair: repair || null, proactive: proactive || null,
      estimateLine: base.rb ? estimateLine(base.rb) : '',
      metrics: {
        score: base.score, band: base.score != null ? bandLabel(base.score) : null,
        probability: base.rb ? base.rb.probability : null,
        calibrated: !!(base.rb && base.rb.calibrated),
        overdueCount: base.overdueCount, overdueMin: base.overdueMin,
        conflicts: base.conflicts, unscheduledMin: base.unscheduledMin,
        feasibilityOk: base.feasibilityOk,
        feasibilityHeadline: base.feasibilityHeadline
      }
    });
  }

  return { derive, compute, collect, estimateLine, bandLabel, bandClass, LABELS };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["PlanStatus"] = PlanStatus; }

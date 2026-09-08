'use strict';
/* ------------------------------------------------------------------ *
 * Ledger — prediction backtesting. Every plan we commit is recorded as a
 * *prediction*; every completion is *settled* against it. Over time the
 * gap between what we predicted and what actually happened becomes the
 * calibration that turns the robustness index into a trustworthy
 * probability. This is the "observe → learn → better plan" memory.
 *
 * Stored prediction row (in the `predictions` object store):
 *   { id, taskId, title, project, planId, at, deadline,
 *     predictedRobustness,   // the headline 0–100 we showed for this plan
 *     estimatedMin,          // what the task said it would take
 *     expectedMin,           // what Learning predicted it would really take
 *     scheduledMin,          // ALLOCATION only — never used as effort
 *     settled: false,
 *     actualMin, source, completed, reschedules, overrun, deadlineMet }
 *
 * INTEGRITY: `actualMin` is only ever filled from a genuine signal — a
 * user-reported duration or a measured Start-timer session. A block's
 * scheduled length is allocation, not effort, and is never copied into
 * `actualMin`.
 * ------------------------------------------------------------------ */
const Ledger = (() => {

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const stamp = () => Date.now();
  const uid = () => Math.random().toString(36).slice(2, 9);

  /* Build + (optionally) persist one prediction per planned task. */
  function recordForPlan(entries, opts = {}) {
    const rows = [];
    const persist = opts.persist !== false;
    for (const e of (entries || [])) {
      const task = e.task || {};
      rows.push({
        id: 'pred:' + (task.id || uid()) + ':' + stamp() + ':' + uid(),
        taskId: task.id, title: task.title || '', project: task.project || '',
        planId: opts.planId || ('plan:' + stamp()),
        at: stamp(), deadline: task.deadline || null,
        predictedRobustness: Math.round(clamp(e.predictedRobustness != null ? e.predictedRobustness : 50, 0, 100)),
        estimatedMin: Math.max(0, +(task.estimatedDuration || 0)),
        expectedMin: Math.max(0, Math.round(e.expectedMin || task.estimatedDuration || 0)),
        scheduledMin: Math.max(0, Math.round(e.scheduledMin || 0)),
        settled: false, actualMin: null, source: null,
        completed: null, reschedules: null, overrun: null, deadlineMet: null
      });
    }
    if (persist && globalThis.Store && Store.addPrediction) {
      for (const r of rows) Store.addPrediction(r);
    }
    return rows;
  }

  /* Settle the latest open prediction for a task with a genuine actual. */
  function settle(taskId, facts = {}) {
    if (!globalThis.Store || !Store.settlePrediction) return null;
    const actualMin = Number.isFinite(+facts.actualMin) && +facts.actualMin > 0
      ? Math.round(+facts.actualMin) : null;
    const pred = Store.findOpenPrediction ? Store.findOpenPrediction(taskId) : null;
    const estimated = pred ? pred.estimatedMin : null;
    const overrun = (actualMin != null && estimated != null)
      ? Math.max(0, actualMin - estimated) : (facts.overrun != null ? Math.max(0, +facts.overrun) : 0);
    const completed = facts.completed != null ? !!facts.completed : true;
    const deadlineMet = facts.deadlineMet != null ? !!facts.deadlineMet
      : (pred ? !pred.deadline || U.today() <= pred.deadline : true);
    const settled = Store.settlePrediction(taskId, {
      actualMin,
      source: facts.source || (actualMin != null ? 'report' : null),
      completed,
      reschedules: facts.reschedules != null ? +facts.reschedules : (pred ? null : null),
      overrun, deadlineMet, settledAt: stamp()
    });
    return settled;
  }

  /* Aggregate backtest accuracy from settled predictions. */
  function evaluate(predictions) {
    const all = (predictions || []).filter(p => p && p.settled);
    const withActual = all.filter(p => Number.isFinite(+p.actualMin) && +p.actualMin > 0
      && +p.estimatedMin > 0);
    const durErrors = withActual.map(p => (+p.actualMin / +p.estimatedMin) - 1);
    const expErrors = withActual.filter(p => +p.expectedMin > 0)
      .map(p => (+p.actualMin / +p.expectedMin) - 1);

    // duration MAE/bias, comparing predicted-expected vs actual (never allocation)
    const mae = expErrors.length ? expErrors.reduce((a, b) => a + Math.abs(b), 0) / expErrors.length : null;
    const bias = expErrors.length ? expErrors.reduce((a, b) => a + b, 0) / expErrors.length : null;
    const rawBias = durErrors.length ? durErrors.reduce((a, b) => a + b, 0) / durErrors.length : null;

    const completedN = all.filter(p => p.completed).length;
    const deadlineOK = all.filter(p => p.completed && p.deadlineMet).length;
    const overruns = withActual.filter(p => (p.overrun || 0) > 0).length;
    const reschedSum = all.reduce((n, p) => n + (+p.reschedules || 0), 0);

    /* reliability curve: bucket predicted robustness -> empirical success.
       success = the task actually completed on time with the allotted plan. */
    const buckets = [
      { lo: 0, hi: 50 }, { lo: 50, hi: 70 }, { lo: 70, hi: 85 }, { lo: 85, hi: 101 }
    ].map(b => {
      const inB = all.filter(p => p.predictedRobustness >= b.lo && p.predictedRobustness < b.hi);
      const s = inB.filter(p => p.completed && p.deadlineMet).length;
      return { lo: b.lo, hi: b.hi, n: inB.length, rate: inB.length ? s / inB.length : null };
    });

    const settled = all.length;
    const ready = settled >= (globalThis.Learning ? Learning.CALIB_SETTLE : 8) && withActual.length >= 3;

    return {
      settled, withActual: withActual.length,
      durationMAE: mae != null ? Math.round(mae * 100) : null,       // % error of expected-vs-actual
      durationBias: bias != null ? Math.round(bias * 100) : null,
      estimateBias: rawBias != null ? Math.round(rawBias * 100) : null, // raw estimate-vs-actual
      completionRate: settled ? Math.round(completedN / settled * 100) : null,
      deadlineRate: settled ? Math.round(deadlineOK / settled * 100) : null,
      overrunRate: withActual.length ? Math.round(overruns / withActual.length * 100) : null,
      rescheduleAvg: settled ? +(reschedSum / settled).toFixed(1) : null,
      curve: buckets, ready
    };
  }

  /* A calibration object the robustness scorer can query for a *true*
     probability. Interpolates the reliability curve; returns null-ready
     until there is enough settled history. */
  function calibration(predictions) {
    const ev = evaluate(predictions);
    const curve = ev.curve.filter(b => b.n >= 3 && b.rate != null);
    return {
      ready: ev.ready && curve.length >= 1,
      settled: ev.settled,
      samples: ev.withActual,
      curve,
      probabilityFor(score) {
        if (!this.ready || !curve.length) return null;
        // nearest bucket, blended toward the next for smoothness
        let best = curve[0], bestDist = Infinity;
        for (const b of curve) {
          const mid = (b.lo + Math.min(b.hi, 100)) / 2;
          const d = Math.abs(mid - score);
          if (d < bestDist) { bestDist = d; best = b; }
        }
        // mild monotonic nudge: high robustness should never read below a
        // neighbouring low bucket's rate
        const others = curve.filter(b => b.hi <= best.lo).map(b => b.rate);
        const lo = others.length ? Math.max(...others) : 0;
        const rate = clamp(Math.max(best.rate, lo * 0.9), 0, 1);
        return Math.round(rate * 100);
      }
    };
  }

  /* Human summary for the backtest panel. */
  function insights(ev) {
    const out = [];
    if (!ev || !ev.settled) { out.push('No predictions tracked yet — plans start being tested from now on.'); return out; }
    if (ev.durationBias != null) {
      out.push(ev.durationBias >= 8
        ? `Reality runs ${ev.durationBias}% over my estimates — I now pad plans accordingly.`
        : ev.durationBias <= -8
          ? `You finish ~${-ev.durationBias}% under estimate — I can plan a touch tighter.`
          : 'Estimates and reality are tracking closely.');
    }
    if (ev.overrunRate != null) out.push(`${ev.overrunRate}% of tracked sessions overran their estimate.`);
    if (ev.completionRate != null) out.push(`${ev.completionRate}% of planned tasks completed on time.`);
    if (ev.rescheduleAvg != null && ev.rescheduleAvg > 0) out.push(`Averages ${ev.rescheduleAvg} reschedule(s) per plan.`);
    out.push(ev.ready
      ? `Backtest ready — ${ev.settled} outcomes calibrate the probability.`
      : `Robustness index only — need ${Math.max(0, (globalThis.Learning ? Learning.CALIB_SETTLE : 8) - ev.settled)} more outcomes for a true probability.`);
    return out;
  }

  return { recordForPlan, settle, evaluate, calibration, insights };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Ledger"] = Ledger; }

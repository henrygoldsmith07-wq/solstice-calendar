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

  /* Settle the latest open prediction for a task with a genuine actual.
     §13: when the caller holds the linked outcome, Store's unified path owns
     settlement (settledByOutcomeId); this legacy signature remains for
     callers that only know (taskId, facts). */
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

  /* A calibration object the robustness scorer can query. Confidence is
     based on the EFFECTIVE LOCAL sample size near the displayed robustness
     range — not the total history — and the word "probability" is reserved
     for sufficient local evidence; otherwise it is an "estimate", tagged
     "· limited evidence" when the local neighbourhood is thin. The interval
     is wide when local evidence is scarce and narrows as it accumulates. */
  const MATURE_OUTCOMES = 30;   // local outcomes to earn the word "probability"
  const MIN_LOCAL = 5;          // local outcomes below which evidence is "limited"
  const LEAD = 20;              // additive smoothing toward the robustness prior

  function calibration(predictions) {
    const ev = evaluate(predictions);
    const curve = ev.curve.filter(b => b.n >= 3 && b.rate != null);
    const ready = ev.ready && curve.length >= 1;
    // nearest bucket (and its local sample size) for a robustness score
    function nearestBucket(score) {
      if (!curve.length) return null;
      let best = curve[0], bestDist = Infinity;
      for (const b of curve) {
        const mid = (b.lo + Math.min(b.hi, 100)) / 2;
        const d = Math.abs(mid - score);
        if (d < bestDist) { bestDist = d; best = b; }
      }
      return best;
    }
    function empirical(b) {
      if (!b) return null;
      const others = curve.filter(x => x.hi <= b.lo).map(x => x.rate);
      const lo = others.length ? Math.max(...others) : 0;
      return clamp(Math.max(b.rate, lo * 0.9), 0, 1);
    }
    return {
      ready, settled: ev.settled, samples: ev.withActual, curve,
      // mature ONLY where a single robustness band has enough local evidence
      // — never because the grand total crossed a line.
      mature: curve.some(b => b.n >= MATURE_OUTCOMES),
      estimateFor(score) {
        if (!ready) return { value: null, label: null, mature: false, localN: 0 };
        const b = nearestBucket(score);
        const localN = b ? b.n : 0;
        const emp = empirical(b);
        const prior = clamp(score / 100, 0, 1);
        const w = localN / (localN + LEAD);          // weight on LOCAL data vs prior
        const pe = clamp(w * emp + (1 - w) * prior, 0, 1);
        const stat = 1.96 * Math.sqrt((pe * (1 - pe)) / Math.max(localN, 1));
        const half = clamp((1 - w) * 0.30 + stat, 0.06, 0.5);
        const mature = localN >= MATURE_OUTCOMES;
        const label = !mature && localN < MIN_LOCAL
          ? 'Historical success estimate · limited evidence'
          : mature ? 'Historical success probability' : 'Historical success estimate';
        return {
          value: Math.round(pe * 100),
          low: Math.round(clamp(pe - half, 0, 1) * 100),
          high: Math.round(clamp(pe + half, 0, 1) * 100),
          confidence: Math.round(w * 100),
          localN, mature, label
        };
      },
      // numeric convenience kept for the robustness scorer + existing callers
      probabilityFor(score) {
        const e = this.estimateFor(score);
        return e.value == null ? null : e.value;
      }
    };
  }

  /* Human summary for the backtest panel. Success wording follows the SAME
     local-evidence rule as estimateFor(): never a "probability" from the
     grand total alone — a band must have enough observations near it. */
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
    // local evidence: the largest single robustness band that is populated
    const bands = (ev.curve || []).filter(b => b.rate != null);
    const best = bands.reduce((m, b) => (!m || b.n > m.n ? b : m), null);
    const localN = best ? best.n : 0;
    out.push(!ev.ready
      ? `Robustness index only — need ${Math.max(1, (globalThis.Learning ? Learning.CALIB_SETTLE : 8) - ev.settled)} more settled outcomes before I'll estimate success at all.`
      : localN >= MATURE_OUTCOMES
        ? `Success probability is calibrated near robustness ${best.lo}–${best.hi} (${localN} outcomes in that band).`
        : `Historical success estimate · limited evidence — the busiest robustness band holds only ${localN} outcome(s); I report a range, not a probability, until ${MATURE_OUTCOMES} sit near it.`);
    return out;
  }

  return { recordForPlan, settle, evaluate, calibration, insights, MATURE_OUTCOMES, LEAD };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Ledger"] = Ledger; }

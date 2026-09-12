/* Solstice Calendar — §26 real-world calibration reporting.
 *
 * Longitudinal measurement of how Solstice's plans and predictions hold up
 * against reality, computed ONLY from on-device outcome/prediction data:
 *   - planned vs actual duration (bias + error)
 *   - deadline success rate
 *   - plan stability (reschedules per completed task)
 *
 * §26 guardrails, encoded here:
 *   - a theoretical signal NEVER triggers a scheduler change by itself; the
 *     report is descriptive;
 *   - below MIN_SAMPLES the report says so instead of pretending precision;
 *   - metrics the product does not yet log (warning precision / false-warning
 *     rate, repair acceptance & success, unused safety buffer) are reported
 *     as unavailable rather than fabricated.
 */
'use strict';

const Calibration = (() => {
  const S = () => globalThis.Store;
  const MIN_SAMPLES = 50;
  const MIN_WARNINGS = 10;      // below this, precision numbers stay withheld

  function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }

  /* §26 warning instrumentation: one durable row per day+kind (deduped), so
     warning precision / false-warning rate become measurable against what
     actually happened in the following week. */
  function recordWarning(kind, deadline, taskIds, extra) {
    const today = globalThis.U.today();
    const key = 'warnlog:' + today + ':' + kind;
    const existing = S().getSyncRow(key);
    if (existing) {
      // merge newly-affected tasks into the day's record
      const merged = [...new Set([...(existing.taskIds || []), ...((taskIds || []))])];
      if (merged.length !== (existing.taskIds || []).length) {
        S().setSyncRow(key, { ...existing, taskIds: merged });
      }
      return false;
    }
    S().setSyncRow(key, {
      warningId: 'w' + Date.now(), date: today, kind, deadline: deadline || null,
      taskIds: taskIds || [], remainingDemand: extra && extra.remainingDemand != null ? extra.remainingDemand : null,
      availableCapacity: extra && extra.availableCapacity != null ? extra.availableCapacity : null,
      reason: extra && extra.reason || ''
    });
    return true;
  }

  function warnRows() {
    return Object.entries(S().allSyncRows())
      .filter(([k]) => k.startsWith('warnlog:'))
      .map(([, v]) => v);
  }

  /* §23: each warning kind has its OWN success condition */
  function warningMaterialized(w, outcomes) {
    const start = new Date(w.date + 'T00:00:00').getTime();
    const windowMs = 7 * 86400000;
    const ids = new Set(w.taskIds || []);
    const related = outcomes.filter(o => {
      if (!o || o.completedAt == null) return false;
      if (o.completedAt < start || o.completedAt > start + windowMs) return false;
      return ids.size ? ids.has(o.taskId) : true;      // no attribution → unattributable (old rows)
    });
    if (!related.length) return false;
    if (w.kind === 'remaining-work' || w.kind === 'deadline') {
      // correct when an affected task missed its deadline (or a repair was required)
      return related.some(o => o.deadlineMet === false || (o.reschedules | 0) > 0);
    }
    if (w.kind === 'capacity') {
      // correct when realized work needed reschedules beyond plan
      return related.some(o => (o.reschedules | 0) >= 2);
    }
    if (w.kind === 'dependency') {
      // correct when dependent work actually slipped
      return related.some(o => (o.reschedules | 0) > 0);
    }
    return related.some(o => o.deadlineMet === false || (o.reschedules | 0) > 0);
  }
  function warningStats(todayYmd) {
    const rows = warnRows();
    const past = rows.filter(w => w.date < todayYmd);
    const outcomes = (S().outcomes && S().outcomes()) || [];
    let materialized = 0, attributed = 0;
    for (const w of past) {
      if (!w.taskIds || !w.taskIds.length) continue;   // §22: unattributed rows are not evidence
      attributed++;
      if (warningMaterialized(w, outcomes)) materialized++;
    }
    return { total: attributed, materialized };
  }

  /* §25 repair outcome instrumentation */
  function recordProposal(proposal) {
    const id = proposal.proposalId || ('p' + Date.now());
    const key = 'repair:' + id;
    const prev = S().getSyncRow(key);
    S().setSyncRow(key, { proposalId: id, at: Date.now(), ...(prev || {}), ...proposal });
    return id;
  }

  /* §26 robustness bands vs realized plan success */
  function robustnessBands() {
    const preds = (S().predictions && S().predictions()) || [];
    const outcomes = (S().outcomes && S().outcomes()) || [];
    const byTask = new Map();
    for (const o of outcomes) {
      if (!o || o.deadlineMet == null) continue;
      if (!byTask.has(o.taskId)) byTask.set(o.taskId, []);
      byTask.get(o.taskId).push(o);
    }
    const bands = [];
    for (let lo = 0; lo < 100; lo += 20) {
      const hi = lo + 20;
      const inBand = preds.filter(p => p && p.predictedRobustness != null &&
        p.predictedRobustness >= lo / 100 && p.predictedRobustness < hi / 100);
      let ok = 0, total = 0;
      for (const p of inBand) {
        const outs = byTask.get(p.taskId);
        if (!outs) continue;
        for (const o of outs) { total++; if (o.deadlineMet && (o.reschedules | 0) <= 1) ok++; }
      }
      bands.push({ lo, hi, predictions: inBand.length, realizedOutcomes: total, realizedSuccess: total ? +(ok / total).toFixed(3) : null });
    }
    return bands;
  }

  /* §24 repair quality metrics (separate from warning quality) */
  function repairStats() {
    const rows = Object.entries(S().allSyncRows()).filter(([k]) => k.startsWith('repair:')).map(([, v]) => v);
    const opened = rows.length;
    const accepted = rows.filter(r => r.accepted).length;
    const outcomes = (S().outcomes && S().outcomes()) || [];
    let success = 0, successEvaluable = 0;
    for (const r of rows) {
      if (!r.accepted || !r.appliedAt || !r.taskIds) continue;
      const rel = outcomes.filter(o => o.taskId && r.taskIds.includes(o.taskId) && o.completedAt > r.appliedAt);
      if (!rel.length) continue;
      successEvaluable++;
      if (rel.some(o => o.deadlineMet && (o.reschedules | 0) <= (r.priorReschedules != null ? r.priorReschedules : 0) + 1)) success++;
    }
    return { opened, accepted, unnecessaryRate: accepted ? null : null,
      acceptanceRate: opened >= 5 ? +(accepted / opened).toFixed(3) : 'unavailable — need 5 proposals',
      successRate: successEvaluable >= 3 ? +(success / successEvaluable).toFixed(3) : 'unavailable — need 3 applied+completed repairs',
      note: 'a rejected repair does not mean the warning was wrong — quality tracked separately (§24)' };
  }

  function report() {
    const outcomes = (S().outcomes && S().outcomes()) || [];
    const predictions = (S().predictions && S().predictions()) || [];
    const done = outcomes.filter(o => o && o.actualMin != null && o.plannedMin > 0);

    const ratios = done.map(o => o.actualMin / o.plannedMin);
    const absErr = done.map(o => Math.abs(o.actualMin - o.plannedMin) / o.plannedMin);

    const deadline = done.reduce((acc, o) => {
      if (o.deadlineMet == null) return acc;
      acc.total++; if (o.deadlineMet) acc.met++;
      return acc;
    }, { met: 0, total: 0 });

    const reschedules = done.filter(o => o.reschedules != null).map(o => o.reschedules);

    const openPreds = predictions.filter(p => p && p.predictedRobustness != null);
    const ws = warningStats(globalThis.U.today());

    return {
      generatedAt: Date.now(),
      samples: { outcomes: done.length, predictions: openPreds.length },
      sufficientData: done.length >= MIN_SAMPLES,
      minSamplesRequired: MIN_SAMPLES,
      plannedVsActual: done.length ? {
        meanActualOverPlanned: +mean(ratios).toFixed(3),           // >1 = plans run short
        medianAbsErrorPct: +(mean(absErr) * 100).toFixed(1),
        note: '>1.00 means work consistently takes longer than planned'
      } : null,
      deadlineSuccess: deadline.total ? {
        met: deadline.met, total: deadline.total,
        rate: +(deadline.met / deadline.total).toFixed(3)
      } : null,
      planStability: reschedules.length ? {
        meanReschedulesPerTask: +mean(reschedules).toFixed(2),
        note: 'lower is more stable; spikes indicate optimistic planning'
      } : null,
      repairInstrumentation: repairStats(),
      robustnessBands: robustnessBands(),
      robustnessNote: 'band realized-success is evidence, not a calibrated probability (§26)',
      /* §26 honesty: buffer accounting still needs dedicated logging */

      warningPrecision: (ws.total >= MIN_WARNINGS)
        ? { rate: +(ws.materialized / ws.total).toFixed(3), materialized: ws.materialized, total: ws.total,
            note: 'share of past warnings followed by a missed deadline or reschedule within 7 days' }
        : 'unavailable — ' + ws.total + ' warning day(s) logged so far, need ' + MIN_WARNINGS,
      falseWarningRate: (ws.total >= MIN_WARNINGS)
        ? { rate: +(((ws.total - ws.materialized) / ws.total)).toFixed(3), note: '1 − warningPrecision' }
        : 'unavailable — need ' + MIN_WARNINGS + ' logged warning days',
      repairAcceptance: repairStats().acceptanceRate,
      repairSuccess: repairStats().successRate,
      unusedSafetyBuffer: 'unavailable — needs buffer accounting per plan',
      caveat: 'Descriptive only. Per §26/§27, no scheduler change is made from ' +
        'these signals without historical evidence that it improves outcomes.'
    };
  }

  return { report, recordWarning, recordProposal, warningStats, robustnessBands, repairStats, MIN_SAMPLES };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Calibration'] = Calibration; }

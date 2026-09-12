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
  function recordWarning(kind, deadline) {
    const today = globalThis.U.today();
    const key = 'warnlog:' + today + ':' + kind;
    const existing = S().getSyncRow(key);
    if (existing) return false;                      // already logged today
    S().setSyncRow(key, { date: today, kind, deadline: deadline || null, at: Date.now() });
    return true;
  }

  function warnRows() {
    return Object.entries(S().allSyncRows())
      .filter(([k]) => k.startsWith('warnlog:'))
      .map(([, v]) => v);
  }

  /* A warning "materialized" when, within 7 days after it, a completed
     outcome missed its deadline or needed reschedules. Heuristic by nature —
     reported with counts so the user sees the evidence base. */
  function warningStats(todayYmd) {
    const rows = warnRows();
    const past = rows.filter(w => w.date < todayYmd);
    if (!past.length) return { total: 0 };
    const outcomes = (S().outcomes && S().outcomes()) || [];
    const windowMs = 7 * 86400000;
    let materialized = 0;
    for (const w of past) {
      const start = new Date(w.date + 'T00:00:00').getTime();
      const hit = outcomes.some(o => {
        if (!o || o.completedAt == null) return false;
        if (o.completedAt < start || o.completedAt > start + windowMs) return false;
        return o.deadlineMet === false || (o.reschedules | 0) > 0;
      });
      if (hit) materialized++;
    }
    return { total: past.length, materialized };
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
      /* §26 honesty: repair/acceptance/buffer metrics still need dedicated
         logging; warning precision is now measured from warnlog rows */
      warningPrecision: (ws.total >= MIN_WARNINGS)
        ? { rate: +(ws.materialized / ws.total).toFixed(3), materialized: ws.materialized, total: ws.total,
            note: 'share of past warnings followed by a missed deadline or reschedule within 7 days' }
        : 'unavailable — ' + ws.total + ' warning day(s) logged so far, need ' + MIN_WARNINGS,
      falseWarningRate: (ws.total >= MIN_WARNINGS)
        ? { rate: +(((ws.total - ws.materialized) / ws.total)).toFixed(3), note: '1 − warningPrecision' }
        : 'unavailable — need ' + MIN_WARNINGS + ' logged warning days',
      repairAcceptance: 'unavailable — repair proposals are not yet logged',
      repairSuccess: 'unavailable — repair follow-through is not yet logged',
      unusedSafetyBuffer: 'unavailable — needs buffer accounting per plan',
      caveat: 'Descriptive only. Per §26/§27, no scheduler change is made from ' +
        'these signals without historical evidence that it improves outcomes.'
    };
  }

  return { report, recordWarning, MIN_SAMPLES };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Calibration'] = Calibration; }

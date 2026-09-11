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

  function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }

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
      /* §26 honesty: these require dedicated logging that is not yet wired */
      warningPrecision: 'unavailable — warnings are not yet logged with outcomes',
      falseWarningRate: 'unavailable — warnings are not yet logged with outcomes',
      repairAcceptance: 'unavailable — repair proposals are not yet logged',
      repairSuccess: 'unavailable — repair follow-through is not yet logged',
      unusedSafetyBuffer: 'unavailable — needs buffer accounting per plan',
      caveat: 'Descriptive only. Per §26/§27, no scheduler change is made from ' +
        'these signals without historical evidence that it improves outcomes.'
    };
  }

  return { report, MIN_SAMPLES };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Calibration'] = Calibration; }

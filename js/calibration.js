/* Solstice Calendar — §15–§27 calibration: evidence-quality layer.
 *
 * Design invariants (this file is the single authority for them):
 *
 *   §15  Warnings are EPISODES with stable identity — a new planning state
 *        is a new episode; repeated renders of the same state dedupe.
 *   §16  Episode lifecycle: open → still-active → resolved / expired /
 *        materialized / avoided-by-repair. A repaired warning is NOT a false
 *        alarm.
 *   §17  Precision counts ONLY settled, attributed episodes; unresolved are
 *        excluded from the denominator; sample size always exposed.
 *   §18  Recall is reported only where failures are observable, separately
 *        from precision.
 *   §19/§20  Predictions have stable ids and settle AT MOST ONCE against the
 *        outcome whose horizon genuinely covered it — no double counting.
 *   §21  Realized success has one versioned definition (SUCCESS_DEFINITION_V1).
 *   §24  Repairs record before/after so "smallest safe repair" is measurable.
 */
'use strict';

const Calibration = (() => {
  const S = () => globalThis.Store;
  const U = () => globalThis.U;
  const MIN_SAMPLES = 50;
  const MIN_WARNINGS = 10;          // settled episodes before precision is shown
  const MIN_BAND_OUTCOMES = 8;      // realized outcomes before a band is shown
  const WARN_TTL_DAYS = 21;         // unresolved episodes expire after this

  /* §21: ONE realized-success definition, versioned. Changing the definition
     requires bumping the version — never edit it opportunistically. */
  const SUCCESS_DEFINITION = {
    version: 1,
    text: 'deadline met AND reschedules <= 2 (no severe repair escalation)',
    evaluate: o => !!o && o.deadlineMet === true && (o.reschedules | 0) <= 2
  };

  function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }

  /* ---------- §15/§16 warning episodes ---------- */

  /* episodes live in syncState rows: warn:<warningId> */
  function episodeRows() {
    return Object.entries(S().allSyncRows())
      .filter(([k]) => k.startsWith('warn:'))
      .map(([, v]) => v);
  }

  /* recordWarning: identity = kind + planningStateHash. The same hash while
     open is the SAME episode (repeated renders dedupe); a changed hash means
     the schedule changed → a genuinely new episode. */
  function recordWarning(kind, deadline, taskIds, extra) {
    const stateHash = (extra && extra.planningStateHash) || null;
    // open episode with the same kind + state hash → still active, not new
    const open = episodeRows().find(w =>
      w.status === 'open' && w.kind === kind &&
      (w.planningStateHash || null) === stateHash);
    if (open) {
      open.lastSeenAt = Date.now();
      const merged = [...new Set([...(open.taskIds || []), ...(taskIds || [])])];
      if (merged.length !== (open.taskIds || []).length) open.taskIds = merged;
      S().setSyncRow('warn:' + open.warningId, open);
      return { episode: open, isNew: false };
    }
    const episode = {
      warningId: 'w' + Date.now() + Math.random().toString(36).slice(2, 6),
      kind, deadline: deadline || null,
      taskIds: taskIds || [],
      planVersion: (extra && extra.planVersion) || null,
      planningStateHash: stateHash,
      remainingDemand: extra && extra.remainingDemand != null ? extra.remainingDemand : null,
      availableCapacity: extra && extra.availableCapacity != null ? extra.availableCapacity : null,
      reason: (extra && extra.reason) || '',
      status: 'open',
      createdAt: Date.now(), date: U().today(),
      lastSeenAt: Date.now()
    };
    S().setSyncRow('warn:' + episode.warningId, episode);
    return { episode, isNew: true };
  }

  /* §16 lifecycle transition. outcome ∈ 'materialized' | 'avoided_by_repair' |
     'false_alarm' | 'expired' | 'resolved'. */
  function settleWarning(warningId, outcome, note) {
    const allowed = ['materialized', 'avoided_by_repair', 'false_alarm', 'expired', 'resolved'];
    const w = S().getSyncRow('warn:' + warningId);
    if (!w || !allowed.includes(outcome)) return false;
    w.status = outcome === 'resolved' ? 'resolved' : 'settled:' + outcome;
    w.settledAt = Date.now();
    if (note) w.settleNote = note;
    S().setSyncRow('warn:' + warningId, w);
    return true;
  }

  /* open episodes older than the TTL expire (§16) */
  function expireStaleWarnings() {
    const cutoff = Date.now() - WARN_TTL_DAYS * 86400000;
    for (const w of episodeRows()) {
      if (w.status === 'open' && (w.lastSeenAt || w.createdAt) < cutoff) {
        w.status = 'settled:expired';
        w.settledAt = Date.now();
        S().setSyncRow('warn:' + w.warningId, w);
      }
    }
  }

  /* §17 precision: settled + attributed episodes only. */
  function warningStats() {
    expireStaleWarnings();
    const rows = episodeRows();
    const attributable = rows.filter(w => (w.taskIds || []).length > 0);
    const settled = attributable.filter(w => String(w.status).startsWith('settled:'));
    const materialized = settled.filter(w => w.status === 'settled:materialized');
    const avoided = settled.filter(w => w.status === 'settled:avoided_by_repair');
    const falseAlarms = settled.filter(w => w.status === 'settled:false_alarm');
    const expired = settled.filter(w => w.status === 'settled:expired');
    const unresolved = attributable.filter(w => w.status === 'open' || w.status === 'resolved');
    const settledCount = settled.length;
    return {
      episodes: attributable.length,
      settled: settledCount,
      materialized: materialized.length,
      avoidedByRepair: avoided.length,
      falseAlarms: falseAlarms.length,
      expired: expired.length,
      unresolved: unresolved.length,
      precision: settledCount >= MIN_WARNINGS
        ? { rate: +(materialized.length / settledCount).toFixed(3),
            note: 'materialized / settled — unresolved episodes excluded; repaired warnings counted as avoided, not false' }
        : 'unavailable — ' + settledCount + ' settled episode(s) so far, need ' + MIN_WARNINGS
    };
  }

  /* §18 recall: of OBSERVABLE failures (completed outcomes that missed their
     deadline), how many had an earlier warning on the same task? Failures
     that were never observed (task never completed) are not evidence. */
  function recallStats() {
    const outcomes = (S().outcomes && S().outcomes()) || [];
    const failures = outcomes.filter(o => o && o.deadlineMet === false && o.completedAt);
    if (!failures.length) return { failures: 0, warned: 0, rate: 'unavailable — no realized deadline failures yet' };
    const warned = failures.filter(o => episodeRows().some(w =>
      (w.taskIds || []).includes(o.taskId) && w.createdAt <= o.completedAt)).length;
    return {
      failures: failures.length, warned,
      rate: +(warned / failures.length).toFixed(3),
      note: 'recall over OBSERVABLE failures only — tasks that never completed are not evidence'
    };
  }

  /* ---------- §19/§20 prediction settlement ---------- */

  /* Settlement marks the OPEN prediction for the task whose horizon covers
     the outcome — exactly once (settled flag + settledByOutcomeId). */
  function settlePredictionForOutcome(outcome) {
    if (!outcome || !outcome.taskId) return null;
    const preds = (S().predictions && S().predictions()) || [];
    // §20 idempotence: this outcome already settled a prediction → done
    if (preds.some(p => p && p.settled && p.settledByOutcomeId === (outcome.id || null))) return null;
    const candidates = preds.filter(p => p && p.taskId === outcome.taskId && !p.settled && !p.superseded);
    if (!candidates.length) return null;
    const covering = candidates
      .filter(p => !p.createdAt || !outcome.completedAt || p.createdAt <= outcome.completedAt)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const target = covering[0] || null;
    if (!target) return null;
    target.settled = true;
    target.settledByOutcomeId = outcome.id || null;
    target.settledAt = Date.now();
    return target;
  }

  /* ---------- §24 repair quality ---------- */

  /* proposals: syncState rows 'repair:<id>' — recorded opened, then accepted
     (with before/after metrics) or rejected. */
  function recordProposal(proposal) {
    const id = proposal.proposalId || ('p' + Date.now() + Math.random().toString(36).slice(2, 5));
    const prev = S().getSyncRow('repair:' + id) || {};
    S().setSyncRow('repair:' + id, { ...prev, ...proposal, proposalId: id, at: prev.at || Date.now() });
    return id;
  }

  function repairStats() {
    const rows = Object.entries(S().allSyncRows()).filter(([k]) => k.startsWith('repair:')).map(([, v]) => v);
    const opened = rows.length;
    const acceptedRows = rows.filter(r => r.accepted === true);
    const rejected = rows.filter(r => r.accepted === false);
    /* §24: smallest-repair quality over accepted repairs with before/after */
    const measured = acceptedRows.filter(r => r.beforeAfter);
    const improved = measured.filter(r =>
      r.beforeAfter.after && r.beforeAfter.before &&
      r.beforeAfter.after.robustness >= r.beforeAfter.before.robustness);
    const movedMin = measured.map(r => r.beforeAfter.minutesMoved | 0).sort((a, b) => a - b);
    return {
      opened,
      accepted: acceptedRows.length,
      rejected: rejected.length,
      acceptanceRate: opened >= 5 ? +(acceptedRows.length / opened).toFixed(3) : 'unavailable — need 5 proposals',
      smallestRepairQuality: measured.length >= 3
        ? { medianMinutesMoved: movedMin[Math.floor(movedMin.length / 2)],
            robustnessImproved: improved.length, measured: measured.length }
        : 'unavailable — need 3 accepted repairs with before/after metrics',
      note: 'a rejected repair does not mean the warning was wrong (§23/§24 tracked separately)'
    };
  }

  /* ---------- §19/§21/§22 robustness bands over SETTLED predictions ---------- */

  function robustnessBands() {
    const preds = ((S().predictions && S().predictions()) || []).filter(p => p && p.settled && p.predictedRobustness != null);
    const outcomes = (S().outcomes && S().outcomes()) || [];
    const byOutcomeId = new Map(outcomes.map(o => [o.id, o]));
    const bands = [];
    for (let lo = 0; lo < 100; lo += 20) {
      const hi = lo + 20;
      const inBand = preds.filter(p => p.predictedRobustness >= lo / 100 && p.predictedRobustness < hi / 100);
      let okCount = 0, total = 0;
      for (const p of inBand) {
        const o = p.settledByOutcomeId ? byOutcomeId.get(p.settledByOutcomeId) : null;
        if (!o) continue;                              // §20: only the settled outcome counts
        total++;
        if (SUCCESS_DEFINITION.evaluate(o)) okCount++;
      }
      bands.push({
        lo, hi, settledPredictions: inBand.length,
        realizedOutcomes: total,
        realizedSuccess: total >= MIN_BAND_OUTCOMES ? +(okCount / total).toFixed(3) : null,
        belowGuard: total < MIN_BAND_OUTCOMES
      });
    }
    return bands;
  }

  /* ---------- report ---------- */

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
    const ws = warningStats();
    const openPreds = predictions.filter(p => p && p.settled !== true);
    const rs = repairStats();

    return {
      generatedAt: Date.now(),
      samples: { outcomes: done.length, predictions: openPreds.length, settledPredictions: predictions.filter(p => p.settled).length },
      sufficientData: done.length >= MIN_SAMPLES,
      minSamplesRequired: MIN_SAMPLES,
      successDefinition: { version: SUCCESS_DEFINITION.version, text: SUCCESS_DEFINITION.text },
      plannedVsActual: done.length ? {
        meanActualOverPlanned: +mean(ratios).toFixed(3),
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
      warningPrecision: ws.precision,
      warningEpisodes: { settled: ws.settled, materialized: ws.materialized, avoidedByRepair: ws.avoidedByRepair,
        falseAlarms: ws.falseAlarms, expired: ws.expired, unresolved: ws.unresolved },
      warningRecall: recallStats(),
      repairInstrumentation: rs,
      repairAcceptance: rs.acceptanceRate,
      robustnessBands: robustnessBands(),
      robustnessNote: 'band realized-success is evidence against the versioned success definition — not a calibrated probability (§22)',
      unusedSafetyBuffer: 'unavailable — needs buffer accounting per plan',
      caveat: 'Descriptive only. Per §33, no scheduler change is made from these signals without historical evidence that it improves outcomes.'
    };
  }

  return {
    report, recordWarning, settleWarning, recordProposal, settlePredictionForOutcome,
    warningStats, recallStats, robustnessBands, repairStats,
    SUCCESS_DEFINITION, MIN_SAMPLES
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Calibration'] = Calibration; }

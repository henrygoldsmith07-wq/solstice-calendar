'use strict';
/* ------------------------------------------------------------------ *
 * Analytics — planning analytics with one job: improve the scheduler.
 * No dashboards. Three signals, three feedback loops.
 *
 * Captured per completed task (Store writes outcome rows):
 *   { plannedMin, placedMin, reschedules, hour0 buckets, moved flags,
 *     deadlineMet, project }
 *
 * Fed back into scheduling:
 *   1. underestimation by key (project/title) → inflate estimates
 *   2. hour-of-day reliability (moved rate)   → prefer reliable hours
 *   3. chunk-length consistency               → prefer reliable lengths
 *
 * MIN_SAMPLES gates every insight so we never claim patterns from noise.
 * ------------------------------------------------------------------ */
const Analytics = (() => {

  const MIN_SAMPLES = 5;

  const H = m => Math.floor(((m % 1440) + 1440) % 1440 / 60);
  const lenBucket = m => m <= 20 ? '≤20' : m <= 45 ? '21–45' : m <= 60 ? '46–60'
    : m <= 90 ? '61–90' : m <= 120 ? '91–120' : '120+';
  const keyFor = t => (t.project && t.project.trim()) ||
    String(t.title || '').toLowerCase().replace(/\d+/g, '').trim().split(/\s+/).slice(0, 2).join(' ');

  /* aggregate outcome rows */
  function summarize(outcomes) {
    const byKey = new Map();      // calibration
    const byHour = new Map();     // hour -> {scheduled, moved}
    const byLen = new Map();      // bucket -> {done, total}

    for (const o of outcomes) {
      const k = keyFor(o);
      const K = byKey.get(k) || { n: 0, planned: 0, actual: 0 };
      K.n++; K.planned += o.plannedMin; K.actual += o.placedMin;
      byKey.set(k, K);

      for (const b of (o.blocks || [])) {
        const h = (b.hour0 != null) ? b.hour0 : H(b.start);
        const HH = byHour.get(h) || { scheduled: 0, moved: 0 };
        HH.scheduled++; if (b.moved) HH.moved++;
        byHour.set(h, HH);

        const L = lenBucket(b.end - b.start);
        const LB = byLen.get(L) || { done: 0, total: 0 };
        LB.total++;
        if (o.completed) LB.done++;
        byLen.set(L, LB);
      }
    }

    const calibration = [...byKey.entries()]
      .filter(([, v]) => v.n >= MIN_SAMPLES && v.planned > 0)
      .map(([key, v]) => ({
        key, n: v.n,
        underestPct: Math.round((v.actual - v.planned) / v.planned * 100)
      })).filter(x => Math.abs(x.underestPct) >= 10)
      .sort((a, b) => b.underestPct - a.underestPct);

    const hourReliability = new Map();
    for (const [h, v] of byHour) {
      if (v.scheduled >= MIN_SAMPLES) {
        hourReliability.set(Number(h), 1 - v.moved / v.scheduled);
      }
    }

    const chunkConsistency = [];
    for (const [bucket, v] of [...byLen.entries()].sort((a, b) => a[1].total - b[1].total)) {
      if (v.total >= MIN_SAMPLES) {
        chunkConsistency.push({ bucket, rate: v.done / v.total, n: v.total });
      }
    }

    return { n: outcomes.length, calibration, hourReliability, chunkConsistency };
  }

  /* Human-readable insights, only when the data supports them. */
  function insights(summary) {
    const out = [];
    for (const c of summary.calibration.slice(0, 3)) {
      if (c.underestPct > 0) {
        out.push(`You normally underestimate ${c.key} by ${c.underestPct}%.`);
      } else {
        out.push(`You overestimate ${c.key} by ${-c.underestPct}%.`);
      }
    }
    const hrs = [...summary.hourReliability.entries()].sort((a, b) => a[1] - b[1]);
    if (hrs.length >= 2 && hrs[hrs.length - 1][1] - hrs[0][1] >= 0.25) {
      const fmt = h => `${String(h).padStart(2, '0')}:00`;
      out.push(`Sessions starting at ${fmt(hrs[0][0])} get rescheduled about ${(
        (1 - hrs[0][1]) / Math.max(0.01, hrs[hrs.length - 1][1])
      ).toFixed(1)}× more than ${fmt(hrs[hrs.length - 1][0])}.`);
    }
    const ch = [...summary.chunkConsistency].sort((a, b) => b.rate - a.rate);
    if (ch.length >= 2 && ch[0].rate - ch[ch.length - 1].rate >= 0.2) {
      out.push(`${ch[0].bucket}-minute blocks complete more consistently than ${ch[ch.length - 1].bucket}-minute blocks.`);
    }
    if (!out.length) {
      out.push(summary.n < MIN_SAMPLES
        ? `Not enough data yet — ${summary.n} session${summary.n === 1 ? '' : 's'} logged.`
        : 'No strong patterns yet.');
    }
    return out;
  }

  /* Scheduler-facing adjustments from outcomes. */
  function feedback(outcomes) {
    const s = summarize(outcomes);
    const calMap = new Map();
    for (const c of s.calibration) {
      // inflate (or deflate, bounded) future estimates for this key
      calMap.set(c.key.toLowerCase(), Math.min(2, Math.max(0.7, 1 + c.underestPct / 100)));
    }
    const prefChunk = (() => {
      const best = [...s.chunkConsistency].filter(c => c.n >= MIN_SAMPLES)
        .sort((a, b) => b.rate - a.rate)[0];
      if (!best || best.rate < 0.55) return null;
      const m = parseInt(best.bucket, 10);
      return Number.isFinite(m) ? m : null; // '≤20' parses to 20 → treat as min-side
    })();
    const hourReliability = s.hourReliability;
    return { calMap, prefChunk, hourReliability, ready: s.calibration.length > 0 || hourReliability.size > 0 };
  }

  /* calibration factor for one task (defaults 1) */
  function calibratedMinutes(task, fb) {
    const est = task.estimatedDuration || 60;
    if (!fb || !fb.calMap || !fb.calMap.size) return est;
    const keys = [task.project, keyFor(task)].filter(Boolean).map(k => String(k).toLowerCase());
    for (const k of keys) {
      const f = fb.calMap.get(k);
      if (f) return Math.round(est * f);
    }
    return est;
  }

  return { summarize, insights, feedback, calibratedMinutes,
    MIN_SAMPLES, _keyFor: keyFor, _lenBucket: lenBucket };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Analytics"] = Analytics; }

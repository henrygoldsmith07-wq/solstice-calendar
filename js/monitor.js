'use strict';
/* ------------------------------------------------------------------ *
 * Monitor — forward feasibility. It answers, before a deadline is
 * actually missed: "does the REMAINING work still fit safely?"
 *
 * All capacity math and the earliest-deadline-first reserve live in the
 * shared Planning engine, so the monitor can never disagree with the
 * scheduler or the recovery engine. Monitor keeps only the presentation
 * layer (severity, headline, day labels) and the physically-overbooked
 * check. It stays pure (Store supplies the numbers).
 * ------------------------------------------------------------------ */
const Monitor = (() => {

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const finiteOr = (v, fallback) => Number.isFinite(Number(v)) ? Number(v) : fallback;
  const numberOr = (v, fallback) => Number.isNaN(Number(v)) ? fallback : Number(v);

  function validYMD(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, m, d] = v.split('-').map(Number);
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  /* Deadline risks via the shared engine (single source of truth). */
  function deadlineRisks(model) {
    const days = model.days || [];
    const capacityByDay = {};
    for (const d of days) {
      const rawRel = model.reliabilityByDay && model.reliabilityByDay[d];
      const rel = rawRel != null ? clamp(finiteOr(rawRel, 1), 0, 1) : 1;
      const usable = Math.max(0, finiteOr(model.usableByDay && model.usableByDay[d], 0));
      capacityByDay[d] = usable * rel;
    }
    const tasks = (model.tasks || [])
      .filter(t => validYMD(t.deadline))
      .map(t => ({
        id: t.id, title: t.title, deadline: t.deadline,
        earliestStart: validYMD(t.earliestStart || t.gate) ? (t.earliestStart || t.gate) : model.today,
        expectedMin: Math.max(0, finiteOr(t.owedMin, 0)), satisfiedMin: 0
      }));
    const built = Planning.build({
      today: model.today, days, window: { start: 0, end: 1 },
      dailyCap: Infinity, tasks, capacityByDay
    });
    return built.risks;
  }

  /* Physically over-booked days (fixed + protected + placed exceed the cap). */
  function overbookRisks(model) {
    return (model.overbook || [])
      .map(o => ({ ...o, loadMin: numberOr(o.loadMin, 0), capMin: numberOr(o.capMin, 0) }))
      .filter(o => o.loadMin > o.capMin + 5)
      .map(o => ({ kind: 'overbooked', date: o.date, deadline: o.date, taskIds: o.taskIds || [], titles: o.titles || [],
        needMin: Math.round(o.loadMin), reliableMin: Math.round(o.capMin),
        deficitMin: Math.round(o.loadMin - o.capMin), severity: 'high' }));
  }

  const DOW_S = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function dayLabel(ymd) {
    if (!globalThis.U) return ymd;
    const d = U.fromYMD(ymd); const today = U.today();
    if (ymd === today) return 'Today';
    if (ymd === U.addDays(today, 1)) return 'Tomorrow';
    return DOW_S[d.getDay()] + 'day';
  }

  /* Headline that matches the product voice, e.g.
     "Thursday is becoming infeasible. Physics + Chemistry need ~142 min.
      Only 105 reliable minutes remain before their deadlines." */
  function headline(risk) {
    if (!risk) return '';
    const who = risk.titles && risk.titles.length ? risk.titles.slice(0, 3).join(' + ') : 'the remaining work';
    return `${dayLabel(risk.deadline)} is becoming infeasible.\n\n` +
      `${who} need ~${risk.needMin} min.\n` +
      `Only ${risk.reliableMin} reliable minutes remain before their deadlines.`;
  }

  function analyze(model) {
    const risks = [...overbookRisks(model), ...deadlineRisks(model)];
    // de-duplicate by binding deadline, keep worst deficit
    const byDay = new Map();
    for (const r of risks) {
      const key = r.deadline + '|' + r.kind;
      const cur = byDay.get(key);
      if (!cur || r.deficitMin > cur.deficitMin) byDay.set(key, r);
    }
    const merged = [...byDay.values()].sort((a, b) => b.deficitMin - a.deficitMin);
    const top = merged[0] || null;
    return {
      ok: merged.length === 0,
      robustness: model.robustness != null ? model.robustness : null,
      risks: merged,
      top,
      headline: headline(top)
    };
  }

  return { analyze, headline, dayLabel, deadlineRisks, overbookRisks, clamp };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Monitor"] = Monitor; }

'use strict';
/* ------------------------------------------------------------------ *
 * Monitor — forward feasibility. It answers, before a deadline is
 * actually missed: "does the REMAINING work still fit safely?"
 *
 * Pure and deterministic. It never touches the Store or the DOM, so it
 * is unit-testable with literal models. It reasons over a compact,
 * numeric view of the plan that Store.monitorStatus() assembles from:
 *
 *   • deadlines + earliest-start / dependency gates
 *   • expected REAL duration (Learning, never allocation-as-effort)
 *   • remaining usable minutes per day (window − fixed − protected −
 *     already-placed work, capped by the daily limit)
 *   • learned reliable times of day / day-of-week (a reliability
 *     discount on each day's usable minutes)
 *   • the current schedule robustness (attached for display)
 *
 * Detection is an earliest-deadline-first (EDF) reserve: each task draws
 * the capacity it still owes from the reliable minutes available in its
 * own [gate … deadline] window, latest day first, so earlier-deadline
 * work is protected. When the window cannot cover the debt, that day is
 * "becoming infeasible" and we report the concrete numbers.
 * ------------------------------------------------------------------ */
const Monitor = (() => {

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* EDF feasibility over remaining work. Each task with a deadline draws the
     minutes it still owes from the reliable capacity of its [gate … deadline]
     window, reserving latest days first so earlier-deadline work stays
     protected. Any unmet demand is reported against its binding deadline. */
  function deadlineRisks(model) {
    const days = model.days || [];
    const relOf = d => model.reliabilityByDay[d] != null ? clamp(model.reliabilityByDay[d], 0, 1) : 1;
    const cap = {};
    for (const d of days) cap[d] = Math.max(0, (model.usableByDay[d] || 0) * relOf(d));
    const pos = {}; days.forEach((d, i) => pos[d] = i);

    const tasks = (model.tasks || [])
      .filter(t => t.owedMin > 0 && t.deadline)
      .sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0));

    const riskByDeadline = new Map();
    for (const t of tasks) {
      const start = Math.max(0, pos[t.gate] != null ? pos[t.gate] : 0);
      const end = pos[t.deadline] != null ? pos[t.deadline] : days.length - 1;
      let need = t.owedMin, avail = 0;
      // available in window (fresh, before this task draws)
      for (let i = start; i <= end && i < days.length; i++) avail += cap[days[i]];
      if (need > avail + 5) {
        const cur = riskByDeadline.get(t.deadline) || { deadline: t.deadline, taskIds: [], titles: [], needMin: 0, reliableMin: 0, maxDeficit: 0 };
        cur.taskIds.push(t.id); cur.titles.push(t.title);
        cur.needMin += need; cur.reliableMin += avail;
        cur.maxDeficit = Math.max(cur.maxDeficit, need - avail);
        riskByDeadline.set(t.deadline, cur);
      }
      // reserve this task's work from the window (latest days first)
      let left = need;
      for (let i = end; i >= start && left > 0 && i >= 0; i--) {
        const d = days[i]; const take = Math.min(left, cap[d]);
        if (take > 0) { cap[d] -= take; left -= take; }
      }
    }
    return [...riskByDeadline.values()].map(r => ({
      kind: 'remaining-work', deadline: r.deadline, taskIds: r.taskIds, titles: r.titles,
      needMin: Math.round(r.needMin), reliableMin: Math.round(r.reliableMin),
      deficitMin: Math.round(r.maxDeficit), severity: (r.maxDeficit / Math.max(1, r.needMin)) >= 0.25 ? 'high' : 'moderate'
    })).sort((a, b) => b.deficitMin - a.deficitMin);
  }

  /* Physically over-booked days (fixed + protected + placed exceed the cap). */
  function overbookRisks(model) {
    return (model.overbook || [])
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

'use strict';
/* ------------------------------------------------------------------ *
 * Planning — the single source of scheduling truth.
 *
 * The scheduler, the forward-feasibility monitor, the recovery engine and
 * the robustness scorer MUST agree on what "fits" means. Historically each
 * computed day capacity its own way and they disagreed (the scheduler placed
 * work the monitor called infeasible; recovery proposed moves validation
 * later rejected). This module owns the ONE calculation everyone consumes:
 *
 *   occupancy(fixed ∪ protected ∪ movable ∪ done)  — merged, so overlapping
 *                                                    events are counted ONCE.
 *   remainingClock(d)   = window − |merged occupancy|          (wall time)
 *   taskCapRemaining(d) = dailyCap − |task work that day|      (meetings do
 *                                                        NOT touch this cap)
 *   usable(d)   = min(remainingClock, taskCapRemaining)        (authoritative)
 *   reliable(d) = usable(d) × reliability(d)                   (learned)
 *
 * It also resolves dependencies FORWARD: an unfinished prerequisite has a
 * predicted completion day (from the same capacity model), which becomes the
 * dependent's earliest feasible gate — so a chain can never assume a
 * prerequisite leaves the whole future open.
 *
 * `Planning.build` runs a single earliest-deadline-first allocation that BOTH
 * produces the feasibility risks AND records each task's predicted completion,
 * so monitor and dependency-gating read the identical numbers. Recovery
 * simulates candidate moves through `Planning` and re-derives feasibility, so a
 * displayed repair is guaranteed to leave the authoritative model valid.
 * ------------------------------------------------------------------ */
const Planning = (() => {

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ---------- interval primitives (the one implementation) ---------- */
  function merge(segs, window) {
    const ws = (window || { start: 0, end: 1440 });
    const list = [];
    for (const g of segs) {
      const s = Math.max(ws.start, g.s != null ? g.s : g.start);
      const e = Math.min(ws.end, g.e != null ? g.e : g.end);
      if (e > s) list.push([s, e]);
    }
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    for (const [s, e] of list) {
      const last = out[out.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else out.push([s, e]);
    }
    return out;
  }
  function total(ivs) { return ivs.reduce((n, [s, e]) => n + (e - s), 0); }
  function subtractIntervals(base, cut) {
    let cur = base.map(x => [x[0], x[1]]);
    for (const [cs, ce] of cut) {
      const next = [];
      for (const [s, e] of cur) {
        if (ce <= s || cs >= e) { next.push([s, e]); continue; }
        if (cs > s) next.push([s, Math.min(e, cs)]);
        if (ce < e) next.push([Math.max(s, ce), e]);
      }
      cur = next;
    }
    return cur.filter(([s, e]) => e > s);
  }
  /* earliest [start,start+dur] ≥ fromMin that clears `occ` within window */
  function earliestFit(dur, fromMin, occ, window) {
    const frees = subtractIntervals([[window.start, window.end]], occ);
    for (const [fs, fe] of frees) {
      const s = Math.max(fs, fromMin);
      if (fe - s >= dur) return { start: s, end: s + dur };
    }
    return null;
  }

  /* ---------- the authoritative per-day capacity ---------- */
  function dayCapacity(day, window, dailyCap, reliability) {
    day = day || {};
    const winMin = Math.max(1, window.end - window.start);
    const occAll = merge([...(day.fixed || []), ...(day.protected || []),
      ...(day.movable || []), ...(day.done || [])], window);
    const fixedMin = total(merge(day.fixed || [], window));
    const protMin = total(merge(day.protected || [], window));
    const movMin = total(merge(day.movable || [], window));
    const doneMin = total(merge(day.done || [], window));

    const remainingClock = Math.max(0, winMin - total(occAll));           // empty time
    const clockCapacity = Math.max(0, winMin - fixedMin - protMin);       // task-usable wall time
    const taskWork = protMin + movMin + doneMin;                          // TASK minutes only
    const taskCapRemaining = dailyCap === Infinity ? remainingClock
      : Math.max(0, dailyCap - taskWork);                                 // meetings never eat this
    const taskBudget = Math.min(clockCapacity, dailyCap === Infinity ? clockCapacity : dailyCap);
    const usable = Math.max(0, Math.min(remainingClock, taskCapRemaining));
    const freeIntervals = subtractIntervals([[window.start, window.end]], occAll);
    return {
      winMin, fixedMin, protectedMin: protMin, movableMin: movMin, doneMin,
      remainingClock, clockCapacity, taskWork, taskCapRemaining, taskBudget,
      usable, reliable: usable * clamp(reliability != null ? reliability : 1, 0, 1),
      freeIntervals
    };
  }

  /* ---------- topological order for dependency chains ---------- */
  function orderTasks(tasks) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const state = new Map(), out = [];
    const visit = t => {
      if (state.get(t.id)) return;
      state.set(t.id, 1);
      for (const d of t.dependencies || []) {
        const dep = byId.get(d);
        if (dep && !state.get(dep.id)) visit(dep);
      }
      state.set(t.id, 2); out.push(t);
    };
    tasks.forEach(visit);
    return out;
  }

  /* ------------------------------------------------------------------ *
   * build — one pass that yields capacity, forward dependency gates and
   * the earliest-deadline-first feasibility verdict. Everyone reads THIS.
   *
   * tasks: [{ id,title,deadline,earliestStart,dependencies,flexibility,
   *           expectedMin, satisfiedMin }]  (satisfiedMin = done + protected
   *           kept + non-conflicting scheduled; the remaining debt is
   *           expectedMin − satisfiedMin).
   * occupancyByDay: { [ymd]: {fixed:[],protected:[],movable:[],done:[]} }
   * ------------------------------------------------------------------ */
  function build({ today, days, window, dailyCap, tasks, occupancyByDay, reliabilityByDay, nowMin, capacityByDay }) {
    const pos = {}; days.forEach((d, i) => pos[d] = i);
    // mutable pool of reliable minutes per day (the thing work draws from)
    const cap = {};
    const dayState = {};
    for (const d of days) {
      if (capacityByDay) { cap[d] = Math.max(0, capacityByDay[d] || 0); continue; }
      const dc = dayCapacity(occupancyByDay[d] || {}, window,
        dailyCap, reliabilityByDay && reliabilityByDay[d]);
      cap[d] = dc.reliable;
      dayState[d] = dc;
    }

    const tbyId = new Map(tasks.map(t => [t.id, t]));
    const done = new Map(); // taskId -> completion date string or null
    const risks = new Map(); // deadline -> {needMin, reliableMin, maxDeficit, taskIds, titles}

    // process dependency-topologically; within the same frontier by deadline
    const topo = orderTasks(tasks);
    const order = topo.slice().sort((a, b) =>
      (a.deadline || '9999') < (b.deadline || '9999') ? -1 : (a.deadline || '9999') > (b.deadline || '9999') ? 1 : 0);
    // deps-before-dependent (recursively) so chains gate conservatively; the
    // deadline-ordered sweep gives a deterministic primary sequence.
    const processed = new Set(); const seq = [];
    const visit = t => {
      if (processed.has(t.id)) return;
      processed.add(t.id);
      for (const d of t.dependencies || []) { const dep = tbyId.get(d); if (dep) visit(dep); }
      seq.push(t);
    };
    for (const t of order) visit(t);

    for (const t of seq) {
      // earliest gate = own earliestStart / today, and every prereq's PREDICTED
      // completion (forward-aware). An unfinished prereq that cannot complete
      // pushes the gate past the horizon → conservative blockage.
      let gate = t.earliestStart && t.earliestStart > today ? t.earliestStart : today;
      let blocked = false;
      for (const d of t.dependencies || []) {
        const dep = tbyId.get(d);
        if (!dep) continue;
        const c = done.get(dep.id);
        if (c === undefined) continue;      // not in this batch (external) → trust current data
        if (c === null) { blocked = true; continue; } // prereq infeasible
        if (c >= gate) gate = c;
      }
      const need = Math.max(0, (t.expectedMin || 0) - (t.satisfiedMin || 0));
      const dl = t.deadline || days[days.length - 1];
      const start = Math.max(0, pos[gate] != null ? pos[gate] : 0);
      const end = pos[dl] != null ? pos[dl] : days.length - 1;
      if (need <= 5) { done.set(t.id, gate); t._gate = gate; t._debtMin = 0; continue; }

      let left = need, lastDay = null, avail = 0;
      if (!blocked && end >= start) {
        for (let i = start; i <= end; i++) avail += cap[days[i]];
        // reserve latest days first so earlier-deadline work stays protected
        for (let i = end; i >= start && left > 0; i--) {
          const d = days[i]; const take = Math.min(left, cap[d]);
          if (take > 0) { cap[d] -= take; left -= take; lastDay = d; }
        }
      } else { avail = 0; left = need; }
      const debt = Math.max(0, Math.round(left));
      t._gate = gate; t._debtMin = debt;
      // A prerequisite that cannot FINISH (still in debt, or already blocked)
      // conservatively blocks its dependents — it must not be assumed to leave
      // the future open. Only a fully-satisfied prereq contributes a real gate.
      done.set(t.id, (blocked || debt > 5) ? null : (lastDay || gate));
      if (debt > 5) {
        const cur = risks.get(dl) || { deadline: dl, taskIds: [], titles: [], needMin: 0, reliableMin: 0, maxDeficit: 0 };
        cur.taskIds.push(t.id); cur.titles.push(t.title || t.id);
        cur.needMin += need; cur.reliableMin += Math.max(0, avail);
        cur.maxDeficit = Math.max(cur.maxDeficit, debt);
        risks.set(dl, cur);
      }
    }

    const riskList = [...risks.values()].map(r => ({
      kind: 'remaining-work', deadline: r.deadline, taskIds: r.taskIds, titles: r.titles,
      needMin: Math.round(r.needMin), reliableMin: Math.round(r.reliableMin),
      deficitMin: Math.round(r.maxDeficit),
      severity: (r.maxDeficit / Math.max(1, r.needMin)) >= 0.25 ? 'high' : 'moderate'
    })).sort((a, b) => b.deficitMin - a.deficitMin);

    return { dayState, capacityByDay: cap, gates: done, risks: riskList, ok: riskList.length === 0 };
  }

  /* Physical-overbook detection straight from the shared day states: a day
     whose wall-clock occupancy leaves no usable time while work is owed. */
  function overbookFromStates(dayStates, window, days) {
    const out = [];
    for (const d of days) {
      const st = dayStates[d];
      if (!st) continue;
      const loadMin = st.winMin - st.remainingClock;   // occupied wall time
      if (loadMin > st.winMin + 5)
        out.push({ date: d, loadMin, capMin: st.winMin });
    }
    void window;
    return out;
  }

  /* Simulate a set of changes against the authoritative model: returns a new
     occupancyByDay with the changes applied, so recovery can validate each
     additional move against the earlier ones (progressive simulation).

     tasks: [{ id, flexibility, blocks:[{date,start,end,done,idx}] }]
     fixedByDay: { [ymd]: [{s,e}] }  (calendar events / holidays / protected
                 time that no task may use)
     changes:  [{ kind, taskId, idx, to:{date,start,end} | block }]          */
  function simulateOccupancy(tasks, fixedByDay, changes) {
    const blocks = [];
    for (const t of tasks) for (let idx = 0; idx < (t.blocks || []).length; idx++) {
      const b = t.blocks[idx];
      blocks.push({ taskId: t.id, idx, date: b.date, start: b.start, end: b.end,
        done: !!b.done, flexibility: t.flexibility });
    }
    for (const c of (changes || [])) {
      if (c.kind === 'add') {
        blocks.push({ taskId: c.taskId, idx: -1, date: c.block.date, start: c.block.start,
          end: c.block.end, done: false, flexibility: 'movable' });
        continue;
      }
      const i = blocks.findIndex(x => x.taskId === c.taskId && x.idx === c.idx);
      if (i < 0) continue;
      if (c.kind === 'remove') { blocks.splice(i, 1); continue; }
      if (c.kind === 'move' || c.kind === 'resize') Object.assign(blocks[i], c.to);
    }
    const occ = {};
    const ensure = d => occ[d] || (occ[d] = { fixed: [], protected: [], movable: [], done: [] });
    for (const [d, segs] of Object.entries(fixedByDay || {}))
      for (const s of segs) ensure(d).fixed.push({ s: s.s, e: s.e });
    for (const b of blocks) {
      const seg = { s: b.start, e: b.end };
      if (b.done) ensure(b.date).done.push(seg);
      else if (b.flexibility === 'protected') ensure(b.date).protected.push(seg);
      else ensure(b.date).movable.push(seg);
    }
    return occ;
  }

  return {
    merge, total, subtractIntervals, earliestFit, dayCapacity, orderTasks, build,
    simulateOccupancy, overbookFromStates, clamp
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Planning"] = Planning; }

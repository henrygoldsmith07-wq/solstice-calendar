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
      /* Accepts segment objects ({s,e} or {start,end}) AND [start,end] pairs.
         Pairs are this module's own return shape, so callers reasonably pass
         them back in — but an array has neither .s nor .start, so the values
         read as undefined and the comparison becomes NaN > NaN, which is
         FALSE and silently drops the segment. A merge that quietly returns []
         is indistinguishable from "nothing is occupied here", and it inverts
         every capacity, fit and feasibility number built on top of it. */
      const rawS = Array.isArray(g) ? g[0] : (g.s != null ? g.s : g.start);
      const rawE = Array.isArray(g) ? g[1] : (g.e != null ? g.e : g.end);
      const s = Math.max(ws.start, rawS);
      const e = Math.min(ws.end, rawE);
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

  /* ---------- the authoritative per-day capacity ----------
     `nowMinute` (null unless this is today) makes the FORWARD capacity real:
     elapsed free time before `now` is not counted as usable, past intervals
     cannot host new blocks, and done/protected history is still removed. The
     structural totals (fixedMin, taskWork, clockCapacity, taskBudget) stay
     whole-day so robustness density/pack don't drift with the clock. */
  function dayCapacity(day, window, dailyCap, reliability, nowMinute) {
    day = day || {};
    const wStart = window.start, wEnd = window.end;
    const winMin = Math.max(1, wEnd - wStart);
    const startClamp = nowMinute != null ? clamp(nowMinute, wStart, wEnd) : wStart;
    const occAll = merge([...(day.fixed || []), ...(day.protected || []),
      ...(day.movable || []), ...(day.done || [])], window);
    const fixedMin = total(merge(day.fixed || [], window));
    const protMin = total(merge(day.protected || [], window));
    const movMin = total(merge(day.movable || [], window));
    const doneMin = total(merge(day.done || [], window));

    const clockCapacity = Math.max(0, winMin - fixedMin - protMin);       // whole-day task wall time
    const taskWork = protMin + movMin + doneMin;                          // TASK minutes only
    const taskCapRemaining = dailyCap === Infinity ? Infinity
      : Math.max(0, dailyCap - taskWork);                                 // meetings never eat this
    const taskBudget = Math.min(clockCapacity, dailyCap === Infinity ? clockCapacity : dailyCap);

    // FORWARD (remaining) capacity — excludes elapsed time before `now`.
    const freeIntervals = subtractIntervals([[startClamp, wEnd]], occAll);
    const remainingClock = total(freeIntervals);                          // empty time still ahead
    const usable = Math.max(0, taskCapRemaining === Infinity ? remainingClock : Math.min(remainingClock, taskCapRemaining));
    const relF = clamp(reliability != null ? reliability : 1, 0, 1);
    /* Fragmentation: the longest CONTIGUOUS free run still ahead. A day can
       hold hundreds of free minutes split into scraps smaller than any
       task's minimum block — 6×20-minute gaps is six hours of "capacity"
       that can host no work at all. Summing free minutes (remainingClock /
       usable) is blind to that, so the scheduler will happily "fit" work into
       a day where none of it can actually be placed. `longestFree` lets the
       planner and the monitor tell those two situations apart; it changes no
       existing number, it only makes the shape of the free time visible. */
    let longestFree = 0;
    for (const [s, e] of freeIntervals) { const len = e - s; if (len > longestFree) longestFree = len; }
    return {
      winMin, fixedMin, protectedMin: protMin, movableMin: movMin, doneMin,
      startClamp, remainingClock, clockCapacity, taskWork, taskCapRemaining, taskBudget,
      usable, reliable: Math.round(usable * relF),   // integer safe-booking minutes (no FP dust)
      freeIntervals, longestFree, freeSegmentCount: freeIntervals.length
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
   * build — the minute-accurate, time-aware scheduling-truth engine.
   *
   * Capacity is represented as INTERVALS per day, not day totals, so an
   * unfinished prerequisite's exact completion INSTANT (date + minute) can
   * gate a dependent to the minute:
   *
   *   Physics finishes Thursday 17:10
   *   → Chemistry cannot consume Thursday capacity before 17:10
   *
   * Work is placed ASAP (as-soon-as-possible) forward from each task's gate
   * to its deadline. A task's completion is the CHRONOLOGICALLY LATEST
   * minute actually consumed — so work spanning Wednesday + Thursday finishes
   * on Thursday, never Wednesday. A prerequisite that cannot finish (debt or
   * blocked) reports completion = null and CONSERVATIVELY BLOCKS dependents
   * (their gate cannot be satisfied), across arbitrary chains.
   *
   * Reliability is a safe-capacity factor: scheduled raw minutes satisfy the
   * same number of raw demand minutes, while reliability reduces the
   * capacity that may be booked. It never divides progress a second time.
   * the daily task cap counts REAL task minutes (never meetings). All of
   * fixed / protected / placed work is removed from the intervals.
   * ------------------------------------------------------------------ */
  function build({ today, days, window, dailyCap, tasks, occupancyByDay,
    reliabilityByDay, nowMin, now, capacityByDay }) {
    window = window || { start: 480, end: 1260 };
    // ONE shared "now" = {date, minute}. Callers must pass the same object to
    // the scheduler, monitor, robustness and recovery. nowMin (legacy) still
    // works: treated as {date: today, minute: nowMin}.
    const NOW = now || (nowMin != null ? { date: today, minute: nowMin } : null);
    const pos = {}; days.forEach((d, i) => pos[d] = i);
    const dayState = {};

    // mutable per-day capacity: forward free intervals (real clock),
    // reliability, and remaining real task-cap minutes.
    const caps = {};
    for (const d of days) {
      if (capacityByDay) {
        const v = Math.max(0, capacityByDay[d] || 0);
        caps[d] = { iv: v > 0 ? [[0, v]] : [], rel: 1, capLeft: Infinity };
        continue;
      }
      const nowMinute = (NOW && NOW.date === d) ? NOW.minute : null;
      const dc = dayCapacity(occupancyByDay[d] || {}, window, dailyCap,
        reliabilityByDay && reliabilityByDay[d], nowMinute);
      dayState[d] = dc;
      caps[d] = {
        iv: dc.freeIntervals.map(x => [x[0], x[1]]),   // mutable copy (already now-clipped)
        rel: clamp(reliabilityByDay && reliabilityByDay[d] != null ? reliabilityByDay[d] : 1, 0, 1),
        // §1: dc.reliable is ALREADY the remaining safe capacity (usable nets
        // existing task work and meetings, then × reliability). Subtracting
        // taskWork again would double-remove it. Book raw minutes up to reliable.
        capLeft: Math.max(0, dc.reliable)
      };
    }
    const ivFloor = capacityByDay ? 0 : window.start;

    const tbyId = new Map(tasks.map(t => [t.id, t]));
    const completion = new Map(); // id -> {date,minute} | null  (predicted finish)
    const earliestStart = new Map(); // id -> {date,minute}      (legal start gate)

    // dependency-topological order (prereqs first), tie-broken by deadline.
    const processed = new Set(); const seq = [];
    const visit = t => {
      if (processed.has(t.id)) return;
      processed.add(t.id);
      for (const dep of t.dependencies || []) { const dd = tbyId.get(dep); if (dd) visit(dd); }
      seq.push(t);
    };
    const byDeadline = (orderTasks(tasks)).slice().sort((a, b) =>
      (a.deadline || '9999') < (b.deadline || '9999') ? -1 : (a.deadline || '9999') > (b.deadline || '9999') ? 1 : 0);
    for (const t of byDeadline) visit(t);

    // compare two instants {date,minute}
    const after = (a, b) => !!a && (!!b ? (a.date > b.date || (a.date === b.date && a.minute > b.minute)) : true);
    // later of two possibly-null instants
    const maxInstant = (a, b) => (!a ? b : !b ? a : (after(a, b) ? a : b));

    const risks = new Map();
    for (const t of seq) {
      // gate = own earliest legal start (≥ today, ≥ now, ≥ earliestStart),
      // pushed to each prereq's predicted completion INSTANT; an unfinished
      // prereq blocks. This is the task's START, kept separate from its
      // COMPLETION below — the scheduler consumes the start, never the finish.
      let gate = {
        date: (t.earliestStart && t.earliestStart > today) ? t.earliestStart : today,
        minute: window.start
      };
      if (NOW && (gate.date === today)) gate.minute = Math.max(window.start, NOW.minute);
      if (NOW && NOW.date > gate.date) gate = { date: NOW.date, minute: NOW.minute };
      let blocked = false;
      for (const dep of t.dependencies || []) {
        const dd = tbyId.get(dep);
        if (!dd) continue;
        if (!completion.has(dep)) continue;         // external/unknown → trust data
        const c = completion.get(dep);
        if (c === null) { blocked = true; continue; }
        if (after(c, gate)) gate = c;
      }
      earliestStart.set(t.id, gate);               // §1: the legal START gate

      const need = Math.max(0, Math.round((t.expectedMin || 0) - (t.satisfiedMin || 0)));
      const dl = t.deadline || days[days.length - 1];
      // scheduled provenance: the ACTUAL latest end of already-placed blocks
      // (done or pending). A fully-scheduled task completes there, not at its
      // earliest gate — so a scheduled prerequisite gates dependents correctly.
      const schedEnd = t.lastEnd && t.lastEnd.date
        ? { date: t.lastEnd.date, minute: t.lastEnd.minute } : null;

      if (need <= 5) {                 // nothing left to predict → completion is the real one
        completion.set(t.id, maxInstant(schedEnd, gate));
        continue;
      }

      let left = need, placed = 0, done = false, comp = null;
      const gateAfterHorizon = gate.date > days[days.length - 1];
      const startIdx = gateAfterHorizon ? days.length
        : Math.max(0, pos[gate.date] != null ? pos[gate.date] : 0);
      const overdue = dl < today;
      const endIdx = overdue ? -1 : (pos[dl] != null ? pos[dl] : days.length - 1);
      if (!blocked) {
        outer:
        for (let i = startIdx; i <= endIdx && i < days.length; i++) {
          const c = caps[days[i]]; if (!c || c.rel <= 0 || c.capLeft <= 0) continue;
          for (const seg of c.iv) {
            if (seg[1] <= seg[0]) continue;
            const s = (i === startIdx) ? Math.max(seg[0], gate.minute, ivFloor) : Math.max(seg[0], ivFloor);
            if (seg[1] <= s) continue;
            let real = Math.min(seg[1] - s, c.capLeft === Infinity ? (seg[1] - s) : c.capLeft);
            if (real <= 0) continue;
            if (real >= left) {
              const endMin = s + left;
              seg[0] = endMin; if (c.capLeft !== Infinity) c.capLeft -= left;
              comp = { date: days[i], minute: endMin }; done = true; break outer;
            }
            seg[0] = seg[1]; if (c.capLeft !== Infinity) c.capLeft -= real;
            left -= real; placed += real;
          }
        }
      }

      const debt = done ? 0 : Math.max(0, Math.round(left));
      // authoritative completion = the LATER of actual scheduled-block end and
      // predicted new-work end; a still-indebted task has no completion.
      let finish = null;
      if (done) finish = maxInstant(schedEnd, comp);
      completion.set(t.id, (blocked || !done) ? null : finish);
      if (!done) {
        const avail = Math.max(0, Math.round(placed));
        const cur = risks.get(dl) || { deadline: dl, taskIds: [], titles: [], needMin: 0, reliableMin: 0, maxDeficit: 0 };
        cur.taskIds.push(t.id); cur.titles.push(t.title || t.id);
        cur.needMin += need; cur.reliableMin += avail;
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

    return { dayState, gates: completion, completionByTask: completion,
      earliestStartByTask: earliestStart, risks: riskList, ok: riskList.length === 0 };
  }


  /* Physical-overbook detection from the RAW (unmerged, unclipped) occupancy.
     Two invariants can genuinely break, unlike the old dead check:

       1. rawClippedMin > winMin  — overlapping occupancy inside the window
         (merged intervals would hide it; raw minutes cannot exceed the day).
       2. a segment extends outside the task window — placement where no
         task work is allowed (e.g. a manual move to 06:00 on an 08:00-21:00
         day).

     occ: { [ymd]: { fixed:[{s,e}], protected:[], movable:[], done:[] } } — raw. */
  function overbookFromStates(occ, window, days) {
    const out = [];
    for (const d of days) {
      const day = occ[d];
      if (!day) continue;
      const all = [...(day.fixed || []), ...(day.protected || []), ...(day.movable || []), ...(day.done || [])];
      const taskPlacements = [...(day.protected || []), ...(day.movable || [])];
      let rawClipped = 0, outOfWindow = 0;
      for (const g of all) {
        if (g.e <= g.s) continue;
        rawClipped += Math.max(0, Math.min(window.end, g.e) - Math.max(window.start, g.s));
      }
      /* Only task placements can violate the task window. Fixed calendar
         events may legitimately sit before/after the task window (early
         meetings, late commitments); flagging them creates an unrepairable
         "overbooked" risk that recovery can never clear. */
      for (const g of taskPlacements) {
        if (g.e <= g.s) continue;
        if (g.s < window.start || g.e > window.end) outOfWindow++;
      }
      if (rawClipped > window.end - window.start || outOfWindow > 0)
        out.push({ date: d, loadMin: rawClipped, capMin: window.end - window.start, outOfWindow });
    }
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

'use strict';
/* ------------------------------------------------------------------ *
 * Scheduler — turns unscheduled tasks into concrete calendar blocks.
 *
 * Pure functions, deterministic output (same inputs → same blocks).
 *
 * Pipeline:  tasks (+ busy segments from events/holidays/other blocks)
 *            → free-window search per day
 *            → greedy earliest-fit placement, EDF ordering
 *            → pending blocks per task (+ leftover minutes if impossible)
 *
 * Block legality: every block satisfies
 *   minimumBlock ≤ length ≤ maximumBlock (the final remainder of a
 *   task may fall below minimumBlock only when nothing else fits),
 *   stays inside one allowed window, and never overlaps busy time.
 * ------------------------------------------------------------------ */
const Scheduler = (() => {

  const PRIORITY_W = { high: 0, med: 1, low: 2 };

  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /* ---------- interval helpers (arrays of [start,end], minutes) ---------- */

  function normalizeWindows(list) {
    const out = [];
    for (const [f, t] of list) {
      if (!(t > f)) continue;
      out.push([f, t]);
    }
    out.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const w of out) {
      const last = merged[merged.length - 1];
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else merged.push([...w]);
    }
    return merged;
  }

  function subtractOne(windows, seg) {
    const out = [];
    for (const [f, t] of windows) {
      if (seg.e <= f || seg.s >= t) { out.push([f, t]); continue; }
      if (seg.s > f) out.push([f, seg.s]);
      if (seg.e < t) out.push([seg.e, t]);
    }
    return out;
  }

  const clampWin = (w, lo, hi) => [Math.max(lo, w[0]), Math.min(hi, w[1])];

  /* Allowed windows for a task on any day, given the user's day window. */
  function windowsFor(task, dayWindow) {
    const base = [dayWindow.start, dayWindow.end];
    if (Array.isArray(task.preferredTimes) && task.preferredTimes.length) {
      return normalizeWindows(task.preferredTimes.map(p => clampWin([p.f, p.t], base[0], base[1])));
    }
    switch (task.energyLevel) {
      case 'high': return normalizeWindows([clampWin([base[0], Math.min(base[1], 12 * 60)], base[0], base[1])]);
      case 'low': return normalizeWindows([clampWin([Math.max(base[0], 17 * 60), base[1]], base[0], base[1])]);
      default: return normalizeWindows([base]);
    }
  }

  /* Free windows on one date: allowed windows minus busy segments. */
  function freeOn(date, allowed, busyByDate) {
    let wins = allowed;
    for (const seg of busyByDate.get(date) || []) wins = subtractOne(wins, seg);
    return wins.filter(([f, t]) => t > f);
  }

  /* ---------- ordering ---------- */

  /* Dependencies first (cycle-tolerant: break ties deterministically),
     then earliest deadline, then priority, then id. */
  function orderTasks(tasks) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const state = new Map(); // id: 0 unvisited | 1 visiting | 2 done
    const out = [];
    const rank = t => [
      t.deadline || '9999-12-31',
      PRIORITY_W[t.priority] ?? 1,
      String(t.id)
    ];
    const visit = (t, path) => {
      const st = state.get(t.id);
      if (st === 2) return;
      if (st === 1) return; // dependency cycle: drop back to flat ordering
      state.set(t.id, 1);
      for (const d of t.dependencies || []) {
        const dep = byId.get(d);
        if (dep && !path.has(dep.id)) visit(dep, new Set([...path, t.id]));
      }
      state.set(t.id, 2);
      out.push(t);
    };
    for (const t of [...tasks].sort((a, b) => cmpRank(rank(a), rank(b)))) visit(t, new Set());
    return out;

    function cmpRank(a, b) {
      for (let i = 0; i < a.length; i++) {
        if (a[i] < b[i]) return -1;
        if (a[i] > b[i]) return 1;
      }
      return 0;
    }
  }

  /* Dependency gate: dependents may start the day after their last
     scheduled dependency block (or after the dependency's deadline). */
  function depGate(task, placedById, byId) {
    let gate = null;
    for (const d of task.dependencies || []) {
      const dep = byId.get(d);
      if (!dep) continue;
      const res = placedById.get(d);
      let latest = null;
      if (res && res.blocks.length) latest = res.blocks[res.blocks.length - 1].date;
      else if (dep.deadline) latest = dep.deadline;
      if (latest && (!gate || latest > gate)) gate = latest;
    }
    return gate;
  }

  /* ---------- core placement ---------- */

  function scheduleOne(task, ctx) {
    const {
      busyByDate, today, horizonDays, dayWindow, holidays
    } = ctx;
    const minB = Math.max(5, task.minimumBlock || 25);
    const maxB = Math.max(minB, task.maximumBlock || task.estimatedDuration || minB);
    const splittable = task.splittable !== false;
    const allowed = windowsFor(task, dayWindow);

    let remaining = Math.max(0, (task.estimatedDuration || 0) - (task.doneMinutes || 0));
    const blocks = [];
    if (!remaining) return { blocks, unscheduled: 0 };

    const startDay = task.earliestStart && task.earliestStart > today ? task.earliestStart : today;
    const gate = depGate(task, ctx.placedById, ctx.byId);
    // dependents start the DAY AFTER their dependency's last block
    const firstDay = gate && gate >= startDay ? U.addDays(gate, 1) : startDay;
    const lastDay = task.deadline && task.deadline <= U.addDays(today, horizonDays)
      ? task.deadline
      : U.addDays(today, horizonDays);

    for (let day = firstDay; cmpStr(day, lastDay) <= 0 && remaining > 0; day = U.addDays(day, 1)) {
      if (holidays && holidays.has(day)) continue;
      const frees = freeOn(day, allowed, busyByDate);
      for (let wi = 0; wi < frees.length && remaining > 0; wi++) {
        let [f, tEnd] = frees[wi];
        while (remaining > 0 && tEnd - f >= Math.min(minB, remaining)) {
          let len = Math.min(remaining, maxB, tEnd - f);
          if (len < Math.min(remaining, minB)) break; // crumb window: not worth a block here
          if (!splittable) len = Math.min(remaining, tEnd - f);
          blocks.push({ date: day, start: f, end: f + len });
          busyByDate.set(day, [...(busyByDate.get(day) || []), { s: f, e: f + len }]);
          remaining -= len;
          f += len;
        }
        if (remaining <= 0) break;
      }
    }
    return { blocks, unscheduled: remaining };
  }

  /* ---------- entry point ----------
     tasks: normalized task models (auto-schedule candidates selected by caller)
     busy:  [{date, s, e}] precomputed segments from events/other blocks
     opts:  { today, horizonDays?, dayWindow?, holidays?:Set<'YYYY-MM-DD'> } */
  function schedule(tasks, busy, opts = {}) {
    const today = opts.today;
    const ctx = {
      busyByDate: (() => {
        const m = new Map();
        for (const b of busy) m.set(b.date, [...(m.get(b.date) || []), { s: b.s, e: b.e }]);
        return m;
      })(),
      today,
      horizonDays: opts.horizonDays ?? 90,
      dayWindow: opts.dayWindow || { start: 8 * 60, end: 21 * 60 },
      holidays: opts.holidays || null,
      placedById: new Map(),
      byId: new Map(tasks.map(t => [t.id, t]))
    };
    const out = new Map();
    for (const t of orderTasks(tasks)) {
      const res = scheduleOne(t, ctx);
      ctx.placedById.set(t.id, res);
      out.set(t.id, res);
    }
    return out;
  }

  return { schedule, windowsFor, orderTasks, freeOn };
})();

if (typeof globalThis !== 'undefined') globalThis.Scheduler = Scheduler;

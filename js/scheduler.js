'use strict';
/* ------------------------------------------------------------------ *
 * Scheduler — Solstice's planning engine.
 *
 * Pipeline (per plan):
 *   fixed events ──► available windows per day
 *   deadlines    ──► candidate days per task (bounded, dep-gated)
 *   demand       ──► owed minutes ÷ days until deadline (urgency)
 *   priority     ──► tie-break within equal pressure
 *   flexibility  ──► protected tier placed before movable
 *   workload     ──► least-loaded feasible day wins (spreads work)
 *   preferences  ──► preferred hours / energy windows inside the day
 *   duration     ──► split into minimumBlock..maximumBlock chunks
 *   breaks       ──► rest inserted before a work run exceeds breakAfter
 *   output       ──► placements + unscheduled remainder
 *
 * Flexibility tiers:
 *   protected — placed first; future blocks survive replans
 *               (workout, revision, deep work)
 *   movable   — regenerated every plan around everything else
 *               (homework, reading, admin, shopping)
 * "Fixed" things (school, appointments, flights, exams) are calendar
 * events and enter only as busy segments.
 *
 * Pure + deterministic: same inputs → same plan.
 * ------------------------------------------------------------------ */
const Scheduler = (() => {

  const PRIORITY_W = { high: 0, med: 1, low: 2 };
  const FLEX_W = { protected: 0, movable: 1 };
  const H = m => Math.floor((((m % 1440) + 1440) % 1440) / 60);

  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));

  /* ---------------- interval helpers ([start,end] minutes) ---------------- */
  /* One scheduling truth: interval arithmetic belongs to Planning, which owns
     the same primitives for the monitor, recovery and robustness passes.

     The scheduler used to carry private copies of merge, subtract and the
     dependency topological sort. Two live implementations of "what time is
     still free" is precisely how a plan and the feasibility report printed
     beside it drift apart — the scheduler would place work in a window the
     monitor had already called occupied. There is one implementation now, and
     the scheduler keeps only what is genuinely its decision: which windows a
     task PREFERS, in what order tasks are placed, and how big each chunk is. */

  /* Planning.merge takes occupancy SEGMENTS and returns [start,end] pairs;
     scheduler windows are already pairs, so convert at the boundary rather than
     widening merge's signature for one caller. */
  const normalizeWindows = list => Planning.merge(list.map(w => ({ s: w[0], e: w[1] })));

  const subtractWindows = (windows, segs) =>
    Planning.subtractIntervals(windows, segs.map(s => [s.s, s.e]));

  const clampWin = (w, lo, hi) => [Math.max(lo, w[0]), Math.min(hi, w[1])];

  /* Allowed clock windows for a task on any day. */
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

  /* Next legal slot of `duration` at or after fromDate/fromMin.
     "Legal" is Planning's word now, not this module's: the cap check is
     Planning's task-work cap (meetings never consume it) and the free-slot
     search is Planning.earliestFit over Planning's merged occupancy.

     `taskLoadByDate` carries that authoritative load, as a Map<date,minutes>
     or a (date)=>minutes function. Passing it matters: this function used to
     fall back to summing `busyByDate`, which at every real call site contains
     fixed meetings and holidays ONLY (store.js skips task occupancy when it
     builds it). So the same "daily cap" setting silently meant "meetings plus
     task work" here and "task work alone" in buildPlan — two definitions of
     one number, which is exactly the inconsistency this consolidation exists
     to remove. With no authoritative load supplied the cap is now simply not
     applied, rather than being applied against the wrong quantity. */
  function nextFreeSlot(task, duration, fromDate, fromMin, busyByDate, dayWindow, holidays, caps, taskLoadByDate) {
    const allowed = windowsFor(task, dayWindow);
    const cap = caps && caps.dailyCap != null ? caps.dailyCap : Infinity;
    const loadOn = !taskLoadByDate ? () => 0
      : typeof taskLoadByDate === 'function' ? taskLoadByDate
      : d => taskLoadByDate.get(d) || 0;
    const maxDays = task.deadline ? Math.max(0, U.diffDays(fromDate, task.deadline)) + 14 : 30;
    for (let d = fromDate, i = 0; i <= maxDays; d = U.addDays(d, 1), i++) {
      if (holidays && holidays.has(d)) continue;
      if (cap !== Infinity && loadOn(d) + duration > cap) continue;
      const occ = Planning.merge(busyByDate.get(d) || [], dayWindow);
      const floor = (d === fromDate) ? fromMin : dayWindow.start;
      for (const [ws, we] of allowed) {
        const wStart = Math.max(ws, floor);
        if (we <= wStart) continue;
        const fit = Planning.earliestFit(duration, wStart, occ, { start: wStart, end: we });
        if (fit) return { date: d, start: fit.start, end: fit.end };
      }
    }
    return null;
  }

  /* Dependency-first traversal. Was a byte-for-byte copy of the one in
     Planning; delegates so a dependency cycle or a missing prerequisite can
     never be ordered two different ways in two places. Exported under the old
     name because it is part of the module's public surface. */
  const orderTasks = tasks => Planning.orderTasks(tasks);

  /* ---------------- planner ---------------- */

  /* tasks : normalized models (+ optional doneMinutes override)
     busy  : [{date,s,e}] fixed segments (events/holidays/kept blocks)
     opts  : { today, days:[ymd,...], dayWindow:{start,end},
               holidays?:Set<ymd>, caps?:{dailyCap,breakAfter,breakMin} }
     returns Map<id, { blocks:[{date,start,end}], unscheduled:Number }> */
  function buildPlan(tasksIn, busy, opts) {
    const today = opts.today;
    const scopeDays = opts.days;
    const dayWindow = opts.dayWindow || { start: 8 * 60, end: 21 * 60 };
    const caps = {
      dailyCap: (opts.caps && opts.caps.dailyCap) || Infinity,
      breakAfter: (opts.caps && opts.caps.breakAfter) || Infinity,
      breakMin: (opts.caps && opts.caps.breakMin) || 0
    };
    const holidays = opts.holidays || null;
    const globalState = opts.globalState || null;
    const hourRel = opts.hourReliability || null;   // Map<hour, 0..1 reliability>
    const prefChunk = opts.prefChunk || null;        // preferred chunk length (minutes)
    // §1: consume the shared model's earliest LEGAL START per task (never a
    // task's own completion as its start floor). Applied only as a floor.
    const depStart = opts.depStartByTask || opts.depGates || null;
    // §2: one shared now = {date, minute}; nothing may be placed before it.
    const now = opts.now || null;
    // §3: reliability-adjusted REMAINING capacity per day (effective minutes).
    // When present the scheduler cannot allocate more than the shared model
    // says will really be usable (e.g. 170 effective, never 240).
    const effDaily = opts.effectiveDailyCap || null;
    const placedEff = new Map(); // real minutes placed THIS pass, per day
    const effLeft = d => {
      if (!effDaily) return Infinity;
      const base = effDaily[d]; if (base == null) return Infinity;
      return Math.max(0, base - (placedEff.get(d) || 0));
    };
    const firstDayMin = (d) => (now && now.date === d) ? Math.max(dayWindow.start, now.minute) : dayWindow.start;
    /* §19 just-in-time: how early a task should FINISH before its deadline so
       the overrun history says is likely still fits. Supplied by Store as
       Learning.deadlineBufferFor once the profile has genuine evidence; 0 when
       unlearned, which reproduces the previous earliest-first behaviour
       exactly. Kept as a hook (not a Learning import) so this engine stays
       dependency-free and unit-testable. */
    const deadlineBufferFor = (typeof opts.deadlineBufferFor === 'function') ? opts.deadlineBufferFor : () => 0;

    // ---- mutable plan state -----------------------------------------
    const busyByDate = new Map();
    for (const b of busy) busyByDate.set(b.date, [...(busyByDate.get(b.date) || []), { s: b.s, e: b.e }]);
    /** @type {Map<string,{s:number,e:number}[]>} */
    const oursByDate = new Map(); // pre-existing task work + segments placed by this plan
    if (opts.initialTaskSegments) {
      for (const [d, segs] of opts.initialTaskSegments) {
        oursByDate.set(d, (segs || []).map(s => ({ s: s.s, e: s.e })));
      }
    }
    /** @type {Map<string,number>} */
    const load = new Map(); // task-minutes per day (existing + newly placed)
    // Seed with authoritative existing task-work load (protected + done + kept
    // pending) so the daily cap matches what the shared model / monitor use.
    // Fixed meetings are intentionally excluded from this budget.
    if (opts.initialTaskLoad) for (const [d, m] of opts.initialTaskLoad) load.set(d, m);
    // §1: effDaily[d] is ALREADY remaining safe capacity (reliable, net of
    // existing task work + meetings). Do NOT subtract initialTaskLoad again —
    // that double-removal under-books (66 instead of 126). placedEff counts
    // only minutes booked in THIS pass.
    const placements = new Map();
    const tasksById = new Map((tasksIn || []).map(t => [t.id, t]));
    let planFeasibility = { possible: true, blockers: [] };

    const committedLoad = d =>
      ([...(busyByDate.get(d) || []), ...(oursByDate.get(d) || [])]).reduce((n, s) => n + (s.e - s.s), 0);
    const trailingRun = (d, cur) => {
      const segs = [...(oursByDate.get(d) || [])].sort((a, b) => a.s - b.s || a.e - b.e);
      let run = 0, pos = cur;
      for (let i = segs.length - 1; i >= 0; i--) {
        const s = segs[i];
        if (s.s >= pos) continue;
        if (s.e < pos) break;
        if (s.e === pos) { run += s.e - s.s; pos = s.s; }
        else break;
      }
      return run;
    };
    /* taskLoad = only minutes placed by THIS plan — used for daily cap.
       Fixed events don't count toward the task-work budget; they already
       block windows via subtraction. */
    const taskLoad = d => (load.get(d) || 0);

    /* ---- dependency satisfaction (hard constraint) ------------------
       A dependency is SATISFIED when its placement result shows
       unscheduled === 0 (all estimated minutes placed).
       A dependency is PARTIALLY PLACED when it has blocks but still owes.
       Partially placed dependencies BLOCK their dependents. */
    function dependencyInfo(t) {
      let gateDate = null, gateMin = null;
      const blockers = [];
      for (const d of t.dependencies || []) {
        const r = placements.get(d);
        if (r) {
          if (r.unscheduled > 0) {
            const dt = tasksById.get(d);
            blockers.push('Blocked because ' + (dt ? dt.title : d) +
              ' still has ' + r.unscheduled + 'm unscheduled');
            return { satisfied: false, gateDate: null, gateMin: null, blockers };
          }
          for (const b of r.blocks) {
            if (!gateDate || b.date > gateDate ||
                (b.date === gateDate && b.end > (gateMin ?? 0))) {
              gateDate = b.date; gateMin = b.end;
            }
          }
          continue;
        }
        /* out-of-batch dependency — check global task state */
        const gs = globalState ? globalState.get(d) : null;
        if (!gs) {
          blockers.push('Dependency "' + d + '" not found');
          return { satisfied: false, gateDate: null, gateMin: null, blockers };
        }
        if (gs.completed) continue;
        if (gs.owedMin > 0) {
          blockers.push('Blocked because ' + (gs.title || d) +
            ' still has ' + gs.owedMin + 'm unscheduled');
          return { satisfied: false, gateDate: null, gateMin: null, blockers };
        }
        if (gs.lastEnd && (!gateDate || gs.lastEnd.date > gateDate ||
            (gs.lastEnd.date === gateDate && gs.lastEnd.min > (gateMin ?? 0)))) {
          gateDate = gs.lastEnd.date; gateMin = gs.lastEnd.min;
        }
      }
      if (depStart && depStart[t.id]) {   // shared-model earliest legal START as a floor
        const g = depStart[t.id];
        if (!gateDate || g.date > gateDate || (g.date === gateDate && g.minute > (gateMin ?? 0))) {
          gateDate = g.date; gateMin = g.minute;
        }
      }
      return { satisfied: true, gateDate, gateMin, blockers };
    }

    function allowedDaysFor(t) {
      const info = dependencyInfo(t);
      t._depBlockers = info.satisfied ? [] : [...info.blockers];
      if (!info.satisfied) return [];
      const startDay = t.earliestStart && t.earliestStart > today ? t.earliestStart : today;
      let first = startDay;
      if (info.gateDate && info.gateMin != null) {
        // same-day scheduling: dependent may start on the dependency's
        // last block date, but only after that block's end time
        first = startDay > info.gateDate ? startDay : info.gateDate;
      }
      const inScope = scopeDays.filter(d => d >= first);
      const extra = [];
      if (t.flexibility === 'protected' && t.deadline &&
          t.deadline > scopeDays[scopeDays.length - 1]) {
        for (let d = U.addDays(scopeDays[scopeDays.length - 1], 1);
             d <= t.deadline && extra.length < 14; d = U.addDays(d, 1)) extra.push(d);
      }
      return [...inScope, ...extra].filter(d => !t.deadline || d <= t.deadline);
    }

    function demandOf(t) {
      const target = t._plannedTarget || t.estimatedDuration || 0;
      const owed = Math.max(0, target - (t.doneMinutes || 0));
      if (!owed) return 0;
      const daysLeft = t.deadline ? Math.max(1, U.diffDays(today, t.deadline)) : 30;
      return owed / daysLeft;
    }

    // ---- cycle detection (P0: never silently fall through) ----------
    function detectCycle(id, stack, color) {
      color.set(id, 'gray');
      stack.push(id);
      const t = tasksById.get(id);
      if (t) {
        for (const d of t.dependencies || []) {
          if (!tasksById.has(d)) continue;
          const c = color.get(d);
          if (c === 'gray') {
            const start = stack.indexOf(d);
            return stack.slice(start).concat(d);
          }
          if (!c) {
            stack.push(id); // restore for correct path slice
            const cyc = detectCycle(d, stack, color);
            if (cyc) return cyc;
            stack.pop();
          }
        }
      }
      stack.pop();
      color.set(id, 'black');
      return null;
    }
    const cycleColors = new Map();
    let foundCycle = null;
    for (const t of tasksIn) {
      if (!cycleColors.get(t.id)) {
        foundCycle = detectCycle(t.id, [], cycleColors);
        if (foundCycle) break;
      }
    }
    if (foundCycle) {
      const pathStr = foundCycle.join(' \u2192 ');
      const err = { possible: false, blockers: ['Dependency cycle detected: ' + pathStr] };
      for (const id of foundCycle) {
        const t = tasksById.get(id);
        if (t) placements.set(id, { blocks: [], unscheduled: t.estimatedDuration || 0, _blockers: ['dependency cycle: ' + pathStr] });
      }
      Object.defineProperty(placements, '_feasibility', { value: err, enumerable: false });
      return placements;
    }

    // ---- ordering: dependencies first, then pressure/flex/priority ---
    const ranked = [...tasksIn].sort((a, b) =>
      (FLEX_W[a.flexibility] ?? 1) - (FLEX_W[b.flexibility] ?? 1) ||
      demandOf(b) - demandOf(a) ||
      (PRIORITY_W[a.priority] ?? 1) - (PRIORITY_W[b.priority] ?? 1) ||
      cmpStr(a.deadline || '9999-12-31', b.deadline || '9999-12-31') ||
      cmpStr(String(a.id), String(b.id)));
    const ordered = orderTasks(ranked);

    // ---- place each task (with explainability) --------------------
    for (const t of ordered) {
      if (t.schedulingMode === 'manual' || t.completed) continue;
      // §4/§3: schedule the LEARNED expected duration when the profile is
      // ready (the caller sets `_plannedTarget`), so a plan the Scheduler
      // produces can never be instantly "infeasible" to the shared Planning
      // model — which reasons about the very same `expectedMin`.
      const targetMin = t._plannedTarget || t.estimatedDuration || 0;
      const owed0 = Math.max(0, targetMin - (t.doneMinutes || 0));
      const res = { blocks: [], unscheduled: owed0, _blockers: [] };
      if (owed0 > 0) {
        const minB = Math.max(5, t.minimumBlock || 25);
        const maxB = Math.max(minB, t.maximumBlock || t.estimatedDuration || minB);
        const splittable = t.splittable !== false;
        const allowed = windowsFor(t, dayWindow);

        /* deterministic reason prefix */
        const rp = [];
        if (t.deadline) rp.push('due ' + U.fmtDayShort(t.deadline));
        rp.push((owed0 !== (t._plannedTarget || t.estimatedDuration || 60)) ? owed0 + 'm remaining' : 'needs ' + owed0 + 'm');
        // §18 explainability: say why we allocated more than the raw estimate.
        if (t._plannedTarget && t.estimatedDuration && t._plannedTarget > t.estimatedDuration && !(t.doneMinutes > 0))
          rp.push('learned ~' + t._plannedTarget + 'm (you average longer than ' + t.estimatedDuration + 'm)');
        if (allowed.length === 1 && allowed[0][1] - allowed[0][0] <= 300)
          rp.push(allowed[0][0] < 720 ? 'morning window' : allowed[0][0] >= 1020 ? 'evening slot' : 'afternoon window');
        if (t.flexibility === 'protected') rp.push('protected');
        const baseReason = rp.join(' \u00b7 ');

        /* dependency temporal gate */
        const depInfo = dependencyInfo(t);
        const gateDate = depInfo.satisfied ? depInfo.gateDate : null;
        const gateMin = depInfo.satisfied ? depInfo.gateMin : null;

        /* eligible = a day can host at least ONE minimum block as a SINGLE
           contiguous run. Total free minutes are not enough: a day split into
           six 20-minute gaps has hours of "free" time but no gap that can hold
           a 30-minute block, so booking into it produces work that cannot
           actually be placed. The longest-run test below is that check. */
        const eligible = d => {
          if (holidays && holidays.has(d)) return false;
          if (effLeft(d) < Math.min(minB, res.unscheduled)) return false;   // §3 reliability-adjusted room
          // §2: on today, the free window starts at `now` — never in the past.
          const floor = firstDayMin(d);
          const frees = subtractWindows(allowed, busyByDate.get(d) || [])
            .map(([f, g]) => [Math.max(f, floor), g]).filter(([f, g]) => g > f);
          if (!frees.length) return false;
          const longest = frees.reduce((n, [f, g]) => Math.max(n, g - f), 0);
          return longest >= Math.min(minB, res.unscheduled);
        };
        const lightestFirst = (d1, d2) =>
          taskLoad(d1) - taskLoad(d2) ||
          committedLoad(d1) - committedLoad(d2) ||
          cmpStr(d1, d2);
        /* just-in-time: equally-loaded days are tried LATEST first, so the work
           lands as close to its buffered target as free time allows and the
           near-term days stay free for shorter deadlines and for recovery. */
        const latestFirst = (d1, d2) =>
          taskLoad(d1) - taskLoad(d2) ||
          committedLoad(d1) - committedLoad(d2) ||
          cmpStr(d2, d1);

        const hardDeadline = t.deadline || null;
        const bufferMin = clampInt(deadlineBufferFor(t), 0, 480);
        /* The buffered target day: the task should be DONE by here, leaving a
           tail of slack before the real deadline. Only meaningful when the
           deadline is far enough out that finishing a day early is possible
           without colliding with the task's own window (a same-day deadline
           simply has no buffer to give). */
        const softDeadline = (hardDeadline && bufferMin > 0)
          ? U.addDays(hardDeadline, -Math.ceil(bufferMin / 1440)) : hardDeadline;
        const hasBuffer = !!(hardDeadline && softDeadline < hardDeadline);

        /* One placement pass over an ordered day list. Returns placed minutes. */
        const placeOver = (dayList, reasonSuffix) => {
          for (const day of dayList) {
            if (res.unscheduled <= 0) break;
            if (caps.dailyCap !== Infinity && taskLoad(day) >= caps.dailyCap) continue;
            if (effLeft(day) < Math.min(minB, res.unscheduled)) continue;     // §3 effective room
            const dayReason = baseReason + ' \u00b7 ' + reasonSuffix;
            /* §2 now-floor + dependency instant: clamp windows on today/dep date */
            const depClampMin = Math.max(firstDayMin(day), (gateDate === day && gateMin != null) ? gateMin : 0);
            const placed = placeOnDay(t, day, allowed, {
              owed: res.unscheduled, minB, maxB, splittable,
              reasonPrefix: dayReason,
              minStartMinute: depClampMin
            });
            if (placed.length) {
              const mins = placed.reduce((n, b) => n + (b.end - b.start), 0);
              res.blocks.push(...placed);
              res.unscheduled -= mins;
              placedEff.set(day, (placedEff.get(day) || 0) + mins);           // consume effective cap
            }
          }
        };

        const legal = allowedDaysFor(t).filter(eligible);

        /* propagate dependency blockers (set by allowedDaysFor) */
        for (const db2 of (t._depBlockers || [])) {
          res._blockers.push(db2);
        }

        if (!legal.length && !res._blockers.length)
          res._blockers.push(t.title + ': no free ' + minB + 'm block before deadline');

        if (hasBuffer) {
          /* §19 with a learned deadline buffer: finish by the buffered day,
             trying the latest eligible days first so near-term days stay free
             for shorter deadlines and for recovery. Three ordered attempts:
             buffered-latest → buffered-balanced → full-deadline-balanced. Each
             is a strict relaxation of the last, so this never places less than
             the original plan could. */
          const bufferDays = legal.filter(d => d <= softDeadline);
          if (bufferDays.length) placeOver(bufferDays.slice().sort(latestFirst),
            'scheduled early to leave slack before the deadline');
          if (res.unscheduled > 0 && bufferDays.length) placeOver(bufferDays.slice().sort(lightestFirst),
            'lightest available day');
          if (res.unscheduled > 0) placeOver(legal.filter(d => d <= hardDeadline).slice().sort(lightestFirst),
            'lightest available day');
        } else {
          /* No learned buffer (or no deadline): the established as-soon-as-
             possible, least-loaded-day behaviour, unchanged. */
          placeOver(legal.slice().sort(lightestFirst), 'lightest available day');
        }
        if (res.unscheduled > 0 && !res._blockers.length) {
          res._blockers.push(t.title + ': ' + res.unscheduled + 'm could not fit in scope');
        }
      }
      placements.set(t.id, res);
    }

    /* feasibility summary */
    let totalUnsched = 0;
    const allBlockers = [];
    for (const [, r] of placements) {
      totalUnsched += r.unscheduled;
      allBlockers.push(...(r._blockers || []));
    }
    planFeasibility = { possible: totalUnsched === 0, blockers: allBlockers };

        Object.defineProperty(placements, '_feasibility', {
      value: planFeasibility, enumerable: false
    });
    return placements;


    /* Place as much of the remaining owed time on one day as legal.
       Returns the blocks placed (possibly none). */
    function placeOnDay(t, day, allowed, lim) {
      let owed = lim.owed;
      const { minB, maxB, splittable } = lim;
      const minStartMin = lim.minStartMinute || 0;
      const reasonPrefix = lim.reasonPrefix || '';
      // capLeft combines the raw daily task cap and the reliability-adjusted
      // effective room (§3), so the scheduler never books more than the model.
      const capLeft = Math.min(
        caps.dailyCap === Infinity ? Infinity : caps.dailyCap - taskLoad(day),
        effLeft(day));
      if (capLeft <= 0) return [];

      const placed = [];

      for (let round = 0; round < 3 && owed > 0; round++) {
        const busyHere = [...(busyByDate.get(day) || []), ...(oursByDate.get(day) || [])];
        const frees = subtractWindows(allowed, busyHere);

        for (const [f0, wEnd] of frees) {
          let cur = Math.max(f0, minStartMin);
          while (owed > 0 && wEnd - cur >= Math.min(minB, owed)) {
            const streakHere = trailingRun(day, cur);
            let len = Math.min(owed, maxB, wEnd - cur);
            if (!splittable) {
              if (wEnd - cur < owed) break;
              len = owed;
            }
            // analytics: prefer historically reliable chunk lengths
            if (prefChunk && splittable && len > prefChunk &&
                len - prefChunk >= minB) len = Math.max(minB, prefChunk);
            const roomCap = capLeft === Infinity ? Infinity : capLeft - placed.reduce((n, b) => n + (b.end - b.start), 0);
            if (splittable) {
              len = Math.min(len, roomCap);
              if (len < Math.min(owed, minB)) { cur = wEnd; break; } // day full by policy
            } else if (roomCap < owed) break;                        // can't fit whole task under cap
            if (len < Math.min(owed, minB)) break;
            // §3 invariant: never emit a block smaller than minimumBlock. A
            // tail under the minimum (e.g. after learned-duration inflation)
            // stays honestly UNSCHEDULED rather than becoming an invalid runt.
            if (len < minB) break;

            let gapNeed = 0;
            if (streakHere > 0 && streakHere + len > caps.breakAfter) gapNeed = caps.breakMin;
            let st = cur + gapNeed;
            if (st + len > wEnd) break;

            // analytics: nudge start into a reliably-completing hour when
            // the same window offers an alternative of equal length
            if (hourRel && hourRel.size) {
              const hCur = H(st);
              const rCur = hourRel.get(hCur);
              for (let off = 15; off + len <= wEnd - st && off <= 120; off += 15) {
                const cand = st + off;
                const rCand = hourRel.get(H(cand));
                if ((rCand ?? 1) > (rCur ?? 0.5) + 0.05) { st = cand; break; }
              }
            }

            placed.push({ date: day, start: st, end: st + len, hour0: H(st),
              reason: reasonPrefix });
            oursByDate.set(day, [...(oursByDate.get(day) || []), { s: st, e: st + len }]);
            load.set(day, (load.get(day) || 0) + len);
            owed -= len;
            cur = st + len;
            if (!splittable) break;
          }
          if (owed <= 0) break;
        }
        if (owed <= 0) break;
        if (!frees.length) break;
        // a break may have been inserted → recompute intervals once more
      }
      return placed;
    }
  }

  return { buildPlan, windowsFor, orderTasks, nextFreeSlot };
  // NOTE: buildPlan returns Map plus sets module-level planFeasibility
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Scheduler"] = Scheduler; }

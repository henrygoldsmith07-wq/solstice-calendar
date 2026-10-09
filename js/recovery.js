'use strict';
/* ------------------------------------------------------------------ *
 * Recovery — continuous, reviewable repair. When work overruns, starts
 * late, is skipped, collides with a fixed event, or slips past a
 * deadline, Recovery computes the *smallest safe move* that restores a
 * feasible plan — and hands it back as a proposal, never an edit.
 *
 * Priority (highest first):
 *   1 deadlines        — never silently push work past one if avoidable
 *   2 fixed events     — immovable commitments are never relocated
 *   3 protected blocks — 🔒 task blocks are treated as immovable
 *   4 fewest blocks changed
 *   5 least total movement (minutes + day-hops)
 *   6 preferred times  — land repairs in historically reliable hours
 *
 * All functions are pure over the supplied `ctx` + a cloned block list:
 * nothing here mutates the Store. Applying is the caller's job via
 * Store.applyChanges (one undoable transaction).
 *
 * ctx = {
 *   nowMin, today, days?:[ymd],
 *   tasks: [{ id,title,project,deadline,flexibility,estimatedDuration,
 *             earliestStart,
 *             blocks:[{date,start,end,done,idx}] }],
 *   fixedByDate: Map<ymd,[{s,e}]>,
 *   dayWindow:{start,end}, holidays?:Set<ymd>,
 *   profile?: Learning.profile, caps?:{dailyCap,...}
 * }
 * ------------------------------------------------------------------ */
const Recovery = (() => {

  const clone = b => ({ date: b.date, start: b.start, end: b.end });
  const overlaps = (aS, aE, bS, bE) => aS < bE && bS < aE;
  const clampRel = v => Math.max(0.5, Math.min(1, v == null ? 1 : +v));
  function dayReliability(ctx, date) {
    const r = ctx && ctx.reliabilityByDay;
    const v = !r ? null : (typeof r.get === 'function' ? r.get(date) : r[date]);
    return clampRel(v == null ? 1 : v);
  }

  /* immovable segments on a day = fixed events + done blocks + protected */
  function immovableOn(ctx, date) {
    const segs = [...(ctx.fixedByDate.get(date) || [])];
    for (const t of ctx.tasks) {
      for (const b of (t.blocks || [])) {
        if (b.date !== date) continue;
        if (b.done) { segs.push({ s: b.start, e: b.end }); continue; }
        if (t.flexibility === 'protected') segs.push({ s: b.start, e: b.end, protected: true });
      }
    }
    return segs.sort((a, b) => a.s - b.s);
  }

  /* all pending, movable blocks on a day (with live idx + owning task) */
  function movableOn(ctx, date) {
    const out = [];
    for (const t of ctx.tasks) {
      if (t.flexibility === 'protected') continue;
      (t.blocks || []).forEach((b, idx) => {
        if (b.done || b.date !== date) return;
        out.push({ taskId: t.id, idx, title: t.title, deadline: t.deadline,
          start: b.start, end: b.end });
      });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /* find the earliest [start,end] ≥ `fromStart` that clears every blocker */
  function earliestFit(ctx, date, dur, fromStart, blockers) {
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    let cur = Math.max(fromStart, win.start);
    for (let i = 0; i < 200; i++) {
      const clash = (blockers || []).find(s => overlaps(cur, cur + dur, s.s, s.e));
      if (!clash) return (cur + dur <= win.end) ? { start: cur, end: cur + dur } : null;
      cur = Math.max(cur, clash.e);
    }
    return null;
  }

  function occupancyExcluding(ctx, date, blk) {
    const occ = { fixed: [], protected: [], movable: [], done: [] };
    for (const s of (ctx.fixedByDate.get(date) || [])) occ.fixed.push({ s: s.s, e: s.e });
    for (const t of ctx.tasks) {
      for (let idx = 0; idx < (t.blocks || []).length; idx++) {
        const b = t.blocks[idx];
        if (b.date !== date || (blk && t.id === blk.taskId && idx === blk.idx)) continue;
        const seg = { s: b.start, e: b.end };
        if (b.done) occ.done.push(seg);
        else if (t.flexibility === 'protected') occ.protected.push(seg);
        else occ.movable.push(seg);
      }
    }
    return occ;
  }

  /* relocate a single block to the next legal slot across days, moving
     nothing else. Returns a 'move' change or null. */
  function relocateAlone(ctx, blk) {
    const dur = blk.end - blk.start;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const dailyCap = (ctx.caps && ctx.caps.dailyCap) || Infinity;
    const P = globalThis.Planning;
    const gate = gateOf(ctx, blk.taskId);                         // dependency completion instant
    let startDay = blk.date < ctx.today ? ctx.today : blk.date;
    if (gate && gate.date > startDay) startDay = gate.date;
    const horizon = ctx.days && ctx.days.length ? ctx.days
      : Array.from({ length: 14 }, (_, i) => U.addDays(startDay, i));
    let fromMin = (startDay === blk.date) ? Math.max(blk.start, ctx.nowMin || 0) : win.start;
    if (gate && startDay === gate.date) fromMin = Math.max(fromMin, gate.minute);
    for (const d of horizon) {
      if (d < startDay) continue;
      if (ctx.holidays && ctx.holidays.has(d)) continue;
      if (blk.deadline && d > blk.deadline) continue;
      if (P) {
        const occ = occupancyExcluding(ctx, d, blk);
        const nowMinute = ctx.now && ctx.now.date === d ? ctx.now.minute
          : (d === ctx.today ? ctx.nowMin || 0 : null);
        if (P.dayCapacity(occ, win, dailyCap, dayReliability(ctx, d), nowMinute).reliable < dur) continue;
      }
      const blockers = immovableOn(ctx, d)
        .concat(movableOn(ctx, d).filter(m => !(m.taskId === blk.taskId && m.idx === blk.idx))
          .map(m => ({ s: m.start, e: m.end })));
      const fit = earliestFit(ctx, d, dur, d === startDay ? fromMin : win.start, blockers);
      if (fit) {
        /* §30 callers pass `_title` (from the detected problem), not `title`,
           so reading blk.title alone emitted moves whose label was undefined —
           which rendered as "undefined 5:10pm → 5:30pm" in the repair review. */
        return { kind: 'move', taskId: blk.taskId, idx: blk.idx, _title: blk.title || blk._title,
          from: { date: blk.date, start: blk.start, end: blk.end },
          to: { date: d, start: fit.start, end: fit.end } };
      }
    }
    return null;
  }

  /* push-forward cascade: keep each block's length, shift only what the
     disruption forces to collide. Returns array of move changes.

     WINDOW-BOUNDED (§21): the cascade may only place a block inside the task
     window. It used to shift blocks forward with no upper bound, so a repair
     late in the evening could push a successor past the window end — a move
     `validateSchedule` then rejects ("block lies outside the task window"),
     turning a valid repair into "Repair failed validation — nothing changed".
     A block that no longer fits today is relocated to the earliest later day
     that does (respecting its deadline), which is exactly what the rest of
     the engine already does. If even that is impossible the block is left
     untouched and the caller's validation honestly rejects the whole repair
     rather than shipping an illegal move. */
  function cascadeDay(ctx, date) {
    const immov = immovableOn(ctx, date);
    const movs = movableOn(ctx, date);
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const changes = [];
    let cursor = -Infinity;
    const placed = [];
    for (const m of movs) {
      const dur = m.end - m.start;
      let st = Math.max(m.start, cursor, (date === ctx.today ? (ctx.nowMin || 0) : 0));
      // clear immovable and already-placed
      let guard = 0;
      const blockers = () => immov.concat(placed.map(p => ({ s: p.start, e: p.end })));
      const clash = () => blockers().find(s => overlaps(st, st + dur, s.s, s.e));
      let c = clash();
      while (c && guard++ < 200) { st = Math.max(st, c.e); c = clash(); }
      if (st === m.start) { placed.push({ start: st, end: st + dur }); cursor = st + dur; continue; }
      if (st + dur <= win.end) {
        changes.push({ kind: 'move', taskId: m.taskId, idx: m.idx, _title: m.title,
          from: { date: m.date || date, start: m.start, end: m.end },
          to: { date, start: st, end: st + dur } });
        placed.push({ start: st, end: st + dur });
        cursor = st + dur;
        continue;
      }
      /* §21 no room left inside today's window → try the next days, bounded
         by this block's deadline. */
      const later = relocateToWindow(ctx, { ...m, date }, U.addDays(date, 1), m.deadline || U.addDays(date, 14));
      if (later) { changes.push(later); }
      // else: leave it; caller validation rejects the repair honestly
    }
    return changes;
  }

  /* score a candidate repair: lower is better. Hard rejects return ∞. */
  function score(ctx, changes, prof) {
    if (!changes) return { cost: Infinity };
    let moved = 0, changed = 0, hops = 0, pref = 0, deadlineHit = 0, protectedHit = 0;
    for (const c of changes) {
      if (c.kind === 'resize') { moved += Math.abs((c.to.end - c.to.start) - (c.from.end - c.from.start)); changed++; continue; }
      if (c.kind === 'remove') { changed += 100; continue; }
      if (c.kind === 'add') { continue; }
      if (c.kind === 'move') {
        changed++;
        const sameDay = c.to.date === c.from.date;
        const hop = sameDay ? 0 : Math.abs(U.diffDays(c.from.date, c.to.date)) * 240;
        hops += hop;
        moved += Math.abs(c.to.start - c.from.start) + hop;
        if (c.deadline && c.to.date > c.deadline) deadlineHit++;
        if (c._protected) protectedHit++;
        if (prof && prof.hourReliability && prof.hourReliability.size) {
          const r = prof.hourReliability.get(Math.floor(c.to.start / 60) % 24);
          pref += (r != null && r < 0.5) ? 40 : 0;   // steer away from flaky hours
        }
      }
    }
    const cost = protectedHit * 1e7 + deadlineHit * 1e6 + changed * 1000 + moved + pref;
    return { cost, changed, moved, hops, deadlineHit, protectedHit };
  }

  /* Apply a candidate change set to a *copy* of the day model to read its
     robustness, so we can report 72 → 89 honestly. */
  function robustnessFor(ctx, changes, prof, date) {
    if (!globalThis.Learning) return null;
    const tasksById = new Map(ctx.tasks.map(t => [t.id, t]));
    const applyTo = ctx.tasks.flatMap(t => (t.blocks || []).map((b, idx) =>
      ({ ...clone(b), taskId: t.id, idx })));
    for (const c of (changes || [])) {
      if (c.kind === 'remove') { const i = applyTo.findIndex(x => x.taskId === c.taskId && x.idx === c.idx); if (i >= 0) applyTo.splice(i, 1); continue; }
      if (c.kind === 'add') { applyTo.push({ ...clone(c.block), taskId: c.taskId, idx: -1 }); continue; }
      const t = applyTo.find(x => x.taskId === c.taskId && x.idx === c.idx);
      if (t) Object.assign(t, clone(c.to));
    }
    const pending = applyTo.filter(b => !b.done && b.date === (date || (b && b.date)));
    const m = Learning.buildDayModel(date, pending.filter(b => b.date === date),
      ctx.fixedByDate.get(date) || [], ctx.dayWindow, tasksById);
    return Learning.robustnessOf(m, prof).score;
  }

  /* ---- problem detection (priority ordered) ---- */
  function detect(ctx) {
    const problems = [];
    const day = ctx.today;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const immov = immovableOn(ctx, day);
    for (const t of ctx.tasks) {
      if (t.flexibility === 'protected') continue; // protected blocks are never repair targets
      (t.blocks || []).forEach((b, idx) => {
        if (b.done || b.date !== day) return;
        // deadline violation (scheduled after own deadline) — worst
        if (t.deadline && b.date > t.deadline)
          problems.push({ type: 'infeasible', taskId: t.id, idx, title: t.title, block: b, deadline: t.deadline, prio: 0 });
        else if (immov.some(s => overlaps(b.start, b.end, s.s, s.e)))
          problems.push({ type: 'collision', taskId: t.id, idx, title: t.title, block: b, prio: 1 });
        else if ((ctx.nowMin || 0) > b.start)
          problems.push({ type: 'late', taskId: t.id, idx, title: t.title, block: b, prio: 2 });
      });
    }
    // gap in the day that leaves pending work unable to finish before deadline
    void win;
    return problems.sort((a, b) => a.prio - b.prio);
  }

  /* ---- repair strategies per problem ---- */
  function repairProblem(ctx, problem, prof) {
    const candidates = [];
    const b = problem.block;
    const base = { taskId: problem.taskId, idx: problem.idx, _title: problem.title };

    if (problem.type === 'collision') {
      // relocate just this block to the next free slot (touch nothing else)
      const solo = relocateAlone(ctx, { ...base, date: b.date, start: b.start, end: b.end, deadline: problem.deadline });
      if (solo) candidates.push([solo]);
    } else if (problem.type === 'late') {
      // option A: pull it up to now (and cascade only if that collides)
      const dur = b.end - b.start;
      const from = Math.max(b.start, ctx.nowMin || 0);
      const blockers = immovableOn(ctx, ctx.today).map(s => ({ s: s.s, e: s.e }));
      const fit = earliestFit(ctx, ctx.today, dur, from, blockers);
      if (fit) {
        const pull = [{ ...base, kind: 'move', from: clone(b), to: { date: ctx.today, start: fit.start, end: fit.end } }];
        candidates.push(pull.concat(cascadeDay(ctx, ctx.today).filter(c => !(c.taskId === base.taskId && c.idx === base.idx))));
      }
      const solo = relocateAlone(ctx, { ...base, date: b.date, start: b.start, end: b.end, deadline: problem.deadline });
      if (solo) candidates.push([solo]);
    } else if (problem.type === 'infeasible') {
      const solo = relocateAlone(ctx, { ...base, date: b.date, start: b.start, end: b.end, deadline: problem.deadline });
      if (solo) candidates.push([solo]);
    }
    return candidates;
  }

  /* Overrun repair: a just-finished block ran `overrun` minutes long.
     Extend it, then push the smallest downstream set that now collides.

     §21 WINDOW-BOUNDED: the extension is capped at the task-window end. A
     block cannot legally be resized past `taskWindowEnd`, so resizing it
     there produced a change `validateSchedule` rejects ("block lies outside
     the task window") and the whole repair collapsed to "nothing changed".
     Capping keeps the repair legal and honest: the in-plan block records as
     much of the overrun as the evening allows, and the measured overrun is
     still recorded separately in the outcome (which is what feeds learning). */
  function repairOverrun(ctx, taskId, idx, overrun, prof) {
    const t = ctx.tasks.find(x => x.id === taskId);
    if (!t || !t.blocks[idx] || overrun <= 0) return null;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const b = t.blocks[idx];
    const wantedEnd = b.start + (b.end - b.start) + overrun;
    const newEnd = Math.min(wantedEnd, win.end);
    if (newEnd <= b.start) return null;                    // no legal room to extend
    const changes = [{ kind: 'resize', taskId, idx, _title: t.title,
      from: clone(b), to: { date: b.date, start: b.start, end: newEnd } }];
    // temporarily treat the extended block as immovable and cascade after it
    const saved = JSON.parse(JSON.stringify(t.blocks[idx]));
    t.blocks[idx] = { ...b, end: newEnd };
    const pushes = cascadeDay(ctx, b.date).filter(c => !(c.taskId === taskId && c.idx === idx));
    t.blocks[idx] = saved;
    return changes.concat(pushes);
  }

  /* relocate a single block into the earliest legal slot on/after minDate
     (and on-or-before maxDate), touching nothing else. */
  function relocateToWindow(ctx, blk, minDate, maxDate) {
    const dur = blk.end - blk.start;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    for (const d of (ctx.days || [])) {
      if (d < minDate) continue;
      if (maxDate && d > maxDate) break;
      if (ctx.holidays && ctx.holidays.has(d)) continue;
      if (blk.deadline && d > blk.deadline) continue;
      const blockers = immovableOn(ctx, d)
        .concat(movableOn(ctx, d).filter(m => !(m.taskId === blk.taskId && m.idx === blk.idx))
          .map(m => ({ s: m.start, e: m.end })));
      const fit = earliestFit(ctx, d, dur, win.start, blockers);
      if (fit) return { kind: 'move', taskId: blk.taskId, idx: blk.idx, _title: blk.title || blk._title,
        deadline: blk.deadline, from: { date: blk.date, start: blk.start, end: blk.end },
        to: { date: d, start: fit.start, end: fit.end } };
    }
    return null;
  }

  /* Horizon robustness (matches the Store's own number) for a hypothetical
     change set, so a proactive repair can honestly report 61 → 86. */
  function horizonRobustness(ctx, changes, prof) {
    if (!globalThis.Learning) return null;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const winMin = Math.max(1, win.end - win.start);
    const apply = ctx.tasks.flatMap(t => (t.blocks || []).map((b, idx) => ({
      taskId: t.id, idx, date: b.date, start: b.start, end: b.end, done: !!b.done })));
    for (const c of (changes || [])) {
      if (c.kind === 'remove') { const i = apply.findIndex(x => x.taskId === c.taskId && x.idx === c.idx); if (i >= 0) apply.splice(i, 1); continue; }
      if (c.kind === 'add') { apply.push({ taskId: c.taskId, idx: -1, ...clone(c.block), done: false }); continue; }
      const x = apply.find(y => y.taskId === c.taskId && y.idx === c.idx);
      if (x) Object.assign(x, clone(c.to));
    }
    const today = ctx.today;
    const modelTasks = [];
    for (const t of ctx.tasks) {
      if (t.completed) continue;
      const future = apply.filter(b => b.taskId === t.id && !b.done && b.date >= today);
      const placedMin = future.reduce((n, b) => n + (b.end - b.start), 0);
      const blockDates = [...new Set(future.map(b => b.date))];
      const lastDate = blockDates.slice().sort().pop() || null;
      modelTasks.push({ id: t.id, title: t.title, estimate: t.estimatedDuration || placedMin,
        placedMin, blockDates, lastDate, weight: 1,
        deadlineSafe: !t.deadline || (lastDate ? lastDate <= t.deadline : true) });
    }
    let capacity = 0;
    for (const d of (ctx.days || [])) {
      let open = winMin;
      for (const seg of (ctx.fixedByDate.get(d) || [])) open -= Math.max(0, Math.min(win.end, seg.e) - Math.max(win.start, seg.s));
      capacity += Math.max(0, open);
    }
    return Learning.robustnessOf({ days: ctx.days, window: win, capacity, fixedByDate: ctx.fixedByDate, tasks: modelTasks }, prof).score;
  }

  /* ------------------------------------------------------------------ *
   * Guaranteed-valid repair core.
   *
   * Candidates are generated against a PROGRESSIVELY UPDATED simulated
   * layout: every additional move sees the effect of the ones already
   * chosen, so two proposed moves can never collide with each other. Before
   * a repair is returned we (a) run the authoritative validator, (b)
   * recompute forward feasibility via the shared Planning model, and (c)
   * recompute robustness. Any proposal that is still invalid, does not
   * reduce the deficit, or worsens robustness is rejected — so the caller
   * can never be shown a repair `applyChanges()` would refuse.
   *
   * Optional hooks supplied by Store (fall back to internal checks in unit
   * tests):
   *   ctx.validate(moves) -> { valid, capViolations }
   *   ctx.deficit(moves)  -> Number (authoritative remaining deficit)
   *   ctx.robustness(moves) -> Number (authoritative robustness)
   * ------------------------------------------------------------------ */
  /* Dependency-instant helpers: a repair must never place a block before
     its task's gate — the earliest instant its unfinished prerequisites are
     predicted to have all finished (from the shared Planning model). */
  function gateOf(ctx, taskId) {
    const g = ctx.taskGates && ctx.taskGates[taskId];
    return g || null;   // {date, minute} | null
  }
  function layoutFromCtx(ctx) {
    const out = [];
    for (const t of ctx.tasks) for (let idx = 0; idx < (t.blocks || []).length; idx++) {
      const b = t.blocks[idx];
      out.push({ taskId: t.id, idx, title: t.title, date: b.date, start: b.start, end: b.end,
        done: !!b.done, flexibility: t.flexibility, deadline: t.deadline });
    }
    return out;
  }
  function applyToLayout(layout, c) {
    if (c.kind === 'remove') { const i = layout.findIndex(x => x.taskId === c.taskId && x.idx === c.idx); if (i >= 0) layout.splice(i, 1); return; }
    if (c.kind === 'add') { layout.push({ taskId: c.taskId, idx: layout.length, title: c._title || '', date: c.block.date,
      start: c.block.start, end: c.block.end, done: false, flexibility: c.flexibility || 'movable', deadline: c.deadline }); return; }
    const x = layout.find(y => y.taskId === c.taskId && y.idx === c.idx);
    if (x) Object.assign(x, clone(c.to));
  }
  function occupancyOf(layout, date) {
    const occ = { fixed: [], protected: [], movable: [], done: [] };
    for (const b of layout) if (b.date === date) {
      if (b.done) occ.done.push({ s: b.start, e: b.end });
      else if (b.flexibility === 'protected') occ.protected.push({ s: b.start, e: b.end });
      else occ.movable.push({ s: b.start, e: b.end });
    }
    return occ;
  }
  function collideWithinLayout(ctx, layout) {
    const P = globalThis.Planning;
    const dates = new Set(layout.map(b => b.date));
    for (const d of dates) {
      const fixed = (ctx.fixedByDate.get(d) || []).map(s => ({ s: s.s, e: s.e }));
      const occ = occupancyOf(layout, d);
      // A repair is responsible for the MOVABLE work it places. Flag a
      // collision only when a movable block hits fixed time or another block;
      // a pre-existing protected/done-vs-fixed overlap is the user's data,
      // not something a movable relocation is being asked to fix.
      const others = [...occ.done, ...occ.protected, ...occ.movable];
      for (const m of occ.movable) {
        if (fixed.some(f => f.s < m.e && m.s < f.e)) return true;
        for (const o of others) if (o !== m && o.s < m.e && m.s < o.e) return true;
      }
      if (P) { /* merged check keeps the engine authoritative for the rest */ }
    }
    return false;
  }
  function deficitOf(ctx, moves) {
    if (ctx.deficit) { try { return ctx.deficit(moves); } catch (_) { /* fall through */ } }
    return null;
  }
  function robustnessOfMoves(ctx, moves, prof) {
    if (ctx.robustness) { try { return ctx.robustness(moves); } catch (_) { /* fall through */ } }
    return horizonRobustness(ctx, moves, prof);
  }
  function validateMoves(ctx, moves) {
    if (ctx.validate) { try { const r = ctx.validate(moves); return r && r.valid !== false; } catch (_) { return false; } }
    const layout = layoutFromCtx(ctx);
    for (const m of moves) applyToLayout(layout, m);
    return !collideWithinLayout(ctx, layout);
  }
  /* ---- proactive repair: fix a forward-infeasibility before it bites ---- */
  function proactiveRepair(ctx, risk, profIn) {
    if (!risk || !risk.deadline) return null;
    const prof = profIn || ctx.profile || null;
    const D = risk.deadline;
    const tight = new Set(risk.taskIds || []);
    const need = Math.max(0, (risk.deficitMin || 0));

    // Build candidate relocations, then accept them PROGRESSIVELY against a
    // simulated layout so no two chosen moves collide and each sees the last.
    const baseLayout = layoutFromCtx(ctx);
    const cand = [];
    for (const t of ctx.tasks) {
      if (t.flexibility === 'protected' || tight.has(t.id)) continue;
      if (!(!t.deadline || t.deadline > D)) continue; // borrower must be movable past D
      (t.blocks || []).forEach((b, idx) => {
        if (b.done || b.date > D) return;
        cand.push({ taskId: t.id, idx, title: t.title, date: b.date, start: b.start,
          end: b.end, deadline: t.deadline, freed: b.end - b.start });
      });
    }
    cand.sort((a, b) => b.freed - a.freed);

    const defBefore = deficitOf(ctx, []) ?? need;
    let layout = baseLayout.map(x => ({ ...x }));
    let changes = [], freed = 0;
    for (const c of cand) {
      const move = relocateInLayout(ctx, layout, c, U.addDays(D, 1), c.deadline || U.addDays(D, 14));
      if (!move) continue;
      const trial = changes.concat([move]);
      const trialLayout = baseLayout.map(x => ({ ...x }));
      for (const m of trial) applyToLayout(trialLayout, m);
      if (collideWithinLayout(ctx, trialLayout)) continue;          // never collide with prior moves
      changes = trial; layout = trialLayout; freed += c.freed;
      const def = deficitOf(ctx, changes);
      if ((def != null ? def : Math.max(0, need - freed)) <= 5) break;
      if (freed >= need && def == null) break;
    }

    let cleared = freed >= need;
    if (!cleared) {
      // fallback: pull one tight block into any in-window slack, progress-checked
      for (const t of ctx.tasks) {
        if (t.flexibility === 'protected' || !tight.has(t.id)) continue;
        (t.blocks || []).forEach((b, idx) => {
          if (cleared || b.done || b.date > D) return;
          const trial = [{ kind: 'move', taskId: t.id, idx, _title: t.title, deadline: t.deadline,
            from: { date: b.date, start: b.start, end: b.end }, to: null }];
          const move = relocateInLayout(ctx, baseLayout.map(x => ({ ...x })),
            { taskId: t.id, idx, title: t.title, date: b.date, start: b.start, end: b.end,
              deadline: t.deadline, freed: b.end - b.start }, ctx.today, t.deadline);
          void trial;
          if (!move) return;
          const trialLayout = baseLayout.map(x => ({ ...x })); applyToLayout(trialLayout, move);
          if (collideWithinLayout(ctx, trialLayout)) return;
          changes = [move]; cleared = true;
        });
        if (cleared) break;
      }
    }

    // GUARANTEE: authoritative validation + feasibility + robustness.
    if (!changes.length) {
      return { risk, changes: [], summary: proactiveSummary(risk, [], false, null, null),
        cleared: false, robustnessBefore: null, robustnessAfter: null, delta: null, valid: false };
    }
    const valid = validateMoves(ctx, changes);
    const defAfter = deficitOf(ctx, changes);
    const before = robustnessOfMoves(ctx, [], prof);
    const after = robustnessOfMoves(ctx, changes, prof);
    const deficitImproved = defBefore == null || defAfter == null ? cleared : defAfter < defBefore;
    const robustnessOk = after == null || before == null ? true : after >= before;
    if (!valid || !deficitImproved || !robustnessOk) {
      // refuse to present a repair that would be rejected or worsen the plan
      return { risk, changes: [], summary: proactiveSummary(risk, [], false, before, after),
        cleared: false, robustnessBefore: before, robustnessAfter: after,
        delta: (before != null && after != null) ? after - before : null, valid: false };
    }

    const moves = changes.filter(c => c.kind === 'move');
    const summary = proactiveSummary(risk, moves, cleared, before, after);
    return { risk, changes, summary, cleared, valid: true,
      robustnessBefore: before, robustnessAfter: after,
      delta: (before != null && after != null) ? after - before : null,
      deficitBefore: defBefore, deficitAfter: defAfter };
  }

  /* Relocate one block to the earliest legal slot ≥ minDate, computed against
     a live simulated `layout` so earlier proposed moves are respected. */
  function relocateInLayout(ctx, layout, blk, minDate, maxDate) {
    const dur = blk.end - blk.start;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const dailyCap = (ctx.caps && ctx.caps.dailyCap) || Infinity;
    const P = globalThis.Planning;
    const gate = gateOf(ctx, blk.taskId);                       // dependency completion instant
    const nw = ctx.now || null;                                 // §2 shared now = {date, minute}
    let from = (gate && gate.date > minDate) ? gate.date : minDate;
    if (nw && nw.date > from) from = nw.date;
    for (const d of (ctx.days || [])) {
      if (d < from) continue;
      if (maxDate && d > maxDate) break;
      if (ctx.holidays && ctx.holidays.has(d)) continue;
      if (blk.deadline && d > blk.deadline) continue;
      let earliest = win.start;
      if (d === from && gate) earliest = Math.max(earliest, gate.minute);
      if (nw && d === nw.date) earliest = Math.max(earliest, nw.minute);   // never in the past
      const occ = occupancyOf(layout.filter(x => !(x.taskId === blk.taskId && x.idx === blk.idx)), d);
      const fixed = (ctx.fixedByDate.get(d) || []).map(s => ({ s: s.s, e: s.e }));
      const occWithFixed = { fixed: [...fixed, ...occ.fixed], protected: occ.protected,
        movable: occ.movable, done: occ.done };
      let fit = null;
      if (P) {
        const occupied = P.dayCapacity(occWithFixed, win, dailyCap, dayReliability(ctx, d));
        if (occupied.reliable < dur) continue;
        const free = occupied.freeIntervals;
        for (const [fs, fe] of free) {
          const s = Math.max(fs, earliest);
          if (fe - s >= dur) { fit = { start: s, end: s + dur }; break; }
        }
      } else {
        fit = earliestFit(ctx, d, dur, earliest, blockersFromLayout(layout, ctx, d, blk));
      }
      if (!fit) continue;
      /* §30 same _title fallback as relocateAlone — see the note there. */
      return { kind: 'move', taskId: blk.taskId, idx: blk.idx, _title: blk.title || blk._title,
        deadline: blk.deadline, flexibility: blk.flexibility || 'movable',
        from: { date: blk.date, start: blk.start, end: blk.end },
        to: { date: d, start: fit.start, end: fit.end } };
    }
    return null;
  }
  function blockersFromLayout(layout, ctx, date, blk) {
    const occ = occupancyOf(layout.filter(x => !(x.taskId === blk.taskId && x.idx === blk.idx)), date);
    return [...(ctx.fixedByDate.get(date) || []), ...occ.done, ...occ.protected, ...occ.movable];
  }

  function proactiveSummary(risk, moves, cleared, before, after) {
    const who = (risk.titles && risk.titles.length) ? risk.titles.slice(0, 3).join(' + ') : 'the remaining work';
    const lines = [];
    lines.push(`${(globalThis.Monitor ? Monitor.dayLabel(risk.deadline) : risk.deadline)} is becoming infeasible.`);
    lines.push('');
    lines.push(`${who} need ~${risk.needMin} min.`);
    lines.push(`Only ${risk.reliableMin} reliable minutes remain before their deadlines.`);
    lines.push('');
    if (cleared && moves.length) {
      lines.push('Recommended repair');
      for (const m of moves) {
        lines.push(`${m._title} → ${globalThis.U ? U.DOWS_S[U.dowOf(m.to.date)] + ' ' + U.fmtTimeShort(m.to.start) : m.to.date}`);
      }
      if (moves.length === 1) lines.push('');
      if (moves.length === 1) lines.push('Everything else stays unchanged.');
    } else if (!moves.length) {
      lines.push('No safe move found — trim scope or extend the deadline.');
    } else {
      lines.push('Suggested relief (still tight — review before applying)');
      for (const m of moves) lines.push(`${m._title} → ${m.to.date}`);
    }
    if (before != null && after != null && after !== before) lines.push('', `Robustness ${before} → ${after}`);
    else if (before != null) lines.push('', `Robustness ${before} (unchanged)`);
    return lines.join('\n');
  }

  /* ---- top level: the smallest safe repair for the current state ---- */
  function smallestSafeRepair(ctx, opts = {}) {
    const prof = ctx.profile || (globalThis.Learning && Learning.profile(Store && Store.outcomes ? Store.outcomes() : [])) || null;
    const problems = opts.problem ? [opts.problem] : detect(ctx);

    // gather every candidate change-set (least-invasive per problem + overrun)
    const all = [];
    for (const p of problems) for (const cand of repairProblem(ctx, p, prof)) all.push({ problem: p, cand });
    if (opts.overrun) {
      const cand = repairOverrun(ctx, opts.overrun.taskId, opts.overrun.idx, opts.overrun.overrun, prof);
      if (cand) all.push({ problem: { type: 'overrun', ...opts.overrun, title: (opts.overrun.title || 'that block') }, cand });
    }
    // GUARANTEE: keep only proposals the authoritative validator accepts, so a
    // shown repair can never be rejected by applyChanges(). A repair that clears
    // a real conflict/debt is kept even if a synthetic horizon-robustness
    // metric dips by a point — monotonic robustness is not required of a fix.
    const defBefore = deficitOf(ctx, []);
    let best = null;
    for (const { problem, cand } of all) {
      if (!validateMoves(ctx, cand)) continue;
      const s = score(ctx, cand, prof);
      const after = robustnessOfMoves(ctx, cand, prof);
      const defAfter = deficitOf(ctx, cand);
      if (defBefore != null && defAfter != null && defAfter > defBefore) continue; // never worsen risk
      const c = { problem, changes: cand, ...s, after };
      if (!best || c.cost < best.cost) best = c;
    }
    if (!best) return null;

    const before = robustnessOfMoves(ctx, [], prof);
    const moves = best.changes.filter(c => c.kind === 'move' || c.kind === 'resize');
    const summary = buildSummary(best.problem, moves, before, best.after);
    return {
      problem: best.problem, changes: best.changes, summary, valid: true,
      robustnessBefore: before, robustnessAfter: best.after,
      delta: (best.after != null && before != null) ? best.after - before : null,
      changed: best.changes.filter(c => c.kind !== 'note').length
    };
  }

  function buildSummary(problem, moves, before, after) {
    const lines = [];
    if (problem.type === 'overrun') lines.push(`${problem.title} ran ${problem.overrun} min long.`);
    else if (problem.type === 'late') lines.push(`${problem.title} started late.`);
    else if (problem.type === 'collision') lines.push(`${problem.title} clashes with a fixed commitment.`);
    else lines.push(`${problem.title} no longer fits before its deadline.`);
    if (!moves.length) lines.push('Nothing needs to move.');
    else {
      for (const m of moves) {
        if (m.kind === 'resize') lines.push(`${m._title} → +${(m.to.end - m.from.end)}m longer.`);
        else lines.push(`${m._title} ${U.fmtTimeShort(m.from.start)} → ${U.fmtTimeShort(m.to.start)}${m.to.date !== m.from.date ? ' (' + U.fmtDayShort(m.to.date) + ')' : ''}`);
      }
      if (moves.length === 1) lines.push('Everything else stays unchanged.');
    }
    if (before != null && after != null) lines.push(`Robustness ${before} → ${after}`);
    return lines.join('\n');
  }

  return { detect, smallestSafeRepair, proactiveRepair, repairOverrun, relocateAlone, relocateToWindow, relocateInLayout, cascadeDay, immovableOn, movableOn, earliestFit, score, horizonRobustness, robustnessFor, layoutFromCtx, applyToLayout, validateMoves, deficitOf, robustnessOfMoves, _buildSummary: buildSummary };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Recovery"] = Recovery; }

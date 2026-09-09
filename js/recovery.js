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

  /* relocate a single block to the next legal slot across days, moving
     nothing else. Returns a 'move' change or null. */
  function relocateAlone(ctx, blk) {
    const dur = blk.end - blk.start;
    const win = ctx.dayWindow || { start: 480, end: 1260 };
    const startDay = blk.date < ctx.today ? ctx.today : blk.date;
    const horizon = ctx.days && ctx.days.length ? ctx.days
      : Array.from({ length: 14 }, (_, i) => U.addDays(startDay, i));
    const fromMin = (startDay === blk.date) ? Math.max(blk.start, ctx.nowMin || 0) : win.start;
    for (const d of horizon) {
      if (d < startDay) continue;
      if (ctx.holidays && ctx.holidays.has(d)) continue;
      if (blk.deadline && d > blk.deadline) continue;
      const blockers = immovableOn(ctx, d)
        .concat(movableOn(ctx, d).filter(m => !(m.taskId === blk.taskId && m.idx === blk.idx))
          .map(m => ({ s: m.start, e: m.end })));
      const fit = earliestFit(ctx, d, dur, d === startDay ? fromMin : win.start, blockers);
      if (fit) {
        return { kind: 'move', taskId: blk.taskId, idx: blk.idx, _title: blk.title,
          from: { date: blk.date, start: blk.start, end: blk.end },
          to: { date: d, start: fit.start, end: fit.end } };
      }
    }
    return null;
  }

  /* push-forward cascade: keep each block's length, shift only what the
     disruption forces to collide. Returns array of move changes. */
  function cascadeDay(ctx, date) {
    const immov = immovableOn(ctx, date);
    const movs = movableOn(ctx, date);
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
      if (st !== m.start) {
        changes.push({ kind: 'move', taskId: m.taskId, idx: m.idx, _title: m.title,
          from: { date: m.date || date, start: m.start, end: m.end },
          to: { date, start: st, end: st + dur } });
      }
      placed.push({ start: st, end: st + dur });
      cursor = st + dur;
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
        hops += sameDay ? 0 : Math.abs(U.diffDays(c.from.date, c.to.date)) * 240;
        moved += Math.abs(c.to.start - c.from.start) + hops;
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
     Extend it, then push the smallest downstream set that now collides. */
  function repairOverrun(ctx, taskId, idx, overrun, prof) {
    const t = ctx.tasks.find(x => x.id === taskId);
    if (!t || !t.blocks[idx] || overrun <= 0) return null;
    const b = t.blocks[idx];
    const newEnd = b.start + (b.end - b.start) + overrun;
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
      if (fit) return { kind: 'move', taskId: blk.taskId, idx: blk.idx, _title: blk.title,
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

  /* ---- proactive repair: fix a forward-infeasibility before it bites ---- */
  function proactiveRepair(ctx, risk, profIn) {
    if (!risk || !risk.deadline) return null;
    const prof = profIn || ctx.profile || null;
    const D = risk.deadline;
    const tight = new Set(risk.taskIds || []);
    const need = Math.max(0, (risk.deficitMin || 0));

    // borrowers = movable pending work in the pressured window whose own
    // deadline is AFTER the binding day → pushing it past D returns capacity
    // to the tight tasks without endangering the borrower.
    const candidates = [];
    for (const t of ctx.tasks) {
      if (t.flexibility === 'protected' || tight.has(t.id)) continue;
      const canMovePast = !t.deadline || t.deadline > D;
      if (!canMovePast) continue;
      (t.blocks || []).forEach((b, idx) => {
        if (b.done || b.date > D) return;
        const move = relocateToWindow(ctx, { taskId: t.id, idx, title: t.title, date: b.date,
          start: b.start, end: b.end, deadline: t.deadline }, U.addDays(D, 1), t.deadline);
        if (move) candidates.push({ move, freed: (b.end - b.start), movement: Math.abs(U.diffDays(b.date, move.to.date)) });
      });
    }
    // fewest moves, biggest free-up per move, least movement
    candidates.sort((a, b) => b.freed - a.freed || a.movement - b.movement);

    let changes = [], freed = 0;
    const usedKey = new Set();
    for (const c of candidates) {
      const k = c.move.taskId + '|' + c.move.idx;
      if (usedKey.has(k)) continue;
      changes.push(c.move); usedKey.add(k); freed += c.freed;
      if (freed >= need) break;
    }

    let cleared = freed >= need;
    // fallback: relocate one tight block into any in-window slack (per-day relief)
    if (!cleared && !changes.length) {
      for (const t of ctx.tasks) {
        if (t.flexibility === 'protected' || !tight.has(t.id)) continue;
        (t.blocks || []).forEach((b, idx) => {
          if (cleared || b.done || b.date > D) return;
          const solo = relocateAlone(ctx, { taskId: t.id, idx, title: t.title,
            date: b.date, start: b.start, end: b.end, deadline: t.deadline });
          if (solo) { changes = [solo]; cleared = true; }
        });
        if (cleared) break;
      }
    }

    const before = horizonRobustness(ctx, [], prof);
    const after = cleared ? horizonRobustness(ctx, changes, prof) : before;
    const moves = changes.filter(c => c.kind === 'move');
    const summary = proactiveSummary(risk, moves, cleared, before, after);
    return { risk, changes, summary, cleared,
      robustnessBefore: before, robustnessAfter: after,
      delta: (before != null && after != null) ? after - before : null };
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
    const date = ctx.today;
    const problems = opts.problem ? [opts.problem] : detect(ctx);

    // option 1: repair the top-priority problem with the least invasive fix
    let best = null;
    for (const p of problems) {
      for (const cand of repairProblem(ctx, p, prof)) {
        const s = score(ctx, cand, prof);
        const after = robustnessFor(ctx, cand, prof, date);
        const c = { problem: p, changes: cand, ...s, after };
        if (!best || c.cost < best.cost) best = c;
      }
    }
    // option 2: an explicit overrun repair, if the caller reported one
    if (opts.overrun) {
      const cand = repairOverrun(ctx, opts.overrun.taskId, opts.overrun.idx, opts.overrun.overrun, prof);
      if (cand) {
        const s = score(ctx, cand, prof);
        const after = robustnessFor(ctx, cand, prof, date);
        const c = { problem: { type: 'overrun', ...opts.overrun, title: (opts.overrun.title || 'that block') }, changes: cand, ...s, after };
        if (!best || c.cost < best.cost) best = c;
      }
    }
    if (!best || !isFinite(best.cost)) return null;

    const before = robustnessFor(ctx, [], prof, date);
    const moves = best.changes.filter(c => c.kind === 'move' || c.kind === 'resize');
    const summary = buildSummary(best.problem, moves, before, best.after);
    return {
      problem: best.problem, changes: best.changes, summary,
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

  return { detect, smallestSafeRepair, proactiveRepair, repairOverrun, relocateAlone, relocateToWindow, cascadeDay, immovableOn, movableOn, earliestFit, score, horizonRobustness, _buildSummary: buildSummary };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Recovery"] = Recovery; }

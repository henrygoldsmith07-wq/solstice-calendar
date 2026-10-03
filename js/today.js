'use strict';
/* ------------------------------------------------------------------ *
 * Today — the execution surface and the heart of Solstice.
 *
 * It answers, in this order:
 *   1. What should I be doing now?  (primary card: task, duration, elapsed,
 *      Start/Pause/Resume/Finish, and why this is the current priority)
 *   2. What comes next, and how is the rest of the day laid out?
 *   3. Is the rest of today still realistic?  (ONE plan-status concept —
 *      On track / Tight / Needs adjustment / At risk — never a dashboard of
 *      competing scores)
 *   4. Does anything need my attention?  (ONE clear intervention with
 *      Apply repair / Review changes / Ignore)
 *
 * When everything is healthy Today stays calm and minimal. The scheduling
 * intelligence (robustness, feasibility, recovery) stays behind the plan
 * status and its progressive disclosure — the user never has to understand
 * the engine to benefit from it.
 *
 * It reads from Store / Learning / Ledger and writes only through the same
 * undoable, validated paths as everywhere else (Store.startBlock,
 * Store.completeBlock, Store.applyChanges). Nothing here mutates the
 * calendar directly.
 * ------------------------------------------------------------------ */
const Today = (() => {

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  /* session-level intervention dismissal — never persisted, so a genuinely
     new problem always resurfaces */
  const dismissed = new Set();

  function bandLabel(score) {
    return globalThis.PlanStatus ? PlanStatus.bandLabel(score)
      : score >= 90 ? 'Resilient' : score >= 76 ? 'Fair' : score >= 55 ? 'Fragile' : 'At risk';
  }
  function bandClass(score) {
    return globalThis.PlanStatus ? PlanStatus.bandClass(score)
      : score >= 90 ? 'low' : score >= 76 ? 'ok' : score >= 55 ? 'warn' : 'danger';
  }

  /* Honest wording follows estimateFor(): the word "probability" is used
     only when the relevant robustness band has enough LOCAL evidence
     (>= 30 outcomes near it). Sparse data is a WIDE estimate, never a
     probability — regardless of how many total outcomes exist. */
  function estimateLine(rb) {
    if (globalThis.PlanStatus) return PlanStatus.estimateLine(rb);
    const settled = ((Store.predictions && Store.predictions()) || []).filter(p => p.settled).length;
    if (rb.probability == null || !rb.calibrated)
      return 'A robustness index (0–100), not a probability yet — keep logging outcomes.';
    const label = rb.estimateLabel || 'Historical success estimate';
    if (rb.mature)
      return `${label}: about ${rb.probability}% on-time (from the matched robustness band).`;
    return `${label}: about ${rb.probability}% on-time (range ${rb.intervalLow}–${rb.intervalHigh}%, ${settled} outcomes total — a probability needs enough outcomes near this exact robustness).`;
  }

  /* ---------------- context builders (pure views over Store) -------- */

  function fixedByDate(fromYmd, toYmd) {
    const map = new Map();
    for (const occ of Store.expand(fromYmd, toYmd, { all: true })) {
      if (occ.isTask) continue;
      if (occ.isHoliday) { map.set(occ.date, [...(map.get(occ.date) || []), { s: 0, e: 1440 }]); continue; }
      if (occ.start == null) continue;
      map.set(occ.date, [...(map.get(occ.date) || []), { s: occ.start, e: occ.end }]);
    }
    // done blocks of any task are effectively fixed on their day
    return map;
  }

  function recoveryCtx(day) {
    const s = Store.settings();
    const today = U.today();
    const horizonDays = Array.from({ length: 7 }, (_, i) => U.addDays(today, i));
    const tasks = Store.tasks().filter(t => !t.completed).map(t => ({
      id: t.id, title: t.title, project: t.project || '', deadline: t.deadline,
      flexibility: t.flexibility, estimatedDuration: t.estimatedDuration,
      earliestStart: t.earliestStart,
      blocks: (t.blocks || []).map((b, idx) => ({
        date: b.date, start: b.start, end: b.end, done: !!b.done, idx
      }))
    }));
    const profile = globalThis.Learning ? Learning.profile(Store.outcomes()) : null;
    return {
      today: day || today, nowMin: (day && day !== today) ? 0 : U.nowMin(),
      days: horizonDays, tasks,
      fixedByDate: fixedByDate(today, horizonDays[horizonDays.length - 1]),
      dayWindow: { start: s.taskWindowStart || 480, end: s.taskWindowEnd || 1260 },
      holidays: s.holidays ? new Set(Store.holidaysFor(+today.slice(0, 4)).map(h => h.date)) : null,
      profile
    };
  }

  /* the next thing to actually work on (+ the one after, for "next up") */
  function nextUp() {
    const today = U.today(), now = U.nowMin();
    const open = Store.tasks().filter(t => !t.completed && t.schedulingMode === 'auto');
    const list = [];
    for (const t of open) {
      // if a session is running anywhere, it is the current task
      for (let i = 0; i < (t.blocks || []).length; i++) {
        const b = t.blocks[i];
        if (b.done) continue;
        if (b.active) { list.unshift({ taskId: t.id, idx: i, block: b, rank: -1, running: true }); continue; }
        if (b.date < today) continue;
        if (b.date === today && b.end <= now) continue; // already past
        const sess = Store.sessionState ? Store.sessionState(t.id, i) : null;
        if (sess && sess.paused) {
          list.push({ taskId: t.id, idx: i, block: b, rank: -0.5, paused: true });
          continue;
        }
        list.push({ taskId: t.id, idx: i, block: b, rank: Math.max(0, U.diffDays(today, b.date)) * 1440 + b.start });
      }
    }
    list.sort((a, b) => a.rank - b.rank);
    return { first: list[0] || null, second: list[1] || null };
  }

  /* today's timeline items (events + task blocks, with done/overdue) */
  function timeline(day) {
    const now = U.nowMin();
    const occs = Store.expand(day, day, { all: true })
      .filter(o => o.start != null && !o.isHoliday)
      .sort((a, b) => a.start - b.start);
    return occs.map(o => ({
      title: o.title, start: o.start, end: o.end,
      isTask: !!o.isTask, done: !!o.done,
      active: !!(o.isTask && (() => {
        const t = Store.findTask(o.id); const b = t && t.blocks[o.blockIdx];
        return b && b.active && !b.done;
      })()),
      overdue: o.date === U.today() && o.end <= now && !o.done,
      color: (Store.calById(o.calId) || {}).color || '#5c6773',
      occ: o
    }));
  }

  /* risks surfaced on the surface */
  function risks(ctx) {
    const out = [];
    const problems = globalThis.Recovery ? Recovery.detect(ctx) : [];
    for (const p of problems.slice(0, 4)) {
      const map = { infeasible: 'overruns a deadline', collision: 'clashes with a fixed event', late: 'started late and is unfinished' };
      out.push({ icon: '!', level: p.prio === 0 ? 'danger' : 'warn', text: `${p.title} ${map[p.type] || 'needs a move'}.` });
    }
    for (const t of Store.tasks()) {
      if (t.completed) continue;
      if ((+t.unscheduled || 0) > 0)
        out.push({ icon: '✎', level: 'warn', text: `${t.title}: ${t.unscheduled}m doesn't fit the plan yet.` });
    }
    return out;
  }

  /* why the current block is the current priority — one plain sentence,
     grounded in real signals only */
  function whyNow(item, task) {
    if (!item) return '';
    if (item.running) return 'You are on this now — the timer is measuring real work.';
    if (item.paused) return 'Paused with time banked — pick it back up when you are ready.';
    const bits = [];
    const today = U.today();
    if (task.deadline) {
      const d = U.diffDays(today, task.deadline);
      if (d <= 0) bits.push('it is due today');
      else if (d === 1) bits.push('it is due tomorrow');
      else if (d <= 3) bits.push(`it is due ${U.fmtDayShort(task.deadline)}`);
    }
    if (task.priority === 'high') bits.push('you marked it high priority');
    if (!bits.length) {
      bits.push(item.block.date === today
        ? 'it is the next block scheduled to start'
        : `it is the earliest thing on the plan (${U.fmtDayShort(item.block.date)})`);
    }
    return 'This is next because ' + bits.join(' and ') + '.';
  }

  /* ---------------- the surface -------------------------------------- */

  function render(host) {
    host.innerHTML = '';
    const day = U.today();
    const rb = Store.planRobustness();
    const score = rb.score != null ? rb.score : 50;
    const ctx = recoveryCtx(day);
    const status = globalThis.Monitor ? Store.monitorStatus() : null;
    const risk = status && status.analysis && !status.analysis.ok ? status.analysis.top : null;
    // One authoritative planning context feeds BOTH repair paths, so anything
    // we show has already been validated + feasibility/robustness-checked.
    const rctx = (globalThis.Planning && Store.repairContext)
      ? Store.repairContext(status && status.daysList, status && status.profile) : null;
    const repairCtx = rctx || ctx;
    const repair = globalThis.Recovery ? Recovery.smallestSafeRepair(repairCtx) : null;
    const proactive = (risk && globalThis.Recovery)
      ? Recovery.proactiveRepair(repairCtx, risk, rctx ? undefined : (status && status.profile))
      : null;
    const { first: nxt, second: nextAfter } = nextUp();
    const tl = timeline(day);
    const rsks = risks(ctx);

    const wrap = U.el('div', { class: 'today' });

    /* header: date + the ONE plan-status concept */
    const planState = globalThis.PlanStatus ? PlanStatus.compute({
      collected: PlanStatus.collect(), status, repair, proactive
    }) : null;

    const header = U.el('div', { class: 'today-head' });
    header.append(U.el('div', { class: 'today-date' }, U.fmtDayLong(day)));
    if (planState) {
      const chip = U.el('button', {
        class: 'today-plan-chip ' + planState.state,
        title: 'What Solstice thinks of your plan — click for details',
        'aria-label': `Plan status: ${planState.label}. ${planState.headline}`
      },
        U.el('span', { class: 'tpc-dot', 'aria-hidden': 'true' }),
        U.el('span', { class: 'tpc-label' }, 'Plan: ' + planState.label));
      chip.addEventListener('click', () => {
        if (globalThis.HealthUI && HealthUI.open) HealthUI.open();
      });
      header.append(chip);
    }
    wrap.append(header);

    /* ---- 1. the primary card: what to do now ---------------------- */
    const next = U.el('div', { class: 'today-next' });
    if (nxt) {
      const t = Store.findTask(nxt.taskId);
      const sess = Store.sessionState ? Store.sessionState(nxt.taskId, nxt.idx) : null;
      const running = !!(sess && sess.running);
      const started = !!(sess && sess.started);
      const planned = (nxt.block.end - nxt.block.start);
      const elapsed = started ? sess.totalMin : 0;
      next.append(U.el('div', { class: 'tn-label' },
        running ? 'Now · in progress' : started ? 'Now · paused' : (nxt.block.date === U.today() ? 'Now · up next' : 'Coming up')));
      next.append(U.el('div', { class: 'tn-title' }, t.title));
      /* project/context first — the most useful label after the name itself */
      const metaBits = [];
      if (t.project) metaBits.push(t.project);
      metaBits.push(`${U.fmtTimeShort(nxt.block.start)}–${U.fmtTimeShort(nxt.block.end)}`);
      metaBits.push(`${planned}m planned`);
      if (started) metaBits.push(`${elapsed}m elapsed`);
      if (t.deadline) metaBits.push(`due ${U.fmtDayShort(t.deadline)}`);
      next.append(U.el('div', { class: 'tn-meta' }, metaBits.join(' · ')));
      next.append(U.el('div', { class: 'tn-why' }, whyNow(nxt, t)));
      const controls = U.el('div', { class: 'tn-controls' });
      if (running) {
        const pause = U.el('button', { class: 'btn' }, 'Pause');
        pause.addEventListener('click', () => { Store.pauseBlock(nxt.taskId, nxt.idx); Views.render(); });
        const fin = U.el('button', { class: 'btn primary' }, 'Finish');
        fin.addEventListener('click', () => promptActual(nxt.taskId, nxt.idx, Store.measuredMinutes(nxt.taskId, nxt.idx)));
        controls.append(fin, pause);
      } else if (started) {
        const res = U.el('button', { class: 'btn primary' }, 'Resume');
        res.addEventListener('click', () => { Store.resumeBlock(nxt.taskId, nxt.idx); Views.render(); });
        const fin = U.el('button', { class: 'btn' }, 'Finish');
        fin.addEventListener('click', () => promptActual(nxt.taskId, nxt.idx, Store.measuredMinutes(nxt.taskId, nxt.idx)));
        controls.append(res, fin);
      } else {
        const start = U.el('button', { class: 'btn primary tn-start' }, 'Start');
        start.addEventListener('click', () => { Store.startBlock(nxt.taskId, nxt.idx); UI.toast('Timer started — pause or finish when you stop'); Views.render(); });
        controls.append(start);
      }
      const skip = U.el('button', { class: 'btn ghost tn-skip', title: 'Skip this session (minutes return to the plan)' }, 'Skip');
      skip.addEventListener('click', () => onSkip(nxt.taskId, nxt.idx, t.title));
      controls.append(skip);
      next.append(controls);
      if (nextAfter) {
        const na = Store.findTask(nextAfter.taskId);
        next.append(U.el('div', { class: 'tn-after' },
          `Next after this: ${na.title} · ${U.fmtDayShort(nextAfter.block.date)} ${U.fmtTimeShort(nextAfter.block.start)}`));
      }
    } else {
      next.append(U.el('div', { class: 'tn-label' }, 'Up next'));
      next.append(U.el('div', { class: 'tn-empty' }, 'Nothing scheduled to start — plan your day (P) or add a task.'));
      /* positioning: the product promise, stated once where a new user
         meets an empty plan, then out of the way */
      if (!Store.tasks().length) {
        next.append(U.el('div', { class: 'tn-why' },
          'Solstice fits your tasks around your calendar and repairs your plan when the day changes.'));
      }
    }
    wrap.append(next);

    /* ---- 2. ONE intervention, only when something needs attention -- */
    const intervention = pickIntervention(risk, proactive, repair, rsks, planState);
    if (intervention) wrap.append(intervention.card);

    /* ---- 3. plan status (supporting context, calm when healthy) ---- */
    const meter = U.el('div', { class: 'today-robust ' + bandClass(score) });
    meter.append(
      U.el('div', { class: 'tr-score' }, U.el('b', null, String(score)), U.el('span', null, '/100')),
      U.el('div', { class: 'tr-meta' },
        U.el('strong', null, 'Plan ' + (planState ? planState.label.toLowerCase() : bandLabel(score).toLowerCase())
          + ' · robustness ' + bandLabel(score).toLowerCase()),
        U.el('small', { class: 'tr-est' }, estimateLine(rb))),
      U.el('div', { class: 'tr-bar' }, U.el('span', { style: `width:${clamp(score, 2, 100)}%` })));
    wrap.append(meter);

    wrap.append(endOfDayReview(day));

    /* ---- 4. compact remaining-day timeline ------------------------ */
    const list = U.el('div', { class: 'today-timeline' });
    list.append(U.el('div', { class: 'ttl-label' }, "Today's timeline"));
    if (!tl.length) list.append(U.el('div', { class: 'ttl-empty' }, 'No timed items today.'));
    for (const it of tl) {
      const row = U.el('div', { class: 'ttl-item' + (it.done ? ' done' : '') + (it.overdue ? ' overdue' : '') + (it.active ? ' active' : '') });
      row.append(
        U.el('span', { class: 'ttl-time' }, U.fmtTimeShort(it.start)),
        U.el('i', { style: `background:${it.color}` }),
        U.el('span', { class: 'ttl-title' }, it.title),
        it.isTask ? U.el('span', { class: 'ttl-tag' }, 'task') : null,
        it.active ? U.el('span', { class: 'ttl-live' }, '● now') : null,
        it.done ? U.el('span', { class: 'ttl-tag' }, '✓') : null,
        it.overdue ? U.el('span', { class: 'ttl-tag danger' }, 'overdue') : null);
      row.addEventListener('click', () => {
        if (it.isTask && !it.done) TaskUI.openBlockPopover({ id: it.occ.id, blockIdx: it.occ.blockIdx, title: it.title, date: it.occ.date, start: it.start, end: it.end, done: false }, row);
        else UI.openEventPopover ? UI.openEventPopover(it.occ, row) : null;
      });
      list.append(row);
    }
    wrap.append(list);

    /* secondary risks stay collapsed under the plan status when the single
       intervention already covers the headline problem */
    if (rsks.length && !intervention) {
      const rk = U.el('div', { class: 'today-risks' });
      rk.append(U.el('div', { class: 'trk-label' }, 'Needs attention'));
      for (const r of rsks)
        rk.append(U.el('div', { class: 'trk-row ' + r.level }, U.el('span', null, r.icon), U.el('span', null, r.text)));
      wrap.append(rk);
    } else if (rsks.length && intervention && intervention.kind !== 'risk') {
      const rk = U.el('div', { class: 'today-risks' });
      rk.append(U.el('div', { class: 'trk-label' }, 'Also worth knowing'));
      for (const r of rsks.slice(0, 3))
        rk.append(U.el('div', { class: 'trk-row ' + r.level }, U.el('span', null, r.icon), U.el('span', null, r.text)));
      wrap.append(rk);
    }

    host.append(wrap);
  }

  /* ---------------- one clear intervention -------------------------- */

  function interventionKey(kind, summary) {
    return kind + '|' + String(summary || '').split('\n')[0];
  }

  /**
   * The single most actionable problem, presented as one card:
   *   Apply repair · Review changes · Ignore
   * A feasibility risk outranks a generic repair; healthy days show nothing.
   */
  function pickIntervention(risk, proactive, repair, rsks, planState) {
    const proactiveReady = proactive && proactive.changes && proactive.changes.length;
    const repairReady = repair && repair.changes && repair.changes.length;

    if (risk) {
      const key = interventionKey('feasibility', (proactive && proactive.summary) || risk.deadline + risk.deficitMin);
      if (dismissed.has(key)) return null;
      const card = U.el('div', { class: 'today-feas ' + (risk.severity === 'high' ? 'danger' : 'warn') });
      card.append(U.el('div', { class: 'tf-label' }, 'Needs adjustment'));
      card.append(U.el('pre', { class: 'tf-summary' },
        (proactive && proactive.summary) || (globalThis.Monitor ? Monitor.headline(risk) : '') || ''));
      const btns = U.el('div', { class: 'tf-actions' });
      if (proactiveReady) {
        const apply = U.el('button', { class: 'btn primary' }, 'Apply repair');
        apply.addEventListener('click', () => { applyRepair(proactive.changes); });
        const review = U.el('button', { class: 'btn' }, 'Review changes');
        review.addEventListener('click', () => openRepairReview(proactive, risk));
        btns.append(apply, review);
      }
      btns.append(ignoreBtn(key, card));
      card.append(btns);
      return { card, kind: 'risk' };
    }

    if (repairReady) {
      const key = interventionKey('repair', repair.summary);
      if (dismissed.has(key)) return null;
      const card = U.el('div', { class: 'today-repair' });
      card.append(U.el('div', { class: 'trp-label' }, 'Suggested repair'));
      card.append(U.el('pre', { class: 'trp-summary' }, repair.summary));
      const btns = U.el('div', { class: 'trp-actions' });
      const apply = U.el('button', { class: 'btn primary' }, 'Apply repair');
      apply.addEventListener('click', () => { applyRepair(repair.changes); });
      const review = U.el('button', { class: 'btn' }, 'Review changes');
      review.addEventListener('click', () => openRepairReview(repair));
      btns.append(apply, review, ignoreBtn(key, card));
      card.append(btns);
      return { card, kind: 'repair' };
    }

    /* no repair available but real problems remain → surface them as the
       single attention card (keeps .today-risks contract for assistive tech) */
    if (rsks.length) {
      const key = interventionKey('risks', rsks[0].text);
      if (dismissed.has(key)) return null;
      const card = U.el('div', { class: 'today-risks' });
      card.append(U.el('div', { class: 'trk-label' }, 'Needs attention'));
      for (const r of rsks.slice(0, 3))
        card.append(U.el('div', { class: 'trk-row ' + r.level }, U.el('span', null, r.icon), U.el('span', null, r.text)));
      const btns = U.el('div', { class: 'trp-actions' });
      btns.append(ignoreBtn(key, card));
      card.append(btns);
      return { card, kind: 'risk' };
    }
    void planState;
    return null;
  }

  function ignoreBtn(key, card) {
    const ignore = U.el('button', { class: 'btn ghost', title: 'Hide this suggestion for now' }, 'Ignore');
    ignore.addEventListener('click', () => {
      dismissed.add(key);
      card.remove();
      UI.toast('Suggestion hidden — it reappears if the problem changes');
    });
    return ignore;
  }

  /* ---------------- actions ------------------------------------------ */

  const SKIP_REASONS = ['No time', 'Feelings off', 'Ran out of the day', 'Duplicate / no longer needed'];
  function onSkip(taskId, idx, title) {
    const body = U.el('div', { class: 'modal-body' },
      U.el('p', { style: 'margin-bottom:10px;font-size:13px' }, `Skip “${title}” — why? (no time is logged)`),
      U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
        ...SKIP_REASONS.map(r => U.el('button', { class: 'btn skip-btn' }, r))));
    const m = UI.openModal(body);
    body.querySelectorAll('.skip-btn').forEach(btn => btn.addEventListener('click', () => {
      m.close();
      Store.skipBlock(taskId, idx, btn.textContent);
      UI.toast('Session skipped — the time returns to your plan', { label: 'Undo', onClick: () => Store.undo() });
      Views.render();
    }));
  }

  /* end-of-day review: what happened vs what was planned, and leftovers. */
  function endOfDayReview(day) {
    const sec = U.el('div', { class: 'today-eod' });
    const now = U.nowMin();
    let doneMin = 0, actualMin = 0, leftMin = 0, overdue = 0, skipped = 0;
    for (const t of Store.tasks()) {
      for (const b of (t.blocks || [])) {
        if (b.date !== day) continue;
        if (b.done) { doneMin += b.end - b.start; if (b.actualMin != null) actualMin += b.actualMin; else actualMin += (b.end - b.start); }
        else if (b.end <= now) { overdue++; leftMin += b.end - b.start; }
        else leftMin += b.end - b.start;
      }
    }
    for (const t of Store.tasks()) if (!t.completed && (+t.unscheduled || 0) > 0) leftMin += +t.unscheduled;
    skipped = Store.tasks().filter(t => t.skipReason).length;
    const verdict = leftMin === 0 && overdue === 0 ? 'Day complete — nothing left behind.'
      : `${U.fmtDur(leftMin)} still owed${overdue ? `, ${overdue} overdue` : ''}.`;
    sec.append(
      U.el('div', { class: 'eod-label' }, 'End of day'),
      U.el('div', { class: 'eod-row' },
        U.el('span', null, `Done ${U.fmtDur(doneMin)} · logged actual ${U.fmtDur(actualMin)}`),
        U.el('span', { class: 'eod-verdict' }, verdict)),
      skipped ? U.el('small', { class: 'eod-note' }, `${skipped} session(s) skipped — reasons saved for replanning.`) : null);
    return sec;
  }

  function promptActual(taskId, idx, measured) {
    const t = Store.findTask(taskId); const b = t && t.blocks[idx];
    const planned = b ? b.end - b.start : 30;
    const sug = measured != null ? measured : planned;
    const body = U.el('div', { class: 'modal-body' },
      U.el('p', { style: 'margin-bottom:12px;font-size:13px' },
        measured != null ? `You were on this for ~${measured} min. Log that, or correct it?`
          : `How long did “${t ? t.title : 'this'}” actually take?`),
      U.el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
        ...[sug, sug + 15, planned].filter((v, i, a) => v > 0 && a.indexOf(v) === i)
          .map(m => U.el('button', { class: 'btn actual-btn' }, m + 'm')),
        U.el('button', { class: 'btn actual-btn' }, 'Just mark done')));
    const m = UI.openModal(body);
    body.querySelectorAll('.actual-btn').forEach((btn, i, all) => {
      btn.addEventListener('click', () => {
        m.close();
        const vals = [...body.querySelectorAll('.actual-btn')].slice(0, all.length - 1)
          .map(b2 => parseInt(b2.textContent, 10));
        const isLast = i === all.length - 1;
        const actual = isLast ? null : vals[i];
        const res = Store.completeBlock(taskId, idx, actual, isLast ? null : 'timer');
        afterComplete(res, t, idx);
      });
    });
  }

  function afterComplete(res, t, idx) {
    if (!res) return;
    // overrun → propose the smallest safe repair, review-only
    if (res.overrun > 0 && t) {
      const ctx = recoveryCtx(U.today());
      // The just-finished task is complete (excluded by recoveryCtx); re-add it
      // so its overrun can be modelled against the work it now collides with —
      // otherwise a finishing session that runs long never offers a repair.
      if (t.completed && !ctx.tasks.some(x => x.id === t.id)) {
        ctx.tasks.push({
          id: t.id, title: t.title, project: t.project || '', deadline: t.deadline,
          flexibility: t.flexibility, estimatedDuration: t.estimatedDuration, earliestStart: t.earliestStart,
          blocks: (t.blocks || []).map((b, i) => ({ date: b.date, start: b.start, end: b.end, done: !!b.done, idx: i }))
        });
      }
      const rep = globalThis.Recovery ? Recovery.smallestSafeRepair(ctx, { overrun: { taskId: t.id, idx, overrun: res.overrun, title: t.title } }) : null;
      if (rep && rep.changes && rep.changes.length) { openRepairReview(rep, null, ctx); return; }
    }
    if (res.taskCompleted) UI.toast(`“${t.title}” complete 🎉`, { label: 'Undo', onClick: () => Store.undo() });
    else UI.toast(res.overrun ? `Logged ${res.actualDur}m (${res.overrun}m over)` : 'Block done', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  /* ---------------- the repair experience --------------------------- *
   * A repair is shown as a clear before/after proposal with the reasons it
   * was chosen, and the three actions the user always has: Apply, Modify,
   * Dismiss. Applying is undoable. Nothing is ever applied silently.        */

  function openRepairReview(repair, risk, ctxIn) {
    const ctx = ctxIn || recoveryCtx(U.today());
    const view = globalThis.RepairExplain ? RepairExplain.render(repair, ctx) : null;

    const body = U.el('div', { class: 'modal-body repair-review' });
    if (view) {
      body.append(U.el('div', { class: 'rr-problem' }, 'Problem: ' + view.problem));

      const cols = U.el('div', { class: 'rr-cols' });
      const cur = U.el('div', { class: 'rr-col' }, U.el('div', { class: 'rr-col-label' }, 'Current'));
      for (const row of view.before) cur.append(U.el('div', { class: 'rr-row' }, row.text));
      const sug = U.el('div', { class: 'rr-col' }, U.el('div', { class: 'rr-col-label' }, 'Suggested'));
      for (const row of view.after)
        sug.append(U.el('div', { class: 'rr-row' + (row.changed ? ' changed' : '') }, row.text + (row.changed ? '  ← moves' : '')));
      cols.append(cur, sug);
      body.append(cols);

      if (view.reasons.length) {
        const why = U.el('div', { class: 'rr-why' }, U.el('div', { class: 'rr-col-label' }, 'Why this repair'));
        for (const r of view.reasons) why.append(U.el('div', { class: 'rr-reason' }, '✓ ' + r));
        body.append(why);
      }
    } else {
      body.append(U.el('pre', { class: 'trp-summary' }, (repair && repair.summary) || ''));
    }

    const applyBtn = U.el('button', { class: 'btn primary' }, 'Apply');
    const modifyBtn = U.el('button', { class: 'btn' }, 'Modify');
    const dismissBtn = U.el('button', { class: 'btn ghost' }, 'Dismiss');
    const content = U.el('div', null,
      U.el('div', { class: 'modal-head' }, U.el('h2', null, 'Suggested repair')),
      body,
      U.el('div', { class: 'modal-foot' }, dismissBtn, modifyBtn, applyBtn));
    const m = UI.openModal(content);

    applyBtn.addEventListener('click', () => {
      m.close();
      applyRepair(repair.changes, repair.summary);
    });
    modifyBtn.addEventListener('click', () => {
      m.close();
      // the existing proposal modal lets the user toggle individual changes —
      // full control, no new workflow to learn
      if (globalThis.TaskUI && TaskUI.openProposalModal) {
        TaskUI.openProposalModal(repair.summary || 'Suggested repair', repair.changes);
      }
    });
    dismissBtn.addEventListener('click', () => {
      m.close();
      dismissed.add(interventionKey('repair', repair.summary));
      UI.toast('Repair dismissed — Solstice keeps watching');
      Views.render();
    });
  }

  function applyRepair(changes, label) {
    const n = Store.applyChanges(changes);
    if (n < 0) { UI.toast('Repair failed validation — nothing changed'); return; }
    UI.toast(label ? 'Repair applied' : 'Repair applied', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  return { render, recoveryCtx, nextUp, timeline, risks, fixedByDate, openRepairReview, estimateLine };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Today"] = Today; }

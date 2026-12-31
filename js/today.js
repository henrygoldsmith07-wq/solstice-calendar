'use strict';
/* ------------------------------------------------------------------ *
 * Today — the execution surface, and the heart of the product.
 *
 * Solstice's promise in one screen: what should I be doing now, is the
 * rest of the day still realistic, and what does Solstice recommend
 * changing when reality deviates. Today therefore answers, in order:
 *
 *   1. the current task — name, context, planned duration, REAL elapsed
 *      time, start/pause/resume/finish, and why it is the priority
 *   2. what comes next
 *   3. a compact remaining-day timeline
 *   4. ONE plan status (On track / Tight / At risk / Needs adjustment)
 *      with progressive disclosure into the deeper machinery
 *   5. ONE clear intervention when something needs attention, e.g.
 *      "Physics is running 25 min late. I can move Chemistry from 17:30
 *       to 17:55 and keep Thursday achievable." — Apply / Review / Ignore
 *
 * When everything is healthy the surface stays calm: no dashboards of
 * competing metrics. It reads from Store / Learning / PlanStatus and
 * writes only through the same undoable, validated paths as everywhere
 * else (Store.startBlock, Store.completeBlock, Store.applyChanges).
 * Nothing here mutates the calendar directly.
 * ------------------------------------------------------------------ */
const Today = (() => {

  /* Honest wording follows estimateFor(): the word "probability" is used
     only when the relevant robustness band has enough LOCAL evidence
     (>= 30 outcomes near it). Sparse data is a WIDE estimate, never a
     probability — regardless of how many total outcomes exist. */
  function estimateLine(rb) {
    const settled = ((Store.predictions && Store.predictions()) || []).filter(p => p.settled).length;
    if (!rb || rb.probability == null || !rb.calibrated)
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
        /* MISSED WORK IS THE NEXT ACTION. A block whose slot has started but
           that is still unfinished is work the plan has moved past. It used to
           be dropped here (`b.end <= now`), so an overdue 10:00 block silently
           vanished from the focus card and the user was pointed at a *future*
           block instead — the single worst answer to "what should I do now".
           Any started-but-unfinished block now outranks every not-yet-started
           one and is flagged (`startedLate`) so the card can say it is already
           late; a paused session is surfaced as paused. A block that is fully
           in the past and never started is genuinely missed, and surfacing it
           here is the recovery choice: do it now, or skip it explicitly —
           never silently drop it off the plan. */
        const started = b.date === today && b.start <= now;
        if (started) {
          const sess = Store.sessionState ? Store.sessionState(t.id, i) : null;
          list.push({ taskId: t.id, idx: i, block: b, rank: -0.6, startedLate: true,
            paused: !!(sess && sess.paused) });
          continue;
        }
        if (b.date === today && b.end <= now) continue; // fully past, never started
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

  /* ---------------- "why this is the current priority" -------------- */

  function whyThis(t, item) {
    if (!t) return '';
    const today = U.today();
    const parts = [];
    if (t.deadline) {
      const d = U.diffDays(today, t.deadline);
      if (d <= 0) parts.push('due today');
      else if (d === 1) parts.push('due tomorrow');
      else if (d <= 3) parts.push(`due ${U.fmtDayShort(t.deadline)}`);
    }
    if (t.priority === 'high') parts.push('you marked it important');
    const deps = (t.dependencies || []).filter(id => {
      const p = Store.findTask(id);
      return p && !p.completed;
    });
    if (deps.length) parts.push(`unblocks ${Store.findTask(deps[0]).title}`);
    /* Truthful for the missed-work case: `item` is the nextUp() entry, which
       carries `startedLate` alongside its `block`. A started-but-unfinished
       block is first because it is already late, not just "started". */
    const blk = item && item.block ? item.block : item;
    const startedLate = !!(item && item.startedLate);
    if (blk && blk.date === today && blk.start <= U.nowMin())
      parts.push(startedLate ? 'its slot has already passed' : 'its slot has started');
    if (!parts.length) parts.push('next in your plan');
    return 'This is first because ' + parts.slice(0, 2).join(' and ') + '.';
  }

  /* ---------------- the surface -------------------------------------- */

  function render(host) {
    host.innerHTML = '';
    const day = U.today();
    const ctx = recoveryCtx(day);
    const st = globalThis.PlanStatus ? PlanStatus.status() : null;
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

    /* header: the momentum ring (one visual anchor) + the one status concept.
       The date already lives in the topbar title, so it is not repeated here. */
    const header = U.el('div', { class: 'today-head' });
    header.append(heroCard(day));
    if (st) header.append(planStatusChip(st));
    wrap.append(header);

    /* "while you were away": missed reminders resurface when the user
       returns instead of being silently lost */
    const missedCard = missedWhileAway();
    if (missedCard) wrap.append(missedCard);

    /* weekly review nudge — a card on Today, never a nagging toast */
    const wrNudge = weeklyNudge();
    if (wrNudge) wrap.append(wrNudge);

    /* first-run welcome: demonstrates the product in one card */
    const fresh = !Store.settings().onboardingDone &&
      !Store.tasks().some(t => !t.completed) && !Store.events().length;
    if (fresh) {
      wrap.append(welcomeCard());
    } else {
      /* 1. the current task */
      wrap.append(focusCard(nxt, nextAfter));
    }

    /* 2. compact remaining-day timeline (next + what is left) */
    wrap.append(dayStrip(day, tl, nxt));

    /* 3. ONE intervention when something needs attention — never a
          dashboard of competing warnings. Problems Solstice cannot
          auto-repair still get their own short line, worded so the
          meaning lives in the text, not only the colour. */
    const intervention = (proactive && proactive.changes && proactive.changes.length)
      ? proactive : (repair && repair.changes && repair.changes.length) ? repair : null;
    const ignored = Store.getSyncRow('today:ignored:' + day) || null;
    const showIntervention = intervention && (!ignored || ignored !== interventionKey(intervention));
    /* §29 autonomy = automatic. Recovery still only ever produces the smallest
       safe, validated move — applying it automatically is a convenience, not a
       change to the engine that decides what is safe. The apply is one undoable
       transaction, surfaced as an undoable toast in place of the card.

       A per-day marker prevents the same repair re-applying on every render
       (Views.render() runs often). 'Ignore' still wins: if the user dismissed
       the card that same intervention is never auto-applied. */
    if (showIntervention) {
      const auto = Store.settings().repairAutonomy === 'automatic';
      const appliedKey = 'today:auto-applied:' + day + ':' + interventionKey(intervention);
      const alreadyApplied = Store.getSyncRow(appliedKey);
      if (auto && !(ignored === interventionKey(intervention)) && !alreadyApplied) {
        applyRepair(intervention.changes);
        Store.setSyncRow(appliedKey, '1');
      } else if (!alreadyApplied) {
        wrap.append(interventionCard(intervention, proactive ? 'proactive' : 'repair', day));
      }
    }
    if (rsks.length) {
      wrap.append(riskList(rsks));
    }

    /* supporting detail: the safety readout in plain words (this keeps its
       historical `.today-robust strong` hook for the contrast check) */
    wrap.append(safetyCard());

    /* end-of-day summary stays, collapsed and calm */
    wrap.append(endOfDayReview(day));

    host.append(wrap);
  }

  /* ---------------- momentum: the streak ring ----------------------- */

  /* dates with at least one completed task block */
  function activeDays() {
    const set = new Set();
    for (const t of Store.tasks()) for (const b of (t.blocks || [])) if (b.done && b.date) set.add(b.date);
    return set;
  }

  /* consecutive active days ending today (or yesterday, so an unfinished
     morning does not reset the count) */
  function streakOf(active, day) {
    let d = active.has(day) ? day : U.addDays(day, -1);
    let n = 0;
    while (active.has(d) && n < 3660) { n++; d = U.addDays(d, -1); }
    return n;
  }

  /* The Today screen's one visual anchor: a ring that fills across a week of
     consecutive active days, the streak count in the middle, and the day's
     done/total blocks underneath. */
  function heroCard(day) {
    const active = activeDays();
    const streak = streakOf(active, day);
    const pct = Math.min(1, streak / 7);
    const R = 17, C = 2 * Math.PI * R;
    const ring =
      `<svg viewBox="0 0 44 44" width="56" height="56" aria-hidden="true">` +
      `<circle cx="22" cy="22" r="${R}" fill="none" stroke="var(--surface-3)" stroke-width="4"/>` +
      (streak > 0
        ? `<circle cx="22" cy="22" r="${R}" fill="none" stroke="var(--accent)" stroke-width="4" stroke-linecap="round" ` +
          `stroke-dasharray="${(C * pct).toFixed(2)} ${C.toFixed(2)}" transform="rotate(-90 22 22)"/>`
        : '') +
      `</svg>`;
    let total = 0, done = 0;
    for (const t of Store.tasks()) for (const b of (t.blocks || [])) if (b.date === day) { total++; if (b.done) done++; }
    const card = U.el('div', { class: 'today-hero' });
    const ringEl = U.el('div', { class: 'hero-ring' });
    ringEl.innerHTML = ring;
    ringEl.append(U.el('span', { class: 'hero-n' }, String(streak)));
    card.append(ringEl);
    const copy = U.el('div', { class: 'hero-copy' });
    copy.append(U.el('strong', { class: 'hero-streak' }, streak ? `${streak}-day streak` : 'No streak yet'));
    copy.append(U.el('span', { class: 'hero-sub' },
      total ? `${done} of ${total} blocks done today` : 'Nothing scheduled today'));
    if (total) {
      const bar = U.el('span', { class: 'hero-bar' });
      bar.append(U.el('i', { style: `width:${Math.round(done / total * 100)}%` }));
      copy.append(bar);
    }
    card.append(copy);
    return card;
  }

  /* ---------------- plan status (progressive disclosure) ------------- */

  function planStatusChip(st) {
    const chip = U.el('button', {
      class: 'today-status ' + st.state.id, type: 'button',
      'aria-label': `Plan status: ${st.state.label}. ${st.reason}`
    },
      U.el('span', { class: 'ts-icon', 'aria-hidden': 'true' }, st.state.icon),
      U.el('span', { class: 'ts-label' }, st.state.label),
      U.el('span', { class: 'ts-reason' }, st.reason));
    chip.addEventListener('click', () => openStatusDetail(st));
    return chip;
  }

  function openStatusDetail(st) {
    const body = U.el('div', { class: 'modal-body status-detail' });
    body.append(U.el('h2', null, `Plan status · ${st.state.label}`));

    /* level 2: the plain reason */
    body.append(U.el('p', { class: 'sd-reason' }, st.reason));

    /* learned explanations in plain English (never engine language) */
    if (globalThis.Explain && globalThis.Learning) {
      const insights = Explain.profile(Learning.profile(Store.outcomes()));
      if (insights.length) {
        body.append(U.el('h3', null, 'What Solstice has learned'));
        for (const ins of insights.slice(0, 3)) {
          body.append(U.el('div', { class: 'sd-insight' },
            U.el('strong', null, ins.title),
            U.el('p', null, ins.body)));
        }
      }
    }

    /* level 3: metrics behind the status, for power users */
    const details = U.el('details', { class: 'sd-details' });
    details.append(U.el('summary', null, 'Details'));
    const rb = Store.planRobustness();
    const rows = globalThis.PlanStatus ? PlanStatus.detailRows(st) : [];
    for (const r of rows) {
      details.append(U.el('div', { class: 'sd-row' },
        U.el('span', { class: 'sd-k' }, r.label),
        U.el('span', { class: 'sd-v' }, r.value)));
    }
    details.append(U.el('div', { class: 'sd-row' },
      U.el('span', { class: 'sd-k' }, 'How this is scored'),
      U.el('span', { class: 'sd-v' }, estimateLine(rb))));
    const simBtn = U.el('button', { class: 'btn' }, 'Open simulator');
    simBtn.addEventListener('click', () => {
      UI.closeTop();
      if (globalThis.SimUI) SimUI.open();
    });
    details.append(U.el('div', { class: 'sd-actions' }, simBtn));
    body.append(details);

    const m = UI.openModal(body, { small: true });
    body.append(U.el('div', { class: 'modal-actions' },
      U.el('button', { class: 'btn primary', onclick: () => m.close() }, 'Done')));
    return m;
  }

  /* ---------------- focus card --------------------------------------- */

  function focusCard(nxt, nextAfter) {
    const card = U.el('div', { class: 'today-next' });
    if (!nxt) {
      card.append(U.el('div', { class: 'tn-label' }, 'Up next'));
      card.append(U.el('div', { class: 'tn-empty' }, 'Nothing scheduled to start — plan your day (P) or add a task.'));
      return card;
    }
    const t = Store.findTask(nxt.taskId);
    const sess = Store.sessionState ? Store.sessionState(nxt.taskId, nxt.idx) : null;
    const running = !!(sess && sess.running);
    const started = !!(sess && sess.started);
    const planned = (nxt.block.end - nxt.block.start);
    const elapsed = started ? Store.measuredMinutes(nxt.taskId, nxt.idx) : 0;

    /* The label is a short uppercase STATE, matching 'In progress' / 'Paused' /
       'Up next' / 'Coming up'. Severity is carried by the .warn modifier
       (danger colour), exactly as .ti-label does — never by padding the badge
       with a sentence. The explanation stays in .tn-why below. */
    const label = running ? 'In progress' : started ? 'Paused'
      : nxt.startedLate ? 'Overdue'
      : (nxt.block.date === U.today() ? 'Up next' : 'Coming up');
    card.append(U.el('div', { class: 'tn-label' + (nxt.startedLate && !started ? ' warn' : '') }, label));
    card.append(U.el('div', { class: 'tn-title' }, t.title));
    const metaBits = [];
    if (t.project) metaBits.push(t.project);
    metaBits.push(`${U.fmtTimeShort(nxt.block.start)}–${U.fmtTimeShort(nxt.block.end)} · ${planned}m planned`);
    if (started) metaBits.push(`${elapsed}m elapsed`);
    if (t.deadline) metaBits.push(`due ${U.fmtDayShort(t.deadline)}`);
    card.append(U.el('div', { class: 'tn-meta' }, metaBits.join(' · ')));

    /* why this is the priority — lightweight, never engine language */
    const why = whyThis(t, nxt);
    if (why) card.append(U.el('div', { class: 'tn-why' }, why));

    /* §23 WHY THIS SLOT — the Scheduler already records a deterministic reason
       for every block it places ("due Thu Oct 9 · learned ~68m (you average
       longer than 40m) · scheduled early to leave slack before the deadline").
       It was persisted for months and never rendered. Disclosure keeps the
       card calm: the headline is the work itself, the reasoning is one tap. */
    const placedWhy = globalThis.Explain ? Explain.whySentence(nxt.block && nxt.block.reason) : '';
    if (placedWhy) {
      const det = U.el('details', { class: 'tn-placed' });
      det.append(U.el('summary', null, 'Why this time?'));
      det.append(U.el('p', { class: 'tn-placed-text' }, placedWhy));
      card.append(det);
    }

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
    card.append(controls);

    if (nextAfter) {
      const na = Store.findTask(nextAfter.taskId);
      card.append(U.el('div', { class: 'tn-after' },
        `Next after this: ${na.title} · ${U.fmtDayShort(nextAfter.block.date)} ${U.fmtTimeShort(nextAfter.block.start)}`));
    }
    return card;
  }

  /* ---------------- realistic room left today ------------------------- */

  /* How much genuinely usable time is left today, straight from the shared
     day state (Planning.dayCapacity) that the scheduler, monitor and
     robustness all consume. `reliable` is safe-booking minutes after
     meetings, placed work and learned reliability; `longestFree` is the
     longest CONTIGUOUS gap still open, which is what actually decides
     whether another block fits. A day can have hours "free" and no gap big
     enough for the smallest task, and saying so is more useful than a
     number that flatters a day nobody can work in.

     Returns null when there is no room to comment on, so the surface stays
     quiet on a full or empty day rather than always showing a figure. */
  function roomLeftToday(day) {
    let st = null;
    if (globalThis.Planning && Store.planningNow) {
      const model = Store.planRobustness();
      const ds = model && model.model && model.model.dayState;
      st = (ds && ds[day]) || null;
    }
    if (!st) return null;
    const room = Math.max(0, st.reliable || 0);
    const longest = Math.max(0, st.longestFree || 0);
    if (room <= 0) return { room: 0, longest, text: 'No realistic room left today.' };
    let text = `${U.fmtDur(room)} of realistic room left`;
    /* Fragmented day: the total flatters the plan — name the real constraint. */
    if (longest > 0 && longest < Math.min(30, room) && st.freeSegmentCount > 1) {
      text += ` — but only in ${U.fmtDur(longest)} pieces, too short to place more work`;
    }
    return { room, longest, text };
  }

  /* ---------------- remaining-day timeline --------------------------- */

  function dayStrip(day, tl, nxt) {
    const list = U.el('div', { class: 'today-timeline' });
    const head = U.el('div', { class: 'ttl-head' });
    head.append(U.el('div', { class: 'ttl-label' }, 'The rest of today'));
    const room = roomLeftToday(day);
    if (room) head.append(U.el('div', { class: 'ttl-room' }, room.text));
    list.append(head);
    const now = U.nowMin();
    const upcoming = tl.filter(it => !it.done && (it.end > now || it.active));
    if (!upcoming.length) {
      list.append(U.el('div', { class: 'ttl-empty' },
        tl.length ? 'Nothing left today — the day is clear.' : 'No timed items today.'));
      return list;
    }
    /* one compact row per remaining item; done items are summarised once */
    const doneCount = tl.length - upcoming.length;
    for (const it of upcoming) {
      /* U.el skips null children; native append() stringifies them, which is
         how this row used to end with a literal "nullnull" text node. */
      const row = U.el('div', {
        class: 'ttl-item' + (it.overdue ? ' overdue' : '') + (it.active ? ' active' : ''),
        tabindex: '0', role: 'button',
        'aria-label': `${U.fmtTimeShort(it.start)} ${it.title}`
      },
        U.el('span', { class: 'ttl-time' }, U.fmtTimeShort(it.start)),
        U.el('i', { class: 'ttl-dot', style: 'background:' + it.color }),
        U.el('span', { class: 'ttl-title' }, it.title),
        it.active ? U.el('span', { class: 'ttl-live' }, '● now') : null,
        it.overdue ? U.el('span', { class: 'ttl-tag danger' }, 'overdue') : null);
      const open = e => {
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        if (e.type === 'keydown') e.preventDefault();
        if (it.isTask && !it.done) TaskUI.openBlockPopover({ id: it.occ.id, blockIdx: it.occ.blockIdx, title: it.title, date: it.occ.date, start: it.start, end: it.end, done: false }, row);
        else UI.openEventPopover ? UI.openEventPopover(it.occ, row) : null;
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', open);
      list.append(row);
    }
    if (doneCount > 0) {
      list.append(U.el('div', { class: 'ttl-done-note' },
        `${doneCount} earlier item${doneCount === 1 ? '' : 's'} done today.`));
    }
    return list;
  }

  /* ---------------- one clear intervention --------------------------- */

  function interventionKey(repair) {
    return (repair.changes || []).map(c =>
      `${c.kind}:${c.taskId || ''}:${c.idx != null ? c.idx : ''}:${c.date || ''}`).join('|');
  }

  /* intervention card -------------------------------------------------- *
     * Autonomy (§29): manual mode hides the destructive 'Apply repair' button so
     * reviewing is the only path that mutates the plan. 'assisted' (the safe
     * default) keeps it. 'automatic' never renders this card at all — those
     * repairs are applied silently with an undoable toast in render() above, so
     * reaching here always implies the user wants a say.
     */
    function interventionCard(repair, kind, day) {
      const autonomy = Store.settings().repairAutonomy;
      const card = U.el('div', { class: 'today-intervention' + (kind === 'proactive' ? ' warn' : '') });
      card.append(U.el('div', { class: 'ti-label' },
        kind === 'proactive' ? 'This needs your attention' : 'Suggested repair'));
      card.append(U.el('p', { class: 'ti-text' }, interventionSentence(repair)));

      const btns = U.el('div', { class: 'ti-actions' });
      const apply = U.el('button', { class: 'btn primary' }, 'Apply repair');
      apply.addEventListener('click', () => { applyRepair(repair.changes); });
      const review = U.el('button', { class: 'btn' }, 'Review changes');
      review.addEventListener('click', () => openRepairReview(repair));
      const ignore = U.el('button', { class: 'btn ghost' }, 'Ignore');
      ignore.addEventListener('click', () => {
        Store.setSyncRow('today:ignored:' + day, interventionKey(repair));
        UI.toast('Hidden — it will reappear if things change');
        Views.render();
      });
      /* manual mode: recommend only. The proposal is still visible and still
         reviewable (a recommendation is not "a button that does nothing" — the
         Review path mutates nothing yet either, so the only change in scope is
         removing the one action that would.) */
      if (autonomy === 'manual') btns.append(review, ignore);
      else btns.append(apply, review, ignore);
      card.append(btns);
      return card;
    }

  /* The human sentence the product leads with, e.g.
     "Physics is running 25 min late. I can move Chemistry from 17:30 to
      17:55 and keep Thursday achievable." */
  function interventionSentence(repair) {
    const lines = String(repair.summary || '').split('\n').map(s => s.trim()).filter(Boolean);
    const problem = lines[0] || 'The plan no longer fits.';
    const moves = (repair.changes || []).filter(c => c.kind === 'move' && c.from && c.to);
    const kept = (repair.changes || []).filter(c => c.kind === 'move').length;
    let fix;
    if (moves.length) {
      const m = moves[0];
      const name = m._title || (Store.findTask(m.taskId) || {}).title || 'a task';
      fix = `I can move ${name} from ${U.fmtTimeShort(m.from.start)} to ${U.fmtTimeShort(m.to.start)}` +
        (m.to.date !== m.from.date ? ` on ${U.fmtDayShort(m.to.date)}` : '') +
        (kept === 1 ? ' and leave everything else as it is.' : ` and adjust ${kept - 1} other block${kept - 2 > 0 ? 's' : ''}.`);
    } else if (repair.changes && repair.changes.length) {
      fix = `I can adjust ${repair.changes.length} block${repair.changes.length === 1 ? '' : 's'} to fit.`;
    } else {
      fix = 'Nothing needs to move.';
    }
    return `${problem} ${fix}`;
  }

  function riskList(rsks) {
    const rk = U.el('div', { class: 'today-risks' });
    rk.append(U.el('div', { class: 'trk-label' }, 'Needs attention'));
    for (const r of rsks)
      rk.append(U.el('div', { class: 'trk-row ' + r.level }, U.el('span', null, r.icon), U.el('span', null, r.text)));
    return rk;
  }

  /* §23 SAFETY — the headline question, answered in a person's words.

     Three layers, in the order a person actually wants them:
       1. the verdict          "Worth protecting" + the score
       2. the useful sentence  "This plan can absorb about two 20-minute delays."
       3. the honest estimate  the calibrated range, or why there isn't one

     Everything is read from the authoritative robustness model — the buffer
     is `capacity - need` as computed by Learning, not a number invented for
     display. When the model cannot supply one we say nothing rather than
     inventing a reassuring sentence. */
  function safetyCard() {
    const rb = Store.planRobustness();
    const score = rb && rb.score != null ? rb.score : 50;
    const word = (globalThis.Explain ? Explain.bandWord(score) : '') || '';
    const state = score >= 90 ? 'ok' : score >= 76 ? 'ok' : score >= 55 ? 'warn' : 'danger';

    /* The established `.today-robust` / `.tr-score b` / `.tr-meta` hooks are
       deliberately KEPT: the a11y contrast check and the integration suite read
       them, and the "not a probability" framing inside `.tr-meta` is a product
       invariant rather than incidental markup. Robustness stops being a
       demoted footnote and becomes a first-class answer — the same element,
       promoted and given a plain-language voice. */
    const card = U.el('div', { class: 'today-robust today-safety ' + state });

    /* layer 1 — the score, in its historical markup */
    card.append(U.el('div', { class: 'tr-score' },
      U.el('b', null, String(score)), U.el('span', null, '/100')));

    const meta = U.el('div', { class: 'tr-meta' },
      U.el('strong', null, word ? 'Robustness — ' + word.toLowerCase() : 'Robustness'),
      U.el('small', { class: 'tr-est' }, estimateLine(rb)));
    card.append(meta);

    /* layer 2 — what that means for the days ahead, in plain words */
    const lines = [];
    if (globalThis.Explain) {
      const abs = Explain.absorbSentence(rb);
      const buf = Explain.bufferPhrase(rb);
      if (abs) lines.push(abs);
      else if (buf) lines.push(buf + '.');
      const frag = Explain.fragileDay(rb);
      if (frag) lines.push(frag.text);
    }
    for (const l of lines) card.append(U.el('p', { class: 'tsf-line' }, l));

    /* layer 3 — the arithmetic and the drivers, disclosed only on request */
    const details = U.el('details', { class: 'tsf-details' });
    details.append(U.el('summary', null, 'How this is worked out'));
    details.append(U.el('p', { class: 'tsf-line' },
      `This plan needs about ${rb && rb.need != null ? rb.need + ' min' : 'its full allocation'} `
      + `and has about ${rb && rb.capacity != null ? rb.capacity + ' min' : 'its remaining room'} `
      + 'of reliable capacity, after your calendar and your usual overruns.'));
    const rows = rb && rb.drivers ? rb.drivers : [];
    if (rows.length) {
      const list = U.el('div', { class: 'tsf-drivers' });
      for (const d of rows) {
        list.append(U.el('div', { class: 'tsf-driver' },
          U.el('span', { class: 'tsf-dk' }, d.label),
          U.el('span', { class: 'tsf-bar' },
            U.el('span', { class: 'tsf-fill', style: 'width:' + d.pct + '%' })),
          U.el('span', { class: 'tsf-dv' }, d.pct + '%')));
      }
      details.append(list);
    }
    card.append(details);
    return card;
  }

  /* First-run welcome: the product promise plus the two fastest ways in. */
  function welcomeCard() {
    const card = U.el('div', { class: 'today-welcome' });
    card.append(
      U.el('h2', { class: 'tw-title' }, 'Solstice fits your tasks around your day.'),
      U.el('p', { class: 'tw-text' }, 'A few questions, 3–5 tasks, and you get a plan that adapts. Your data stays on this device.'));
    const start = U.el('button', { class: 'btn primary' }, 'Get started');
    start.addEventListener('click', () => {
      if (globalThis.Onboarding) Onboarding.start();
    });
    const quick = U.el('button', { class: 'btn' }, 'Just add a task');
    quick.addEventListener('click', () => {
      const input = U.$('#qa-input');
      if (input) input.focus();
    });
    card.append(U.el('div', { class: 'ti-actions' }, start, quick));
    return card;
  }

  /* Weekly Review nudge: one calm card when a review is due. */
  function weeklyNudge() {
    if (!globalThis.WeeklyReview || !WeeklyReview.shouldPrompt) return null;
    if (!WeeklyReview.shouldPrompt()) return null;
    const card = U.el('div', { class: 'today-welcome' });
    card.append(
      U.el('h2', { class: 'tw-title' }, 'Weekly review'),
      U.el('p', { class: 'tw-text' }, 'See what held up this week and what Solstice will change.'));
    const open = U.el('button', { class: 'btn primary' }, 'Open weekly review');
    open.addEventListener('click', () => WeeklyReview.open());
    const later = U.el('button', { class: 'btn ghost' }, 'Later');
    later.addEventListener('click', () => {
      /* dismiss for today: stamp the week so the card does not nag */
      try { Store.setSyncRow('weekly:lastReviewed', U.isoWeek(U.today())); } catch (e) { /* best effort */ }
      Views.render();
    });
    card.append(U.el('div', { class: 'ti-actions' }, open, later));
    return card;
  }

  /* Missed reminders, resurfaced when the user returns. */
  function missedWhileAway() {
    if (!globalThis.Reminders || !Reminders.pendingMissed) return null;
    const missed = Reminders.pendingMissed();
    if (!missed.length) return null;
    const card = U.el('div', { class: 'today-intervention' });
    card.append(U.el('div', { class: 'ti-label' }, 'While you were away'));
    for (const m of missed.slice(0, 3)) {
      card.append(U.el('p', { class: 'ti-text' },
        `${m.title} — reminder ${U.fmtDur(m.offsetMin)} before ${U.fmtTimeShort(m.start)}`));
    }
    if (missed.length > 3) {
      card.append(U.el('p', { class: 'ti-text' }, `…and ${missed.length - 3} more.`));
    }
    const clear = U.el('button', { class: 'btn' }, 'Clear these');
    clear.addEventListener('click', () => {
      for (const m of missed) Reminders.clearMissed(m.key);
      Views.render();
    });
    card.append(U.el('div', { class: 'ti-actions' }, clear));
    return card;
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
        U.el('span', { class: 'eod-verdict' }, verdict)));
    // Native append() stringifies null; only add the note when it exists.
    if (skipped) sec.append(U.el('small', { class: 'eod-note' },
      `${skipped} session(s) skipped — reasons saved.`));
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
      if (rep && rep.changes && rep.changes.length) { openRepairReview(rep); return; }
    }
    if (res.taskCompleted) UI.toast(`“${t.title}” complete`, { label: 'Undo', onClick: () => Store.undo() });
    else UI.toast(res.overrun ? `Logged ${res.actualDur}m (${res.overrun}m over)` : 'Block done', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  /* The repair experience: a clear before/after proposal with the reasons
     this repair was chosen. Applied changes are one undoable transaction. */
  function openRepairReview(repair) {
    if (globalThis.RepairUI && RepairUI.open) return RepairUI.open(repair);
    if (globalThis.TaskUI && TaskUI.openProposalModal)
      TaskUI.openProposalModal(repair.summary, repair.changes);
  }

  function applyRepair(changes) {
    const n = Store.applyChanges(changes);
    if (n < 0) { UI.toast('Repair failed validation — nothing changed'); return; }
    UI.toast('Repair applied', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  /* §30 Public handoff for read-only surfaces (the simulator's recovery card,
     advisor answers): compute the REAL smallest safe repair and open the same
     review modal the intervention card uses. This is never a second repair
     engine and never a direct apply — the caller asked to REVIEW, so even in
     'automatic' autonomy the review modal is what they get (autonomy gates
     unsolicited prompts, not explicit user actions).
     Returns a status so callers can respond honestly instead of guessing:
       { opened: true, repair }    — the review modal is up
       { opened: false, reason }  — 'nothing-to-repair' | 'no-safe-repair' |
                                    'unavailable' | 'error' (with its own toast) */
  function reviewRepair() {
    if (!globalThis.Recovery || !globalThis.Store || !globalThis.U)
      return { opened: false, reason: 'unavailable' };
    try {
      const day = U.today();
      /* the same context Today renders its own intervention from — never a
         parallel one that could disagree with the card */
      const status = globalThis.Monitor ? Store.monitorStatus() : null;
      const rctx = (globalThis.Planning && Store.repairContext)
        ? Store.repairContext(status && status.daysList, status && status.profile) : null;
      const ctx = rctx || recoveryCtx(day);
      const repair = Recovery.smallestSafeRepair(ctx);
      const actionable = !!(repair && repair.changes && repair.changes.some(c => c.kind !== 'note'));
      if (!actionable) {
        /* honest split: a plan with problems but no safe move is NOT "fine" */
        const problems = Recovery.detect ? (Recovery.detect(ctx) || []) : [];
        const hasProblems = problems.length > 0;
        if (globalThis.UI && UI.toast)
          UI.toast(hasProblems
            ? 'No safe single repair exists — trim scope or extend a deadline'
            : 'Nothing needs to move — the plan is already feasible');
        return { opened: false, reason: hasProblems ? 'no-safe-repair' : 'nothing-to-repair' };
      }
      openRepairReview(repair);
      return { opened: true, repair };
    } catch (e) {
      if (globalThis.UI && UI.toast) UI.toast('Could not compute a repair');
      return { opened: false, reason: 'error' };
    }
  }

  return { render, recoveryCtx, nextUp, timeline, risks, fixedByDate, whyThis, interventionSentence,
    roomLeftToday, safetyCard, reviewRepair };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Today"] = Today; }

'use strict';
/* ------------------------------------------------------------------ *
 * Today — the execution surface. Where every other view plans and
 * reviews, Today runs the plan and closes the learning loop in real time:
 *
 *   • schedule robustness (0–100), with a calibrated success probability
 *     only once enough outcomes have settled in the backtest ledger
 *   • the next task + a Start action that measures REAL elapsed effort
 *   • today's timeline (events + task blocks, done/overdue marked)
 *   • detected risks (late / colliding / infeasible / unscheduled)
 *   • the smallest safe repair, reviewable before it is applied
 *
 * It reads from Store / Learning / Ledger and writes only through the
 * same undoable, validated paths as everywhere else (Store.startBlock,
 * Store.completeBlock, Store.applyChanges). Nothing here mutates the
 * calendar directly.
 * ------------------------------------------------------------------ */
const Today = (() => {

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function bandLabel(score) {
    return score >= 90 ? 'Resilient' : score >= 76 ? 'Fair' : score >= 55 ? 'Fragile' : 'At risk';
  }
  function bandClass(score) {
    return score >= 90 ? 'low' : score >= 76 ? 'ok' : score >= 55 ? 'warn' : 'danger';
  }

  /* Honest wording follows estimateFor(): the word "probability" is used
     only when the relevant robustness band has enough LOCAL evidence
     (>= 30 outcomes near it). Sparse data is a WIDE estimate, never a
     probability — regardless of how many total outcomes exist. */
  function estimateLine(rb) {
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

  /* the next thing to actually work on */
  function nextUp() {
    const today = U.today(), now = U.nowMin();
    const open = Store.tasks().filter(t => !t.completed && t.schedulingMode === 'auto');
    let best = null;
    for (const t of open) {
      for (let i = 0; i < (t.blocks || []).length; i++) {
        const b = t.blocks[i];
        if (b.done || b.date < today) continue;
        if (b.date === today && b.end <= now) continue; // already past
        const rank = (b.date === today ? 0 : 1) * 1e9 + b.start;
        if (!best || rank < best.rank) best = { taskId: t.id, idx: i, block: b, rank };
      }
    }
    return best;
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
    const nxt = nextUp();
    const tl = timeline(day);
    const rsks = risks(ctx);

    const wrap = U.el('div', { class: 'today' });

    /* header: robustness meter */
    const header = U.el('div', { class: 'today-head' });
    header.append(U.el('div', { class: 'today-date' }, U.fmtDayLong(day)));
    const meter = U.el('div', { class: 'today-robust ' + bandClass(score) });
    meter.append(
      U.el('div', { class: 'tr-score' }, U.el('b', null, String(score)), U.el('span', null, '/100')),
      U.el('div', { class: 'tr-meta' },
        U.el('strong', null, 'Schedule robustness: ' + bandLabel(score)),
        U.el('small', { class: 'tr-est' }, estimateLine(rb))),
      U.el('div', { class: 'tr-bar' }, U.el('span', { style: `width:${clamp(score, 2, 100)}%` })));
    header.append(meter);
    wrap.append(header);

    /* up next + Start */
    const next = U.el('div', { class: 'today-next' });
    if (nxt) {
      const t = Store.findTask(nxt.taskId);
      const active = nxt.block && t && t.blocks[nxt.idx] && t.blocks[nxt.idx].active;
      next.append(U.el('div', { class: 'tn-label' }, active ? 'In progress' : 'Up next'));
      next.append(U.el('div', { class: 'tn-title' }, t.title));
      next.append(U.el('div', { class: 'tn-meta' },
        `${U.fmtTimeShort(nxt.block.start)}–${U.fmtTimeShort(nxt.block.end)}` +
        (t.deadline ? ` · due ${U.fmtDayShort(t.deadline)}` : '')));
      const start = U.el('button', { class: 'btn primary tn-start' }, active ? 'Finish' : 'Start');
      start.addEventListener('click', () => onToggleStart(nxt.taskId, nxt.idx, active));
      next.append(start);
    } else {
      next.append(U.el('div', { class: 'tn-label' }, 'Up next'));
      next.append(U.el('div', { class: 'tn-empty' }, 'Nothing scheduled to start — plan your day (P) or add a task.'));
    }
    wrap.append(next);

    /* forward feasibility risk + proactive repair */
    if (risk) {
      const card = U.el('div', { class: 'today-feas ' + (risk.severity === 'high' ? 'danger' : 'warn') });
      card.append(U.el('div', { class: 'tf-label' }, 'Feasibility watch'));
      card.append(U.el('pre', { class: 'tf-summary' }, (proactive && proactive.summary) || (status && status.analysis.headline) || ''));
      if (proactive && proactive.changes && proactive.changes.length) {
        const btns = U.el('div', { class: 'tf-actions' });
        const apply = U.el('button', { class: 'btn primary' }, 'Apply repair');
        apply.addEventListener('click', () => { applyRepair(proactive.changes); });
        const review = U.el('button', { class: 'btn' }, 'Review');
        review.addEventListener('click', () => TaskUI.openProposalModal(proactive.summary, proactive.changes));
        btns.append(apply, review);
        card.append(btns);
      }
      wrap.append(card);
    }

    /* repair suggestion */
    if (repair && repair.changes && repair.changes.length) {
      const card = U.el('div', { class: 'today-repair' });
      card.append(U.el('div', { class: 'trp-label' }, 'Suggested repair'));
      card.append(U.el('pre', { class: 'trp-summary' }, repair.summary));
      const btns = U.el('div', { class: 'trp-actions' });
      const apply = U.el('button', { class: 'btn primary' }, 'Apply repair');
      apply.addEventListener('click', () => { applyRepair(repair.changes); });
      const review = U.el('button', { class: 'btn' }, 'Review');
      review.addEventListener('click', () => openRepairReview(repair));
      btns.append(apply, review);
      card.append(btns);
      wrap.append(card);
    }

    /* risks */
    if (rsks.length) {
      const rk = U.el('div', { class: 'today-risks' });
      rk.append(U.el('div', { class: 'trk-label' }, 'Detected risks'));
      for (const r of rsks)
        rk.append(U.el('div', { class: 'trk-row ' + r.level }, U.el('span', null, r.icon), U.el('span', null, r.text)));
      wrap.append(rk);
    }

    /* timeline */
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

    host.append(wrap);
  }

  /* ---------------- actions ------------------------------------------ */

  function onToggleStart(taskId, idx, active) {
    if (!active) { Store.startBlock(taskId, idx); UI.toast('Timer started — finish when done'); Views.render(); return; }
    const measured = Store.measuredMinutes(taskId, idx);
    promptActual(taskId, idx, measured);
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
      const rep = globalThis.Recovery ? Recovery.smallestSafeRepair(ctx, { overrun: { taskId: t.id, idx, overrun: res.overrun, title: t.title } }) : null;
      if (rep && rep.changes && rep.changes.length) { openRepairReview(rep); return; }
    }
    if (res.taskCompleted) UI.toast(`“${t.title}” complete 🎉`, { label: 'Undo', onClick: () => Store.undo() });
    else UI.toast(res.overrun ? `Logged ${res.actualDur}m (${res.overrun}m over)` : 'Block done', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  function openRepairReview(repair) {
    if (globalThis.TaskUI && TaskUI.openProposalModal)
      TaskUI.openProposalModal(repair.summary, repair.changes);
  }

  function applyRepair(changes) {
    const n = Store.applyChanges(changes);
    if (n < 0) { UI.toast('Repair failed validation — nothing changed'); return; }
    UI.toast('Repair applied', { label: 'Undo', onClick: () => Store.undo() });
    Views.render();
  }

  return { render, recoveryCtx, nextUp, timeline, risks, fixedByDate };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Today"] = Today; }

'use strict';

/* ------------------------------------------------------------------ *
 * Live Plan Health — keeps the calendar honest after a plan is created.
 * It is intentionally read-only: the pulse observes tasks, blocks,
 * conflicts, and simulator confidence, then offers a review path.
 * ------------------------------------------------------------------ */
const HealthUI = (() => {
  const state = { button: null, health: null, modal: null, root: null, observer: null, timer: null };
  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => (globalThis.U && U.escapeHtml)
    ? U.escapeHtml(String(value ?? ''))
    : String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  function fmtDur(minutes) {
    const m = Math.max(0, Math.round(minutes || 0));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}h ${String(r).padStart(2, '0')}m` : `${h}h`;
  }

  function safe(fn, fallback) {
    try { return fn(); } catch (_) { return fallback; }
  }

  function colorFor(id) {
    return id === 'on-track' ? 'var(--ok)' : id === 'watch' ? '#f08c00' : id === 'risk' ? 'var(--danger)' : 'var(--accent)';
  }

  function collect() {
    const today = safe(() => U.today(), new Date().toISOString().slice(0, 10));
    const now = safe(() => U.nowMin(), 0);
    const tomorrow = safe(() => U.addDays(today, 1), today);
    const tasks = safe(() => (globalThis.Store && Store.tasks ? Store.tasks() : []) || [], []);
    const openTasks = tasks.filter(t => !t.completed);
    const overdue = [], deadlineSoon = [], unscheduled = [];
    let overdueMinutes = 0, unscheduledMinutes = 0;
    for (const task of openTasks) {
      const blocks = (task.blocks || []).filter(b => b && !b.done);
      const allBlocks = task.blocks || [];
      const covered = allBlocks.reduce((sum, b) => sum + Math.max(0, (+b.end || 0) - (+b.start || 0)), 0);
      const estimate = Math.max(5, +task.estimatedDuration || 60);
      const owed = Math.max(0, Number.isFinite(+task.unscheduled) ? +task.unscheduled : estimate - covered);
      if (owed > 0) {
        unscheduled.push({ task, minutes: owed });
        unscheduledMinutes += owed;
      }
      for (const block of blocks) {
        const isPast = block.date < today || (block.date === today && (+block.end || 0) <= now);
        if (isPast) {
          const minutes = Math.max(5, (+block.end || 0) - (+block.start || 0));
          overdue.push({ task, block, minutes });
          overdueMinutes += minutes;
        }
      }
      if (task.deadline && task.deadline <= tomorrow) deadlineSoon.push(task);
    }
    const conflicts = safe(() => (globalThis.Store && Store.findConflicts ? Store.findConflicts() : []) || [], []);
    let probability = null;
    try {
      if (globalThis.SimUI && SimUI.buildModel && SimUI.runScenario && SimUI.SCENARIOS) {
        const model = SimUI.buildModel();
        const balanced = SimUI.SCENARIOS.find(s => s.id === 'balanced') || SimUI.SCENARIOS[1];
        probability = SimUI.runScenario(model, balanced).probability;
      }
    } catch (_) { probability = null; }

    if (!openTasks.length) {
      return {
        id: 'idle', label: 'No plan yet', score: null, color: colorFor('idle'),
        openTasks: 0, overdue, overdueMinutes, conflicts, deadlineSoon, unscheduled,
        unscheduledMinutes, insight: 'Add a task and Solstice will start tracking whether the plan is holding.'
      };
    }

    let score = Number.isFinite(probability) ? probability : 72;
    score -= Math.min(28, overdue.length * 11 + Math.round(overdueMinutes / 45) * 4);
    score -= Math.min(22, conflicts.length * 8);
    score -= Math.min(20, Math.round(unscheduledMinutes / 45) * 3);
    score -= Math.min(12, deadlineSoon.length * 4);
    score = clamp(Math.round(score), 0, 99);
    const id = score >= 82 && overdue.length === 0 && conflicts.length === 0 ? 'on-track'
      : score >= 64 ? 'watch' : 'risk';
    let insight;
    if (id === 'risk') {
      const reasons = [];
      if (overdue.length) reasons.push(`${overdue.length} missed block${overdue.length === 1 ? '' : 's'}`);
      if (conflicts.length) reasons.push(`${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}`);
      if (unscheduledMinutes) reasons.push(`${fmtDur(unscheduledMinutes)} unscheduled`);
      insight = reasons.length ? `${reasons.join(' · ')} are pulling the deadline off course.` : 'The current plan has less room than the work needs.';
    } else if (id === 'watch') {
      insight = overdue.length ? `Recover ${fmtDur(overdueMinutes)} before adding anything new.`
        : `Protect ${fmtDur(Math.max(30, unscheduledMinutes))} of open time before the deadline.`;
    } else {
      insight = 'Your current plan has enough room for normal variance.';
    }
    const next = overdue.length ? `Recover ${fmtDur(overdueMinutes)} of missed work first.`
      : conflicts.length ? `Resolve ${conflicts.length} schedule conflict${conflicts.length === 1 ? '' : 's'} before the next block.`
        : unscheduledMinutes ? `Find a home for ${fmtDur(unscheduledMinutes)} of unscheduled work.`
          : 'Keep the protected buffer intact — that is what makes the plan resilient.';
    return {
      id, label: id === 'on-track' ? 'On track' : id === 'watch' ? 'Watch' : 'At risk', score,
      color: colorFor(id), openTasks: openTasks.length, overdue, overdueMinutes,
      conflicts, deadlineSoon, unscheduled, unscheduledMinutes, probability, insight, next
    };
  }

  function issueRow(icon, label, value, tone, note) {
    return `<div class="health-issue"><span class="health-issue-icon ${tone}">${icon}</span><div><strong>${esc(label)}</strong><span>${esc(note)}</span></div><b class="health-issue-value ${tone}">${esc(value)}</b></div>`;
  }

  function markup(h) {
    const score = h.score == null ? '—' : `${h.score}%`;
    const pressure = h.overdueMinutes + h.unscheduledMinutes;
    const next = h.next || h.insight;
    return `<div class="health-sheet" role="dialog" aria-modal="true" aria-labelledby="health-title"><header class="health-head"><div><span class="health-brand"><span>✦</span> Solstice / Live plan health</span><h1 id="health-title">Is your plan still holding?</h1><p>This pulse updates as the day changes — before a small slip becomes a missed deadline.</p></div><button class="icon-btn health-close" aria-label="Close plan health">×</button></header><section class="health-hero"><div class="health-state ${h.id}"><div class="health-score"><strong>${score}</strong><span>health</span></div><div><span class="health-state-label">${esc(h.label)}</span><p>${esc(h.insight)}</p></div></div><div class="health-stat-grid"><div><span>Open tasks</span><strong>${h.openTasks}</strong><small>still in motion</small></div><div><span>Pressure</span><strong>${pressure ? fmtDur(pressure) : 'None'}</strong><small>overdue + unscheduled</small></div><div><span>Due soon</span><strong>${h.deadlineSoon.length}</strong><small>within 24 hours</small></div></div></section><div class="health-grid"><section class="health-card"><div class="health-card-head"><div><span class="health-section-label">Signal check</span><h2>What is moving the score</h2></div><span class="health-card-note">updates live</span></div><div class="health-issues">${issueRow('↗', 'Missed blocks', h.overdue.length ? fmtDur(h.overdueMinutes) : 'Clear', h.overdue.length ? 'risk' : 'good', h.overdue.length ? `${h.overdue.length} pending block${h.overdue.length === 1 ? '' : 's'} past its time` : 'No overdue work detected')}${issueRow('×', 'Schedule conflicts', h.conflicts.length ? String(h.conflicts.length) : 'Clear', h.conflicts.length ? 'risk' : 'good', h.conflicts.length ? 'Task blocks overlap fixed commitments' : 'No collisions in the current plan')}${issueRow('＋', 'Unscheduled work', h.unscheduledMinutes ? fmtDur(h.unscheduledMinutes) : 'Clear', h.unscheduledMinutes ? 'watch' : 'good', h.unscheduledMinutes ? 'Estimated work still has no protected home' : 'Every open estimate has a place')}${issueRow('◷', 'Deadline pressure', h.deadlineSoon.length ? String(h.deadlineSoon.length) : 'Low', h.deadlineSoon.length > 1 ? 'risk' : h.deadlineSoon.length ? 'watch' : 'good', h.deadlineSoon.length ? 'Open tasks are due within 24 hours' : 'No immediate deadline squeeze')}</div></section><section class="health-card health-next"><div class="health-card-head"><div><span class="health-section-label">Next best move</span><h2>Keep the plan alive</h2></div><span class="health-card-note">review-only</span></div><div class="health-next-callout"><span class="health-next-icon">✦</span><div><strong>${esc(next)}</strong><p>Solstice will suggest the smallest move first. Nothing changes until you review it.</p></div></div><div class="health-next-meter"><div><span>Current confidence</span><strong>${h.probability == null ? 'Local pulse' : `${h.probability}% balanced lens`}</strong></div><div class="health-meter"><span data-var="width:${h.probability == null ? 55 : clamp(h.probability, 5, 99)}%"></span></div></div></section></div><footer class="health-foot"><span class="health-foot-note">Private on this device · task and calendar data never leaves Solstice</span><div><button class="btn health-simulator" type="button">Open simulator</button><button class="btn primary health-planner" type="button">Review recovery</button></div></footer></div>`;
  }

  function close() {
    if (state.modal) state.modal.close();
    if (state.observer) { state.observer.disconnect(); state.observer = null; }
    state.modal = null; state.root = null;
  }

  function open() {
    if (!globalThis.UI || !globalThis.U) return;
    if (state.modal && !document.body.contains(state.modal.scrim)) close();
    if (state.modal) { close(); return; }
    const h = state.health || collect();
    const root = U.el('div', { class: 'health-wrap' });
    root.innerHTML = markup(h);
    // data-var markers -> real CSSOM custom properties (CSP forbids style attrs).
    U.applyVars(root);
    const modal = UI.openModal(root);
    modal.modal.classList.add('health-modal');
    modal.scrim.classList.add('health-scrim');
    state.modal = modal; state.root = root;
    state.observer = new MutationObserver(() => {
      if (state.modal === modal && !document.body.contains(modal.scrim)) close();
    });
    state.observer.observe(document.body, { childList: true });
    root.addEventListener('click', event => {
      if (event.target.closest('.health-close')) { close(); return; }
      if (event.target.closest('.health-simulator')) { close(); if (globalThis.SimUI) SimUI.open(); return; }
      if (event.target.closest('.health-planner')) {
        close();
        if (globalThis.TaskUI && TaskUI.runPlan) TaskUI.runPlan('week');
        else if (globalThis.UI && UI.toast) UI.toast('Open the Tasks panel to review recovery options.');
      }
    });
    setTimeout(() => $('.health-close', root)?.focus(), 30);
  }

  function renderPulse() {
    state.health = collect();
    if (!state.button) state.button = U.$('#btn-health');
    if (!state.button) return;
    const h = state.health;
    state.button.dataset.state = h.id;
    state.button.style.setProperty('--health-color', h.color);
    const label = $('.health-chip-label', state.button);
    const score = $('.health-chip-score', state.button);
    if (label) label.textContent = h.label;
    if (score) score.textContent = h.score == null ? '' : `${h.score}%`;
    state.button.title = h.score == null ? h.insight : `${h.label} · ${h.score}% health — click for details`;
  }

  function init() {
    if (!globalThis.U) return;
    state.button = U.$('#btn-health');
    if (state.button) state.button.addEventListener('click', open);
    renderPulse();
    if (globalThis.Store && Store.onChange) Store.onChange(renderPulse);
    clearInterval(state.timer);
    state.timer = setInterval(renderPulse, 60000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  return { init, open, collect, renderPulse };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["HealthUI"] = HealthUI; }


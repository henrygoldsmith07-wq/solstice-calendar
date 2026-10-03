'use strict';

/* ------------------------------------------------------------------ *
 * Plan status — the ONE place the user meets the scheduling intelligence.
 *
 * Level 1: the topbar chip — "On track / Tight / Needs adjustment / At risk"
 * Level 2: this panel's plain-English reason and what to do about it
 * Level 3: "Show details" — the metrics, simulator and diagnostics power
 *          users expect, hidden until asked for.
 *
 * Robustness, pressure, feasibility, recovery and the simulator all keep
 * their own calculations; this surface is the single vocabulary on top.
 * It is intentionally read-only: it observes, explains, and offers paths
 * to the review surfaces. Nothing here mutates the plan.
 * ------------------------------------------------------------------ */
const HealthUI = (() => {
  const state = { button: null, status: null, modal: null, root: null, observer: null, timer: null };
  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => (globalThis.U && U.escapeHtml)
    ? U.escapeHtml(String(value ?? ''))
    : String(value ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

  function fmtDur(minutes) {
    return (globalThis.U && U.fmtDur) ? U.fmtDur(Math.round(minutes || 0)) : Math.round(minutes || 0) + 'm';
  }

  function colorFor(stateId) {
    return stateId === 'on-track' ? 'var(--ok)'
      : stateId === 'tight' ? 'var(--accent)'
      : stateId === 'needs-adjustment' ? '#f08c00'
      : stateId === 'at-risk' ? 'var(--danger)'
      : 'var(--accent)';
  }

  /* One vocabulary. State ids double as the chip's data-state. */
  const CHIP_ALIAS = { 'on-track': 'on-track', 'tight': 'watch', 'needs-adjustment': 'risk', 'at-risk': 'risk' };

  function collect() {
    if (globalThis.PlanStatus) {
      const s = PlanStatus.compute();
      return Object.assign(s, {
        id: s.state, color: colorFor(s.state),
        label: s.label, insight: s.headline,
        openTasks: s.collected.openTasks,
        overdue: [], overdueMin: s.collected.overdueMin,
        conflicts: new Array(s.collected.conflicts),
        unscheduledMin: s.collected.unscheduledMin,
        deadlineSoon: s.collected.deadlineSoon,
        next: s.recommendation || s.headline
      });
    }
    /* fallback (module missing): the pre-unification pulse */
    return { id: 'on-track', label: 'On track', score: null, color: colorFor('on-track'), insight: '', next: '', openTasks: 0 };
  }

  function issueRow(icon, label, value, tone, note) {
    return `<div class="health-issue"><span class="health-issue-icon ${tone}">${icon}</span><div><strong>${esc(label)}</strong><span>${esc(note)}</span></div><b class="health-issue-value ${tone}">${esc(value)}</b></div>`;
  }

  /* ---------------- Level 2 + 3 markup ---------------- */

  function markup(h) {
    const m = h.metrics || {};
    const score = m.score == null ? '—' : `${m.score}`;
    const reasons = (h.reasons && h.reasons.length)
      ? h.reasons.map(r => `<li>${esc(r)}</li>`).join('')
      : '<li>Nothing is pulling the plan off course.</li>';
    return `<div class="health-sheet" role="dialog" aria-modal="true" aria-labelledby="health-title">` +
      `<header class="health-head"><div>` +
        `<span class="health-brand"><span>✦</span> Solstice / Plan status</span>` +
        `<h1 id="health-title">${esc(h.label)}</h1>` +
        `<p>${esc(h.headline || '')}</p>` +
      `</div><button class="icon-btn health-close" aria-label="Close plan status">×</button></header>` +
      `<section class="health-hero"><div class="health-state ${esc(h.id)}">` +
        `<div class="health-score"><strong>${esc(score)}</strong><span>robustness</span></div>` +
        `<div><span class="health-state-label">${esc(h.label)}</span><p>${esc(h.headline || '')}</p></div>` +
      `</div><div class="health-stat-grid">` +
        `<div><span>Open tasks</span><strong>${h.openTasks}</strong><small>still in motion</small></div>` +
        `<div><span>Unscheduled</span><strong>${m.unscheduledMin ? fmtDur(m.unscheduledMin) : 'None'}</strong><small>estimates without a home</small></div>` +
        `<div><span>Conflicts</span><strong>${m.conflicts || 0}</strong><small>vs fixed commitments</small></div>` +
      `</div></section>` +
      `<div class="health-grid">` +
        `<section class="health-card"><div class="health-card-head"><div>` +
          `<span class="health-section-label">What this means</span><h2>Why the plan looks like this</h2></div>` +
        `</div><div class="health-issues"><ul class="health-reasons">${reasons}</ul></div></section>` +
        `<section class="health-card health-next"><div class="health-card-head"><div>` +
          `<span class="health-section-label">Next best move</span><h2>What to do</h2></div>` +
          `<span class="health-card-note">review-only</span></div>` +
        `<div class="health-next-callout"><span class="health-next-icon">✦</span><div><strong>${esc(h.next || '')}</strong>` +
          `<p>Nothing changes until you review and confirm it.</p></div></div>` +
        `<div class="health-details" hidden>` +
          `<div class="health-detail-toggle-wrap"><button class="btn health-details-btn" type="button" aria-expanded="false">Show details</button></div>` +
          `<div class="health-detail-body">` +
            issueRow('◷', 'Robustness', m.score == null ? '—' : String(m.score), m.score >= 76 ? 'good' : 'watch', esc(h.estimateLine || 'A robustness index (0–100).')) +
            issueRow('×', 'Overdue blocks', m.overdueCount ? fmtDur(m.overdueMin) : 'Clear', m.overdueCount ? 'risk' : 'good', m.overdueCount ? 'Blocks that passed their slot unfinished' : 'Nothing is overdue') +
            issueRow('＋', 'Forward feasibility', m.feasibilityOk ? 'Fits' : 'At risk', m.feasibilityOk ? 'good' : 'risk', esc(m.feasibilityHeadline || 'Remaining work still fits its deadlines')) +
            `<div class="health-detail-actions"><button class="btn health-simulator" type="button">Open simulator</button>` +
            ` <button class="btn" type="button" data-open-diagnostics>Full diagnostics</button></div>` +
          `</div>` +
        `</div>` +
      `</section></div>` +
      `<footer class="health-foot"><span class="health-foot-note">Private on this device · task and calendar data never leaves Solstice</span>` +
      `<div><button class="btn primary health-planner" type="button">Review plan</button></div></footer></div>`;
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
    const h = state.status || collect();
    const root = U.el('div', { class: 'health-wrap' });
    root.innerHTML = markup(h);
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
      const detailsBtn = event.target.closest('.health-details-btn');
      if (detailsBtn) {
        /* Level 3 progressive disclosure: metrics only when asked for */
        const wrap = detailsBtn.closest('.health-details');
        const body = wrap && wrap.querySelector('.health-detail-body');
        const shown = body && !body.hidden;
        if (body) body.hidden = shown;
        detailsBtn.setAttribute('aria-expanded', String(!shown));
        detailsBtn.textContent = shown ? 'Show details' : 'Hide details';
        return;
      }
      if (event.target.closest('[data-open-diagnostics]')) {
        close();
        if (globalThis.UI && UI.openCalibration) UI.openCalibration();
        return;
      }
      if (event.target.closest('.health-simulator')) { close(); if (globalThis.SimUI) SimUI.open(); return; }
      if (event.target.closest('.health-planner')) {
        close();
        if (globalThis.TaskUI && TaskUI.runPlan) TaskUI.runPlan('week');
        else if (globalThis.UI && UI.toast) UI.toast('Open the Tasks panel to review the plan.');
      }
    });
    setTimeout(() => $('.health-close', root)?.focus(), 30);
  }

  /* ---------------- Level 1: the chip ---------------- */

  function renderPulse() {
    state.status = collect();
    if (!state.button) state.button = U.$('#btn-health');
    if (!state.button) return;
    const h = state.status;
    state.button.dataset.state = CHIP_ALIAS[h.id] || h.id;
    state.button.style.setProperty('--health-color', h.color);
    const label = $('.health-chip-label', state.button);
    const score = $('.health-chip-score', state.button);
    if (label) label.textContent = 'Plan: ' + h.label;
    if (score) score.textContent = h.metrics && h.metrics.score != null ? `${h.metrics.score}%` : '';
    state.button.title = `${h.label} — ${h.headline || ''} (click for details)`.trim();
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

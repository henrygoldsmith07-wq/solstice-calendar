'use strict';

/* ------------------------------------------------------------------ *
 * Schedule Simulator — a lightweight, local-first Monte Carlo view of
 * schedule survivability. It deliberately stays read-only: the simulator
 * never mutates tasks or events. It uses the existing Store/Analytics data
 * and hands the user back to the task planner when they want to act.
 * ------------------------------------------------------------------ */
const SimUI = (() => {
  const SCENARIOS = [
    {
      id: 'aggressive', label: 'Aggressive', short: 'More output, less slack',
      color: '#e8590c', buffer: 0.04, slack: 0.52, volatility: 1.24,
      transition: 12, extra: 0.00
    },
    {
      id: 'balanced', label: 'Balanced', short: 'A little room to breathe',
      color: '#4263eb', buffer: 0.08, slack: 0.60, volatility: 1.00,
      transition: 8, extra: 0.015
    },
    {
      id: 'relaxed', label: 'Relaxed', short: 'Protect the deadline',
      color: '#2f9e44', buffer: 0.14, slack: 0.80, volatility: 0.82,
      transition: 5, extra: 0.05
    }
  ];

  const DEMO_TASKS = [
    { id: 'demo-maths', title: 'Maths problem set', project: 'Maths', estimatedDuration: 150, offset: 0, weight: 1.15 },
    { id: 'demo-writing', title: 'Draft literature review', project: 'Writing', estimatedDuration: 180, offset: 1, weight: 1.04 },
    { id: 'demo-admin', title: 'Reply to project notes', project: 'Admin', estimatedDuration: 60, offset: 2, weight: 0.82 }
  ];

  const state = {
    modal: null,
    root: null,
    observer: null,
    selected: 'balanced',
    run: 0,
    recoveryImpact: 60,
    controls: { deadline: '', buffer: 18, history: true, context: true },
    model: null,
    results: null,
    calib: null
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => (globalThis.U && U.escapeHtml)
    ? U.escapeHtml(String(value ?? ''))
    : String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  const fmtDur = minutes => {
    const m = Math.max(0, Math.round(minutes || 0));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}h ${String(r).padStart(2, '0')}m` : `${h}h`;
  }

  function fmtPct(value) { return `${Math.round(clamp(value, 0, 100))}%`; }
  const fmtScore = value => `${Math.round(clamp(value, 0, 100))}`;

  /* a *true* probability only exists once the backtest has enough data */
  function probFor(robustness) {
    const c = state.calib;
    if (c && c.ready && typeof c.probabilityFor === 'function') {
      const p = c.probabilityFor(robustness);
      return p == null ? null : p;
    }
    return null;
  }

  function fmtDate(ymd) {
    if (!ymd || !globalThis.U) return ymd || '—';
    const d = U.fromYMD(ymd);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function seeded(seed) {
    let x = (seed >>> 0) || 1;
    return () => {
      x = (Math.imul(1664525, x) + 1013904223) >>> 0;
      return x / 4294967296;
    };
  }

  function hash(value) {
    let h = 2166136261;
    for (const ch of String(value)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return h >>> 0;
  }

  function normal(rng) {
    let u = 0, v = 0;
    while (!u) u = rng();
    while (!v) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function softCdf(z) { return 1 / (1 + Math.exp(-1.72 * z)); }

  function keyFor(item) {
    return String(item.project || item.title || '')
      .toLowerCase().replace(/\d+/g, '').trim().split(/\s+/).slice(0, 2).join(' ');
  }

  function historySummary() {
    let outcomes = [];
    try { outcomes = (globalThis.Store && Store.outcomes) ? (Store.outcomes() || []) : []; }
    catch (_) { outcomes = []; }
    const actuals = outcomes.filter(o => Number.isFinite(+o.actualMin) && +o.actualMin > 0 && +o.plannedMin > 0);
    const ratios = actuals.map(o => (+o.actualMin / +o.plannedMin) - 1);
    const bias = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
    const spread = ratios.length > 1
      ? Math.sqrt(ratios.reduce((sum, r) => sum + Math.pow(r - bias, 2), 0) / (ratios.length - 1))
      : 0.18;
    const byKey = new Map();
    for (const o of actuals) {
      const k = keyFor(o) || 'other';
      const row = byKey.get(k) || { n: 0, planned: 0, actual: 0 };
      row.n++; row.planned += +o.plannedMin; row.actual += +o.actualMin;
      byKey.set(k, row);
    }
    const patterns = [...byKey.entries()]
      .map(([key, row]) => ({ key, n: row.n, bias: row.planned ? row.actual / row.planned - 1 : 0 }))
      .sort((a, b) => b.bias - a.bias);
    const standout = patterns.find(p => p.bias > 0.08) || patterns[0] || null;
    let insight;
    if (!actuals.length) {
      insight = 'No actual-duration history yet — starting with a conservative 18% variance.';
    } else if (standout && standout.bias > 0.08) {
      insight = `Your ${standout.key} tasks usually take ${Math.round(standout.bias * 100)}% longer than estimated.`;
    } else if (Math.abs(bias) <= 0.05) {
      insight = 'Your recent actuals are close to estimates; calendar density is doing most of the work.';
    } else {
      insight = `Your completed work is ${Math.abs(Math.round(bias * 100))}% ${bias > 0 ? 'longer' : 'shorter'} than estimated on average.`;
    }
    return { outcomes, actualCount: actuals.length, bias, spread: clamp(spread, 0.10, 0.42), byKey, insight };
  }

  function occurrencesBetween(from, to) {
    try {
      if (globalThis.Store && Store.expand) return Store.expand(from, to, { all: true }) || [];
    } catch (_) { /* a partially hydrated store should not block the view */ }
    return [];
  }

  function fixedByDate(from, to) {
    const map = new Map();
    for (const occ of occurrencesBetween(from, to)) {
      if (occ.isTask || occ.isHoliday || occ.start == null || occ.end == null) continue;
      const date = occ.date;
      const row = map.get(date) || [];
      row.push({ start: +occ.start, end: Math.max(+occ.start + 1, Math.min(1440, +occ.end)) });
      map.set(date, row);
    }
    return map;
  }

  function defaultDeadline(tasks, today) {
    const dates = tasks.map(t => t.deadline).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today);
    if (dates.length) return dates.sort().pop();
    return U.addDays(today, 5);
  }

  function taskFromStore(t, today, fallbackDeadline) {
    const blocks = (t.blocks || []).filter(b => b && !b.done && b.date >= today);
    const blockMinutes = blocks.reduce((sum, b) => sum + Math.max(0, (+b.end || 0) - (+b.start || 0)), 0);
    const estimate = Math.max(5, +t.estimatedDuration || blockMinutes || 60);
    return {
      id: t.id, title: t.title || '(untitled task)', project: t.project || '',
      estimate, planned: Math.max(estimate, blockMinutes), blocks,
      deadline: t.deadline || fallbackDeadline, weight: 1
    };
  }

  function buildModel() {
    const today = U.today();
    let raw = [];
    try { raw = (globalThis.Store && Store.tasks) ? (Store.tasks() || []).filter(t => !t.completed) : []; }
    catch (_) { raw = []; }
    const demo = raw.length === 0;
    const fallbackDeadline = defaultDeadline(raw, today);
    const deadline = state.controls.deadline || fallbackDeadline;
    /* DEMO_TASKS and store tasks differ in shape; the merge below normalises
       them into one model row, so the source array is intentionally mixed. */
    const sourceTasks = /** @type {any[]} */ (demo
      ? DEMO_TASKS.map(t => ({
        id: t.id, title: t.title, project: t.project, estimatedDuration: t.estimatedDuration,
        deadline: U.addDays(today, t.offset + 3), blocks: [], weight: t.weight
      }))
      : raw.map(t => taskFromStore(t, today, deadline)));
    const tasks = sourceTasks.filter(t => !t.deadline || t.deadline >= today).map(t => ({
      ...t, estimate: Math.max(5, +t.estimate || +t.estimatedDuration || 60),
      weight: +t.weight || 1
    }));
    const horizon = Math.max(1, U.diffDays(today, deadline) + 1);
    const days = Array.from({ length: horizon }, (_, i) => U.addDays(today, i));
    let settings = {};
    try { settings = (globalThis.Store && Store.settings) ? Store.settings() : {}; }
    catch (_) { settings = {}; }
    const start = +settings.taskWindowStart || 8 * 60;
    const end = +settings.taskWindowEnd || 21 * 60;
    const dailyCap = +settings.dailyCapMinutes > 0 ? +settings.dailyCapMinutes : 240;
    const fixed = fixedByDate(today, deadline);
    let capacity = 0;
    /* §26 ONE CAPACITY, NOT TWO.

       The simulator used to re-derive capacity here by walking the task
       window and subtracting each event's overlap. That is a SECOND
       implementation of what Planning.dayCapacity already does
       authoritatively — and it disagreed with the scheduler in four ways
       that all matter to a what-if tool:

         • it ignored learned per-day reliability, so it over-stated the room
           on days the user historically cannot work;
         • it ignored the now floor, counting time on today that has already
           passed;
         • it ignored the task budget already consumed by placed blocks;
         • it ignored fragmentation, so a day that is technically free but
           broken into unusable scraps still counted as full capacity.

       A simulator that disagrees with the plan it is simulating is worse than
       no simulator. Capacity now comes from the SAME shared day states the
       scheduler, monitor and robustness use, so "what if I lose tomorrow
       morning?" is answered about the same week that is actually scheduled.
       The local arithmetic remains only as a fallback when the shared model
       is unavailable (e.g. the demo workload, which has no real blocks). */
    let authoritative = null;
    try {
      if (globalThis.Store && Store.planRobustness) {
        const rb = Store.planRobustness(days);
        const ds = rb && rb.model && rb.model.dayState;
        if (ds && days.every(d => ds[d])) {
          authoritative = { total: days.reduce((n, d) => n + Math.max(0, ds[d].usable || 0), 0), perDay: ds };
        }
      }
    } catch (_) { authoritative = null; }
    if (authoritative) {
      capacity = authoritative.total;
    } else {
      for (const day of days) {
        let open = Math.min(dailyCap, Math.max(0, end - start));
        for (const seg of fixed.get(day) || []) {
          const overlap = Math.max(0, Math.min(end, seg.end) - Math.max(start, seg.start));
          open = Math.max(0, open - overlap);
        }
        capacity += open;
      }
    }
    const total = tasks.reduce((sum, t) => sum + t.estimate, 0);
    const scheduled = tasks.reduce((sum, t) => sum + (+(/** @type {any} */ (t).planned) || 0), 0);
    /* A demo workload should feel like a real planning decision on first run.
       Real workloads keep their ACTUAL open capacity. The old code floored it
       at `total + 30` so an unscheduled list still produced a comparison —
       but that floor is exactly the optimism §26 removes: when placed work
       already exceeds the real room, padding capacity hides an over-committed
       plan behind a healthy-looking score. So the floor is confined to the
       fallback and the demo workload, and never applied to real capacity. */
    if (demo) capacity = Math.max(total * 1.18, Math.min(capacity || total * 1.18, total * 1.32));
    else if (!authoritative) capacity = Math.max(total + 30, capacity, scheduled);
    const freeSlack = Math.max(0, capacity - total);
    let latest = null;
    for (const task of tasks) {
      for (const b of task.blocks || []) {
        const endMin = +b.end || 0;
        if (!latest || b.date > latest.date || (b.date === latest.date && endMin > latest.min)) {
          latest = { date: b.date, min: endMin };
        }
      }
    }
    const history = historySummary();
    return {
      today, deadline, horizon, days, tasks, total, scheduled, capacity, freeSlack,
      fixed, history, demo, latest, dailyCap, window: { start, end },
      /* §26 exposed so callers (and tests) can tell which capacity they are
         looking at: the authoritative day states, or the fallback arithmetic. */
      capacitySource: authoritative ? 'planning' : 'fallback',
      dayCapacity: authoritative ? authoritative.perDay : null
    };
  }

  function lookupBias(task, history, useHistory) {
    if (!useHistory || !history.actualCount) return 0.03;
    const k = keyFor(task);
    const row = history.byKey.get(k);
    return row ? clamp(row.actual / Math.max(1, row.planned) - 1, -0.15, 0.75) : history.bias;
  }

  function runScenario(model, scenario) {
    const history = model.history;
    const useHistory = state.controls.history;
    const useContext = state.controls.context;
    const baseBias = useHistory ? history.bias : 0.03;
    const sd = Math.max(0.08, (useHistory && history.actualCount ? history.spread : 0.18) * scenario.volatility);
    const transitions = useContext ? scenario.transition * Math.max(0, model.tasks.length - 1) : 0;
    const userBuffer = (state.controls.buffer - 18) / 100 * 0.65;
    const bufferAllowance = Math.max(0, scenario.buffer + userBuffer);
    const allowance = Math.max(20, model.freeSlack * scenario.slack + model.total * bufferAllowance + model.total * scenario.extra - transitions);
    const iterations = 500;
    const rng = seeded(hash(`${model.deadline}|${scenario.id}|${state.run}|${state.controls.buffer}`));
    let survived = 0, sumActual = 0;
    const deltas = [];
    for (let i = 0; i < iterations; i++) {
      let actual = 0;
      for (const task of model.tasks) {
        const localBias = lookupBias(task, history, useHistory);
        const mean = 1 + (useHistory ? localBias : baseBias);
        const factor = clamp(mean + normal(rng) * sd * task.weight, 0.55, 2.5);
        actual += task.estimate * factor;
      }
      const overhead = transitions * (0.65 + rng() * 0.7);
      actual += overhead;
      const delta = actual - model.total;
      if (delta <= allowance) survived++;
      sumActual += actual;
      deltas.push(delta);
    }
    deltas.sort((a, b) => a - b);
    const expected = sumActual / iterations;
    const p50 = deltas[Math.floor(iterations * 0.5)] + model.total;
    const p90 = deltas[Math.floor(iterations * 0.9)] + model.total;
    const z = (allowance - (expected - model.total)) / Math.max(1, (p90 - p50) / 1.28);
    const rawProbability = survived / iterations;
    const probability = clamp(Math.round((rawProbability * 0.72 + softCdf(z) * 0.28) * 100), 34, 99);
    /* The headline number is now a 0–100 *robustness index*, NOT a
       probability. The Monte Carlo below produces a comparable figure that
       we expose as robustness; a true calibrated probability is only shown
       once enough settled predictions exist (see Ledger.calibration). */
    const robustness = probability;
    const expectedOverrun = Math.max(0, expected - model.total);
    const safeTime = Math.max(0, model.freeSlack - expectedOverrun - transitions);
    const taskResults = model.tasks.map(task => {
      const bias = lookupBias(task, history, useHistory);
      const taskSd = Math.max(0.08, sd * task.weight);
      const taskP50 = Math.round(task.estimate * (1 + bias));
      const taskP90 = Math.round(task.estimate * (1 + bias + 1.28 * taskSd));
      const taskAllowance = Math.max(10, allowance * (task.estimate / Math.max(1, model.total)));
      const taskZ = (taskAllowance - (taskP50 - task.estimate)) / Math.max(5, taskP90 - taskP50);
      const taskProbability = clamp(Math.round(softCdf(taskZ) * 100), 38, 99);
      return {
        ...task, p: taskProbability, p50: taskP50, p90: taskP90,
        risk: taskProbability >= 90 ? 'Low' : taskProbability >= 76 ? 'Medium' : 'High',
        note: bias > 0.08 ? `History adds ${Math.round(bias * 100)}%` : task.blocks?.length ? 'Scheduled block' : 'Not scheduled yet'
      };
    });
    const bins = [
      { label: '2h+ early', test: d => d <= -120 },
      { label: '1–2h early', test: d => d > -120 && d <= -60 },
      { label: 'Within 1h', test: d => d > -60 && d <= 60 },
      { label: '1–2h late', test: d => d > 60 && d <= 120 },
      { label: '2h+ late', test: d => d > 120 }
    ].map(bin => ({ ...bin, count: deltas.filter(bin.test).length }));
    const maxBin = Math.max(1, ...bins.map(b => b.count));
    return {
      ...scenario, probability, rawProbability, robustness, allowance, expected, expectedOverrun,
      p50, p90, safeTime: Math.round(safeTime / 5) * 5, transitions,
      tasks: taskResults, bins, maxBin, iterations, model
    };
  }

  function scenarioCard(result) {
    const selected = result.id === state.selected;
    const r = result.robustness;
    const band = r >= 90 ? 'low' : r >= 76 ? 'med' : 'high';
    return `<button class="sim-scenario${selected ? ' selected' : ''}" data-sim-scenario="${result.id}" role="tab" aria-selected="${selected}">
      <span class="sim-scenario-top"><span class="sim-dot" data-var="--dot:${result.color}"></span><span>${esc(result.label)}</span><span class="sim-arrow">›</span></span>
      <strong>${fmtScore(r)}<span class="sim-of">/100</span></strong>
      <span class="sim-scenario-sub">${esc(result.short)}</span>
      <span class="sim-scenario-meta"><span class="sim-risk ${band}">${r >= 90 ? 'Resilient' : r >= 76 ? 'Fair' : 'Fragile'}</span><span>${fmtDur(result.safeTime)} slack</span></span>
    </button>`;
  }

  function driverRow(label, value, tone, note) {
    return `<div class="sim-driver"><div class="sim-driver-head"><span>${esc(label)}</span><strong>${esc(value)}</strong></div><div class="sim-driver-track"><span class="sim-driver-fill ${tone}" data-var="width:${clamp(parseInt(value, 10) || 0, 8, 96)}%"></span></div><p>${esc(note)}</p></div>`;
  }

  function taskRow(task) {
    const tone = task.risk === 'Low' ? 'low' : task.risk === 'Medium' ? 'med' : 'high';
    return `<div class="sim-task-row"><span class="sim-task-status ${tone}"></span><div class="sim-task-name"><strong>${esc(task.title)}</strong><span>${esc(task.project || 'Personal')} · ${fmtDur(task.estimate)} planned</span></div><div class="sim-task-p90"><strong>${fmtDur(task.p50)}</strong><span>typical</span></div><div class="sim-task-p90"><strong>${fmtDur(task.p90)}</strong><span>p90</span></div><div class="sim-task-confidence ${tone}">${fmtScore(task.p)}<span>${esc(task.note)}</span></div></div>`;
  }

  function recoveryPlan(result, impact) {
    const model = result.model;
    const slack = Math.max(0, result.safeTime);
    const deficit = Math.max(0, impact - slack);
    const status = deficit <= 0 ? 'absorbed' : deficit <= Math.max(30, model.total * 0.1) ? 'small' : 'danger';
    const candidates = [...result.tasks].sort((a, b) => a.p - b.p || b.estimate - a.estimate);
    const actions = [];
    if (!deficit) {
      actions.push({ icon: '✓', text: `Use ${fmtDur(impact)} of protected slack — no re-plan needed.` });
    } else {
      let remaining = deficit;
      const target = candidates[0];
      if (target) {
        const move = Math.min(remaining, Math.max(25, Math.round(target.estimate * 0.25 / 5) * 5));
        const moveDate = model.days[Math.max(0, model.days.length - 2)] || model.deadline;
        actions.push({ icon: '↗', text: `Protect ${fmtDur(move)} by moving part of “${target.title}” to ${fmtDate(moveDate)}.` });
        remaining -= move;
      }
      if (remaining > 0) actions.push({ icon: '＋', text: `Keep ${fmtDur(remaining)} unbooked before ${fmtDate(model.deadline)} as a recovery pocket.` });
    }
    const title = status === 'absorbed' ? 'Still on track' : status === 'small' ? 'One small move' : 'Deadline at risk';
    const body = status === 'absorbed'
      ? `This ${fmtDur(impact)} disruption fits inside the selected lens’s protected slack.`
      : status === 'small'
        ? `A ${fmtDur(deficit)} correction keeps the deadline inside the selected lens.`
        : `You need ${fmtDur(deficit)} more room to keep this deadline; trim scope or extend it.`;
    return { status, deficit, title, body, actions };
  }

  function recoveryMarkup(result) {
    const impact = state.recoveryImpact;
    const plan = recoveryPlan(result, impact);
    const label = impact === 30 ? 'Meeting runs +30m' : impact === 180 ? 'Lose half a day' : 'Miss a 1h block';
    return `<section class="sim-card sim-recovery-card"><div class="sim-card-head"><div><span class="sim-section-label">Recovery mode</span><h3>What if today goes sideways?</h3><p class="sim-card-copy">Test a disruption and see how the week holds up. The moves below are this lens's estimate — for the engine's validated repair, review it in Today.</p></div><span class="sim-card-note">read-only</span></div><div class="sim-recovery-pills" role="group" aria-label="Choose a disruption"><button type="button" class="sim-recovery-pill${impact === 60 ? ' active' : ''}" data-recovery-impact="60">Miss a 1h block</button><button type="button" class="sim-recovery-pill${impact === 30 ? ' active' : ''}" data-recovery-impact="30">Meeting runs +30m</button><button type="button" class="sim-recovery-pill${impact === 180 ? ' active' : ''}" data-recovery-impact="180">Lose half a day</button></div><div class="sim-recovery-output ${plan.status}"><div class="sim-recovery-status"><span class="sim-recovery-icon">${plan.status === 'absorbed' ? '✓' : plan.status === 'small' ? '↗' : '!'}</span><div><strong>${esc(plan.title)}</strong><p>${esc(plan.body)}</p></div><span class="sim-recovery-impact">${esc(label)}</span></div><div class="sim-recovery-track"><span data-var="width:${clamp(Math.round(Math.min(impact, result.safeTime) / Math.max(1, impact) * 100), 5, 100)}%"></span></div><div class="sim-recovery-actions">${plan.actions.map(a => `<div><span>${a.icon}</span><p>${esc(a.text)}</p></div>`).join('')}</div>${plan.status !== 'absorbed' ? `<button type="button" class="sim-review-repair" data-sim-review-repair="1" title="Open Today's before/after review of the smallest safe repair the engine would actually make">Review the real repair in Today</button>` : ''}</div></section>`;
  }

  function resultMarkup(result) {
    const model = result.model;
    const historyPct = clamp(Math.round(Math.abs(model.history.bias) * 100), 8, 94);
    const densityPct = clamp(Math.round((1 - model.freeSlack / Math.max(model.capacity, 1)) * 100), 8, 94);
    const contextPct = clamp(Math.round((result.transitions / Math.max(1, model.total)) * 100 * 3), 8, 86);
    const bufferPct = clamp(Math.round(result.allowance / Math.max(1, model.total) * 100), 8, 94);
    const historyValue = state.controls.history ? (model.history.actualCount ? `${historyPct}%` : '18%') : 'Off';
    const historyNote = state.controls.history ? model.history.insight : 'Reported overruns are ignored for this run';
    const finishLabel = model.latest ? `${fmtDate(model.latest.date)} · ${U.fmtTimeShort(model.latest.min)}` : `by ${fmtDate(model.deadline)}`;
    const calProb = probFor(result.robustness);
    const settledN = state.calib && state.calib.settled ? state.calib.settled : 0;
    const needN = globalThis.Learning ? Learning.CALIB_SETTLE : 8;
    const calNote = calProb != null
      ? `Backtest: plans this robust have finished on time about <strong>${fmtPct(calProb)}</strong> of the time (${settledN} tracked outcomes).`
      : `This is a <strong>robustness index (0–100)</strong>, not a probability — ${settledN ? `only ${settledN} of ${needN}` : 'no'} tracked outcomes yet, so a true success probability isn't calibrated.`;
    return `<div class="sim-hero-copy"><div class="sim-eyebrow"><span class="sim-live-dot"></span> ${result.iterations} possible weeks replayed</div><h2>${esc(result.label)} schedule robustness: <span data-var="color:${result.color}">${fmtScore(result.robustness)}<span class="sim-of">/100</span></span></h2><p>${model.demo ? 'Using a small example workload until you add tasks.' : 'Based on your open tasks, calendar density, and the variance in your completed work.'} Your finish target is <strong>${esc(finishLabel)}</strong>.</p><p class="sim-cal-note">${calNote}</p></div>
      <div class="sim-hero-score" data-var="--score:${result.robustness}%;--score-color:${result.color}"><div class="sim-score-ring"><div><strong>${fmtScore(result.robustness)}</strong><span>robustness</span></div></div><span>${result.robustness >= 90 ? 'Looks resilient' : result.robustness >= 76 ? 'Worth protecting' : 'Needs more room'}</span></div>
      <div class="sim-metrics"><div><span>Typical finish</span><strong>${fmtDur(result.p50)}</strong><small>of ${fmtDur(model.total)} planned</small></div><div><span>Safe time left</span><strong>${fmtDur(result.safeTime)}</strong><small>after likely overruns</small></div><div><span>Deadline</span><strong>${fmtDate(model.deadline)}</strong><small>${result.robustness >= 90 ? 'low' : result.robustness >= 76 ? 'medium' : 'high'} risk</small></div></div>
      <div class="sim-grid"><section class="sim-card sim-curve-card"><div class="sim-card-head"><div><span class="sim-section-label">Finish distribution</span><h3>Where the week lands</h3></div><span class="sim-card-note">p50 → p90</span></div><div class="sim-curve" aria-label="Finish distribution"><div class="sim-curve-y"><span>more likely</span><span>less likely</span></div><div class="sim-bars">${result.bins.map(b => `<div class="sim-bar-col"><div class="sim-bar" data-var="height:${Math.max(12, Math.round(b.count / result.maxBin * 100))}%;background:${result.color}"></div><span>${esc(b.label)}</span></div>`).join('')}</div></div></section><section class="sim-card sim-drivers"><div class="sim-card-head"><div><span class="sim-section-label">What moves robustness</span><h3>Risk drivers</h3></div><span class="sim-card-note">local model</span></div>${driverRow('Task variance', historyValue, model.history.actualCount && state.controls.history && model.history.bias > 0.08 ? 'warn' : 'neutral', historyNote)}${driverRow('Calendar density', `${densityPct}%`, densityPct > 65 ? 'warn' : 'neutral', `${fmtDur(Math.max(0, model.capacity - model.total))} open around the plan`)}${driverRow('Context switching', `${contextPct}%`, contextPct > 20 ? 'warn' : 'neutral', state.controls.context ? `${fmtDur(result.transitions)} transition drag included` : 'Ignored for this run')}${driverRow('Protected buffer', `${bufferPct}%`, 'good', `${fmtDur(result.allowance)} can absorb variance before the deadline`)}</section></div>
      <section class="sim-card sim-tasks"><div class="sim-card-head"><div><span class="sim-section-label">Task-by-task readout</span><h3>Which work is most fragile?</h3></div><span class="sim-card-note">${model.tasks.length} tasks · ${fmtDur(model.total)}</span></div><div class="sim-task-head"><span>Task</span><span>Typical</span><span>p90</span><span>Robustness</span></div>${result.tasks.map(taskRow).join('')}</section>${recoveryMarkup(result)}`;
  }

  function shell() {
    return `<div class="simulator-sheet" role="dialog" aria-modal="true" aria-labelledby="sim-title"><header class="sim-head"><div><span class="sim-brand"><span class="sim-brand-mark">✦</span> Solstice / Schedule simulator</span><h1 id="sim-title">How robust is this schedule?</h1><p>Compare robustness before the week starts. Solstice simulates overruns, transitions, and your real calendar — locally. True probabilities appear only once your history is large enough to calibrate them.</p></div><button class="icon-btn sim-close" aria-label="Close simulator">×</button></header><div class="sim-layout"><aside class="sim-side"><div class="sim-side-intro"><span class="sim-section-label">Scenario lens</span><h2>Choose your trade-off</h2><p>Same workload, different amount of room for life to happen.</p></div><div class="sim-scenarios" role="tablist" aria-label="Schedule scenarios"></div><div class="sim-side-foot"><span class="sim-lock">⌁</span><div><strong>Private by default</strong><p>Only this device's calendar and outcomes are used.</p></div></div></aside><main class="sim-main"><div class="sim-result"></div></main></div><footer class="sim-foot"><div class="sim-assumptions"><div class="sim-assumption-title"><span class="sim-section-label">Assumptions</span><button class="sim-reset" type="button">Reset</button></div><label class="sim-control"><span>Deadline</span><input id="sim-deadline" type="date" min="${U.today()}"></label><label class="sim-control sim-range"><span>Buffer <strong id="sim-buffer-value">18%</strong></span><input id="sim-buffer" type="range" min="4" max="36" step="1" value="18"><small>How much breathing room should the plan protect?</small></label><label class="sim-check"><input id="sim-history" type="checkbox" checked><span><strong>Learn from my history</strong><small>Use reported overruns when available</small></span></label><label class="sim-check"><input id="sim-context" type="checkbox" checked><span><strong>Count context switching</strong><small>Small transition costs between tasks</small></span></label></div><div class="sim-foot-actions"><button class="btn sim-rerun" type="button">↻ Run 500 simulations</button><button class="btn primary sim-planner" type="button">Review in task planner</button></div></footer></div>`;
  }

  function render() {
    if (!state.root) return;
    try {
      state.calib = (globalThis.Ledger && globalThis.Store && Store.predictions)
        ? Ledger.calibration(Store.predictions() || []) : null;
    } catch (_) { state.calib = null; }
    state.model = buildModel();
    state.results = Object.fromEntries(SCENARIOS.map(s => [s.id, runScenario(state.model, s)]));
    const active = state.results[state.selected] || state.results.balanced;
    state.root.querySelector('.sim-scenarios').innerHTML = SCENARIOS.map(s => scenarioCard(state.results[s.id])).join('');
  U.applyVars(state.root.querySelector('.sim-scenarios'));
    state.root.querySelector('.sim-result').innerHTML = resultMarkup(active);
  U.applyVars(state.root.querySelector('.sim-result'));
    const deadline = $('#sim-deadline', state.root);
    if (deadline) deadline.value = state.controls.deadline || state.model.deadline;
    const buffer = $('#sim-buffer', state.root);
    if (buffer) buffer.value = String(state.controls.buffer);
    const bufferValue = $('#sim-buffer-value', state.root);
    if (bufferValue) bufferValue.textContent = `${state.controls.buffer}%`;
    const history = $('#sim-history', state.root);
    if (history) history.checked = state.controls.history;
    const context = $('#sim-context', state.root);
    if (context) context.checked = state.controls.context;
  }

  function reset() {
    state.controls = { deadline: '', buffer: 18, history: true, context: true };
    state.selected = 'balanced';
    state.recoveryImpact = 60;
    state.run++;
    render();
  }

  function bind() {
    state.root.addEventListener('click', event => {
      const card = event.target.closest('[data-sim-scenario]');
      if (card) { state.selected = card.dataset.simScenario; render(); return; }
      const disruption = event.target.closest('[data-recovery-impact]');
      if (disruption) { state.recoveryImpact = +disruption.dataset.recoveryImpact || 60; render(); return; }
      /* §30 the simulator never computes a repair itself — it hands off to
         Today, which builds the real repair context and opens the same
         before/after review the intervention card uses. Close first so the
         review modal is not stacked on top of this one. */
      if (event.target.closest('[data-sim-review-repair]')) {
        close();
        if (globalThis.Today && Today.reviewRepair) Today.reviewRepair();
        else if (globalThis.UI && UI.toast) UI.toast('Open Today to review repairs.');
        return;
      }
      if (event.target.closest('.sim-close')) { close(); return; }
      if (event.target.closest('.sim-rerun')) { state.run++; render(); return; }
      if (event.target.closest('.sim-reset')) { reset(); return; }
      if (event.target.closest('.sim-planner')) {
        close();
        if (globalThis.TaskUI && TaskUI.runPlan) TaskUI.runPlan('week');
        else if (globalThis.UI && UI.toast) UI.toast('Open the Tasks panel to review the current plan.');
      }
    });
    state.root.addEventListener('input', event => {
      if (event.target.id === 'sim-buffer') {
        state.controls.buffer = +event.target.value || 18;
        const value = $('#sim-buffer-value', state.root);
        if (value) value.textContent = `${state.controls.buffer}%`;
        state.run++;
        render();
      }
    });
    state.root.addEventListener('change', event => {
      if (event.target.id === 'sim-deadline') { state.controls.deadline = event.target.value; state.run++; render(); }
      if (event.target.id === 'sim-history') { state.controls.history = event.target.checked; state.run++; render(); }
      if (event.target.id === 'sim-context') { state.controls.context = event.target.checked; state.run++; render(); }
    });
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
    const root = U.el('div', { class: 'simulator-wrap' });
    root.innerHTML = shell();
    U.applyVars(root);
    const modal = UI.openModal(root);
    modal.modal.classList.add('sim-modal');
    modal.scrim.classList.add('sim-scrim');
    state.modal = modal; state.root = root;
    state.observer = new MutationObserver(() => {
      if (state.modal === modal && !document.body.contains(modal.scrim)) close();
    });
    state.observer.observe(document.body, { childList: true });
    bind(); render();
    setTimeout(() => $('.sim-close', root)?.focus(), 30);
  }

  function addLaunchButton() {
    const topbar = U.$('.topbar');
    if (!topbar) return;
    const existing = U.$('#btn-simulator');
    if (existing) {
      const lbl = existing.querySelector('.sim-launch-label');
      if (lbl && lbl.textContent.trim() === 'Survival') lbl.textContent = 'Robustness';
      if (!existing.__simBound) {
        existing.addEventListener('click', open);
        existing.__simBound = true;
      }
      return;
    }
    const button = U.el('button', { id: 'btn-simulator', class: 'sim-launch', title: 'Schedule robustness simulator (S)' },
      U.el('span', { class: 'sim-launch-mark' }, '✦'),
      U.el('span', { class: 'sim-launch-label' }, 'Robustness'));
    button.addEventListener('click', open);
    const spacer = U.$('.topbar-spacer', topbar);
    topbar.insertBefore(button, spacer || topbar.firstChild);
  }

  function init() {
    if (!globalThis.U) return;
    addLaunchButton();
    document.addEventListener('keydown', event => {
      const target = event.target;
      if ((event.key || '').toLowerCase() !== 's' || target?.matches?.('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault(); open();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  return { open, init, buildModel, runScenario, SCENARIOS };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["SimUI"] = SimUI; }


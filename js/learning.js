'use strict';
/* ------------------------------------------------------------------ *
 * Learning — the adaptive brain. It turns *what actually happened* into
 * a conservative personal profile and a 0–100 schedule-robustness index.
 *
 * This module is pure: it takes outcome/prediction arrays and plain
 * models and returns numbers. It never touches the Store or the DOM, so
 * it can be unit-tested and reused by the planner, the simulator, the
 * backtester and the Today surface.
 *
 * MEASUREMENT INTEGRITY (inherited from Analytics):
 *   • scheduled/placed minutes are ALLOCATION, never EFFORT. Only a
 *     genuine actualMin (user-reported or measured by the Start timer)
 *     may calibrate durations.
 *   • Every learned signal is shrunk toward a safe default by how much
 *     evidence supports it, so a handful of sessions can never blow up
 *     the plan. `ready` is false until enough genuine actuals exist.
 *
 * The eight signals we learn (all conservative, all with defaults):
 *   1 duration error by task/project   5 reschedule frequency
 *   2 reliable times of day            6 calendar-density effects
 *   3 day-of-week reliability          7 context-switching cost
 *   4 preferred block lengths          8 repeated missed/overrun patterns
 * ------------------------------------------------------------------ */
const Learning = (() => {

  const MIN_ACTUALS = 3;   // genuine reported/measured durations before we recalibrate
  const MIN_BUCKET  = 5;   // samples in a bucket (hour, weekday) before trusting it
  const CALIB_SETTLE = 8;  // settled predictions before we show a *true* probability
  const RELIABILITY_NEUTRAL = 1;
  const RELIABILITY_STRENGTH = 10;
  const RELIABILITY_FLOOR = 0.5;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const H = m => Math.floor((((m % 1440) + 1440) % 1440) / 60);
  const lenBucket = m => m <= 20 ? 20 : m <= 45 ? 45 : m <= 60 ? 60 : m <= 90 ? 90 : m <= 120 ? 120 : 150;

  /* the same key normalization Analytics uses, so history joins cleanly */
  function keyFor(t) {
    return (t && t.project && String(t.project).trim()) ||
      String((t && t.title) || '').toLowerCase().replace(/\d+/g, '').trim()
        .split(/\s+/).slice(0, 2).join(' ');
  }

  /* empirical-Bayes shrinkage: pull `observed` toward `neutral` by n/(n+k) */
  function shrink(n, observed, neutral, k) {
    const w = n / (n + (k || 5));
    return neutral + w * (observed - neutral);
  }

  function loadBucket(n) {
    if (n <= 2) return '1-2';
    if (n <= 4) return '3-4';
    if (n <= 8) return '5-8';
    return '9+';
  }

  function addReliabilityEvidence(map, key, success) {
    const e = map.get(key) || { n: 0, success: 0 };
    e.n += 1;
    if (success) e.success += 1;
    map.set(key, e);
  }

  function shrunkReliability(n, success) {
    return (RELIABILITY_NEUTRAL * RELIABILITY_STRENGTH + success) /
      (RELIABILITY_STRENGTH + Math.max(0, n));
  }

  function weightedReliability(map, items) {
    let weight = 0, value = 0;
    for (const item of items || []) {
      const e = item && map.get(item.key);
      if (!e) continue;
      const w = Math.max(0, item.weight == null ? 1 : item.weight);
      if (!(w > 0)) continue;
      weight += w;
      value += w * shrunkReliability(e.n, e.success);
    }
    if (!(weight > 0)) return null;
    return value / weight;
  }

  function safeProfile() {
    return {
      ready: false, n: 0, genuineActuals: 0,
      factor: 1,            // multiplicative duration calibration (>=1 when unsure)
      bias: 0,              // mean(actual/estimate - 1), shrunk
      spread: 0.18,         // sd of that ratio, floored
      byKey: new Map(),     // key -> { n, factor }
      hourReliability: new Map(),   // hour 0..23 -> 0..1
      dowReliability: new Map(),    // 0..6 -> 0..1
      reliabilityEvidence: {         // success counts behind the shrunk day factors below
        dow: new Map(), hour: new Map(), chunk: new Map(), project: new Map(), load: new Map()
      },
      prefChunk: null,              // minutes, or null
      rescheduleRate: 0,            // avg reschedules per logged session
      densitySensitivity: 0.5,      // 0..1, how much a packed day hurts
      contextCost: 6,               // extra minutes per same-day task boundary
      overrunPatterns: [],          // keys that repeatedly overrun
      dataPoints: 0
    };
  }

  /* Build the personal profile from outcome rows (Store.outcomes()). */
  function profile(outcomes) {
    const P = safeProfile();
    const rows = (outcomes || []).filter(Boolean);
    P.n = rows.length;
    if (!rows.length) return P;

    /* ---- duration error (genuine actuals only) ---- */
    const actuals = rows.filter(o => Number.isFinite(+o.actualMin) && +o.actualMin > 0
      && +o.plannedMin > 0);
    P.genuineActuals = actuals.length;
    const ratios = actuals.map(o => (+o.actualMin / +o.plannedMin) - 1);
    const mean = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : 0;
    let varr = 0.18 * 0.18;
    if (ratios.length > 1) {
      varr = ratios.reduce((s, r) => s + (r - mean) * (r - mean), 0) / (ratios.length - 1);
    }
    P.bias = clamp(shrink(actuals.length, mean, 0, 6), -0.2, 0.6);
    P.spread = clamp(Math.sqrt(varr), 0.1, 0.45);
    // conservative factor: never below 0.85, and only <1 with strong evidence
    let factor = 1 + P.bias;
    if (factor < 1 && actuals.length < 5) factor = 1;
    P.factor = clamp(factor, 0.85, 1.6);

    const byKeyAgg = new Map();
    for (const o of actuals) {
      const k = keyFor(o); if (!k) continue;
      const a = byKeyAgg.get(k) || { n: 0, planned: 0, actual: 0 };
      a.n++; a.planned += +o.plannedMin; a.actual += +o.actualMin;
      byKeyAgg.set(k, a);
    }
    for (const [k, a] of byKeyAgg) {
      if (a.n < 3 || a.planned <= 0) continue;
      const raw = a.actual / a.planned;
      const f = clamp(shrink(a.n, raw, 1, 5), 0.85, 1.6);
      P.byKey.set(k, { n: a.n, factor: f });
    }

    /* ---- per-block signals: hour / weekday / chunk / density / context ---- */
    const hourAgg = new Map();   // hour -> { total, moved }
    const dowAgg = new Map();    // dow -> { total, failed }
    const chunkAgg = new Map();  // bucket -> { total, done }
    const dayAgg = new Map();    // date -> { tasks:Set, blocks, moved, overrun }
    let reschedTotal = 0;

    for (const o of rows) {
      reschedTotal += (+o.reschedules || 0);
      const overrunThis = (Number.isFinite(+o.actualMin) && +o.plannedMin > 0)
        ? Math.max(0, (+o.actualMin - +o.plannedMin)) : 0;
      for (const b of (o.blocks || [])) {
        const h = (b.hour0 != null) ? +b.hour0 : H(b.start);
        const hb = hourAgg.get(h) || { total: 0, moved: 0 };
        hb.total++; if (b.moved) hb.moved++; hourAgg.set(h, hb);
        const reliableBlock = !b.moved && o.completed !== false;
        addReliabilityEvidence(P.reliabilityEvidence.hour, h, reliableBlock);

        if (b.date && globalThis.U) {
          const d = U.dowOf(b.date);
          const db = dowAgg.get(d) || { total: 0, failed: 0 };
          db.total++;
          if (b.moved || o.completed === false) db.failed++;
          dowAgg.set(d, db);
          addReliabilityEvidence(P.reliabilityEvidence.dow, d, reliableBlock);
        }

        const len = Math.max(0, (b.end || 0) - (b.start || 0));
        if (len > 0) {
          const cb = chunkAgg.get(lenBucket(len)) || { total: 0, done: 0 };
          cb.total++; if (o.completed) cb.done++; chunkAgg.set(lenBucket(len), cb);
          addReliabilityEvidence(P.reliabilityEvidence.chunk, lenBucket(len), reliableBlock);
        }

        if (b.date) {
          const dg = dayAgg.get(b.date) || { tasks: new Set(), blocks: 0, moved: 0 };
          dg.tasks.add(o.taskId || o.title); dg.blocks++; if (b.moved) dg.moved++;
          dayAgg.set(b.date, dg);
        }
      }
      void overrunThis;
      const projectKey = keyFor(o);
      if (projectKey) {
        addReliabilityEvidence(P.reliabilityEvidence.project, projectKey, o.completed !== false);
      }
    }
    P.rescheduleRate = rows.length ? reschedTotal / rows.length : 0;
    for (const o of rows) {
      const date = o.blocks && o.blocks[0] && o.blocks[0].date;
      const day = date ? dayAgg.get(date) : null;
      if (day) {
        addReliabilityEvidence(P.reliabilityEvidence.load, loadBucket(day.tasks.size), o.completed !== false);
      }
    }

    for (const [h, v] of hourAgg) if (v.total >= MIN_BUCKET) P.hourReliability.set(h, 1 - v.moved / v.total);
    for (const [d, v] of dowAgg) if (v.total >= MIN_BUCKET) P.dowReliability.set(d, 1 - v.failed / v.total);

    // preferred chunk: the most-complete bucket with enough evidence
    let best = null;
    for (const [bucket, v] of chunkAgg) {
      if (v.total < MIN_BUCKET) continue;
      const rate = v.done / v.total;
      if (!best || rate > best.rate + 0.02) best = { bucket, rate, n: v.total };
    }
    if (best && best.rate >= 0.55) P.prefChunk = best.bucket === 150 ? 120 : best.bucket;

    /* ---- density + context from per-day groupings ---- */
    const days = [...dayAgg.values()];
    if (days.length >= MIN_BUCKET) {
      let nSum = 0, mSum = 0, nmSum = 0, n2Sum = 0;
      for (const g of days) {
        const nT = g.tasks.size, mr = g.blocks ? g.moved / g.blocks : 0;
        nSum += nT; mSum += mr; nmSum += nT * mr; n2Sum += nT * nT;
      }
      const D = days.length, mb = mSum / D, nb = nSum / D;
      const cov = nmSum / D - nb * mb, varN = n2Sum / D - nb * nb;
      P.densitySensitivity = varN > 0 ? clamp(cov / varN, 0, 1) : 0.5; // slope of movedRate vs load
      // context cost: how much of the average session overrun correlates with
      // having extra same-day tasks. Falls back to the 6-minute default.
      let ov = 0, cnt = 0;
      for (const o of rows) {
        if (!Number.isFinite(+o.actualMin)) continue;
        const extra = Math.max(0, (+o.actualMin - +o.plannedMin));
        const day = (o.blocks && o.blocks[0] && o.blocks[0].date) ? dayAgg.get(o.blocks[0].date) : null;
        const b = day ? Math.max(0, day.tasks.size - 1) : 0;
        if (b > 0) { ov += extra; cnt += b; }
      }
      if (cnt > 0) P.contextCost = clamp(ov / cnt, 3, 20);
    }

    /* ---- repeated missed / overrun patterns ---- */
    const op = new Map();
    for (const o of rows) {
      const k = keyFor(o); if (!k) continue;
      const miss = (o.completed === false) || (+o.reschedules || 0) >= 2;
      const over = Number.isFinite(+o.actualMin) && +o.actualMin > +o.plannedMin * 1.1;
      if (!miss && !over) continue;
      const a = op.get(k) || { n: 0, over: 0, miss: 0 };
      a.n++; if (over) a.over++; if (miss) a.miss++; op.set(k, a);
    }
    P.overrunPatterns = [...op.entries()]
      .filter(([, v]) => v.n >= 2)
      .map(([key, v]) => ({ key, n: v.n, over: v.over, miss: v.miss }))
      .sort((a, b) => b.n - a.n);

    P.ready = P.genuineActuals >= MIN_ACTUALS;
    P.dataPoints = P.genuineActuals + P.hourReliability.size + rows.length;
    return P;
  }

  /* The estimate we *expect* reality to need for a task, conservatively.
     This is the raw statistical expectation — used by robustness "demand",
     which should model reality (including genuinely faster tasks). */
  function expectedDurationMin(task, P) {
    const est = Math.max(5, +(task && (task.estimate ?? task.estimatedDuration)) || 60);
    if (!P || !P.ready) return est;
    let f = P.factor;
    const k = keyFor(task);
    const row = k && P.byKey ? P.byKey.get(k) : null;
    if (row && row.n >= 3) f = row.factor;
    return Math.round(clamp(est * f, 5, est * 2.5));
  }

  /* How early should a task FINISH, relative to its own deadline?
     Scheduling work right up against the deadline leaves no room for the
     overrun that history says is likely, so a single late meeting converts
     into a missed deadline. This is the one signal that lets the scheduler
     place a deadline EARLY (leaving a tail of slack) instead of merely
     detecting the miss afterwards.

     It is deliberately conservative and never shrinks a task's booked time:
        buffer = expected overrun (learned) + one spread (uncertainty),
     floored at 0 and capped at DEADLINE_BUFFER_MAX so a noisy or skewed
     history can never push a task weeks early (which would defeat the point).
     With no genuine evidence it returns 0 — unlearned tasks keep the
     scheduler's existing deadline-as-latest-start behaviour. */
  const DEADLINE_BUFFER_MAX = 240;   // never reserve more than 4 hours of tail
  function deadlineBufferMin(task, P) {
    /* Only ever act on GENUINE evidence. A profile that has not reached the
       learning threshold returns 0, so an unlearned account keeps the plain
       deadline-as-latest-start behaviour. This mirrors the `ready` gate the
       Store applies before it supplies this hook, so the helper is safe to
       call directly as well. */
    if (!P || !P.ready) return 0;
    const est = Math.max(0, +(task && (task.estimate ?? task.estimatedDuration)) || 0);
    if (!(est > 0)) return 0;          // nothing that can overrun
    const expectOverrun = expectedDurationMin(task, P) - est;
    const spreadMin = est * clamp(P.spread, 0, 0.45);
    const raw = Math.max(0, expectOverrun) + Math.max(0, spreadMin);
    return Math.round(clamp(raw, 0, DEADLINE_BUFFER_MAX));
  }

  /* §4 — the ONE authoritative duration Scheduler AND Planning plan to.
     Explicit conservative policy: strong evidence a task runs FASTER does
     NOT shrink the scheduled time below the user's own estimate (we never
     under-book the plan the user asked for); longer evidence DOES extend it.
     Planning's feasibility and the Scheduler's placement both use this, so
     there is no hidden divergence. `expectedDurationMin` stays the separate
     statistical view used only by the robustness model. */
  function plannedDurationMin(task, P) {
    const est = Math.max(5, +(task && (task.estimate ?? task.estimatedDuration)) || 60);
    return Math.max(est, expectedDurationMin(task, P));
  }

  function reliabilityContext(date, taskList, window, P) {
    const hours = [], chunks = [], projects = [];
    let taskCount = 0;
    const start = window ? window.start : 480;
    const end = window ? window.end : 1260;
    for (const t of taskList || []) {
      if (!t || t.completed) continue;
      if (t.deadline && t.deadline < date) continue;
      if (t.earliestStart && t.earliestStart > date) continue;
      const weight = t.schedulingMode === 'auto' && !t.completed
        ? plannedDurationMin(t, P)
        : Math.max(5, +(t.estimatedDuration || 0) || 0);
      if (!(weight > 0)) continue;
      taskCount += 1;
      const key = keyFor(t);
      if (key) projects.push({ key, weight });
      chunks.push({ key: lenBucket(weight), weight });
      const ranges = Array.isArray(t.preferredTimes) && t.preferredTimes.length
        ? t.preferredTimes
        : t.energyLevel === 'high'
          ? [{ f: start, t: Math.min(end, 12 * 60) }]
          : t.energyLevel === 'low'
            ? [{ f: Math.max(start, 17 * 60), t: end }]
            : [{ f: start, t: end }];
      for (const r of ranges) {
        const fromHour = Math.max(0, Math.floor(r.f / 60));
        const toHour = Math.max(fromHour, Math.ceil(r.t / 60) - 1);
        const span = Math.max(1, toHour - fromHour + 1);
        for (let h = fromHour; h <= toHour; h++) hours.push({ key: ((h % 24) + 24) % 24, weight: weight / span });
      }
    }
    return { hours, chunks, projects, taskCount };
  }

  function dayReliability(date, P, context) {
    if (!P || !P.reliabilityEvidence) return 1;
    const ctx = context || {};
    const ev = P.reliabilityEvidence;
    const factors = [];
    if (globalThis.U) {
      const entry = ev.dow.get(U.dowOf(date));
      if (entry) factors.push(shrunkReliability(entry.n, entry.success));
    }
    const hour = weightedReliability(ev.hour, ctx.hours && ctx.hours.length ? ctx.hours
      : [...ev.hour.keys()].map(key => ({ key, weight: 1 })));
    if (hour != null) factors.push(hour);
    const chunk = weightedReliability(ev.chunk, ctx.chunks && ctx.chunks.length ? ctx.chunks
      : [...ev.chunk.keys()].map(key => ({ key, weight: 1 })));
    if (chunk != null) factors.push(chunk);
    const project = weightedReliability(ev.project, ctx.projects || []);
    if (project != null) factors.push(project);
    if (ctx.taskCount != null) {
      const entry = ev.load.get(loadBucket(ctx.taskCount));
      if (entry) factors.push(shrunkReliability(entry.n, entry.success));
    }
    if (!factors.length) return 1;
    const mean = factors.reduce((n, v) => n + Math.log(Math.max(0.01, v)), 0) / factors.length;
    return clamp(Math.exp(mean), RELIABILITY_FLOOR, 1);
  }

  /* Normalized per-day model used for a single-day robustness readout. */
  function buildDayModel(date, pendingBlocks, fixedSegs, window, tasksById) {
    window = window || { start: 480, end: 1260 };
    const winMin = Math.max(1, window.end - window.start);
    const tasks = new Map();
    for (const b of (pendingBlocks || [])) {
      const t = tasksById && tasksById.get ? tasksById.get(b.taskId) : null;
      const id = b.taskId;
      const row = tasks.get(id) || {
        id, estimate: (t ? t.estimatedDuration : 0) || (b.end - b.start),
        deadline: t ? t.deadline : null, placedMin: 0, lastDate: null, weight: 1,
        flexibility: t ? t.flexibility : 'movable'
      };
      row.placedMin += (b.end - b.start);
      if (!row.lastDate || b.date > row.lastDate) row.lastDate = b.date;
      tasks.set(id, row);
    }
    let fixedWin = 0;
    for (const s of (fixedSegs || [])) {
      fixedWin += Math.max(0, Math.min(window.end, s.e != null ? s.e : s.end) - Math.max(window.start, s.s != null ? s.s : s.start));
    }
    const capacity = Math.max(0, winMin - fixedWin);
    let taskMin = 0; for (const t of tasks.values()) taskMin += t.placedMin;
    return {
      days: [date], window, capacity, taskMin,
      fixedByDate: new Map([[date, (fixedSegs || []).map(s => ({ s: s.s != null ? s.s : s.start, e: s.e != null ? s.e : s.end }))]]),
      tasks: [...tasks.values()].map(t => ({
        ...t,
        deadlineSafe: !t.deadline || (t.lastDate ? t.lastDate <= t.deadline : true)
      })),
      total: [...tasks.values()].reduce((n, t) => n + (t.estimate || 0), 0)
    };
  }

  /* ------------------------------------------------------------------ *
   * robustnessOf — a deterministic 0–100 *robustness index*, NOT a
   * probability. It asks: given this plan, how much variance can it
   * absorb before something has to give? More slack, less density, a
   * safe deadline and a calm history all raise it.
   * ------------------------------------------------------------------ */
  function robustnessOf(model, P, calib) {
    const prof = P || safeProfile();
    if (!model || !model.days || !model.days.length) {
      return { score: 50, drivers: [], probability: null, calibrated: false };
    }
    const window = model.window || { start: 480, end: 1260 };
    const winMin = Math.max(1, window.end - window.start);
    const nDays = model.days.length;
    const capacity = Math.max(0, model.capacity != null ? model.capacity
      : nDays * winMin);

    // Expected real demand: each task's duration already carries the learned
    // MEAN bias (expectedDurationMin multiplies by the calibration factor),
    // so the mean must NOT be added again here. The extra buffer represents
    // only the *spread* (uncertainty around that mean), counted once.
    let baseSum = 0, demand = 0, boundaries = 0, deadlineOk = 0, deadlineTot = 0, taskMin = 0;
    const perDay = new Map();
    for (const t of (model.tasks || [])) {
      const est = Math.max(0, +t.estimate || 0);
      baseSum += est;
      demand += Learning.expectedDurationMin(t, prof);
      taskMin += (t.placedMin || est);
      deadlineTot++; if (t.deadlineSafe !== false) deadlineOk++;
      for (const b of (t.blockDates || [])) perDay.set(b, (perDay.get(b) || 0) + 1);
      // if the task's blocks are known only as a single lastDate, count it once
      if ((!t.blockDates || !t.blockDates.length) && t.lastDate) perDay.set(t.lastDate, (perDay.get(t.lastDate) || 0) + 1);
    }
    for (const [, c] of perDay) boundaries += Math.max(0, c - 1);

    // mean bias lives in `demand` (via the factor); contingency = spread only.
    const meanOverrun = Math.max(0, demand - baseSum); // already inside demand
    const contingency = demand * clamp(prof.spread, 0, 0.5) * 0.6;
    const ctxCost = prof.contextCost * boundaries;
    const need = demand + contingency + ctxCost;
    void meanOverrun;

    const coverage = need > 0 ? clamp(capacity / need, 0, 2) : 1.5;
    const pack = capacity > 0 ? clamp(taskMin / capacity, 0, 1.5) : 1;

    // When the shared planning model supplies per-day states, take capacity /
    // pack / fixed-density straight from it so robustness can never disagree
    // with the scheduler or the monitor. Otherwise fall back to the model's
    // own summed fields (unit-test path).
    let capacityFinal = capacity, taskMinFinal = taskMin, fixedWin = 0;
    if (model.dayState && model.days && model.days.length) {
      capacityFinal = 0; taskMinFinal = 0;
      for (const d of model.days) {
        const st = model.dayState[d]; if (!st) continue;
        capacityFinal += st.reliable != null ? st.reliable : st.taskBudget;
        taskMinFinal += st.taskWork;
        fixedWin += st.fixedMin;
      }
    } else if (model.fixedByDate) {
      for (const d of model.days) for (const seg of (model.fixedByDate.get(d) || [])) {
        fixedWin += Math.max(0, Math.min(window.end, seg.e) - Math.max(window.start, seg.s));
      }
    }
    const coverageFinal = need > 0 ? clamp(capacityFinal / need, 0, 2) : 1.5;
    const packFinal = capacityFinal > 0 ? clamp(taskMinFinal / capacityFinal, 0, 1.5) : 1;
    const density = clamp(fixedWin / (winMin * nDays || 1), 0, 1);
    const deadlineFrac = deadlineTot ? deadlineOk / deadlineTot : 1;

    const parts = {
      slack:   40 * clamp((coverageFinal - 0.8) / 0.7, 0, 1),
      density: 16 * (1 - density),
      pack:    12 * (1 - packFinal / 1.5),
      deadline:24 * deadlineFrac,
      history: 8 * clamp(1 - clamp(prof.spread, 0, 0.5) / 0.5, 0, 1)
    };
    const score = clamp(Math.round(parts.slack + parts.density + parts.pack + parts.deadline + parts.history), 3, 99);
    void coverage; void pack;

    const drivers = [
      { key: 'slack',    label: 'Buffered slack',   weight: 40, value: parts.slack },
      { key: 'density',  label: 'Open around events', weight: 16, value: parts.density },
      { key: 'pack',     label: 'Room to work',     weight: 12, value: parts.pack },
      { key: 'deadline', label: 'Deadline safety',  weight: 24, value: parts.deadline },
      { key: 'history',  label: 'Personal history', weight: 8,  value: parts.history }
    ].map(d => ({ ...d, pct: clamp(Math.round(d.value / d.weight * 100), 0, 100) }));

    // A *historical success estimate* is surfaced once the backtest has a
    // few settled outcomes; it is only called a probability once it is
    // mature. Sparse data yields a wider confidence interval (see Ledger).
    let probability = null, calibrated = false;
    const est = { label: null, mature: false, low: null, high: null, confidence: 0 };
    if (calib && calib.ready) {
      const e = (typeof calib.estimateFor === 'function') ? calib.estimateFor(score)
        : { value: (typeof calib.probabilityFor === 'function' ? calib.probabilityFor(score) : null) };
      if (e && e.value != null) {
        probability = e.value; calibrated = true;
        est.label = e.label || null; est.mature = !!e.mature;
        est.low = e.low != null ? e.low : null; est.high = e.high != null ? e.high : null;
        est.confidence = e.confidence != null ? e.confidence : 0;
      }
    }
    return {
      score, drivers, probability, calibrated,
      estimateLabel: est.label, mature: est.mature, intervalLow: est.low, intervalHigh: est.high,
      confidence: est.confidence, coverage: Math.round(coverageFinal * 100),
      need: Math.round(need), capacity: Math.round(capacityFinal),
      /* §23 HEADROOM — the numbers behind the plain-language safety line.
         `need` is the plan's realistic demand (learned expected durations +
         spread contingency + context cost); `capacityFinal` is the reliable
         room the shared day states actually offer. Their difference is the
         slack the plan can spend on anything unexpected: a late meeting, a
         task that overruns, a conversation that runs long.

         These are the SAME quantities `score` is built from — exposed rather
         than recomputed, so the UI can never quote a buffer that disagrees
         with the number driving the index. Additive only: no existing value
         changes, and `bufferMin` may be negative when the plan is genuinely
         over-committed, which is exactly what we want to say out loud. */
      bufferMin: Math.round(capacityFinal - need)
    };
  }

  return {
    profile, safeProfile, robustnessOf, buildDayModel, expectedDurationMin, plannedDurationMin,
    reliabilityContext, dayReliability, deadlineBufferMin,
    keyFor, shrink, clamp, lenBucket,
    MIN_ACTUALS, MIN_BUCKET, CALIB_SETTLE
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Learning"] = Learning; }

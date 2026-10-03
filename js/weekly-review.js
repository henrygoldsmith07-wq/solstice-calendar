'use strict';
/* ------------------------------------------------------------------ *
 * WeeklyReview — the weekly coaching surface. It turns the learning
 * system into visible, evidence-based coaching: what happened this
 * week, what it means, and what Solstice will change next week.
 *
 * MEASUREMENT INTEGRITY + HONEST UNCERTAINTY (inherited from Analytics):
 *   • plannedMin is allocation, placedMin is scheduled blocks, and
 *     actualMin is the ONLY genuine measured/reported effort. Timing
 *     findings never touch placedMin, and nothing is ever fabricated.
 *   • Every finding carries { confidence, samples }. Evidence below the
 *     bar is omitted or explicitly hedged — weak evidence is never
 *     presented as strong.
 *
 * build() is pure: plain data in, a report object out. changes() turns
 * real findings into future-behaviour statements that each name the
 * finding they came from. open() renders the report through the
 * standard modal conventions (UI.openModal, U.el, 'btn' / 'btn primary'
 * classes; Escape closes via the app-wide modal stack).
 * ------------------------------------------------------------------ */
const WeeklyReview = (() => {

  const MIN_ACTUALS = (globalThis.Learning && Learning.MIN_ACTUALS) || 3;
  const MIN_BUCKET = (globalThis.Learning && Learning.MIN_BUCKET) || 5;
  const WEEKS_FOR_PATTERN = 3;   // weeks a weekday must repeat in
  const MIN_KIND_SAMPLES = 2;    // timed sessions behind a per-task-kind claim

  /* evidence bands — the same thresholds Explain words with */
  const CONF_STRONG = 12;
  const CONF_MODERATE = 7;

  function confidence(n) {
    if (n >= CONF_STRONG) return 'strong';
    if (n >= CONF_MODERATE) return 'moderate';
    return 'limited';
  }

  const freqFor = n => n >= CONF_STRONG ? 'usually' : n >= CONF_MODERATE ? 'often'
    : n <= 1 ? 'in the one session so far' : 'in the few sessions so far';

  /* "Your tasks usually take…" / "Your tasks, in the few sessions so far, take…" */
  const takeSentence = (subject, n, rest) => {
    const freq = freqFor(n);
    return (freq === 'usually' || freq === 'often')
      ? `${subject} ${freq} ${rest}`
      : `${subject}, ${freq}, ${rest}`;
  };

  /* every finding carries its evidence */
  const finding = (f, samples) => ({ ...f, confidence: confidence(samples), samples });

  const isMoved = b => !!(b && b.moved);
  const hourOf = b => (b.hour0 != null) ? +b.hour0
    : Math.floor((((+b.start || 0) % 1440) + 1440) % 1440 / 60);
  const dowOf = date => globalThis.U ? U.dowOf(date) : new Date(date).getDay();
  const weekStart = date => globalThis.U
    ? U.addDays(date, -((U.dowOf(date) + 6) % 7))
    : (() => { const d = new Date(date); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
  const fmtHour = h => globalThis.U && U.fmtTime ? U.fmtTime(h * 60) : `${String(h).padStart(2, '0')}:00`;
  const fmtMin = m => globalThis.U && U.fmtDur ? U.fmtDur(Math.round(m)) : `${Math.round(m)}m`;
  const DOWS = (globalThis.U && U.DOWS) || ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  /* true genuine actuals only (actualMin > 0 and plannedMin > 0) */
  const genuineOf = o => !!o && Number.isFinite(+o.actualMin) && +o.actualMin > 0 && +o.plannedMin > 0;
  const taskKey = o => (globalThis.Learning && Learning.keyFor ? Learning.keyFor(o) : null)
    || String(o.project || o.title || '');

  /* ---------------- build({ from, to, tasks, outcomes, predictions }) --- */
  /**
   * @param {{ from?: string, to?: string, tasks?: any[], outcomes?: any[], predictions?: any[] }} [input]
   */
  function build({ from, to, tasks, outcomes, predictions } = {}) {
    const fromD = from || null, toD = to || null;
    const allTasks = (tasks || []).filter(Boolean);
    const allOutcomes = (outcomes || []).filter(Boolean);
    const allPredictions = (predictions || []).filter(Boolean);
    const inRange = date => !!date && (!fromD || date >= fromD) && (!toD || date <= toD);

    /* outcome rows with at least one dated block inside the window */
    const rows = allOutcomes.filter(o => (o.blocks || []).some(b => b && b.date && inRange(b.date)));

    /* ---- tasks completed (inside the window) ---- */
    const completedTasks = allTasks.filter(t => t.completed
      && (t.blocks || []).some(b => b && b.date && b.done && inRange(b.date)));
    const completed = finding({
      text: completedTasks.length
        ? `${completedTasks.length} task${completedTasks.length === 1 ? '' : 's'} completed this period.`
        : 'No tasks completed in this period.',
      titles: completedTasks.slice(0, 10).map(t => t.title || '')
    }, completedTasks.length);

    /* ---- how much of the week was actually tested ---- */
    const settled = allPredictions.filter(p => p && p.settled);
    const plansTested = finding({
      text: settled.length
        ? `${settled.length} planned session${settled.length === 1 ? ' was' : 's were'} tested against reality this period.`
        : 'No planned sessions were tested against reality in this period.'
    }, settled.length);

    /* ---- planned work vs actual work (allocation vs genuine effort) ---- */
    let planned = 0, placed = 0, actual = 0;
    const timed = [];
    for (const o of rows) {
      planned += +o.plannedMin || 0;
      placed += +o.placedMin || 0;
      if (genuineOf(o)) { actual += +o.actualMin; timed.push(o); }
    }
    const work = {
      plannedMin: Math.round(planned),
      placedMin: Math.round(placed),
      actualMin: timed.length ? Math.round(actual) : null,
      genuineSamples: timed.length,
      text: timed.length
        ? `Planned vs actual: ${fmtMin(planned)} allocated, ${fmtMin(placed)} placed on the calendar, and ${fmtMin(actual)} of real measured or reported effort across ${timed.length} session${timed.length === 1 ? '' : 's'}.`
        : `Planned vs actual: ${fmtMin(planned)} allocated and ${fmtMin(placed)} placed on the calendar. No genuine timing data yet — scheduled time is allocation, not effort.`
    };

    /* ---- estimation error — ONLY from genuine actuals ---- */
    let estimationError;
    if (!timed.length) {
      estimationError = {
        meanPct: null, absPct: null, samples: 0, confidence: 'limited',
        text: 'No genuine timing data yet — estimation error cannot be computed from scheduled time.'
      };
    } else {
      const ratios = timed.map(o => (+o.actualMin / +o.plannedMin) - 1);
      const mean = ratios.reduce((a, b) => a + b, 0) / ratios.length;
      const absMean = ratios.reduce((a, b) => a + Math.abs(b), 0) / ratios.length;
      const pct = Math.round(Math.abs(mean) * 100);
      estimationError = finding({
        meanPct: Math.round(mean * 100), absPct: Math.round(absMean * 100),
        text: pct < 3
          ? `Your estimates have been close to reality — within about ${Math.round(absMean * 100)}% on the ${timed.length} session${timed.length === 1 ? '' : 's'} with real timing.`
          : takeSentence('Your tasks', timed.length, `take about ${pct}% ${mean > 0 ? 'longer' : 'shorter'} than you estimate.`)
      }, timed.length);
    }

    /* ---- which kinds of tasks took longer than expected ---- */
    const kindAgg = new Map();
    for (const o of timed) {
      const key = taskKey(o);
      if (!key) continue;
      const a = kindAgg.get(key) || { key, n: 0, planned: 0, actual: 0 };
      a.n++; a.planned += +o.plannedMin; a.actual += +o.actualMin;
      kindAgg.set(key, a);
    }
    const overranKinds = [...kindAgg.values()]
      .filter(a => a.n >= MIN_KIND_SAMPLES && a.planned > 0 && a.actual > a.planned * 1.05)
      .map(a => {
        const pct = Math.round((a.actual - a.planned) / a.planned * 100);
        return finding({
          key: a.key, pctOver: pct,
          text: takeSentence(`Your ${a.key} tasks`, a.n, `took about ${pct}% longer than you estimated.`)
        }, a.n);
      })
      .sort((a, b) => b.pctOver - a.pctOver);

    /* ---- tasks repeatedly postponed (skipReason / rescheduleCount) ----
       "Repeatedly" is the bar: a task needs at least two postponement
       markers — two or more reschedules, or a skip plus a reschedule.
       A single skip is already covered by the skip-reason section. */
    const postponed = allTasks
      .map(t => {
        const skips = (t.skipReason != null && t.skipReason !== '') ? 1 : 0;
        const resched = +t.rescheduleCount || 0;
        return { t, skips, resched, marks: skips + resched };
      })
      .filter(x => x.marks >= 2 && (x.resched >= 2 || (x.skips && x.resched >= 1)))
      .map(({ t, skips, resched }) => finding({
        taskId: t.id, title: t.title || '', skipReason: skips ? String(t.skipReason) : null,
        rescheduleCount: resched,
        text: skips
          ? `${t.title || 'A task'} was skipped (${t.skipReason}) and has been pushed ${resched} time${resched === 1 ? '' : 's'} — it keeps losing its slot.`
          : `${t.title || 'A task'} has been pushed ${resched} times without getting done.`
      }, Math.max(1, resched + skips)))
      .sort((a, b) => b.samples - a.samples);

    /* ---- productive time-of-day patterns (MIN_BUCKET-scale only) ---- */
    const hourAgg = new Map();
    for (const o of rows) {
      for (const b of (o.blocks || [])) {
        if (!b || !b.date || !inRange(b.date)) continue;
        const h = hourOf(b);
        const a = hourAgg.get(h) || { hour: h, n: 0, moved: 0 };
        a.n++; if (isMoved(b)) a.moved++;
        hourAgg.set(h, a);
      }
    }
    const hourPatterns = [...hourAgg.values()].filter(a => a.n >= MIN_BUCKET)
      .map(a => {
        const held = 1 - a.moved / a.n;
        return finding({
          hour: a.hour, heldRate: held, movedRate: a.moved / a.n,
          text: a.moved === 0
            ? `Work scheduled around ${fmtHour(a.hour)} held its place every time (${a.n} blocks).`
            : `Work scheduled around ${fmtHour(a.hour)} held its place ${Math.round(held * 100)}% of the time (${a.n} blocks).`
        }, a.n);
      })
      .sort((a, b) => (b.heldRate - a.heldRate) || (b.samples - a.samples));

    /* ---- days consistently overloaded (weekday across >= 3 weeks) ----
       A day counts as overloaded when its work was moved or its genuine
       effort ran past what was planned — never from allocation alone. */
    const dayAgg = new Map();
    for (const o of rows) {
      const byDate = new Map();
      for (const b of (o.blocks || [])) {
        if (!b || !b.date || !inRange(b.date)) continue;
        const d = byDate.get(b.date) || { moved: 0 };
        if (isMoved(b)) d.moved++;
        byDate.set(b.date, d);
      }
      for (const [date, d] of byDate) {
        const g = dayAgg.get(date) || { moved: 0, overrun: 0 };
        g.moved += d.moved;
        if (genuineOf(o) && +o.actualMin > +o.plannedMin) g.overrun++;
        dayAgg.set(date, g);
      }
    }
    const byDow = new Map();
    for (const [date, d] of dayAgg) {
      const dow = dowOf(date);
      const entry = byDow.get(dow) || { dow, weeks: new Map() };
      entry.weeks.set(weekStart(date), { overloaded: d.moved > 0 || d.overrun > 0 });
      byDow.set(dow, entry);
    }
    const overloadedDays = [];
    for (const entry of byDow.values()) {
      const weeks = [...entry.weeks.values()];
      const badWeeks = weeks.filter(w => w.overloaded).length;
      if (badWeeks >= WEEKS_FOR_PATTERN) {
        overloadedDays.push(finding({
          dow: entry.dow, overloadedWeeks: badWeeks, observedWeeks: weeks.length,
          text: `${DOWS[entry.dow]}s were overloaded in ${badWeeks} of the last ${weeks.length} weeks — work got moved or ran past its plan.`
        }, badWeeks));
      }
    }
    overloadedDays.sort((a, b) => b.samples - a.samples);

    /* ---- recurring reasons for skipped tasks ---- */
    const reasonAgg = new Map();
    for (const t of allTasks) {
      if (!t.skipReason) continue;
      const r = String(t.skipReason);
      reasonAgg.set(r, (reasonAgg.get(r) || 0) + 1);
    }
    const skipReasons = [...reasonAgg.entries()]
      .filter(([, n]) => n >= 2)
      .map(([reason, n]) => finding({
        reason,
        text: `“${reason}” came up ${n} times as the reason a session was skipped.`
      }, n))
      .sort((a, b) => b.samples - a.samples);

    /* ---- schedule changes that rescued deadlines ----
       reschedules > 0 AND the deadline was genuinely met. Only an
       explicit deadlineMet:true counts; a null is unknown, never a win. */
    const rescues = allOutcomes
      .filter(o => o && (+o.reschedules || 0) > 0 && o.deadlineMet === true)
      .map(o => finding({
        title: o.title || '', project: o.project || '', reschedules: +o.reschedules || 0,
        text: `${o.title || 'A task'} was pushed ${+o.reschedules} time${+o.reschedules === 1 ? '' : 's'} and still made its deadline — the reschedule rescued it.`
      }, Math.max(1, +o.reschedules || 0)))
      .sort((a, b) => b.samples - a.samples);

    /* ---- thin-evidence state ---- */
    const thin = rows.length < MIN_BUCKET && timed.length < MIN_ACTUALS;
    const evidenceState = {
      thin,
      totalOutcomes: rows.length,
      genuineActuals: timed.length,
      message: thin
        ? 'Evidence is still limited — keep logging sessions (and real times where you can) and this review will sharpen.'
        : null
    };

    return {
      from: fromD, to: toD,
      findings: {
        completed, plansTested, work, estimationError, overranKinds, postponed,
        hourPatterns, overloadedDays, skipReasons, rescues
      },
      evidenceState
    };
  }

  /* ---------------- changes(report) ----------------
     "What Solstice will change next week": future behaviour only.
     Each statement names the evidence behind it and carries the exact
     finding object it was derived from, so nothing floats free of its
     evidence. */
  function changes(report) {
    const f = report && report.findings;
    const out = [];
    if (!f) return out;

    const worstKind = (f.overranKinds || [])[0];
    if (worstKind) {
      out.push({
        kind: 'duration', finding: worstKind,
        text: `Reserve longer blocks for ${worstKind.key} — its timed sessions ran about ${worstKind.pctOver}% over estimate (${worstKind.samples} session${worstKind.samples === 1 ? '' : 's'}).`
      });
    }

    /* merge adjacent reliable hours into one window (e.g. 16:00–18:00) */
    const steady = (f.hourPatterns || [])
      .filter(h => h.heldRate >= 0.8 && h.confidence !== 'limited')
      .sort((a, b) => a.hour - b.hour);
    if (steady.length) {
      let best = null;
      for (let i = 0; i < steady.length; i++) {
        let j = i;
        while (j + 1 < steady.length && steady[j + 1].hour === steady[j].hour + 1) j++;
        const group = steady.slice(i, j + 1);
        const samples = group.reduce((n, h) => n + h.samples, 0);
        if (!best || samples > best.samples) best = { group, samples };
        i = j;
      }
      const first = best.group[0], last = best.group[best.group.length - 1];
      const label = best.group.length > 1
        ? `${fmtHour(first.hour)}–${fmtHour(last.hour + 1)}`
        : `${fmtHour(first.hour)}`;
      out.push({
        kind: 'window',
        finding: { ...first, hours: best.group.map(h => h.hour), samples: best.samples },
        text: `Prefer ${label} windows for deadline-critical work — blocks in that window held their place (${best.samples} blocks).`
      });

      const shaky = (f.hourPatterns || []).find(h => h.movedRate >= 0.5 && h.confidence === 'strong'
        && !best.group.some(g => g.hour === h.hour));
      if (shaky) {
        out.push({
          kind: 'window', finding: shaky,
          text: `Stop trusting ${fmtHour(shaky.hour)} for work that cannot slip — ${Math.round(shaky.movedRate * 100)}% of blocks then had to move (${shaky.samples} blocks).`
        });
      }
    }

    const busy = (f.overloadedDays || [])[0];
    if (busy) {
      out.push({
        kind: 'overload', finding: busy,
        text: `Stop filling ${DOWS[busy.dow]}s above observed reliable capacity — they overflowed in ${busy.overloadedWeeks} of the last ${busy.observedWeeks} weeks.`
      });
    }

    const pushed = (f.postponed || []).find(p => p.rescheduleCount >= 2);
    if (pushed) {
      out.push({
        kind: 'postponement', finding: pushed,
        text: `Give ${pushed.title || 'your most-pushed task'} a protected block before anything optional — it has already been pushed ${pushed.rescheduleCount} times.`
      });
    }

    return out;
  }

  /* ---------------- open() ----------------
     Coaching modal. Keyboard accessible: real <button> elements and
     Escape closes through the app-wide modal stack (UI.closeTop, wired
     to Escape in app.js). Primary buttons are at least 44px tall. */
  function open() {
    const el = globalThis.U && U.el;
    if (!el || !globalThis.UI || !UI.openModal) return null;

    const today = U.today();
    const from = U.addDays(today, -6);
    const tasks = globalThis.Store && Store.tasks ? Store.tasks() : [];
    const outcomes = globalThis.Store && Store.outcomes ? Store.outcomes() : [];
    const predictions = globalThis.Store && Store.predictions ? Store.predictions() : [];
    const report = build({ from, to: today, tasks, outcomes, predictions });
    const f = report.findings;

    const h3 = t => el('h3', { style: 'margin:18px 0 6px;font-size:14px' }, t);
    const p = t => el('p', { style: 'margin:0 0 6px;line-height:1.5' }, t);

    /* coaching headline: the most confident finding first */
    const headline = f.estimationError.samples
      ? f.estimationError.text
      : f.overranKinds.length ? f.overranKinds[0].text
        : f.completed.titles.length ? f.completed.text
          : report.evidenceState.thin
            ? 'Not much to review yet — the evidence is still limited.'
            : 'Nothing stood out this week.';

    const body = el('div', { class: 'modal-body' },
      p(headline),
      h3('What happened'),
      p(f.completed.text),
      p(f.plansTested.text),
      p(f.work.text));

    if (f.estimationError.samples) {
      body.append(h3('How your estimates held up'), p(f.estimationError.text));
    } else {
      body.append(h3('How your estimates held up'),
        p('No genuine timing data yet — report how long a session really took and estimation coaching starts here.'));
    }

    if (f.overranKinds.length) {
      body.append(h3('What took longer than expected'));
      for (const k of f.overranKinds.slice(0, 4)) body.append(p(k.text));
    }
    if (f.hourPatterns.length) {
      body.append(h3('When work holds its place'));
      for (const h of f.hourPatterns.slice(0, 3)) body.append(p(h.text));
    }
    if (f.overloadedDays.length) {
      body.append(h3('Days that keep overflowing'));
      for (const d of f.overloadedDays.slice(0, 3)) body.append(p(d.text));
    }
    if (f.postponed.length) {
      body.append(h3('What keeps getting pushed'));
      for (const t of f.postponed.slice(0, 4)) body.append(p(t.text));
    }
    if (f.skipReasons.length) {
      body.append(h3('Why sessions got skipped'));
      for (const r of f.skipReasons.slice(0, 3)) body.append(p(r.text));
    }
    if (f.rescues.length) {
      body.append(h3('Reschedules that saved deadlines'),
        p(`${f.rescues.length} task${f.rescues.length === 1 ? ' was' : 's were'} rescheduled and still made the deadline — moving work early is doing its job.`));
    }

    body.append(h3('What Solstice will change next week'));
    const next = changes(report);
    if (next.length) for (const c of next) body.append(p(c.text));
    else body.append(p('Nothing to change yet — this period did not produce findings solid enough to act on.'));

    if (report.evidenceState.thin) {
      body.append(el('div', {
        class: 'ins-row',
        style: 'margin-top:16px;line-height:1.5'
      }, report.evidenceState.message));
    }

    const rangeLabel = U.fmtDayMed ? `${U.fmtDayMed(from)} – ${U.fmtDayMed(today)}` : `${from} – ${today}`;
    let m;
    const content = el('div', null,
      el('div', { class: 'modal-head' },
        el('h2', null, 'Weekly review'),
        el('div', { class: 'prop-sub' }, rangeLabel)),
      body,
      el('div', { class: 'modal-foot' },
        el('button', {
          class: 'btn primary', type: 'button', style: 'min-height:44px',
          onclick: () => m.close()
        }, 'Done')));

    m = UI.openModal(content);
    return m;
  }

  return {
    build, changes, open,
    confidence, MIN_ACTUALS, MIN_BUCKET, WEEKS_FOR_PATTERN
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["WeeklyReview"] = WeeklyReview; }

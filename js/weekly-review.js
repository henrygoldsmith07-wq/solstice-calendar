'use strict';
/* ------------------------------------------------------------------ *
 * Weekly Review — turns the learning system into visible value.
 *
 * At the end of each week this summarizes what actually happened —
 * tasks completed, planned vs actual work, repeated postponements,
 * estimation error, which task kinds ran long, reliable hours, overload
 * patterns, skip reasons, and repairs that rescued deadlines — and then
 * states, in coaching language, what Solstice will change next week.
 *
 * Evidence discipline (a tested product principle):
 *   • only genuine actualMin values measure effort; allocation is never
 *     treated as work done;
 *   • weak evidence is labelled as such — no claim is louder than its
 *     sample;
 *   • recommendations resting on thin evidence say they are provisional.
 *
 * Read-only over Store/Learning/Calibration apart from one syncState row
 * marking the last reviewed week.
 * ------------------------------------------------------------------ */
const WeeklyReview = (() => {

  const MIN_PATTERN = 3;

  function evidence(n) {
    if (globalThis.Explain) return Explain.evidence(n);
    n = +n || 0;
    return n >= 30 ? 'strong' : n >= 8 ? 'moderate' : 'limited';
  }
  function evidencePhrase(n) {
    if (globalThis.Explain) return Explain.evidencePhrase(n);
    n = Math.max(0, Math.round(+n || 0));
    return n === 0 ? 'there is no logged evidence yet'
      : n < 8 ? `the evidence is still limited — ${n} logged session${n === 1 ? '' : 's'} so far`
        : `based on ${n} logged sessions so far`;
  }

  /* ---------------- period ---------------- */

  function lastSevenDays(toYmd) {
    const to = toYmd || U.today();
    return { from: U.addDays(to, -6), to };
  }

  function outcomesIn(from, to) {
    return (Store.outcomes() || []).filter(o => {
      const when = o.completedAt ? new Date(o.completedAt) : null;
      if (!when) return false;
      const ymd = U.ymdOf(when);
      return ymd >= from && ymd <= to;
    });
  }

  /* ---------------- analysis ---------------- */

  function analyze(fromYmd, toYmd) {
    const period = lastSevenDays(toYmd);
    const from = fromYmd || period.from;
    const to = toYmd || period.to;
    const rows = outcomesIn(from, to);
    const insights = [];
    const changes = [];
    const stats = {
      completed: rows.length,
      genuineActuals: rows.filter(o => Number.isFinite(+o.actualMin) && +o.actualMin > 0).length,
      loggedEffortMin: rows.reduce((n, o) =>
        n + (Number.isFinite(+o.actualMin) && +o.actualMin > 0 ? +o.actualMin : 0), 0)
    };

    /* 1. tasks completed */
    if (rows.length) {
      const effortNote = stats.genuineActuals
        ? ` That includes ${U.fmtDur(stats.loggedEffortMin)} of genuinely logged effort.`
        : ' No durations were logged, so total effort is unknown.';
      insights.push({
        id: 'completed', title: 'What you finished',
        body: `You completed ${rows.length} task${rows.length === 1 ? '' : 's'} between ${U.fmtDayShort(from)} and ${U.fmtDayShort(to)}.${effortNote}`,
        confidence: evidence(rows.length), n: rows.length
      });
    }

    /* 2. planned vs actual (genuine actuals only) */
    const actuals = rows.filter(o => Number.isFinite(+o.actualMin) && +o.actualMin > 0 && +o.plannedMin > 0);
    stats.plannedVsActual = actuals.length ? {
      n: actuals.length,
      plannedMin: actuals.reduce((n, o) => n + +o.plannedMin, 0),
      actualMin: actuals.reduce((n, o) => n + +o.actualMin, 0)
    } : null;
    if (stats.plannedVsActual && stats.plannedVsActual.n >= 1) {
      const a = stats.plannedVsActual;
      const diff = a.actualMin - a.plannedMin;
      const dir = Math.abs(diff) < 10 ? 'matched your estimates closely' :
        diff > 0 ? `ran ${U.fmtDur(diff)} longer than planned in total` :
          `finished ${U.fmtDur(-diff)} sooner than planned in total`;
      insights.push({
        id: 'planned-vs-actual', title: 'Planned vs actual',
        body: `Your logged work ${dir}. ${cap(evidencePhrase(a.n))}.`,
        confidence: evidence(a.n), n: a.n
      });
    }

    /* 3. repeatedly postponed */
    const postponed = rows.filter(o => (+o.reschedules || 0) >= 2);
    stats.postponed = postponed.map(o => ({ title: o.title, reschedules: +o.reschedules || 0 }));
    if (postponed.length) {
      const names = postponed.slice(0, 3).map(o => o.title).join(', ');
      insights.push({
        id: 'postponed', title: 'Kept getting pushed back',
        body: `${names}${postponed.length > 3 ? ` and ${postponed.length - 3} more` : ''} moved at least twice before getting done. Solstice treats rescheduled work as higher priority when it re-plans.`,
        confidence: evidence(postponed.length), n: postponed.length
      });
    }

    /* 4/5. estimation error — overall and per kind */
    if (actuals.length) {
      const avgRatio = actuals.reduce((n, o) => n + (+o.actualMin / +o.plannedMin), 0) / actuals.length;
      const pctErr = Math.round((avgRatio - 1) * 100);
      stats.estimationError = { n: actuals.length, pctErr };
      insights.push({
        id: 'estimation', title: 'Estimation accuracy',
        body: Math.abs(pctErr) < 8
          ? `Your estimates were close to reality this week — about ${Math.abs(pctErr)}% off on average. ${cap(evidencePhrase(actuals.length))}.`
          : `Your tasks took about ${Math.abs(pctErr)}% ${pctErr > 0 ? 'longer' : 'less time'} than you estimated. ${cap(evidencePhrase(actuals.length))}.`,
        confidence: evidence(actuals.length), n: actuals.length
      });

      /* worst kind of task (project first, then title prefix) */
      const byKind = new Map();
      for (const o of actuals) {
        const kind = (o.project || '').trim() || String(o.title || '').split(' ').slice(0, 2).join(' ');
        const a = byKind.get(kind) || { n: 0, planned: 0, actual: 0 };
        a.n++; a.planned += +o.plannedMin; a.actual += +o.actualMin;
        byKind.set(kind, a);
      }
      const worst = [...byKind.entries()]
        .filter(([, a]) => a.n >= MIN_PATTERN && a.planned > 0)
        .map(([kind, a]) => ({ kind, n: a.n, ratio: a.actual / a.planned }))
        .sort((a, b) => b.ratio - a.ratio)[0];
      if (worst && worst.ratio > 1.1) {
        const mins = Math.round((worst.ratio - 1) * 100);
        insights.push({
          id: 'worst-kind', title: `${worst.kind} ran long`,
          body: `Your ${worst.kind} tasks took about ${mins}% longer than you expected this week (${worst.n} of them). ${cap(evidencePhrase(worst.n))}.`,
          confidence: evidence(worst.n), n: worst.n
        });
        changes.push({
          title: `Reserve longer blocks for ${worst.kind}`,
          body: `You consistently underestimated ${worst.kind} by about ${mins}%. Next week Solstice will reserve slightly longer blocks for ${worst.kind}.`,
          confidence: evidence(worst.n), n: worst.n
        });
      }
    }

    /* 6. productive time-of-day patterns */
    const hourAgg = new Map();
    for (const o of rows) {
      for (const b of (o.blocks || [])) {
        const h = b.hour0 != null ? +b.hour0 : Math.floor((+b.start || 0) / 60);
        if (!Number.isFinite(h)) continue;
        const a = hourAgg.get(h) || { n: 0, ok: 0 };
        a.n++;
        if (o.completed !== false && !b.moved) a.ok++;
        hourAgg.set(h, a);
      }
    }
    const hours = [...hourAgg.entries()].filter(([, a]) => a.n >= MIN_PATTERN);
    if (hours.length) {
      const best = hours.map(([h, a]) => ({ h, rate: a.ok / a.n, n: a.n })).sort((a, b) => b.rate - a.rate)[0];
      const worst = hours.map(([h, a]) => ({ h, rate: a.ok / a.n, n: a.n })).sort((a, b) => a.rate - b.rate)[0];
      if (best && best.rate >= 0.7) {
        const label = `${String(best.h).padStart(2, '0')}:00–${String((best.h + 2) % 24).padStart(2, '0')}:00`;
        insights.push({
          id: 'best-hours', title: 'Your most reliable hours',
          body: `Planned blocks around ${label} were completed far more reliably than the rest of the day (${Math.round(best.rate * 100)}% finished as planned). ${cap(evidencePhrase(best.n))}.`,
          confidence: evidence(best.n), n: best.n
        });
        if (best.n >= MIN_PATTERN) {
          changes.push({
            title: `Prefer the ${label} window`,
            body: `Your ${label} blocks were completed far more reliably than late-evening ones. Solstice will prefer that window when possible.`,
            confidence: evidence(best.n), n: best.n
          });
        }
      }
      if (worst && worst.rate <= 0.5 && (!best || worst.h !== best.h)) {
        insights.push({
          id: 'worst-hours', title: 'Hours that rarely worked out',
          body: `Blocks around ${String(worst.h).padStart(2, '0')}:00 were often moved or missed (${Math.round(worst.rate * 100)}% finished as planned). ${cap(evidencePhrase(worst.n))}.`,
          confidence: evidence(worst.n), n: worst.n
        });
      }
    }

    /* 7. consistently overloaded days */
    const dayAgg = new Map();
    for (const o of rows) {
      for (const b of (o.blocks || [])) {
        if (!b.date) continue;
        const d = dayAgg.get(b.date) || { n: 0, moved: 0 };
        d.n++; if (b.moved) d.moved++;
        dayAgg.set(b.date, d);
      }
    }
    const overloaded = [...dayAgg.entries()].filter(([, d]) => d.n >= 4 && d.moved / d.n >= 0.5);
    stats.overloadedDays = overloaded.map(([date]) => date);
    if (overloaded.length >= 1) {
      const dowNames = overloaded.map(([date]) => U.DOWS[U.dowOf(date)]).join(' and ');
      insights.push({
        id: 'overload', title: 'Days that got overloaded',
        body: `${dowNames} ended up with several planned blocks and about half of them moved or slipped. Solstice watches for this pattern when it fills your week.`,
        confidence: evidence(overloaded.length), n: overloaded.length
      });
      if (overloaded.length >= MIN_PATTERN) {
        changes.push({
          title: 'Stop over-filling that day',
          body: `${dowNames} kept coming up overloaded. Solstice will stop filling those days above your observed reliable capacity.`,
          confidence: evidence(overloaded.length), n: overloaded.length
        });
      }
    }

    /* 8. skip reasons */
    const skipped = Store.tasks().filter(t => t.skipReason && t.lastSkippedAt &&
      U.ymdOf(new Date(t.lastSkippedAt)) >= from && U.ymdOf(new Date(t.lastSkippedAt)) <= to);
    stats.skips = skipped.map(t => ({ title: t.title, reason: t.skipReason }));
    if (skipped.length) {
      const reasons = {};
      for (const t of skipped) reasons[t.skipReason] = (reasons[t.skipReason] || 0) + 1;
      const top = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0];
      insights.push({
        id: 'skips', title: 'Why sessions were skipped',
        body: `${skipped.length} session${skipped.length === 1 ? ' was' : 's were'} skipped this week, most often because of “${top[0]}”. Solstice keeps those reasons so replanning can make room instead of repeating the skip.`,
        confidence: evidence(skipped.length), n: skipped.length
      });
    }

    /* 9. repairs that rescued deadlines */
    let rescued = 0, rescueEvidence = null;
    try {
      if (globalThis.Calibration && Calibration.repairStats) {
        const rs = Calibration.repairStats();
        if (rs && typeof rs === 'object') rescued = +(rs.applied ?? rs.accepted ?? 0) || 0;
        rescueEvidence = rs;
      }
    } catch (e) { rescueEvidence = null; }
    stats.repairs = { rescued, hasEvidence: rescueEvidence != null };
    if (rescued > 0) {
      insights.push({
        id: 'repairs', title: 'Repairs that saved deadlines',
        body: `${rescued} scheduled repair${rescued === 1 ? ' was' : 's were'} applied and kept the plan achievable without you rebuilding it by hand.`,
        confidence: evidence(rescued), n: rescued
      });
    }

    /* honest tail: when evidence is limited, say so once, clearly */
    if (rows.length && rows.length < MIN_PATTERN) {
      insights.push({
        id: 'thin', title: 'Still early',
        body: `Only ${rows.length} task${rows.length === 1 ? '' : 's'} finished this week — too little evidence for strong conclusions. The notes above are early signs, not patterns.`,
        confidence: 'limited', n: rows.length
      });
    }

    if (!changes.length && rows.length) {
      changes.push({
        title: 'Keep going',
        body: 'Nothing in this week calls for a change to how Solstice plans. It will keep measuring and adjust when a pattern is clear.',
        confidence: evidence(rows.length), n: rows.length
      });
    }

    return { period: { from, to }, stats, insights, changes };
  }

  const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

  /* ---------------- year in dots (Life Dots) ------------------------- */

  /* One dot per day of the current year, filled on days with a completed
     block. 7 rows (Mon–Sun) read as columns of weeks. */
  function yearCard() {
    const today = U.today();
    const year = +today.slice(0, 4);
    const active = new Set();
    for (const t of Store.tasks()) for (const b of (t.blocks || [])) if (b.done && b.date) active.add(b.date);
    const start = `${year}-01-01`, end = `${year}-12-31`;
    let d = U.addDays(start, -((U.dowOf(start) + 6) % 7));
    const cells = [];
    let activeCount = 0;
    for (let guard = 0; d <= end && guard < 380; guard++) {
      const on = active.has(d);
      if (on) activeCount++;
      cells.push(`<i class="${on ? 'on' : d > today ? 'future' : ''}" title="${d}"></i>`);
      d = U.addDays(d, 1);
    }
    const card = U.el('div', { class: 'wr-year' });
    card.append(U.el('h3', null, `${year} in dots`));
    card.append(U.el('div', { class: 'yr-dots', html: cells.join('') }));
    card.append(U.el('p', { class: 'yr-note' }, activeCount
      ? `${activeCount} active day${activeCount === 1 ? '' : 's'} this year`
      : 'No completed sessions yet this year'));
    return card;
  }

  /* ---------------- render ---------------- */

  function open() {
    let cursorTo = U.today();
    const modal = UI.openModal(U.el('div', { class: 'wr-wrap' }));
    const render = () => {
      const wrap = modal.modal.querySelector('.wr-wrap');
      wrap.replaceChildren();
      const r = analyze(U.addDays(cursorTo, -6), cursorTo);
      wrap.append(U.el('h2', { class: 'wr-title' }, 'Weekly Review'));
      wrap.append(U.el('p', { class: 'wr-period' },
        `${U.fmtDayShort(r.period.from)} – ${U.fmtDayShort(r.period.to)}`));

      const nav = U.el('div', { class: 'wr-nav' });
      const prev = U.el('button', { class: 'btn ghost' }, '← Previous week');
      prev.addEventListener('click', () => { cursorTo = U.addDays(cursorTo, -7); render(); });
      const next = U.el('button', { class: 'btn ghost' }, 'Next week →');
      next.disabled = cursorTo >= U.today();
      next.addEventListener('click', () => {
        cursorTo = U.addDays(cursorTo, 7);
        if (cursorTo > U.today()) cursorTo = U.today();
        render();
      });
      nav.append(prev, next);
      wrap.append(nav);

      if (!r.insights.length && !r.changes.length) {
        wrap.append(U.el('p', { class: 'wr-empty' },
          'No logged sessions yet. Finish a few sessions and Solstice will have something to say.'));
      }
      for (const ins of r.insights) {
        const card = U.el('div', { class: 'wr-insight' });
        card.append(U.el('h3', null, ins.title));
        card.append(U.el('p', null, ins.body));
        if (ins.confidence === 'limited') {
          card.append(U.el('small', { class: 'wr-conf limited' }, 'early sign — limited evidence'));
        }
        wrap.append(card);
      }
      if (r.changes.length) {
        wrap.append(U.el('h3', { class: 'wr-changes-title' }, 'What Solstice will change next week'));
        for (const ch of r.changes) {
          const card = U.el('div', { class: 'wr-change' });
          card.append(U.el('strong', null, ch.title + '. '));
          card.append(U.el('span', null, ch.body));
          if (ch.confidence === 'limited') {
            card.append(U.el('small', { class: 'wr-conf limited' }, 'provisional — limited evidence'));
          }
          wrap.append(card);
        }
      }

      wrap.append(yearCard());

      wrap.append(U.el('div', { class: 'wr-nav' },
        U.el('button', { class: 'btn primary', onclick: () => modal.close() }, 'Done')));
    };
    render();
    try { Store.setSyncRow('weekly:lastReviewed', U.isoWeek(U.today())); } catch (e) { /* best effort */ }
    return modal;
  }

  function shouldPrompt(nowYmd) {
    try {
      const now = nowYmd || U.today();
      const last = Store.getSyncRow('weekly:lastReviewed');
      if (last === U.isoWeek(now)) return false;
      /* late afternoon or later on the user's week-start day, or any time
         once the week is more than half gone and unreviewed */
      const minutes = U.nowMin();
      const ws = Store.settings().weekStart || 0;
      const isWeekStart = U.dowOf(now) === ws;
      return (isWeekStart && minutes >= 16 * 60) || U.dowOf(now) === (ws + 3) % 7;
    } catch (e) { return false; }
  }

  return { analyze, open, shouldPrompt, lastSevenDays, outcomesIn };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["WeeklyReview"] = WeeklyReview; }

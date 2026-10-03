'use strict';
/* ------------------------------------------------------------------ *
 * Explain — the plain-English translation layer. Everything Solstice
 * learns gets turned into sentences a person can act on, and every
 * sentence is honest about how much evidence stands behind it.
 *
 * Two hard rules:
 *   • MEASUREMENT INTEGRITY — duration claims use only genuine actualMin
 *     (user-reported or Start-timer measured). Scheduled/placed minutes
 *     are allocation and never appear as effort.
 *   • HONEST UNCERTAINTY — hedging words ("usually", "often", "in the
 *     few sessions so far") track real sample counts. A thin profile is
 *     never dressed up as a strong finding. This module also never
 *     borrows internal modelling vocabulary ("duration multiplier",
 *     "reliability score", "penalty", …) and never calls an
 *     uncalibrated estimate a probability.
 *
 * Pure: plain data in, strings/objects out. No DOM, no Store.
 * ------------------------------------------------------------------ */
const Explain = (() => {

  const MIN_ACTUALS = (globalThis.Learning && Learning.MIN_ACTUALS) || 3;
  const MIN_BUCKET = (globalThis.Learning && Learning.MIN_BUCKET) || 5;

  /* Evidence bands. Every word that claims frequency maps through these,
     so wording can never outrun the samples behind it. */
  const STRONG_N = 12;
  const MODERATE_N = 7;

  function confidence(n) {
    if (n >= STRONG_N) return 'strong';
    if (n >= MODERATE_N) return 'moderate';
    return 'limited';
  }

  /* frequency words — weaker as evidence thins */
  const FREQ = {
    strong: 'usually',
    moderate: 'often',
    limited: 'in the few sessions so far',
    thin: 'in the one session so far'
  };
  const freqFor = n => FREQ[confidence(n)] || FREQ.thin;

  /* true genuine actuals only: actualMin>0 and plannedMin>0 (Learning's
     bar). placedMin is allocation and never enters a duration claim. */
  function genuineActuals(outcomes) {
    return (outcomes || []).filter(o => o
      && Number.isFinite(+o.actualMin) && +o.actualMin > 0 && +o.plannedMin > 0);
  }

  const pctOf = factor => Math.round(Math.abs((factor || 1) - 1) * 100);

  /* "Your tasks usually take…" / "Your tasks, in the few sessions so far, take…" */
  const takeSentence = (subject, n, rest) => {
    const freq = freqFor(n);
    return (freq === 'usually' || freq === 'often')
      ? `${subject} ${freq} ${rest}`
      : `${subject}, ${freq}, ${rest}`;
  };

  /* ---------------- duration(profile, key) ----------------
     null when evidence is thin; the frequency word tracks the sample. */
  function duration(profile, key) {
    const P = profile || {};
    if (key != null && key !== '') {
      const row = P.byKey instanceof Map ? P.byKey.get(key)
        : P.byKey ? P.byKey[key] : null;
      if (!row || !(row.n >= MIN_ACTUALS) || !Number.isFinite(+row.factor)) return null;
      const pct = pctOf(row.factor);
      if (!pct) return `Your estimates for ${key} have been close to reality in the ${row.n} sessions with real timing.`;
      return takeSentence(`Your ${key} tasks`, row.n,
        `take about ${pct}% ${row.factor > 1 ? 'longer' : 'faster'} than you estimate.`);
    }
    const n = +P.genuineActuals || 0;
    if (n < MIN_ACTUALS || !Number.isFinite(+P.factor)) return null;
    const pct = pctOf(P.factor);
    if (!pct) return 'Your estimates have been close to reality in the sessions you have logged.';
    return takeSentence('Your tasks', n,
      `take about ${pct}% ${P.factor < 1 ? 'faster' : 'longer'} than you estimate.`);
  }

  /* ---------------- reliability(profile, { hour, dow }) ----------------
     Evidence behind a reliability number lives in reliabilityEvidence
     ({ n, success }); plain 0..1 reliability maps carry no counts and are
     deliberately never claimed. */
  function evidenceFor(P, scope, key) {
    const ev = P && P.reliabilityEvidence;
    if (!ev || !ev[scope]) return null;
    const e = ev[scope] instanceof Map ? ev[scope].get(key) : null;
    return e && e.n > 0 ? e : null;
  }

  function reliability(profile, opts = {}) {
    const P = profile || {};
    const scope = opts.dow != null ? 'dow' : opts.hour != null ? 'hour' : null;
    if (!scope) return null;
    const key = scope === 'dow' ? +opts.dow : +opts.hour;
    if (!Number.isInteger(key) || key < 0 || key > (scope === 'dow' ? 6 : 23)) return null;
    const e = evidenceFor(P, scope, key);
    if (!e) return null;
    const rate = e.success / e.n;
    const conf = confidence(e.n);
    const when = scope === 'dow'
      ? (globalThis.U && U.DOWS ? U.DOWS[key] : 'that weekday')
      : (globalThis.U && U.fmtTime ? U.fmtTime(key * 60) : `${key}:00`);

    if (conf === 'limited') {
      return rate >= 0.5
        ? `Sessions around ${when} have gone smoothly so far, but with only ${e.n} of them the evidence is still limited.`
        : `A few sessions around ${when} have slipped so far, but it is too early to call that a pattern.`;
    }
    if (conf === 'moderate') {
      return rate >= 0.6
        ? `You often complete work scheduled around ${when}, but the evidence is still limited (${e.n} sessions).`
        : `Work scheduled around ${when} has often had to move (${e.n} sessions), so treat that time as shaky.`;
    }
    return rate >= 0.6
      ? `Work scheduled around ${when} reliably gets done — ${e.n} sessions say that time works for you.`
      : `Work scheduled around ${when} gets moved or missed more often than not (${e.n} sessions).`;
  }

  /* ---------------- density(profile, outcomes?) ----------------
     Learning leaves densitySensitivity at exactly 0.5 when fewer than
     MIN_BUCKET days were grouped OR when day loads do not vary (the
     slope is undefined and falls back), so 0.5 must never be read as a
     finding. When the caller passes the outcome rows we verify day
     coverage and load variation directly; otherwise a claim is made
     only if the value provably moved off the untouched default. */
  function density(profile, outcomes) {
    const P = profile || {};
    const d = +P.densitySensitivity;
    if (!Number.isFinite(d)) return null;

    let dayCount = null, loadsVary = null;
    if (Array.isArray(outcomes)) {
      const days = new Map();
      for (const o of outcomes) for (const b of (o && o.blocks) || []) {
        if (!b || !b.date) continue;
        const set = days.get(b.date) || new Set();
        set.add(String(o.taskId || o.title || ''));
        days.set(b.date, set);
      }
      const loads = [...days.values()].map(s => s.size);
      dayCount = days.size;
      loadsVary = loads.length > 1 && Math.max(...loads) > Math.min(...loads);
    }
    const fitted = dayCount != null
      ? (dayCount >= MIN_BUCKET && loadsVary === true)
      : d !== 0.5;
    if (!fitted) return null;

    if (d >= 0.25) {
      return dayCount < MIN_BUCKET * 2
        ? 'On the fuller days so far, more work got moved than expected.'
        : 'Days with several commitments tend to leave less usable study time than expected — the fuller the day, the more gets moved.';
    }
    if (d <= 0.08) {
      return 'Packed days have not thrown you off so far — work still gets done even when the day is full.';
    }
    return null;
  }

  /* ---------------- overruns(profile) ---------------- */
  function overruns(profile) {
    const P = profile || {};
    const rows = Array.isArray(P.overrunPatterns) ? P.overrunPatterns : [];
    const out = [];
    for (const r of rows) {
      if (!r || !r.key) continue;
      const n = +r.n || 0, miss = +r.miss || 0, over = +r.over || 0;
      if (n < 2) continue;
      if (miss > over) {
        out.push(`${r.key} keeps getting pushed or skipped — ${miss} of the ${n} recent ${r.key} sessions were moved or not finished.`);
      } else {
        out.push(`${r.key} runs long — ${over} of the ${n} recent ${r.key} sessions went past what was planned.`);
      }
    }
    return out;
  }

  /* ---------------- notes(profile, outcomes) ----------------
     Every learned recommendation answers three questions:
       what    — what Solstice noticed
       changed — what changed in how Solstice plans for you
       why     — why you should care
     Each note names the samples behind it; weak signals are simply not
     turned into recommendations. */
  function notes(profile, outcomes) {
    const P = profile || {};
    const rows = (outcomes || []).filter(Boolean);
    const out = [];
    const genuine = genuineActuals(rows);

    for (const [key, row] of (P.byKey instanceof Map ? P.byKey : [])) {
      if (!row || !(row.n >= MIN_ACTUALS)) continue;
      const pct = pctOf(row.factor);
      if (!pct) continue;
      const longer = row.factor > 1;
      out.push({
        what: `Your ${key} tasks, ${freqFor(row.n)}, ran about ${pct}% ${longer ? 'over' : 'under'} your estimate.`,
        changed: `Solstice now ${longer ? 'plans longer blocks' : 'keeps blocks lean'} for ${key} tasks — without ever shrinking a block below the time you asked for.`,
        why: longer
          ? 'The plan stops promising more than the day can hold, so something else is not quietly pushed aside.'
          : 'Your schedule stops over-reserving time you usually do not need, leaving more room for the rest of the week.'
      });
    }

    /* reliable and shakier hours, from real hour evidence */
    const hourEv = (P.reliabilityEvidence && P.reliabilityEvidence.hour instanceof Map)
      ? [...P.reliabilityEvidence.hour.entries()] : [];
    const fmtH = h => (globalThis.U && U.fmtTime ? U.fmtTime(h * 60) : `${h}:00`);
    const good = hourEv.filter(([, e]) => e.n >= MIN_BUCKET && e.success / e.n >= 0.6);
    const bad = hourEv.filter(([, e]) => e.n >= MIN_BUCKET && e.success / e.n < 0.5);
    if (good.length) {
      const best = good.sort((a, b) => (b[1].success / b[1].n) - (a[1].success / a[1].n))[0];
      out.push({
        what: `Work you schedule around ${fmtH(best[0])} almost always holds its place (${best[1].n} sessions).`,
        changed: `Solstice now prefers ${fmtH(best[0])} windows for work that cannot afford to slip.`,
        why: 'Reliable blocks are the ones deadlines should lean on.'
      });
    }
    if (bad.length) {
      const worst = bad.sort((a, b) => (a[1].success / a[1].n) - (b[1].success / b[1].n))[0];
      out.push({
        what: `Sessions around ${fmtH(worst[0])} get moved or missed more often than not (${worst[1].n} sessions).`,
        changed: `Solstice now treats ${fmtH(worst[0])} as a shakier window and stops counting on it for deadline-critical work.`,
        why: 'A plan that leans on the shakiest hour of your day is a plan that slips.'
      });
    }

    if (P.prefChunk) {
      out.push({
        what: `You complete ${P.prefChunk}-minute blocks more consistently than other lengths.`,
        changed: `Solstice now splits long tasks into blocks of about ${P.prefChunk} minutes where the task allows it.`,
        why: 'Blocks you actually finish beat long stretches that get abandoned.'
      });
    }

    if (Array.isArray(P.overrunPatterns) && P.overrunPatterns.length) {
      const r = P.overrunPatterns[0];
      const sentence = overruns(P)[0];
      if (sentence) out.push({
        what: sentence,
        changed: `Solstice now gives ${r.key} more room up front instead of discovering the overrun mid-session.`,
        why: 'Overrun time is stolen from whatever was planned next, so padding the source beats patching the fallout.'
      });
    }

    if (rows.length >= MIN_ACTUALS && !genuine.length) {
      out.push({
        what: `None of your ${rows.length} logged sessions include a real measured or reported time yet.`,
        changed: 'Solstice is planning from your own estimates and scheduled lengths only, and saying so.',
        why: 'Without real timing there is nothing to learn from yet — reporting how long a session really took is what starts the coaching.'
      });
    }
    return out;
  }

  return {
    duration, reliability, density, overruns, notes,
    confidence, MIN_ACTUALS, MIN_BUCKET, STRONG_N, MODERATE_N
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Explain"] = Explain; }

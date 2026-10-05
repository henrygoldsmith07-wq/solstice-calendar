'use strict';
/* ------------------------------------------------------------------ *
 * Explain — translate learned numbers into plain English.
 *
 * Solstice learns behavioural signals (js/learning.js) and reports a
 * robustness index. None of those words mean anything to a person, so
 * this module is the translation layer: every learned value becomes
 * "what did Solstice notice, what changed, why should I care", and
 * every sentence carries its own evidence strength — weak evidence is
 * never dressed up as strong (a core product principle).
 *
 * Pure: no DOM, no Store. Used by Today, the plan-status disclosure and
 * the Weekly Review.
 * ------------------------------------------------------------------ */
const Explain = (() => {

  function evidence(n) {
    n = +n || 0;
    return n >= 30 ? 'strong' : n >= 8 ? 'moderate' : 'limited';
  }

  function evidencePhrase(n) {
    n = Math.max(0, Math.round(+n || 0));
    const e = evidence(n);
    if (e === 'strong') return `${n} logged sessions back this up`;
    if (e === 'moderate') return `based on ${n} logged sessions so far`;
    return n === 0 ? 'there is no logged evidence yet'
      : `the evidence is still limited — ${n} logged session${n === 1 ? '' : 's'} so far`;
  }

  function pct(x, digits = 0) {
    const v = +x;
    if (!Number.isFinite(v)) return '—';
    return `${(v * 100).toFixed(digits)}%`;
  }

  const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

  /* "Your Biology tasks usually take about 20% longer than you estimate." */
  function durationSentence(factor, n, what = 'Your tasks') {
    const f = +factor;
    if (!Number.isFinite(f)) return '';
    if (Math.abs(f - 1) < 0.05)
      return `${what} usually take about as long as you estimate. ${cap(evidencePhrase(n))}.`;
    const over = f > 1;
    const amount = Math.round(Math.abs(f - 1) * 100);
    return `${what} usually take about ${amount}% ${over ? 'longer' : 'less time'} than you estimate. ${cap(evidencePhrase(n))}.`;
  }

  /* "You often complete study blocks at this time, but the evidence is still limited." */
  function reliabilitySentence(rel, n, whenPhrase = 'at this time') {
    const r = +rel;
    if (!Number.isFinite(r)) return '';
    const freq = r >= 0.8 ? 'You usually complete' : r >= 0.55 ? 'You often complete' : 'You rarely complete';
    const tail = evidence(n) === 'limited' ? `but ${evidencePhrase(n)}` : `— ${evidencePhrase(n)}`;
    return `${freq} planned blocks ${whenPhrase}, ${tail}.`;
  }

  /* "Days with several meetings tend to leave less usable study time than expected." */
  function densitySentence(sensitivity, n) {
    const s = +sensitivity;
    if (!Number.isFinite(s)) return '';
    const strength = s >= 0.6 ? 'clearly' : s >= 0.3 ? 'tend to' : 'slightly';
    return `Days with several meetings ${strength} leave less usable study time than expected. ${cap(evidencePhrase(n))}.`;
  }

  /* What Solstice noticed about durations overall. */
  function durationInsight(P) {
    if (!P) return null;
    const n = +P.genuineActuals || 0;
    if (n === 0) return null;
    return {
      id: 'duration', title: 'How long things really take',
      body: durationSentence(P.factor, n),
      confidence: evidence(n), n
    };
  }

  /* Per-key (project / title) duration learnings, strongest first. */
  function keyInsights(P, limit = 3) {
    if (!P || !P.byKey) return [];
    const rows = [];
    for (const [key, v] of P.byKey) {
      if (!v || v.n < 3) continue;
      if (Math.abs(v.factor - 1) < 0.08) continue;
      rows.push({
        id: 'key:' + key, title: String(key),
        body: durationSentence(v.factor, v.n, `${key} tasks`),
        confidence: evidence(v.n), n: v.n, magnitude: Math.abs(v.factor - 1)
      });
    }
    rows.sort((a, b) => b.magnitude - a.magnitude || b.n - a.n);
    return rows.slice(0, limit).map(({ magnitude, ...rest }) => rest);
  }

  /* Best / worst hour of day for reliability. */
  function hourInsights(P) {
    if (!P || !P.hourReliability || !P.hourReliability.size) return [];
    const ev = (P.reliabilityEvidence && P.reliabilityEvidence.hour) || new Map();
    const nFor = h => (ev.get(h) != null ? (+ev.get(h).total || ev.get(h).n || 0) : 0);
    let best = null, worst = null;
    for (const [h, v] of P.hourReliability) {
      const n = nFor(h);
      if (n < 3) continue;
      if (!best || v > best.v) best = { h, v, n };
      if (!worst || v < worst.v) worst = { h, v, n };
    }
    const out = [];
    const hourLabel = h => `${String(h).padStart(2, '0')}:00–${String((h + 2) % 24).padStart(2, '0')}:00`;
    if (best && best.v >= 0.7 && best.n >= 3) {
      out.push({
        id: 'hour-best', title: 'Your most reliable hours',
        body: reliabilitySentence(best.v, best.n, `around ${hourLabel(best.h)}`),
        confidence: evidence(best.n), n: best.n
      });
    }
    if (worst && worst.v <= 0.5 && worst.n >= 3 && (!best || worst.h !== best.h)) {
      out.push({
        id: 'hour-worst', title: 'Hours that rarely work out',
        body: reliabilitySentence(worst.v, worst.n, `around ${hourLabel(worst.h)}`),
        confidence: evidence(worst.n), n: worst.n
      });
    }
    return out;
  }

  function densityInsight(P) {
    if (!P) return null;
    const n = Math.max(0, Math.round(+P.n || 0));
    if (n < 8) return null;
    return {
      id: 'density', title: 'Busy days',
      body: densitySentence(P.densitySensitivity, n),
      confidence: evidence(n), n
    };
  }

  /* All learnings, best first, honest about evidence. */
  function profile(P) {
    const out = [];
    const dur = durationInsight(P);
    if (dur) out.push(dur);
    out.push(...keyInsights(P));
    out.push(...hourInsights(P));
    const dens = densityInsight(P);
    if (dens) out.push(dens);
    return out;
  }

  /* ------------------------------------------------------------------ *
   * §23 SAFETY VOICE — Robustness in the words a person would use.
   *
   * The index (0–100) is a real signal but nobody plans their week around a
   * percentage. These helpers translate the SAME authoritative numbers into
   * the questions people actually ask: "how much slack do I have?", "how much
   * trouble can this day take?", "which day is the fragile one?".
   *
   * Every figure here is read from the model that produced the score — never
   * recomputed, never estimated. A missing value yields no sentence at all
   * rather than a vague one, and the calibrated success range is only ever
   * described in the terms Ledger already agreed on (see robustnessBand).
   * ------------------------------------------------------------------ */

  /* One word for the band. Chosen to match how the simulator already speaks
     ("Looks resilient" / "Worth protecting" / "Needs more room") so the app
     uses one vocabulary for one idea. */
  function bandWord(score) {
    const s = +score;
    if (!Number.isFinite(s)) return '';
    return s >= 90 ? 'Looks resilient'
      : s >= 76 ? 'Worth protecting'
      : s >= 55 ? 'Tight'
      : 'Needs more room';
  }

  /* How long a typical block is, used to express slack as "one 20-minute
     delay" rather than "42 minutes". Median-ish, and rounded to a size a
     person would recognise. */
  function typicalBlockMin(model) {
    const lens = [];
    for (const d of (model && model.days) || []) {
      const st = model.dayState && model.dayState[d];
      if (st && st.longestFree > 0) lens.push(st.longestFree);
    }
    if (!lens.length) return 0;
    lens.sort((a, b) => a - b);
    const m = lens[Math.floor(lens.length / 2)] || 0;
    return m >= 45 ? 30 : m >= 25 ? 20 : 15;
  }

  /* The single most useful sentence about the plan's headroom:
       "Today's plan can absorb about one 20-minute delay."
       "There is no room for a delay — the plan is over-committed."
     Uses only `bufferMin` from the authoritative model. */
  function absorbSentence(rb) {
    const buf = rb && rb.bufferMin;
    if (buf == null || !Number.isFinite(+buf)) return '';
    const m = Math.round(+buf);
    if (m <= 0) return 'There is no room for a delay — this plan is already over-committed.';
    const unit = typicalBlockMin(rb.model);
    if (!unit) return `There is about ${m} min of spare capacity.`;
    const n = Math.floor(m / unit);
    if (n <= 0) return `There is only ${m} min of spare capacity — not enough for a delay.`;
    const word = n === 1 ? 'one' : n === 2 ? 'two' : n === 3 ? 'three' : String(n);
    return `This plan can absorb about ${word} ${unit}-minute delay${n === 1 ? '' : 's'}.`;
  }

  /* "You have 42 min of buffer" / "You are 18 min over capacity". */
  function bufferPhrase(rb) {
    const buf = rb && rb.bufferMin;
    if (buf == null || !Number.isFinite(+buf)) return '';
    const m = Math.round(+buf);
    return m >= 0 ? `You have ${m} min of buffer` : `You are ${-m} min over capacity`;
  }

  /* The day most worth warning about, chosen from the SHARED day states:
     the day that is closest to full but still carries unscheduled work —
     i.e. where one slip has nowhere to go. Returns null when nothing is
     tight, so this never becomes noise. */
  function fragileDay(rb) {
    const model = rb && rb.model;
    const U = globalThis.U;
    if (!U || !model || !model.dayState || !model.days || !model.days.length) return null;
    const today = U.today();
    const rows = [];
    for (const d of model.days) {
      if (d < today) continue;                       // the past cannot be fragile
      const st = model.dayState[d];
      if (!st) continue;
      const spare = Math.max(0, st.reliable || 0);
      const stillAhead = Math.max(0, st.remainingClock || 0);
      if (!stillAhead) continue;                     // fully booked, nothing pending
      if (spare > 45) continue;                      // comfortable; stay quiet
      rows.push({ day: d, spare });
    }
    if (!rows.length) return null;
    rows.sort((a, b) => a.spare - b.spare || (a.day < b.day ? -1 : 1));
    const w = rows[0];
    return {
      date: w.day,
      spareMin: w.spare,
      text: `${U.fmtDayShort(w.day)} is fragile — only ${w.spare} min of spare capacity${w.spare === 0 ? '' : ' left'}.`
    };
  }

  /* Why the scheduler chose this placement, in a full sentence. The Scheduler
     already records a deterministic reason per block (deadline, learned
     duration, window, buffer policy); this only re-voices it, so the UI never
     needs its own second opinion about why work sits where it does. */
  function whySentence(reason) {
    const r = String(reason || '').trim();
    if (!r) return '';
    const parts = r.split('·').map(s => s.trim()).filter(Boolean);
    if (!parts.length) return '';
    const head = cap(parts[0]);
    const rest = parts.slice(1);
    if (!rest.length) return head + '.';
    const joined = rest.length > 1
      ? rest.slice(0, -1).join(', ') + ' and ' + rest[rest.length - 1]
      : rest[0];
    return `${head} — ${joined}.`;
  }

  return {
    evidence, evidencePhrase, pct, cap,
    durationSentence, reliabilitySentence, densitySentence,
    durationInsight, keyInsights, hourInsights, densityInsight, profile,
    /* §23 safety voice */
    bandWord, typicalBlockMin, absorbSentence, bufferPhrase, fragileDay, whySentence
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Explain"] = Explain; }

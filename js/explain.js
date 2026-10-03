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

  return {
    evidence, evidencePhrase, pct, cap,
    durationSentence, reliabilitySentence, densitySentence,
    durationInsight, keyInsights, hourInsights, densityInsight, profile
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Explain"] = Explain; }

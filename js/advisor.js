'use strict';
/* ------------------------------------------------------------------ *
 * Advisor — answers questions ABOUT the plan, deterministically.
 *
 * The brief for a "planning copilot" is really two different things:
 *
 *   1. "do this to my calendar"  → Assistant: LLM intent → resolved change
 *                                   records → preview → validated applyChanges.
 *   2. "tell me about my plan"   → THIS MODULE.
 *
 * The second kind needs no language model at all. Every question below is a
 * pure function of state the engine ALREADY computed: the authoritative
 * robustness model, the shared day capacities, the calibration summary, and
 * Recovery's validated repair proposals. So it runs:
 *
 *   • offline and local-first — a query about your week never leaves the
 *     device, which is strictly better than the privacy posture it replaces;
 *   • deterministically — the same plan yields the same answer, so it can be
 *     asserted in tests rather than hoped for;
 *   • grounded — the answer cites the numbers it used, and separates what was
 *     OBSERVED from what is RECOMMENDED, so a guess is never dressed as a
 *     fact.
 *
 * It proposes no changes of its own. Anything actionable comes from Recovery,
 * which is the only module allowed to emit change records, and those still
 * travel the ordinary preview → validate → applyChanges path.
 * ------------------------------------------------------------------ */
const Advisor = (() => {

  /* Pull the one authoritative view. Horizon matches what Today/Recovery use
     so the copilot can never answer about a different plan than the one on
     screen. */
  function view(days) {
    const horizon = days || Array.from({ length: 7 }, (_, i) => U.addDays(U.today(), i));
    const rb = Store.planRobustness(horizon);
    const status = Store.monitorStatus ? Store.monitorStatus() : null;
    return {
      rb,
      status,
      days: horizon,
      model: rb && rb.model,
      risks: (status && status.analysis && status.analysis.risks) || [],
      profile: (status && status.profile) || null
    };
  }

  /* "Is my week realistic?" -------------------------------------------------
     The headline answer is the robustness verdict; the detail is whether the
     plan is over-committed, which is a different question from "is it safe".
     Both are reported because a plan can be safe AND unrealistic. */
  function realism(v) {
    const rb = v.rb || {};
    const score = rb.score != null ? rb.score : 50;
    const band = Explain.bandWord(score);
    const facts = [];
    if (rb.bufferMin != null) {
      facts.push(Explain.bufferPhrase(rb) || '');
      if (rb.bufferMin < 0) {
        facts.push(`The plan asks for about ${rb.need} min but only ${rb.capacity} min of reliable capacity exist.`);
      }
    }
    const line = Explain.absorbSentence(rb);
    if (line) facts.push(line);
    const verdict = rb.bufferMin != null && rb.bufferMin < 0
      ? 'Not as it stands — the plan is over-committed.'
      : `Realistic, but ${String(band || 'worth watching').toLowerCase()}.`;
    return {
      kind: 'realism',
      answer: verdict,
      facts: facts.filter(Boolean),
      evidence: rb.probability != null && rb.calibrated
        ? `${rb.estimateLabel || 'Historical success estimate'}: about ${rb.probability}% on-time.`
        : `Robustness index ${score}/100 — an index, not a probability.`,
      suggestions: []
    };
  }

  /* "What is most likely to derail this week?" ------------------------------
     Ranked by how close a day already is to having nowhere to go, and by
     whether the monitor has already flagged it. Fragility first (the day has
     no slack), then concrete feasibility risks. */
  function derail(v) {
    const out = [];
    const frag = v.rb ? Explain.fragileDay(v.rb) : null;
    if (frag) {
      out.push({ rank: 1, text: `${U.fmtDayLong(frag.date)} — only ${frag.spareMin} min of spare capacity${frag.spareMin === 0 ? '' : ' left'}. A single slip there has nowhere to go.` });
    }
    /* the least reliable hours the user has actually demonstrated */
    const P = v.profile || (globalThis.Learning ? Learning.profile(Store.outcomes()) : null);
    if (P && P.hourReliability && P.hourReliability.size) {
      const ev = (P.reliabilityEvidence && P.reliabilityEvidence.hour) || new Map();
      const rows = [];
      for (const [h, v2] of P.hourReliability) {
        const n = (ev.get(h) && (ev.get(h).total || ev.get(h).n)) || 0;
        if (n >= 3) rows.push({ h, r: v2, n });
      }
      rows.sort((a, b) => a.r - b.r);
      if (rows.length && rows[0].r <= 0.6) {
        out.push({ rank: 2, text: `Work starting around ${String(rows[0].h).padStart(2, '0')}:00 gets rescheduled often — ${Math.round((1 - rows[0].r) * 100)}% of the time, from ${rows[0].n} past sessions.` });
      }
    }
    for (const r of (v.risks || []).slice(0, 2)) {
      const text = typeof r === 'string' ? r : (r.text || r.reason || r.kind || '');
      if (text) out.push({ rank: 3, text });
    }
    out.sort((a, b) => a.rank - b.rank);
    const items = out.slice(0, 3);
    return {
      kind: 'derail',
      answer: items.length ? 'Most likely to bite:' : 'Nothing looks fragile in the next week.',
      facts: items.map(i => i.text),
      evidence: 'Derived from spare capacity per day, your demonstrated reliability by hour, and forward feasibility.',
      suggestions: []
    };
  }

  /* "Why is Thursday fragile?" ----------------------------------------------
     Answers about one specific day from that day's shared state. */
  function fragileDay(v, day) {
    const ds = v.model && v.model.dayState && v.model.dayState[day];
    if (!ds) return null;
    const facts = [];
    facts.push(`${U.fmtDur(ds.reliable)} of realistic room is still open.`);
    if (ds.longestFree > 0) {
      facts.push(ds.freeSegmentCount > 1
        ? `It arrives as ${ds.freeSegmentCount} separate gaps; the longest is ${U.fmtDur(ds.longestFree)}.`
        : `It arrives as one block of ${U.fmtDur(ds.longestFree)}.`);
    }
    if (ds.fixedMin > 0) facts.push(`${U.fmtDur(ds.fixedMin)} of it goes to meetings.`);
    const taskBlocks = (v.model.tasks || []).filter(t => (t.blockDates || []).includes(day));
    if (taskBlocks.length) {
      facts.push(`${taskBlocks.length} task${taskBlocks.length === 1 ? '' : 's'} ${taskBlocks.length === 1 ? 'is' : 'are'} scheduled here.`);
    }
    return {
      kind: 'fragile',
      answer: `${U.fmtDayLong(day)} has little room to absorb anything.`,
      facts,
      evidence: 'From the shared day capacity the scheduler and monitor already use.',
      suggestions: []
    };
  }

  /* "Can I fit 5 hours of revision before Friday?" --------------------------
     Sums the free capacity that genuinely exists before the target date. This
     is honest about two things: room that is already spoken for, and room
     that is fragmented too finely to place a long block into. */
  function capacity(v, minutes, byDate) {
    const days = v.days.filter(d => !byDate || d <= byDate);
    let room = 0, longest = 0, frag = 0;
    for (const d of days) {
      const st = v.model && v.model.dayState && v.model.dayState[d];
      if (!st) continue;
      room += Math.max(0, st.usable || 0);
      longest = Math.max(longest, st.longestFree || 0);
      if ((st.freeSegmentCount || 0) > 1) frag++;
    }
    const want = Math.max(0, Math.round(minutes));
    const facts = [`About ${U.fmtDur(room)} of free capacity exists ${byDate ? 'by ' + U.fmtDayLong(byDate) : 'in the plan window'}.`];
    const fits = want > 0 && room >= want;
    if (frag) facts.push(`${frag} of those ${days.length} day${days.length === 1 ? '' : 's'} arrive fragmented rather than as one run.`);
    if (longest) facts.push(`The longest single gap is ${U.fmtDur(longest)}.`);
    return {
      kind: 'capacity',
      answer: !want ? 'Tell me how long you need and I will check.'
        : fits ? `Yes — ${U.fmtDur(want)} fits, with about ${U.fmtDur(room - want)} to spare.`
          : `Not comfortably — ${U.fmtDur(want)} does not fit into ${U.fmtDur(room)} of free capacity.`,
      facts,
      evidence: 'Free capacity summed from the shared day states, which already exclude meetings and placed work.',
      suggestions: fits ? [] : ['Moving something already scheduled, or adding a deadline, would create the room this needs.']
    };
  }

  /* "Which task am I most likely to underestimate?" -------------------------
     Straight from the calibration summary: only keys with enough genuine
     user-reported actuals are quoted, and the evidence count is always shown
     so the user can judge it. */
  function underestimation() {
    const s = Analytics.summarize(Store.outcomes());
    const rows = (s.calibration || []).filter(c => c.n >= 3 && c.underestPct >= 8);
    if (!rows.length) {
      return {
      kind: 'underestimation',
      answer: 'Nothing yet — there is not enough logged time to say.',
      facts: [],
      evidence: `Needs genuine logged durations before this can be answered honestly (${s.genuineActuals} so far).`,
      suggestions: [],
      changes: []
    };
    }
    return {
      kind: 'underestimation',
      answer: `${rows[0].key} is your biggest recurring underestimate.`,
      facts: rows.slice(0, 3).map(r =>
        `${r.key}: about ${r.underestPct}% longer than planned, from ${r.n} logged session${r.n === 1 ? '' : 's'}.`),
      evidence: 'Measured only against durations you actually reported, never against allocation.',
      suggestions: []
    };
  }

  /* "Give me three ways to make this week safer." ---------------------------
     Every option is produced by Recovery — the module that already validates
     each change set against the authoritative model before it may be shown —
     so these are real, applicable repairs rather than suggestions the engine
     would reject. */
  function safer(v, limit) {
    const n = Math.max(1, Math.min(3, limit || 3));
    const opts = [];
    const rctx = Store.repairContext && Store.repairContext(v.days, v.profile);
    if (rctx && globalThis.Recovery) {
      const risky = (v.risks || [])[0];
      if (risky) {
        const p = Recovery.proactiveRepair(rctx, risky, v.profile);
        if (p && p.changes && p.changes.length) {
          opts.push({ text: Recovery._buildSummary
            ? Recovery._buildSummary(p).split('\n')[0]
            : 'Repair the risk Solstice flagged.', changes: p.changes });
        }
      }
      const s = Recovery.smallestSafeRepair(rctx);
      if (s && s.changes && s.changes.length) {
        opts.push({ text: Recovery._buildSummary
          ? Recovery._buildSummary(s).split('\n')[0]
          : 'Make the smallest safe change that clears a problem.', changes: s.changes });
      }
      /* a proactive de-fragmentation is the other common lever */
      const frag = v.rb ? Explain.fragileDay(v.rb) : null;
      if (frag) {
        opts.push({ text: `Free up ${U.fmtDayLong(frag.date)} — it has only ${frag.spareMin} min of slack.`, changes: [] });
      }
    }
    if (!opts.length) {
      return {
        kind: 'safer',
        answer: 'Nothing needs changing — this plan has no detected risk.',
        facts: [], evidence: 'Recovery found no validated repair to offer.',
        suggestions: [],
        /* always the same shape: no options means no reviewable changes */
        changes: []
      };
    }
    return {
      kind: 'safer',
      answer: `${opts.length} option${opts.length === 1 ? '' : 's'}:`,
      facts: opts.slice(0, n).map((o, i) => `${i + 1}. ${o.text}`),
      evidence: 'Each option is validated against the scheduling model before it is offered.',
      suggestions: opts.slice(0, n),
      /* any option carrying change records is reviewable through the normal
         proposal modal; the ones with none are guidance only */
      changes: (opts.slice(0, n).find(o => o.changes && o.changes.length) || {}).changes || []
    };
  }

  /* "Will I finish this project on time?" ----------------------------------
     Delegates to Projects.summary, which already reads the shared model's
     predicted completion instants. Advisor does not re-derive feasibility —
     one engine, one answer. */
  function projectOnTime(name) {
    if (!globalThis.Projects || !name) return null;
    const s = Projects.summary(name);
    if (!s) return null;
    const facts = [];
    const open = s.tasks.filter(t => !t.completed).length;
    if (s.remainingMin) facts.push(`${U.fmtDur(s.remainingMin)} of work still left across ${open} open task${open === 1 ? '' : 's'}.`);
    if (s.projection && s.projection.finish) {
      facts.push(s.projection.due
        ? `The current plan finishes this around ${U.fmtDayLong(s.projection.finish)}, against ${U.fmtDayShort(s.projection.due)}.`
        : `The current plan finishes this around ${U.fmtDayLong(s.projection.finish)}.`);
    }
    if (s.scheduledMin) facts.push(`${U.fmtDur(s.scheduledMin)} is scheduled this week.`);
    return {
      kind: 'project',
      answer: s.verdict.text,
      facts,
      evidence: 'Predicted from the same scheduling model that places the blocks, so it cannot disagree with the plan.',
      suggestions: [],
      changes: []
    };
  }

  /* Match a project name mentioned in free text against real projects. */
  function matchProject(text) {
    const q = String(text || '').toLowerCase();
    if (!globalThis.Projects) return null;
    let best = null;
    for (const n of Projects.names()) {
      const ln = n.toLowerCase();
      if (q.includes(ln) && (!best || ln.length > best[1].length)) best = [n, ln];
    }
    return best ? best[0] : null;
  }

  /* ---------------- router ---------------- */

  /* Match a question to a handler. Deliberately literal: this is a fallback
     that must never mis-route, so it only fires when the shape of the
     sentence is unambiguous. Anything ambiguous stays with the assistant,
     which can ask for clarification. */
  function classify(text) {
    const q = String(text || '').toLowerCase();
    const has = (...ws) => ws.some(w => q.includes(w));
    /* a named project + a completion question routes to the projection */
    if (has('finish', 'on time', 'complete by', 'completed by', 'deliver') && matchProject(text)) return 'project';
    if (has('realistic', 'realistic?', 'is my week', 'is my plan')) return 'realism';
    if (has('underestimate', 'always takes longer', 'which task')) return 'underestimation';
    if (has('derail', 'go wrong', 'most likely', 'at risk')) return 'derail';
    if (has('safer', 'make this week', 'three ways', 'ways to')) return 'safer';
    if (has('fragile', 'tight', 'why is')) return 'fragile';
    if (has('fit ', 'can i fit', 'room for', 'make room')) return 'capacity';
    return null;
  }

  /* Parse an explicit weekday out of a question, for the fragile answer. */
  function weekdayIn(text) {
    const q = String(text || '').toLowerCase();
    const names = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
    for (const [name, idx] of Object.entries(names)) {
      if (q.includes(name)) {
        const today = U.today();
        const tIdx = new Date(today + 'T00:00').getDay();
        let delta = idx - tIdx;
        if (delta <= 0) delta += 7;
        return U.addDays(today, delta);
      }
    }
    return null;
  }

  /* Parse a duration like "5 hours" / "90 minutes" / "2h". */
  function durationIn(text) {
    const q = String(text || '').toLowerCase();
    const hm = q.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
    if (hm) return Math.round(parseFloat(hm[1]) * 60);
    const mm = q.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
    if (mm) return parseInt(mm[1], 10);
    return 0;
  }

  /* Parse "before Friday" / "by tomorrow" / "before Oct 9". */
  function byDateIn(text) {
    const q = String(text || '').toLowerCase();
    const today = U.today();
    if (/\btoday\b/.test(q)) return today;
    if (/\btomorrow\b/.test(q)) return U.addDays(today, 1);
    const wd = weekdayIn(q);
    if (wd) return wd;
    const iso = q.match(/(\d{4}-\d{2}-\d{2})/);
    if (iso) return iso[1];
    return null;
  }

  /* Answer a question. Returns null when nothing matched, so the caller can
     fall back to the LLM path rather than showing a shrug. */
  function answer(text) {
    const kind = classify(text);
    if (!kind) return null;
    const v = view();
    switch (kind) {
      case 'project': return projectOnTime(matchProject(text)) || realism(v);
      case 'realism': return realism(v);
      case 'derail': return derail(v);
      case 'underestimation': return underestimation();
      case 'safer': return safer(v, durationIn(text));
      case 'fragile': {
        const day = weekdayIn(text) || v.days[Math.min(2, v.days.length - 1)];
        return fragileDay(v, day) || realism(v);
      }
      case 'capacity': return capacity(v, durationIn(text), byDateIn(text));
      default: return null;
    }
  }

  return { answer, classify, view, realism, derail, fragileDay, capacity, underestimation, safer,
    projectOnTime, matchProject,
    _weekdayIn: weekdayIn, _durationIn: durationIn, _byDateIn: byDateIn };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Advisor"] = Advisor; }
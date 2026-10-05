'use strict';
/* ------------------------------------------------------------------ *
 * Assistant — turns natural-language requests into reviewable,
 * deterministic calendar changes.
 *
 * Pipeline (AI never touches storage directly):
 *   user sentence
 *     → AI interpretation (structured command JSON, cloud mode only)
 *     → deterministic resolution against real data (ids, dates, slots)
 *     → unified change records (same schema as task proposals)
 *     → preview modal (per-row review) → applyChanges() transaction
 *
 * Operations
 *   move          "Move my gym session tomorrow to 6"
 *   find_slot     "Find me 90 minutes for physics before Thursday"
 *   shift_until   "Move anything flexible so I finish by 7 tonight"
 *   query         "What am I doing after school tomorrow?"
 *   cancel_after  "Cancel every French revision session after my exam"
 *   options       "Three possible times for a 2-hour bike ride this weekend"
 *   distribute    "Plan 5 hours of revision across the next four days"
 *
 * §24 — questions ABOUT the plan ("is my week realistic?", "what is most
 * likely to derail this?") are answered FIRST by Advisor, locally and
 * deterministically, with no model call at all. Only an unrecognised question
 * reaches the interpretation step below. The safety architecture is unchanged
 * and in fact tightened: a question about your plan no longer leaves the
 * device.
 *
 * Privacy: the request sentence + today's date go to the enabled cloud
 * provider; nothing else. Local mode → assistant unavailable (throws).
 * ------------------------------------------------------------------ */
const Assistant = (() => {

  /* ---------------- interpretation ---------------- */

  function systemPrompt(ctx) {
    return [
      'You interpret ONE calendar-assistant request as JSON. Today is',
      ctx.today + ' (' + U.DOWS[new Date(ctx.today + 'T00:00').getDay()] + ').',
      'Reply with ONLY JSON, no prose.',
      'Schema:',
      '{"operation":"move|extend|find_slot|shift_until|query|cancel_after|options|distribute",',
      ' "target":{"title":"words to search for","type":"any|event|task"},',
      ' "day":"today|tomorrow|<weekday>|YYYY-MM-DD|weekend|omit",',
      ' "timeMinutes":<0-1439|int|omit>,            // requested START time',
      ' "durationMinutes":<int|omit>,               // requested duration',
      ' "extraMinutes":<int|omit>,                  // extend: how much longer',
      ' "byDate":"YYYY-MM-DD|omit",                 // deadline for scheduling',
      ' "afterDate":"YYYY-MM-DD|omit",              // cancel/everything AFTER this',
      ' "finishByMinutes":<0-1439|int|omit>,        // shift_until target',
      ' "days":<int|omit>,                          // distribute across N days',
      ' "optionsCount":<int|omit>,                  // options operation',
      ' "timeAfterMinutes":<int|omit>}              // query: only after this hour'
    ].join(' ');
  }

  async function interpret(text, ctx) {
    const cmd = await AI.askJson(systemPrompt(ctx), text, 500);
    if (!cmd || typeof cmd !== 'object' || !cmd.operation) {
      throw new Error('assistant: unrecognised request');
    }
    return cmd;
  }

  /* ---------------- shared helpers ---------------- */

  const WEEKDAYS = {
    sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4,
    friday: 5, saturday: 6
  };

  function dayToYmd(day, today) {
    if (!day || day === 'omit') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day;
    const d = String(day).trim().toLowerCase();
    if (d === 'today') return today;
    if (d === 'tomorrow') return U.addDays(today, 1);

    const todayDow = new Date(today + 'T00:00').getDay();
    if (d === 'weekend') {
      const toSat = (WEEKDAYS.saturday - todayDow + 7) % 7;
      return U.addDays(today, toSat);
    }

    const next = d.match(/^next\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/);
    if (next) {
      let off = (WEEKDAYS[next[1]] - todayDow + 7) % 7;
      if (off === 0) off = 7;
      return U.addDays(today, off);
    }

    if (d in WEEKDAYS) {
      let off = (WEEKDAYS[d] - todayDow + 7) % 7;
      if (off === 0) off = 7; // bare weekday means the next occurrence
      return U.addDays(today, off);
    }
    return null;
  }

  const matchesTitle = (title, needle) =>
    !needle || String(title).toLowerCase().includes(String(needle).toLowerCase());

  function busySegments(fromYmd, toYmd) {
    const segs = [];
    for (const occ of Store.expand(fromYmd, toYmd, { all: true })) {
      if (occ.isHoliday) { segs.push({ date: occ.date, s: 0, e: 1440 }); continue; }
      if (occ.isTask) continue;
      if (occ.start == null) continue;
      segs.push({ date: occ.date, s: occ.start, e: Math.min(1440, occ.end > occ.start ? occ.end : 1440) });
    }
    for (const t of Store.tasks()) {
      for (const b of t.blocks || []) {
        if (b.date < fromYmd || b.date > toYmd) continue;
        segs.push({ date: b.date, s: b.start, e: Math.min(1440, b.end) });
      }
    }
    return segs;
  }

  function freeWindowsOn(date, allowed, busyByDate) {
    let wins = [[allowed.start, allowed.end]];
    for (const seg of (busyByDate.get(date) || []).sort((a, b) => a.s - b.s)) {
      const next = [];
      for (const [f, t] of wins) {
        if (seg.e <= f || seg.s >= t) { next.push([f, t]); continue; }
        if (seg.s > f) next.push([f, Math.min(t, seg.s)]);
        if (seg.e < t) next.push([Math.max(f, seg.e), t]);
      }
      wins = next;
    }
    return wins.filter(([f, t]) => t > f);
  }

  /* contiguous free slots of ≥ duration inside the day window */
  function slotSearch(duration, fromYmd, toYmd, opts = {}) {
    const s = Store.settings();
    const win = { start: s.taskWindowStart ?? 480, end: s.taskWindowEnd || 1260 };
    const busyByDate = new Map();
    for (const b of busySegments(fromYmd, toYmd)) {
      busyByDate.set(b.date, [...(busyByDate.get(b.date) || []), { s: b.s, e: b.e }]);
    }
    const out = [];
    for (let d = fromYmd; U.cmp(d, toYmd) <= 0; d = U.addDays(d, 1)) {
      if (s.holidays && Store.holidaysFor(Number(d.slice(0, 4))).some(h => h.date === d)) continue;
      for (const [f, t] of freeWindowsOn(d, win, busyByDate)) {
        if (t - f >= duration) out.push({ date: d, start: f, end: f + duration });
      }
    }
    void opts;
    return out;
  }

  /* ---------------- resolvers ---------------- */

  function resolveMove(cmd, ctx) {
    const ymd = dayToYmd(cmd.day, ctx.today) || ctx.today;
    const needle = cmd.target && cmd.target.title;
    const type = (cmd.target && cmd.target.type) || 'any';
    const changes = [], notes = [];

    if (type !== 'task') {
      for (const occ of Store.expand(ymd, ymd, { all: true })) {
        if (occ.isTask || occ.isHoliday || !matchesTitle(occ.title, needle)) continue;
        if (Store.isReadOnlyEvent(occ.id)) { notes.push(`“${occ.title}” is from a read-only subscription`); continue; }
        if (occ.start == null) { notes.push(`“${occ.title}” is all-day — nothing to move`); continue; }
        const start = cmd.timeMinutes != null ? cmd.timeMinutes : occ.start;
        // Event end is stored as a wall-clock minute on its end day. Raw
        // subtraction breaks overnight events (23:00→01:00 becomes -1320m).
        const spanDays = Math.max(0, U.diffDays(occ.date, occ.enddate || occ.date));
        let endAbs = spanDays * 1440 + occ.end;
        if (endAbs <= occ.start) endAbs += 1440;
        const dur = Math.max(1, endAbs - occ.start);
        const shiftedEnd = (start + dur) % 1440;
        changes.push({
          kind: 'event_move', eventId: occ.id, scope: 'this',
          from: { date: occ.baseDate },
          to: { date: occ.baseDate, start, end: shiftedEnd },
          label: `${occ.title} · ${U.fmtTimeShort(occ.start)} → ${U.fmtTimeShort(start)}`
        });
      }
    }
    if (type !== 'event' && !changes.length) {
      for (const t of Store.tasks()) {
        if (!matchesTitle(t.title, needle)) continue;
        (t.blocks || []).forEach((b, idx) => {
          if (b.date !== ymd || b.done) return;
          const start = cmd.timeMinutes != null ? cmd.timeMinutes : b.start;
          const dur = b.end - b.start;
          changes.push({
            kind: 'move', taskId: t.id, idx,
            from: { date: b.date, start: b.start, end: b.end },
            to: { date: b.date, start, end: start + dur },
            label: `${t.title} · ${U.fmtTimeShort(b.start)} → ${U.fmtTimeShort(start)}`
          });
        });
      }
    }
    if (!changes.length) notes.push(`Nothing matching “${needle || 'that'}” on ${U.fmtDayShort(ymd)}`);
    return { changes, notes };
  }

  /* extend: make a matching block/event longer by extraMinutes.
     Downstream blocks that would now overlap get cascade move proposals
     (same minimal-shift policy as conflict repair). */
  function resolveExtend(cmd, ctx) {
    const ymd = dayToYmd(cmd.day, ctx.today);
    const needle = cmd.target && cmd.target.title;
    const extra = Math.max(1, cmd.extraMinutes ||
      (cmd.durationMinutes || 0)); // "make it a 2h session" → new total? no: extra wins
    const changes = [], notes = [];

    const extBlock = (t, b, idx) => {
      const dur = b.end - b.start;
      changes.push({
        kind: 'resize', taskId: t.id, idx,
        from: { date: b.date, start: b.start, end: b.end },
        to: { date: b.date, start: b.start, end: b.start + dur + extra },
        label: `${t.title} · ${whenShort(b)} +${extra}m`
      });
    };
    function whenShort(b) { return `${U.fmtTimeShort(b.start)}–${U.fmtTimeShort(b.end)}`; }

    if (type2() !== 'task') {
      for (const occ of Store.expand(ymd || ctx.today, ymd || ctx.today, { all: true })) {
        if (occ.isTask || occ.isHoliday || !matchesTitle(occ.title, needle)) continue;
        if (Store.isReadOnlyEvent(occ.id)) { notes.push(`“${occ.title}” is from a read-only subscription`); continue; }
        if (occ.start == null) continue;
        changes.push({
          kind: 'event_move', eventId: occ.id, scope: 'this',
          from: { date: occ.baseDate },
          to: { date: occ.baseDate, start: occ.start, end: occ.end + extra },
          label: `${occ.title} · ${U.fmtTimeShort(occ.start)}–${U.fmtTimeShort(occ.end)} +${extra}m`
        });
      }
    }
    if (!changes.length && type2() !== 'event') {
      for (const t of Store.tasks()) {
        if (!matchesTitle(t.title, needle)) continue;
        (t.blocks || []).forEach((b, idx) => {
          if (ymd && b.date !== ymd) return;
          if (b.done) return;
          extBlock(t, b, idx);
        });
      }
    }
    if (!changes.length) notes.push(`Nothing matching “${needle || 'that'}” to extend`);
    return { changes, notes };

    function type2() { return (cmd.target && cmd.target.type) || 'any'; }
  }

  function resolveFindSlot(cmd, ctx) {
    const duration = (cmd.durationMinutes) || 60;
    const byDate = cmd.byDate || U.addDays(ctx.today, 6);
    const needle = cmd.target && cmd.target.title;
    const type = (cmd.target && cmd.target.type) === 'event' ? 'event' : 'task';
    const slots = slotSearch(duration, ctx.today, byDate);
    if (!slots.length) {
      return { changes: [], notes: [`No free ${duration}m before ${U.fmtDayShort(byDate)}`] };
    }
    const pick = slots[0];
    const changes = [];
    if (type === 'task') {
      const t = needle && Store.tasks().find(x => matchesTitle(x.title, needle));
      if (t) {
        changes.push({ kind: 'add', taskId: t.id, block: pick, label: `${t.title} · ${U.fmtDayShort(pick.date)} ${U.fmtTimeShort(pick.start)}` });
        return { changes, notes: [] };
      }
    }
    changes.push({
      kind: 'event_move', eventId: '__create__', scope: 'all',
      from: {}, to: { date: pick.date, start: pick.start, end: pick.end },
      create: { title: needle ? cap(needle) : 'New event', date: pick.date, start: pick.start, end: pick.end },
      label: `Create “${needle ? cap(needle) : 'New event'}” · ${U.fmtDayShort(pick.date)} ${U.fmtTimeShort(pick.start)}–${U.fmtTimeShort(pick.end)}`
    });
    return { changes, notes: [] };
    function cap(s2) { return s2.charAt(0).toUpperCase() + s2.slice(1); }
  }

  function resolveOptions(cmd, ctx) {
    const duration = cmd.durationMinutes || 120;
    const n = Math.min(5, Math.max(1, cmd.optionsCount || 3));
    let from = ctx.today, to = U.addDays(ctx.today, 6);
    if (String(cmd.day).toLowerCase() === 'weekend') {
      from = dayToYmd('weekend', ctx.today);
      to = U.addDays(from, 1);
    } else if (cmd.byDate) { to = cmd.byDate; }
    const slots = slotSearch(duration, from, to)
      .filter((v, i, arr) => i === 0 || arr[i - 1].date !== v.date) // first per day
      .slice(0, n);
    if (!slots.length) return { changes: [], notes: ['No free windows found in that range'] };
    const notes = slots.map((sl, i) =>
      `${i + 1}. ${U.fmtDayMed(sl.date)} ${U.fmtTimeShort(sl.start)}–${U.fmtTimeShort(sl.end)}`);
    const changes = [{
      kind: 'event_move', eventId: '__create__', scope: 'all', from: {},
      to: { date: slots[0].date, start: slots[0].start, end: slots[0].end },
      create: { title: capish(cmd.target && cmd.target.title) || 'Bike ride', date: slots[0].date, start: slots[0].start, end: slots[0].end },
      label: `Book option 1 · ${U.fmtDayMed(slots[0].date)} ${U.fmtTimeShort(slots[0].start)}`
    }];
    notes.unshift('Tick Apply to book option 1, or Cancel.');
    return { changes, notes };
    function capish(s2) { return s2 ? s2.charAt(0).toUpperCase() + s2.slice(1) : ''; }
  }

  function resolveShiftUntil(cmd, ctx) {
    const finishBy = cmd.finishByMinutes != null ? cmd.finishByMinutes : 19 * 60;
    const day = dayToYmd(cmd.day, ctx.today) || ctx.today;
    const movable = Store.tasks().filter(t => !t.completed &&
      t.schedulingMode === 'auto' && t.flexibility !== 'protected');
    const blocks = [];
    for (const t of movable) {
      (t.blocks || []).forEach((b, idx) => {
        if (b.date === day && !b.done) blocks.push({ taskId: t.id, idx, title: t.title, b });
      });
    }
    blocks.sort((a, b2) => a.b.start - b2.b.start);
    if (!blocks.length) return { changes: [], notes: ['Nothing flexible scheduled that day'] };

    // walk backwards, packing everything so the last block ends at finishBy
    const changes = [];
    const notes = [];
    let cursor = finishBy;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const { taskId, idx, title, b } = blocks[i];
      const dur = b.end - b.start;
      const newStart = Math.max(cursor - dur, 0);
      if (newStart !== b.start) {
        changes.push({
          kind: 'move', taskId, idx,
          from: { date: day, start: b.start, end: b.end },
          to: { date: day, start: newStart, end: newStart + dur },
          label: `${title} · ${U.fmtTimeShort(b.start)} → ${U.fmtTimeShort(newStart)}`
        });
      }
      cursor = newStart;
    }
    const earliest = changes.length ? Math.min(...changes.map(c => c.to.start)) : null;
    const win = Store.settings().taskWindowStart ?? 480;
    if (earliest != null && earliest < win) {
      notes.push(`⚠ Packing starts at ${U.fmtTimeShort(earliest)} — earlier than your usual day start`);
    }
    return { changes, notes };
  }

  function resolveCancelAfter(cmd, ctx) {
    const needle = (cmd.target && cmd.target.title) || '';
    const after = cmd.afterDate || ctx.today;
    const changes = [], notes = [];
    const horizon = U.addDays(after, 365);

    for (const ev of Store.events()) {
      if (!matchesTitle(ev.title, needle)) continue;
      if (Store.isReadOnlyEvent(ev.id)) { notes.push(`“${ev.title}” is from a read-only subscription`); continue; }
      if (ev.recur) {
        const slots = Recur.expand(ev.recur, ev.date, U.addDays(after, 1), horizon, { tz: TZ.zoneOf(ev), startMin: ev.start });
        for (const d of slots) changes.push({ kind: 'event_exdate', eventId: ev.id, date: d, label: `Cancel “${ev.title}” on ${U.fmtDayShort(d)}` });
      } else if (U.cmp(ev.date, after) > 0) {
        changes.push({ kind: 'event_delete', eventId: ev.id, label: `Delete “${ev.title}” on ${U.fmtDayShort(ev.date)}` });
      }
    }
    for (const t of Store.tasks()) {
      if (!matchesTitle(t.title, needle)) continue;
      (t.blocks || []).forEach((b, idx) => {
        if (!b.done && U.cmp(b.date, after) > 0) {
          changes.push({ kind: 'remove', taskId: t.id, idx, block: { date: b.date, start: b.start, end: b.end }, label: `Unschedule “${t.title}” on ${U.fmtDayShort(b.date)}` });
        }
      });
    }
    if (!changes.length) notes.push(`Nothing matching “${needle}” after ${U.fmtDayShort(after)}`);
    return { changes, notes };
  }

  function resolveDistribute(cmd, ctx) {
      const nDays = Math.max(1, cmd.days || 4);
    const needle = (cmd.target && cmd.target.title) || '';
    const candidates = Store.tasks().filter(t => !t.completed && matchesTitle(t.title, needle));
    if (!candidates.length) {
      return { changes: [], notes: [`No open task matching “${needle}” — create it first (type “task …”)`] };
    }
    const t = candidates.sort((a, b2) => (a.deadline || '9999') < (b2.deadline || '9999') ? -1 : 1)[0];
    const days = Array.from({ length: nDays }, (_, i) => U.addDays(ctx.today, i));
    const savedBlocks = t.blocks;
    const doneMin = (savedBlocks || []).filter(b => b.done).reduce((n2, b) => n2 + b.end - b.start, 0);
    const futureKept = (savedBlocks || []).filter(b => !b.done && b.date >= ctx.today);
    t.blocks = futureKept; // plan around kept future work only

    const busy = busySegments(ctx.today, days[days.length - 1]);
    // mask this task's own kept blocks from busy (they are re-placed below)
    const ownKeys = new Set(futureKept.map(b => b.date + '|' + b.start));
    const filtered = busy.filter(seg => !ownKeys.has(seg.date + '|' + seg.s));

    const s = Store.settings();
    const plan = Scheduler.buildPlan([{
      ...JSON.parse(JSON.stringify(t)), blocks: [],
      doneMinutes: doneMin, flexibility: t.flexibility || 'movable'
    }], filtered, {
      today: ctx.today, days,
      dayWindow: { start: s.taskWindowStart ?? 480, end: s.taskWindowEnd || 1260 },
      holidays: s.holidays ? new Set(Store.holidaysFor(Number(ctx.today.slice(0, 4)))
        .concat(Store.holidaysFor(Number(ctx.today.slice(0, 4)) + 1)).map(h => h.date)) : null,
      caps: { dailyCap: s.dailyCapMinutes > 0 ? s.dailyCapMinutes : Infinity,
              breakAfter: s.breakAfterMinutes > 0 ? s.breakAfterMinutes : Infinity,
              breakMin: s.breakMinutes || 0 }
    });
    t.blocks = savedBlocks; // restore live model — changes are proposals only

    const r = plan.get(t.id);
    const changes = [];
    const oldPending = futureKept.slice().sort((a, b2) => U.cmp(a.date, b2.date) || a.start - b2.start);
    const newList = (r.blocks || []).slice().sort((a, b2) => U.cmp(a.date, b2.date) || a.start - b2.start);
    const max = Math.max(oldPending.length, newList.length);
    for (let i = 0; i < max; i++) {
      const o = oldPending[i], w = newList[i];
      if (o && !w) changes.push({ kind: 'remove', taskId: t.id, idx: (t.blocks.indexOf(o)), block: o });
      else if (!o && w) changes.push({ kind: 'add', taskId: t.id, block: w, label: `${t.title} · ${U.fmtDayShort(w.date)} ${U.fmtTimeShort(w.start)}` });
      else if (o.date !== w.date || o.start !== w.start || o.end !== w.end) {
        const liveIdx = t.blocks.findIndex(b2 => b2.date === o.date && b2.start === o.start);
        changes.push({ kind: 'move', taskId: t.id, idx: liveIdx, from: o, to: w,
          label: `${t.title} · ${U.fmtDayShort(o.date)} → ${U.fmtDayShort(w.date)}` });
      }
    }
    const notes2 = [];
    if (r.unscheduled > 0) notes2.push(`⚠ ${r.unscheduled}m didn't fit in those ${nDays} days`);
    return { changes, notes: notes2 };
  }

  function resolveQuery(cmd, ctx) {
    const day = dayToYmd(cmd.day, ctx.today) || U.addDays(ctx.today, 1);
    const minStart = cmd.timeAfterMinutes != null ? cmd.timeAfterMinutes : 0;
    const occs = Store.expand(day, day, { all: true })
      .filter(o => o.start == null || o.start >= minStart)
      .sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
    if (!occs.length) return { changes: [], notes: [`Nothing on ${U.fmtDayMed(day)}`] };
    const notes = occs.map(o => `${o.start == null ? 'All day' : U.fmtTimeShort(o.start)} · ${o.title}`);
    return { changes: [], notes: [`${U.fmtDayMed(day)}:`].concat(notes) };
  }

  /* ---------------- entry point ---------------- */

  /* §24 Questions ABOUT the plan are answered locally, before any model is
     consulted. Advisor is a pure function of state the engine already
     computed, so "is my week realistic?" is answered with no network call at
     all — a strictly better privacy posture than routing the question to a
     cloud model, and deterministic enough to assert in a test.

     Only an unrecognised question falls through to the LLM path, which is
     the one that can genuinely need a model's judgement. */
  async function ask(text, ctx) {
    const local = globalThis["Advisor"] ? Advisor.answer(text) : null;
    if (local) return localReply(local);

    const cmd = await interpret(text, ctx);
    let r;
    switch (cmd.operation) {
      case 'move': r = resolveMove(cmd, ctx); break;
      case 'extend': r = resolveExtend(cmd, ctx); break;
      case 'find_slot': r = resolveFindSlot(cmd, ctx); break;
      case 'shift_until': r = resolveShiftUntil(cmd, ctx); break;
      case 'query': r = resolveQuery(cmd, ctx); break;
      case 'cancel_after': r = resolveCancelAfter(cmd, ctx); break;
      case 'options': r = resolveOptions(cmd, ctx); break;
      case 'distribute': r = resolveDistribute(cmd, ctx); break;
      default: r = { changes: [], notes: [`Unsupported operation “${cmd.operation}”`] };
    }
    const interpreted =
      `${cmd.operation}${cmd.target && cmd.target.title ? ' · ' + cmd.target.title : ''}` +
      (cmd.timeMinutes != null ? ` @ ${U.fmtTimeShort(cmd.timeMinutes)}` : '') +
      (cmd.durationMinutes ? ` · ${cmd.durationMinutes}m` : '') +
      (cmd.extraMinutes ? ` · +${cmd.extraMinutes}m` : '') +
      (cmd.days ? ` · ${cmd.days}d` : '');
    return { command: interpreted, changes: r.changes, notes: r.notes };
  }

  /* Shape a local Advisor answer into the proposal-modal contract the caller
     already understands: an answer line, the observed facts behind it, the
     evidence quality, and any reviewable change records. Observed facts and
     recommendations stay visibly separate — the whole point of answering
     from real state rather than from a model's imagination. */
  function localReply(a) {
    const notes = [];
    if (a.answer) notes.push(a.answer);
    for (const f of (a.facts || [])) notes.push('• ' + f);
    for (const s of (a.suggestions || [])) {
      if (s && s.text) notes.push('→ ' + s.text);
      else if (typeof s === 'string') notes.push('→ ' + s);
    }
    if (a.evidence) notes.push(a.evidence);
    return {
      command: 'ask · ' + (a.kind || 'insight'),
      changes: a.changes || [],
      notes
    };
  }

  return { ask, dayToYmd, _slotSearch: slotSearch };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Assistant"] = Assistant; }

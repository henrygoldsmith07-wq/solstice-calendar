'use strict';
/* ------------------------------------------------------------------ *
 * Intent — versioned intent taxonomy + specialized parsing for
 * the cloud-AI path. This module NEVER touches calendar state directly;
 * it only produces change-record proposals that the UI hands to
 * Store.applyChanges() after explicit confirmation.
 *
 * Taxonomy (v1):
 *   create-event       "Lunch with Sam tomorrow 12:30pm"
 *   update-event       "Change my dentist to 3pm" / "Move maths to Thursday"
 *   delete-event       "Cancel the team meeting"
 *   query-calendar     "What am I doing Friday afternoon?"
 *   find-time          "Find 90 min for physics before Thursday"
 *   plan-work          "Plan my day"
 *   recurring-event    "Standup every weekday at 9am"
 *   create-task        "task: Draft the proposal by Friday"
 *   reschedule         "I didn't finish — where should the rest go?"
 *   availability       "When am I free tomorrow?"
 *   other              low-confidence / unclassifiable
 *
 * Pipeline:
 *   quick-add text
 *     -> local NLP parse (offline, confident?)
 *     -> if not confident AND cloud AI enabled:
 *        AI.classifyIntent(text) -> { intent, confidence }
 *        if confidence >= CONFIDENCE_THRESH and intent != 'other':
 *          Intent.specialize(intent, parse, ctx, rawText) -> proposal changes
 *        -> user confirmation -> Store.applyChanges()
 *
 * Privacy: only the quick-add sentence + today's date go to the cloud.
 * No calendar contents, no events, no settings are ever transmitted.
 * ------------------------------------------------------------------ */
const Intent = (() => {

  const TAXONOMY = [
    'create-event', 'update-event', 'delete-event',
    'query-calendar', 'find-time', 'plan-work', 'recurring-event',
    'create-task', 'reschedule', 'availability', 'other'
  ];
  const TAXONOMY_VERSION = 'v1';

  /* Confidence threshold above which we trust the classified intent and
     route to a specialist parser instead of the local NLP result. */
  const CONFIDENCE_THRESH = 0.8;

  /* ---- matching helpers ---- */

  function findMatchingEvents(needle, onDate) {
    if (!needle) return [];
    const lower = needle.toLowerCase();
    if (onDate) {
      const ids = new Set(Store.expand(onDate, onDate, { all: true })
        .filter(o => !o.isTask && !o.isHoliday && String(o.title).toLowerCase().includes(lower))
        .map(o => o.id));
      return Store.events().filter(e => ids.has(e.id));
    }
    return Store.events().filter(e => String(e.title).toLowerCase().includes(lower));
  }

  function occurrenceOnDate(eventId, date) {
    if (!date) return null;
    return Store.expand(date, date, { all: true })
      .find(o => !o.isTask && !o.isHoliday && o.id === eventId) || null;
  }

  function findMatchingTasks(needle) {
    if (!needle) return [];
    const lower = needle.toLowerCase();
    return Store.tasks().filter(t => !t.completed && String(t.title).toLowerCase().includes(lower));
  }

  function parseDateWord(s, ctx) {
    const today = ctx.today || U.today();
    if (s === 'today' || s === 'tonight') return today;
    if (s === 'tomorrow') return U.addDays(today, 1);
    if (s === 'weekend') {
      const dow = U.dowOf(today);
      const sat = U.addDays(today, (6 - dow + 7) % 7 || 7);
      return sat;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const names = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const idx = names.findIndex(n => n.startsWith(s.toLowerCase().slice(0, 3)));
    if (idx >= 0) {
      const off = (idx - U.dowOf(today) + 7) % 7;
      return U.addDays(today, off === 0 ? 7 : off);
    }
    return today;
  }

  function parseTimeWord(s) {
    if (!s) return null;
    const m = s.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    const ap = m[3];
    if (ap) {
      const pm = /p/i.test(ap);
      if (pm && h < 12) h += 12;
      if (!pm && h === 12) h = 0;
    } else if (h >= 1 && h <= 7) {
      h += 12;
    }
    return h * 60 + min;
  }

  function extractKeywords(rawText, ctx) {
    const lower = rawText.toLowerCase();
    let date = null, time = null;
    const iso = rawText.match(/\b\d{4}-\d{2}-\d{2}\b/);
    if (iso) date = iso[0];
    else if (/today|tonight/.test(lower)) date = ctx.today;
    else if (/tomorrow/.test(lower)) date = U.addDays(ctx.today, 1);
    const dNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    for (const n of dNames) {
      if (new RegExp('\\b' + n + '\\b', 'i').test(lower)) { date = parseDateWord(n, ctx); break; }
    }
    const tm = rawText.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
    if (tm) time = parseTimeWord(tm[0]);

    let title = rawText
      .replace(/\b(cancel|delete|remove|move|change|reschedule|update|edit|find|book|schedule|plan|when|free|available|create|new|add)\b/gi, '')
      .replace(/\b(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|tonight|at|on|for|to|the|my)\b/gi, '')
      .replace(/\d{1,2}(?::\d{2})?\s*(?:am|pm)/gi, '')
      .replace(/\d{4}-\d{2}-\d{2}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!title) title = rawText.trim();
    return { date, time, title };
  }

  /* ---- free-slot helpers shared by find-time / availability ---- */

  function collectBusySegments(day) {
    const segs = [];
    for (const occ of Store.expand(day, day, { all: true })) {
      if (occ.isTask || occ.isHoliday) continue;
      if (occ.start == null) { segs.push({ s: 0, e: 1440 }); continue; }
      segs.push({ s: occ.start, e: Math.min(1440, occ.end > occ.start ? occ.end : 1440) });
    }
    for (const t of Store.tasks()) {
      for (const b of t.blocks || []) {
        if (b.date === day) segs.push({ s: b.start, e: Math.min(1440, b.end) });
      }
    }
    return segs.sort((a, b) => a.s - b.s);
  }

  function freeWindows(day, winStart, winEnd, minDur) {
    let wins = [[winStart, winEnd]];
    for (const seg of collectBusySegments(day)) {
      const next = [];
      for (const [f, t] of wins) {
        if (seg.e <= f || seg.s >= t) { next.push([f, t]); continue; }
        if (seg.s > f) next.push([f, Math.min(t, seg.s)]);
        if (seg.e < t) next.push([Math.max(f, seg.e), t]);
      }
      wins = next;
    }
    return wins.filter(([f, t]) => t - f >= (minDur || 0));
  }

  function findFreeSlotForDay(date, duration) {
    const s = Store.settings();
    const winStart = s.taskWindowStart || 8 * 60;
    const winEnd = s.taskWindowEnd || 21 * 60;
    const slots = freeWindows(date, winStart, winEnd, duration);
    if (!slots.length) return null;
    const [f] = slots[0];
    return { date, start: f, end: f + duration };
  }

  /* ---- create-event ---- */
  function specializeCreateEvent(parse, ctx) {
    if (!parse.ok || !parse.title) return null;
    const changes = [{
      kind: 'event_create',
      title: parse.title,
      date: parse.date,
      enddate: parse.enddate,
      start: parse.allDay ? null : parse.start,
      end: parse.allDay ? null : parse.end,
      allDay: parse.allDay,
      recur: parse.recur,
      location: parse.location || '',
      notes: parse.notes || '',
      calId: parse.calId || (Store.cals()[0] && Store.cals()[0].id),
      label: 'Create "' + parse.title + '" ' + parse.summary
    }];
    return { changes, notes: [] };
  }

  /* ---- recurring-event ---- */
  function specializeRecurringEvent(parse, ctx) {
    if (!parse.ok || !parse.title) return null;
    if (!parse.recur) return specializeCreateEvent(parse, ctx);
    const changes = [{
      kind: 'event_create',
      title: parse.title,
      date: parse.date,
      enddate: parse.enddate,
      start: parse.allDay ? null : parse.start,
      end: parse.allDay ? null : parse.end,
      allDay: parse.allDay,
      recur: parse.recur,
      location: parse.location || '',
      notes: parse.notes || '',
      calId: parse.calId || (Store.cals()[0] && Store.cals()[0].id),
      label: 'Create recurring "' + parse.title + '" ' + parse.summary
    }];
    return { changes, notes: [] };
  }

  /* ---- create-task ---- */
  function specializeCreateTask(parse, ctx, rawText) {
    if (!parse.title) return null;
    const changes = [{
      kind: 'task_create',
      title: parse.title,
      project: parse.project || '',
      deadline: parse.deadline,
      estimatedDuration: parse.estimatedDuration,
      priority: parse.priority,
      splittable: parse.splittable,
      minimumBlock: parse.minimumBlock,
      maximumBlock: parse.maximumBlock,
      energyLevel: parse.energyLevel,
      notes: parse.notes || '',
      label: 'Create task "' + parse.title + '" ' + taskSummary(parse)
    }];
    return { changes, notes: [] };

    function taskSummary(f) {
      const bits = [];
      if (f.deadline) bits.push('due ' + U.fmtDayShort(f.deadline));
      bits.push(f.estimatedDuration + 'm');
      if (f.priority !== 'med') bits.push(f.priority);
      return bits.join(' ');
    }
  }

  /* ---- update-event ---- */
  function specializeUpdateEvent(parse, ctx, rawText) {
    const changes = [];
    const notes = [];
    const kw = extractKeywords(rawText, ctx);
    // NLP supplies today's date when the text only contains a time. Treat a
    // date as a target only when the user actually stated one in the command;
    // otherwise a unique title match should stay on its existing date.
    const targetDate = kw.date;
    const targetTitle = kw.title || '';

    const matches = findMatchingEvents(targetTitle, targetDate);
    if (!matches.length) {
      notes.push('No event found matching "' + targetTitle + '"' + (targetDate ? ' on ' + U.fmtDayShort(targetDate) : ''));
      return { changes, notes };
    }
    if (matches.length > 1) {
      notes.push('Found ' + matches.length + ' events matching "' + targetTitle + '". Add a date or a more specific title before changing one.');
      return { changes, notes };
    }

    for (const ev of matches) {
      if (Store.isReadOnlyEvent(ev.id)) {
        notes.push('“' + ev.title + '” is from a read-only subscription and cannot be changed here');
        continue;
      }
      const occ = targetDate ? occurrenceOnDate(ev.id, targetDate) : Store.occurrenceOf(ev.id, ev.date);
      if (!occ) continue;
      const newStart = parse.start != null ? parse.start : occ.start;
      const newEnd = parse.end != null ? parse.end : occ.end;
      const newDate = targetDate || ev.date;

      if (ev.recur && targetDate) {
        changes.push({
          kind: 'event_move',
          eventId: ev.id,
          scope: 'this',
          from: { date: occ.baseDate },
          to: { date: newDate, start: newStart, end: newEnd },
          label: '"' + ev.title + '" ' + U.fmtTimeShort(occ.start) + ' -> ' + (newStart != null ? U.fmtTimeShort(newStart) : '') + ' on ' + U.fmtDayShort(newDate)
        });
      } else {
        changes.push({
          kind: 'event_move',
          eventId: ev.id,
          scope: 'all',
          from: {},
          to: { date: newDate, start: newStart, end: newEnd },
          label: '"' + ev.title + '" -> ' + (newStart != null ? U.fmtTimeShort(newStart) : 'all-day') + ' on ' + U.fmtDayShort(newDate)
        });
      }
    }

    if (!changes.length) {
      notes.push('Matched events had no time to change');
    }
    return { changes, notes };
  }

  /* ---- delete-event ---- */
  function specializeDeleteEvent(parse, ctx, rawText) {
    const changes = [];
    const notes = [];
    const kw = extractKeywords(rawText, ctx);
    const matches = findMatchingEvents(kw.title, kw.date);

    if (!matches.length) {
      notes.push('No event found matching "' + (kw.title || 'that') + '"');
      return { changes, notes };
    }
    if (matches.length > 1) {
      notes.push('Found ' + matches.length + ' events matching "' + (kw.title || 'that') + '". Add a date or a more specific title before deleting one.');
      return { changes, notes };
    }

    for (const ev of matches) {
      if (Store.isReadOnlyEvent(ev.id)) {
        notes.push('“' + ev.title + '” is from a read-only subscription and cannot be deleted here');
        continue;
      }
      const occ = kw.date ? occurrenceOnDate(ev.id, kw.date) : null;
      if (ev.recur && kw.date && occ) {
        changes.push({
          kind: 'event_exdate',
          eventId: ev.id,
          date: occ.baseDate,
          label: 'Delete "' + occ.title + '" on ' + U.fmtDayShort(kw.date)
        });
      } else {
        changes.push({
          kind: 'event_delete',
          eventId: ev.id,
          label: 'Delete "' + ev.title + '"'
        });
      }
    }
    return { changes, notes };
  }

  /* ---- query-calendar ---- */
  function specializeQueryCalendar(parse, ctx, rawText) {
    const kw = extractKeywords(rawText, ctx);
    const day = kw.date || U.addDays(ctx.today, 1);
    const minStart = kw.time != null ? kw.time : 0;
    const occs = Store.expand(day, day, { all: true })
      .filter(o => o.start == null || o.start >= minStart)
      .sort((a, b) => (a.start ?? -1) - (b.start ?? -1));

    const notes = [];
    if (!occs.length) {
      notes.push('Nothing on ' + U.fmtDayMed(day));
    } else {
      notes.push(U.fmtDayMed(day) + ':');
      for (const o of occs) {
        const t = o.start == null ? 'All day' : U.fmtTimeShort(o.start);
        notes.push(t + ' ' + o.title);
      }
    }
    return { changes: [], notes };
  }

  /* ---- availability ---- */
  function specializeAvailability(parse, ctx, rawText) {
    const kw = extractKeywords(rawText, ctx);
    const day = kw.date || ctx.today;
    const s = Store.settings();
    const winStart = s.taskWindowStart || 8 * 60;
    const winEnd = s.taskWindowEnd || 21 * 60;
    const wins = freeWindows(day, winStart, winEnd, 0);

    const notes = [];
    if (!wins.length) {
      notes.push('No free time on ' + U.fmtDayShort(day) + ' during working hours');
    } else {
      const largest = Math.max(...wins.map(([f, t]) => t - f));
      notes.push('Free on ' + U.fmtDayShort(day) + ':');
      for (const [f, t] of wins) {
        notes.push(U.fmtTimeShort(f) + '–' + U.fmtTimeShort(t) + ' (' + U.fmtDur(t - f) + ')');
      }
      notes.push('Largest free block: ' + U.fmtDur(largest));
    }
    return { changes: [], notes };
  }

  /* ---- find-time ---- */
  function specializeFindTime(parse, ctx, rawText) {
    const kw = extractKeywords(rawText, ctx);
    const duration = parse.estimatedDuration || 60;
    const byDate = kw.date || U.addDays(ctx.today, 7);
    const needle = kw.title || '';

    const slots = [];
    for (let d = ctx.today; U.cmp(d, byDate) <= 0; d = U.addDays(d, 1)) {
      const found = findFreeSlotForDay(d, duration);
      if (found) slots.push(found);
    }
    if (!slots.length) {
      return { changes: [], notes: ['No free ' + duration + 'm before ' + U.fmtDayShort(byDate)] };
    }
    const pick = slots[0];
    const changes = [];
    if (needle) {
      const t = findMatchingTasks(needle)[0];
      if (t) {
        changes.push({
          kind: 'add', taskId: t.id, block: pick,
          label: t.title + ' ' + U.fmtDayShort(pick.date) + ' ' + U.fmtTimeShort(pick.start)
        });
      } else {
        changes.push({
          kind: 'event_move', eventId: '__create__', scope: 'all',
          from: {}, to: { date: pick.date, start: pick.start, end: pick.end },
          create: { title: needle, date: pick.date, start: pick.start, end: pick.end },
          label: 'Create "' + needle + '" ' + U.fmtDayShort(pick.date) + ' ' + U.fmtTimeShort(pick.start)
        });
      }
    } else {
      changes.push({
        kind: 'event_move', eventId: '__create__', scope: 'all',
        from: {}, to: { date: pick.date, start: pick.start, end: pick.end },
        create: { title: 'New event', date: pick.date, start: pick.start, end: pick.end },
        label: 'Create event ' + U.fmtDayShort(pick.date) + ' ' + U.fmtTimeShort(pick.start)
      });
    }
    const notes = slots.slice(1, 4).map(sl => U.fmtDayMed(sl.date) + ' ' + U.fmtTimeShort(sl.start));
    return { changes, notes };
  }

  /* ---- reschedule ---- */
  function specializeReschedule(parse, ctx, rawText) {
    const changes = [];
    const notes = [];
    const kw = extractKeywords(rawText, ctx);
    const targetDate = kw.date || ctx.today;
    const matches = findMatchingTasks(kw.title);

    if (!matches.length) {
      notes.push('No task found matching "' + (kw.title || 'that') + '"');
      return { changes, notes };
    }

    for (const t of matches) {
      const blocks = t.blocks || [];
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].date !== targetDate || blocks[i].done) continue;
        const dur = blocks[i].end - blocks[i].start;
        if (parse.start != null) {
          changes.push({
            kind: 'move', taskId: t.id, idx: i,
            from: { date: blocks[i].date, start: blocks[i].start, end: blocks[i].end },
            to: { date: targetDate, start: parse.start, end: parse.start + dur },
            label: t.title + ' ' + U.fmtTimeShort(blocks[i].start) + ' -> ' + U.fmtTimeShort(parse.start)
          });
        }
        if (parse.date) {
          changes.push({
            kind: 'move', taskId: t.id, idx: i,
            from: { date: blocks[i].date, start: blocks[i].start, end: blocks[i].end },
            to: { date: parse.date, start: blocks[i].start, end: blocks[i].end },
            label: t.title + ' ' + U.fmtDayShort(blocks[i].date) + ' -> ' + U.fmtDayShort(parse.date)
          });
        }
      }
    }

    if (!changes.length) {
      notes.push('No uncompleted blocks found for "' + (kw.title || 'that task') + '" on ' + U.fmtDayShort(targetDate));
    }
    return { changes, notes };
  }

  /* ---- plan-work ---- */
  function specializePlanWork(parse, ctx, rawText) {
    const notes = [];
    const lower = rawText.toLowerCase();
    const isWeek = /week/.test(lower);

    if (isWeek) {
      notes.push('Plan my week \u2014 use "Plan my day" / "Plan my week" buttons or press P / Shift+P.');
    } else {
      notes.push('Plan my day \u2014 use "Plan my day" / "Plan my week" buttons or press P / Shift+P.');
    }
    return { changes: [], notes };
  }

  /* ---- other: no proposal, just explain we couldn't parse ---- */
  function specializeOther(parse, ctx, rawText) {
    return {
      changes: [],
      notes: ['Could not determine intent from "' + rawText + '". Try: "Lunch with Sam tomorrow 12:30pm" or "task: Draft report by Friday"']
    };
  }

  /* ---- dispatch table ---- */
  const SPECIALIZERS = {
    'create-event': specializeCreateEvent,
    'update-event': specializeUpdateEvent,
    'delete-event': specializeDeleteEvent,
    'query-calendar': specializeQueryCalendar,
    'find-time': specializeFindTime,
    'plan-work': specializePlanWork,
    'recurring-event': specializeRecurringEvent,
    'create-task': specializeCreateTask,
    'reschedule': specializeReschedule,
    'availability': specializeAvailability,
    'other': specializeOther
  };

  /* specialize: given a classified intent, run the appropriate specialist
     parser. Returns { changes: [...], notes: [...] } or null if the
     specialist could not produce anything. */
  function specialize(intent, parse, ctx, rawText) {
    const fn = SPECIALIZERS[intent];
    if (!fn) return specializeOther(parse, ctx, rawText);
    try {
      return fn(parse, ctx, rawText) || specializeOther(parse, ctx, rawText);
    } catch (e) {
      return specializeOther(parse, ctx, rawText);
    }
  }

  return {
    TAXONOMY,
    TAXONOMY_VERSION,
    CONFIDENCE_THRESH,
    classifyIntent: AI.classifyIntent,
    specialize,
    _findMatchingEvents: findMatchingEvents,
    _findMatchingTasks: findMatchingTasks,
    _extractKeywords: extractKeywords,
    _freeWindows: freeWindows,
    _findFreeSlotForDay: findFreeSlotForDay,
    _SPECIALIZERS: SPECIALIZERS
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Intent"] = Intent; }

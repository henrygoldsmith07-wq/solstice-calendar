'use strict';
/* ------------------------------------------------------------------ *
 * Store: events — occurrence materialization and recurrence expansion.
 *
 * Extracted from the store.js monolith as a pure domain: every function
 * here works on plain event/occurrence objects and touches no storage,
 * no DOM and no global mutable state. Store composes it and keeps the
 * public API (`Store.expand`, `Store.occurrenceOf`) unchanged.
 *
 * Load-order tolerant like js/holidays.js: sibling module globals are read
 * LAZILY at call time, so this file works whether it is required before or
 * after store.js in a Node suite.
 * ------------------------------------------------------------------ */
const StoreEvents = (() => {

  const U = () => globalThis.U;
  const R = () => globalThis.Recur;
  const TZ = () => globalThis.TZ;

  /* effective span (in days, ≥0) of an event occurrence */
  function spanDays(ev) {
    return ev.enddate ? U().diffDays(ev.date, ev.enddate) : 0;
  }

  function makeOcc(ev, date, isRec) {
    const occ = {
      key: ev.id + '|' + date,
      id: ev.id, ev,
      title: ev.title || '(untitled)',
      location: ev.location, notes: ev.notes,
      calId: ev.calId, reminder: ev.reminder,
      reminders: Array.isArray(ev.reminders) ? ev.reminders.slice() : undefined,
      date,
      enddate: ev.enddate ? U().addDays(date, spanDays(ev)) : date,
      start: ev.start, end: ev.end,
      recur: ev.recur || null,
      isRec, isHoliday: ev.calId === 'holidays',
      baseDate: date, isOverride: false
    };
    const ov = ev.overrides && ev.overrides[date];
    if (ov) {
      const has = key => Object.prototype.hasOwnProperty.call(ov, key);
      occ.isOverride = true;
      if (ov.date && ov.date !== date) occ.date = ov.date;
      if (has('start')) occ.start = ov.start;
      if (has('end')) occ.end = ov.end;
      if (ov.title != null) occ.title = ov.title;
      if (ov.location != null) occ.location = ov.location;
      if (ov.notes != null) occ.notes = ov.notes;
      if (has('reminder')) occ.reminder = ov.reminder;
      if (has('reminders')) occ.reminders = Array.isArray(ov.reminders) ? ov.reminders.slice() : undefined;

      // Missing fields inherit from the series. Explicit null is meaningful:
      // start:null converts this occurrence to all-day, while an omitted start
      // must never do so for title/location-only edits.
      if (occ.start == null) {
        occ.start = null;
        occ.end = null;
        if (has('enddate')) {
          occ.enddate = ov.enddate && ov.enddate >= occ.date ? ov.enddate : occ.date;
        } else {
          occ.enddate = ev.enddate ? U().addDays(occ.date, spanDays(ev)) : occ.date;
        }
      } else if (has('enddate')) {
        occ.enddate = ov.enddate && ov.enddate >= occ.date ? ov.enddate : occ.date;
      } else {
        const spills = occ.end <= occ.start;
        const natural = U().diffDays(date, ev.enddate || date); // day offset of stored end
        occ.enddate = U().addDays(occ.date, spills ? 1 : Math.max(0, natural));
      }
    }
    return occ;
  }

  /* Occurrence dates of a recurring event overlapping the scan window,
     computed by the hardened engine. Returns slot dates ascending,
     EXDATEs removed, RDATEs merged in, COUNT/UNTIL honored. */
  function recurSlots(ev, scanFrom, toYmd) {
    const dates = R().expand(ev.recur, ev.date, scanFrom, toYmd,
      { tz: TZ().zoneOf(ev), startMin: ev.start });
    const set = new Set(dates);
    for (const rd of ev.rdates || []) if (rd >= scanFrom && rd <= toYmd) set.add(rd);
    for (const ex of ev.exdates || []) set.delete(ex);
    return [...set].sort(U().cmp);
  }

  function effectiveOccEnd(occ) {
    // makeOcc already folds an override's own overnight/spanning semantics
    // into enddate. Base occurrences still need the legacy spill adjustment.
    if (occ.isOverride) return occ.enddate;
    if (occ.start != null && occ.end != null && occ.end <= occ.start) {
      return U().addDays(occ.enddate, 1);
    }
    return occ.enddate;
  }

  function recurringScanMargins(ev) {
    let back = spanDays(ev) + (ev.start != null && ev.end != null && ev.end <= ev.start ? 1 : 0);
    let forward = 0;
    for (const slot of Object.keys(ev.overrides || {})) {
      const occ = makeOcc(ev, slot, true);
      const occEnd = effectiveOccEnd(occ);
      // Slot before the visible window but moved/extended into it.
      back = Math.max(back, Math.max(0, U().diffDays(slot, occEnd)));
      // Slot after the visible window but moved backwards into it.
      forward = Math.max(forward, Math.max(0, U().diffDays(occ.date, slot)));
    }
    return { back, forward };
  }

  /* Materialize one event's occurrences overlapping [fromYmd, toYmd]. */
  function expandOne(ev, fromYmd, toYmd, out) {
    if (!ev.recur) {
      const occ = makeOcc(ev, ev.date, false);
      const occEnd = effectiveOccEnd(occ);
      if (occEnd >= fromYmd && occ.date <= toYmd) out.push(occ);
      return;
    }
    // The recurrence engine works on ORIGINAL slot dates. Detached overrides
    // can move those slots across the requested window in either direction,
    // so widen both scan edges enough to recover every overlapping override.
    const { back, forward } = recurringScanMargins(ev);
    const scanFrom = U().addDays(fromYmd, -back);
    const scanTo = U().addDays(toYmd, forward);
    for (const d of recurSlots(ev, scanFrom, scanTo)) {
      const occ = makeOcc(ev, d, true);
      const occEnd = effectiveOccEnd(occ);
      if (occEnd >= fromYmd && occ.date <= toYmd) out.push(occ);
    }
  }

  /* Build a single occurrence from a known event + slot date.
     `date` for a recurring event is a recurrence SLOT date, not an arbitrary
     display date — callers must verify series membership (see occurrenceOf
     in store.js) before constructing. */
  function occurrenceOf(ev, date) {
    if (!ev || !date) return null;
    if (!ev.recur) return date === ev.date ? makeOcc(ev, ev.date, false) : null;
    if (!recurSlots(ev, date, date).includes(date)) return null;
    return makeOcc(ev, date, true);
  }

  return { spanDays, makeOcc, recurSlots, effectiveOccEnd, recurringScanMargins, expandOne, occurrenceOf };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['StoreEvents'] = StoreEvents; }

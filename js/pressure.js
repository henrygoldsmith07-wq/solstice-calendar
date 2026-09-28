'use strict';
/* ------------------------------------------------------------------ *
 * Pressure — how committed a day actually is.
 *
 * The overlap layout already *shows* a double-booking, and the task
 * scheduler already repairs task-block clashes. Neither answers the
 * question a person asks looking at a week: "is Thursday survivable?"
 *
 * A day can be fully booked without a single overlap — nine hours of
 * back-to-back events with no gap is not a conflict, it is a day that
 * will not survive the first thing that runs late. That is the same
 * worldview the simulator and recovery mode already take, applied to
 * ordinary events rather than to task blocks.
 *
 * Everything here is a pure function over occurrences, so it is
 * testable without a DOM and costs nothing when nothing is scheduled.
 *
 * Two numbers are reported, deliberately kept apart:
 *   bookedMin     the sum of every event's duration
 *   committedMin  the union of the time actually occupied
 * They differ by exactly the double-booked time, so "7h of events in
 * 5h of clock" is stated rather than averaged away.
 * ------------------------------------------------------------------ */
const Pressure = (() => {

  const DEFAULTS = {
    /* A gap smaller than this is not a break — it is a handover. */
    minGapMin: 10,
    /* Committed-minute thresholds for the three non-clear levels. */
    busyMin: 240,
    tightMin: 360,
    overloadedMin: 480,
    /* A run of this many events with no real gap is itself a warning,
       however few minutes it adds up to. */
    backToBackRun: 4,
    /* Count scheduled task blocks as commitments. They occupy the day
       exactly as an event does; only their origin differs. */
    includeTasks: true
  };

  const addDays = (ymd, n) => (typeof globalThis !== 'undefined' && globalThis.U)
    ? globalThis.U.addDays(ymd, n)
    : ymd;

  /* Timed segments a single occurrence contributes, by date. An event
     ending at or before it starts wraps past midnight, so it lands on
     two days — the same rule findConflicts() applies. */
  function segmentsOf(occ, opts) {
    if (!occ || occ.start == null) return [];          // all-day: no clock time
    if (occ.isHoliday) return [];                      // a holiday is not an appointment
    if (occ.isTask && !opts.includeTasks) return [];
    const start = occ.start;
    const wraps = occ.end == null || occ.end <= start;
    const label = occ.title || '(untitled)';
    if (!wraps) {
      return [{ date: occ.date, s: start, e: Math.min(1440, occ.end), title: label, isTask: !!occ.isTask }];
    }
    const segs = [{ date: occ.date, s: start, e: 1440, title: label, isTask: !!occ.isTask }];
    const spill = Math.min(1440, occ.end == null ? 0 : occ.end);
    if (spill > 0) segs.push({ date: addDays(occ.date, 1), s: 0, e: spill, title: label, isTask: !!occ.isTask });
    return segs;
  }

  /* Union length of a set of intervals — double-booked time counted once. */
  function unionMinutes(sorted) {
    let total = 0, openStart = null, openEnd = null;
    for (const seg of sorted) {
      if (openStart === null) { openStart = seg.s; openEnd = seg.e; continue; }
      if (seg.s <= openEnd) { if (seg.e > openEnd) openEnd = seg.e; continue; }
      total += openEnd - openStart;
      openStart = seg.s; openEnd = seg.e;
    }
    if (openStart !== null) total += openEnd - openStart;
    return total;
  }

  /* Pairs that genuinely share clock time. Reported as pairs rather than
     as a count so the UI can name both sides. */
  function findOverlaps(sorted) {
    const out = [];
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const a = sorted[i], b = sorted[j];
        if (b.s >= a.e) break;                          // sorted by start: nothing later can overlap
        out.push({ a: a.title, b: b.title, minutes: Math.min(a.e, b.e) - Math.max(a.s, b.s) });
      }
    }
    return out;
  }

  /* Chains of segments separated by less than minGapMin. A run of one is
     not a run, so only chains of two or more are returned. */
  function findRuns(sorted, minGapMin) {
    const runs = [];
    let chain = [];
    let reach = null;
    for (const seg of sorted) {
      if (reach !== null && seg.s - reach < minGapMin) {
        chain.push(seg);
        if (seg.e > reach) reach = seg.e;
        continue;
      }
      if (chain.length > 1) runs.push(chain);
      chain = [seg];
      reach = seg.e;
    }
    if (chain.length > 1) runs.push(chain);
    return runs.map(chain => ({
      count: chain.length,
      startMin: chain[0].s,
      endMin: Math.max(...chain.map(s => s.e)),
      titles: chain.map(s => s.title)
    }));
  }

  /* The longest clear stretch between the first start and the last end.
     Time before the day's first event and after its last is not counted:
     an empty evening is not a gap inside a packed afternoon. */
  function longestInnerGap(sorted) {
    let longest = 0, reach = null;
    for (const seg of sorted) {
      if (reach !== null && seg.s > reach) longest = Math.max(longest, seg.s - reach);
      if (reach === null || seg.e > reach) reach = seg.e;
    }
    return longest;
  }

  /**
   * Pressure for a single day.
   * @param {Array} occurrences occurrences already filtered to this date
   *   (plus any that wrap into it — segmentsOf places those correctly).
   */
  function forDay(date, occurrences, options) {
    const opts = Object.assign({}, DEFAULTS, options || {});
    const segs = [];
    for (const occ of occurrences || []) {
      for (const seg of segmentsOf(occ, opts)) if (seg.date === date && seg.e > seg.s) segs.push(seg);
    }
    const allDayCount = (occurrences || [])
      .filter(o => o && o.start == null && !o.isHoliday && o.date === date).length;

    const base = {
      date,
      timedCount: segs.length,
      allDayCount,
      bookedMin: 0,
      committedMin: 0,
      doubleBookedMin: 0,
      spanMin: 0,
      firstStart: null,
      lastEnd: null,
      longestGapMin: 0,
      overlaps: [],
      runs: [],
      level: 'clear',
      reasons: []
    };
    if (!segs.length) return base;

    const sorted = segs.slice().sort((x, y) => x.s - y.s || x.e - y.e);
    const bookedMin = sorted.reduce((sum, seg) => sum + (seg.e - seg.s), 0);
    const committedMin = unionMinutes(sorted);
    const firstStart = sorted[0].s;
    const lastEnd = Math.max(...sorted.map(s => s.e));
    const overlaps = findOverlaps(sorted);
    const runs = findRuns(sorted, opts.minGapMin);
    const longestGapMin = longestInnerGap(sorted);
    const longestRun = runs.reduce((best, run) => Math.max(best, run.count), 0);

    /* Level: minutes set the floor, structure can only raise it. A day is
       never called clear while something is double-booked. */
    let level = committedMin >= opts.overloadedMin ? 'overloaded'
      : committedMin >= opts.tightMin ? 'tight'
      : committedMin >= opts.busyMin ? 'busy'
      : 'clear';
    const raise = target => {
      const order = ['clear', 'busy', 'tight', 'overloaded'];
      if (order.indexOf(target) > order.indexOf(level)) level = target;
    };
    if (overlaps.length) raise('tight');
    if (longestRun >= opts.backToBackRun) raise('tight');

    const reasons = [];
    if (overlaps.length) {
      reasons.push(overlaps.length === 1
        ? `“${overlaps[0].a}” and “${overlaps[0].b}” overlap by ${overlaps[0].minutes} min`
        : `${overlaps.length} overlapping pairs`);
    }
    if (longestRun >= 2) {
      const worst = runs.find(run => run.count === longestRun);
      reasons.push(`${longestRun} events back to back with under ${opts.minGapMin} min between them`);
      if (worst && worst.endMin - worst.startMin >= 180) {
        reasons.push(`${Math.round((worst.endMin - worst.startMin) / 60 * 10) / 10}h without a real break`);
      }
    }
    if (committedMin >= opts.busyMin) {
      reasons.push(`${Math.round(committedMin / 60 * 10) / 10}h committed`);
    }
    if (bookedMin > committedMin) {
      reasons.push(`${Math.round((bookedMin - committedMin) / 60 * 10) / 10}h of that is double-booked`);
    }

    return {
      date,
      timedCount: segs.length,
      allDayCount,
      bookedMin,
      committedMin,
      doubleBookedMin: bookedMin - committedMin,
      spanMin: lastEnd - firstStart,
      firstStart,
      lastEnd,
      longestGapMin,
      overlaps,
      runs,
      level,
      reasons
    };
  }

  /** Pressure for every date in [fromYmd, toYmd], oldest first. */
  function forRange(fromYmd, toYmd, occurrences, options) {
    const out = [];
    for (let d = fromYmd; d <= toYmd; d = addDays(d, 1)) {
      out.push(forDay(d, occurrences, options));
      if (out.length > 400) break;                    // guard against a bad range
    }
    return out;
  }

  /** One short line for a badge tooltip, or '' when there is nothing to say. */
  function summarize(day) {
    if (!day || day.level === 'clear') return '';
    const head = day.level === 'overloaded' ? 'Overloaded'
      : day.level === 'tight' ? 'Tight' : 'Busy';
    return day.reasons.length ? `${head} — ${day.reasons.join('; ')}` : head;
  }

  return { forDay, forRange, summarize, DEFAULTS,
    _segmentsOf: segmentsOf, _unionMinutes: unionMinutes, _findRuns: findRuns };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Pressure"] = Pressure; }

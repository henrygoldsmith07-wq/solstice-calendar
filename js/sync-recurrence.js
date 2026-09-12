/* Solstice Calendar — §7/§8 normalized recurrence translation layer.
 *
 *   Google RRULE rows  ↘
 *                       Solstice recur  ← (Recur.parse / Recur.serialize)
 *   Graph pattern      ↗
 *
 * Provider payloads never leak into common application logic: adapters hand
 * raw recurrence here and get a Solstice `recur` object back, and Solstice
 * recur goes back out as provider shape. If a provider recurrence cannot be
 * represented losslessly in Solstice's model, the layer says so
 * ({ providerOwned: true }) instead of silently simplifying — the caller
 * keeps the provider-owned original on the sync mapping.
 */
'use strict';

const SyncRecurrence = (() => {
  const R = () => globalThis.Recur;

  /* ---------- Solstice recur ↔ RRULE rows (Google) ---------- */

  function solsticeToRrule(recur) {
    if (!recur || !recur.freq) return null;
    const raw = R().serialize(recur);
    const list = Array.isArray(raw) ? raw : [raw];
    // Recur.serialize emits the bare rule text; wire protocol wants the prefix
    const rows = list.map(r => /^RRULE:/i.test(r) ? r : 'RRULE:' + r);
    return rows;                                       // ['RRULE:...'] (+EXDATE handled separately)
  }

  function rruleToSolstice(rows, eventDateYmd) {
    const rrule = (rows || []).find(r => /^RRULE:/i.test(r));
    if (!rrule) return { recur: null };
    const parsed = R().parse(rrule.slice(6).trim());
    if (!parsed || !parsed.freq) return { providerOwned: true, reason: 'unparseable RRULE' };
    // Solstice's own semantics (freq D/W/M/Y, interval, byday, count, until,
    // bymonth, bymonthday, wkst) — Recur.parse already maps RRULE onto them.
    return { recur: normalize(parsed) };
  }

  function normalize(r) {
    if (!r || !['D', 'W', 'M', 'Y'].includes(r.freq)) return null;
    const out = { freq: r.freq, interval: Math.max(1, parseInt(r.interval, 10) || 1) };
    for (const k of ['byday', 'bymonth', 'bymonthday']) {
      if (Array.isArray(r[k]) && r[k].length) out[k] = r[k].slice();
    }
    if (r.count) out.count = +r.count;
    if (r.until) out.until = r.until;
    if (r.wkst) out.wkst = r.wkst;
    return out;
  }

  /* ---------- Google remote row → Solstice pieces (series + exceptions) ---------- */

  /* Google series master: `recurrence` rows. Edited/deleted occurrences are
     standalone events with recurringEventId + originalStart — the caller maps
     those onto Solstice overrides/exdates keyed by the ORIGINAL slot date. */
  function googleMasterToSolstice(remoteRow) {
    if (remoteRow.recurringEventId) {
      // an occurrence/exception, not a master
      const orig = remoteRow.originalStart && (remoteRow.originalStart.dateTime || remoteRow.originalStart.date);
      return { kind: 'exception', originalDate: orig ? String(orig).slice(0, 10) : null };
    }
    if (!remoteRow.recurrence || !remoteRow.recurrence.length) return { kind: 'standalone', recur: null };
    const res = rruleToSolstice(remoteRow.recurrence, remoteRow.start && (remoteRow.start.date || (remoteRow.start.dateTime || '').slice(0, 10)));
    if (res.providerOwned) return { kind: 'master', providerOwned: true, reason: res.reason, raw: remoteRow.recurrence };
    const exdates = (remoteRow.recurrence || []).filter(r => /^EXDATE:/i.test(r))
      .flatMap(r => r.slice(7).split(',').map(s => s.replace(/[TzZ].*$/, '').replace(/(\d{4})(\d{2})(\d{2}).*/, '$1-$2-$3')))
      .filter(Boolean);
    return { kind: 'master', recur: res.recur, exdates };
  }

  /* Solstice event → Google recurrence rows (masters only) */
  function solsticeToGoogle(ev) {
    if (!ev || !ev.recur) return null;
    const rows = solsticeToRrule(ev.recur) || [];
    if (!rows.length) return null;
    for (const d of (ev.exdates || [])) rows.push('EXDATE:' + d.replace(/-/g, ''));
    return rows;
  }

  /* ---------- Microsoft Graph pattern ↔ Solstice ---------- */

  function graphToSolstice(input) {
    // accept either the full Graph recurrence {pattern, range} or a bare pattern
    const pattern = input && input.pattern ? input.pattern : input;
    const res = graphPatternToSolstice(pattern);
    if (res.recur) Object.assign(res.recur, graphRangeOf(input));   // count / until
    return res;
  }

  function graphPatternToSolstice(pattern) {
    if (!pattern || !pattern.type) return { providerOwned: true, reason: 'no pattern' };
    const interval = Math.max(1, parseInt(pattern.interval, 10) || 1);
    const t = pattern.type;
    if (t === 'daily') return { recur: { freq: 'D', interval } };
    if (t === 'weekly') {
      const byday = (pattern.daysOfWeek || []).map(d => ({ monday: 'MO', tuesday: 'TU', wednesday: 'WE', thursday: 'TH', friday: 'FR', saturday: 'SA', sunday: 'SU' }[String(d).toLowerCase()])).filter(Boolean);
      if (!byday.length) return { providerOwned: true, reason: 'weekly without daysOfWeek' };
      const out = { freq: 'W', interval, byday };
      if (pattern.firstDayOfWeek) {
        const wkst = { monday: 'MO', sunday: 'SU', saturday: 'SA' }[String(pattern.firstDayOfWeek).toLowerCase()];
        if (wkst) out.wkst = wkst;
      }
      return { recur: out };
    }
    if (t === 'absoluteMonthly') {
      return { recur: { freq: 'M', interval, bymonthday: [parseInt(pattern.dayOfMonth, 10)].filter(Number.isFinite) } };
    }
    if (t === 'relativeMonthly') {
      // e.g. "third Friday of every 2 months" → byday '3FR' (Solstice supports ordinal byday)
      const idxMap = { first: '1', second: '2', third: '3', fourth: '4', last: '-1' };
      const ord = idxMap[String(pattern.index || '').toLowerCase()];
      const dow = (pattern.daysOfWeek || [])[0];
      const by = dow && ord ? ({ monday: 'MO', tuesday: 'TU', wednesday: 'WE', thursday: 'TH', friday: 'FR', saturday: 'SA', sunday: 'SU' }[dow.toLowerCase()] || '') : '';
      if (!by) return { providerOwned: true, reason: 'relativeMonthly without index/day' };
      return { recur: { freq: 'M', interval, byday: [ord + by] } };
    }
    if (t === 'absoluteYearly') {
      const out = { freq: 'Y', interval };
      if (pattern.month) out.bymonth = [+pattern.month];
      if (pattern.dayOfMonth) out.bymonthday = [+pattern.dayOfMonth];
      return { recur: out };
    }
    return { providerOwned: true, reason: 'unsupported Graph pattern type ' + t };
  }

  /* range: { type: endDate | noEnd | numbered, endDate, numberOfOccurrences } */
  function graphRangeOf(input) {
    const range = input && input.pattern ? input.range : (input && input.range);
    if (!range) return {};
    if (range.type === 'numbered' && range.numberOfOccurrences) return { count: +range.numberOfOccurrences };
    if (range.type === 'endDate' && range.endDate) return { until: { date: String(range.endDate).slice(0, 10) } };
    return {};
  }

  function solsticeToGraph(ev) {
    const r = ev && ev.recur;
    if (!r || !r.freq) return null;
    let pattern;
    if (r.freq === 'D') {
      pattern = { type: 'daily', interval: r.interval };
    } else if (r.freq === 'W') {
      pattern = { type: 'weekly', interval: r.interval,
        daysOfWeek: (r.byday || []).map(b => ({ MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' }[b.replace(/^[+-]?\d{0,2}/, '')] || 'Monday')).filter(Boolean) };
      if (r.wkst === 'MO' || r.wkst === 'SU' || r.wkst === 'SA') pattern.firstDayOfWeek = { MO: 'Monday', SU: 'Sunday', SA: 'Saturday' }[r.wkst];
    } else if (r.freq === 'M') {
      const ordDay = (r.byday || [])[0];
      if (ordDay && /^[+-]?\d+(MO|TU|WE|TH|FR|SA|SU)$/.test(ordDay)) {
        const m = /^([+-]?\d+)(MO|TU|WE|TH|FR|SA|SU)$/.exec(ordDay);
        pattern = { type: 'relativeMonthly', interval: r.interval,
          index: m[1] === '-1' ? 'last' : ({ 1: 'first', 2: 'second', 3: 'third', 4: 'fourth' }[m[1]] || 'first'),
          daysOfWeek: [{ MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday' }[m[2]]] };
      } else if (r.bymonthday && r.bymonthday.length) {
        pattern = { type: 'absoluteMonthly', interval: r.interval, dayOfMonth: r.bymonthday[0] };
      } else {
        // monthly from the event's own date
        return { providerOwned: true, reason: 'monthly recurrence without byday/bymonthday' };
      }
    } else if (r.freq === 'Y') {
      if (!r.bymonth || !r.bymonthday) {
        return { providerOwned: true, reason: 'yearly recurrence without bymonth/bymonthday' };
      }
      pattern = { type: 'absoluteYearly', interval: r.interval, month: r.bymonth[0], dayOfMonth: r.bymonthday[0] };
    }
    const range = r.count ? { type: 'numbered', numberOfOccurrences: r.count }
      : r.until && r.until.date ? { type: 'endDate', endDate: r.until.date }
      : { type: 'noEnd' };
    return { pattern, range };
  }

  return {
    solsticeToRrule, rruleToSolstice,
    googleMasterToSolstice, solsticeToGoogle,
    graphToSolstice, solsticeToGraph, normalize
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['SyncRecurrence'] = SyncRecurrence; }

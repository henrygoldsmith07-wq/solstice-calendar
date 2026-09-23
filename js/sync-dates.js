/* Solstice Calendar — §5/§6 shared external-calendar date boundary helpers.
 *
 * ONE place for the conversions that used to be scattered across adapters:
 *   - all-day events: provider EXCLUSIVE end date ↔ Solstice INCLUSIVE enddate
 *   - timed events:   Solstice (date, minutes, tz) ↔ provider RFC3339 + IANA tz
 *
 * All conversions are instant-based (UTC milliseconds underneath), so an
 * event keeps the same wall time in its own zone across repeated syncs and
 * never drifts by an hour at DST boundaries.
 */
'use strict';

const SyncDates = (() => {
  const TZg = () => globalThis.TZ;

  /* ---------- YMD arithmetic (calendar-day, timezone-free by definition) ---------- */

  function ymdToUtc(ymd) { return new Date(ymd + 'T00:00:00Z').getTime(); }
  function utcToYmd(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function addDays(ymd, n) { return utcToYmd(ymdToUtc(ymd) + n * 86400000); }
  function daysBetween(a, b) { return Math.round((ymdToUtc(b) - ymdToUtc(a)) / 86400000); }

  /* provider end EXCLUSIVE ↔ Solstice enddate INCLUSIVE */
  function exclusiveEndToInclusive(ymd) { return ymd ? addDays(ymd, -1) : null; }
  function inclusiveEndToExclusive(ymd) { return ymd ? addDays(ymd, 1) : null; }

  /* ---------- timed events: RFC3339 ↔ Solstice wall time ---------- */

  function fmtOffset(minutes) {
    if (!minutes) return 'Z';
    const sign = minutes < 0 ? '-' : '+';
    const a = Math.abs(minutes);
    return sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
  }
  function parseOffset(str) {
    if (!str || str === 'Z' || str === 'z') return 0;
    const m = /^([+-])(\d{2}):?(\d{2})$/.exec(str);
    if (!m) return 0;
    return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]);
  }

  /* RFC3339 '2026-09-12T15:30:00+01:00' | '...Z' | '...:.000' (Graph) →
     { date, minutes, offsetMin } — slice-based (no regex escapes to trip over) */
  function parseRfc3339(dt) {
    dt = String(dt || '');
    if (dt.length < 16 || dt[4] !== '-' || dt[7] !== '-' || dt[10] !== 'T' && dt[10] !== 't' || dt[13] !== ':') return null;
    const digits = (a, b) => { const part = dt.slice(a, b); return /^\d+$/.test(part) ? +part : NaN; };
    const y = digits(0, 4), mo = digits(5, 7), d = digits(8, 10);
    const hh = digits(11, 13), mm = digits(14, 16);
    if ([y, mo, d, hh, mm].some(Number.isNaN) || mo < 1 || mo > 12 || d < 1 || hh > 23 || mm > 59) return null;
    const probe = new Date(Date.UTC(y, mo - 1, d));
    if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
    let rest = dt.slice(16);
    if (rest[0] === ':') rest = rest.slice(1);            // optional seconds
    if (/^\d{2}/.test(rest)) {
      const seconds = +rest.slice(0, 2);
      if (seconds > 59) return null;
      rest = rest.slice(2);                               // skip seconds
    }
    if (rest[0] === '.') rest = rest.slice(1).replace(/^\d+/, '');  // skip fractional seconds
    let offsetMin = 0;
    if (rest && rest !== 'Z' && rest !== 'z') {
      const om = /^([+-])(\d{2}):?(\d{2})?$/.exec(rest);
      if (!om) return null;
      const oh = +om[2], omin = +(om[3] || 0);
      if (oh > 23 || omin > 59) return null;
      offsetMin = (om[1] === '-' ? -1 : 1) * (oh * 60 + omin);
    }
    return { date: dt.slice(0, 10), minutes: hh * 60 + mm, offsetMin };
  }

  /* Solstice timed event (date, minutes in `tz`) → UTC instant */
  function wallToInstant(dateYmd, minutes, tz) {
    const zone = TZg().isValidZone(tz) ? tz : TZg().localZone;
    return TZg().wallToUtc(dateYmd, minutes, zone);
  }

  /* Solstice timed event → provider RFC3339 string with the event's own offset.
     The offset is the one in force at that wall time in that zone (DST-correct). */
  function toRfc3339(dateYmd, minutes, tz) {
    const zone = TZg().isValidZone(tz) ? tz : TZg().localZone;
    const instant = wallToInstant(dateYmd, minutes, zone);
    const off = TZg().offsetAt(instant, zone);
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');
    return `${dateYmd}T${hh}:${mm}:00${fmtOffset(off)}`;
  }

  /* provider {dateTime, timeZone} → Solstice wall pieces in the EVENT zone.
     The instant is authoritative; the wall time is re-derived in the event's
     zone so an event that was stored with a different offset still shows the
     same physical moment. */
  function fromRfc3339(dt, eventTz) {
    const p = parseRfc3339(dt);
    if (!p) return null;
    const instant = ymdToUtc(p.date) + p.minutes * 60000 - p.offsetMin * 60000;
    const zone = TZg().isValidZone(eventTz) ? eventTz : null;
    if (!zone) {
      // no zone available: trust the stated offset's wall time (floating local)
      return { date: p.date, minutes: p.minutes, tz: null };
    }
    const wall = TZg().utcToWall(instant, zone);
    return { date: wall.ymd, minutes: wall.min, tz: zone };
  }

  /* build start/end fields for a Solstice timed event on a provider row */
  function timedToLocalFields(startDt, endDt, eventTz) {
    const s = fromRfc3339(startDt, eventTz);
    if (!s) return null;
    const eRaw = fromRfc3339(endDt, s.tz) || s;
    // an end before its start (or exactly midnight of the start day that
    // belongs to the NEXT day per provider data) crosses midnight
    const patch = { date: s.date, start: s.minutes, tz: s.tz || undefined };
    if (eRaw.date > s.date) {
      patch.end = eRaw.minutes;
      patch.enddate = eRaw.date;
    } else {
      patch.end = Math.max(eRaw.minutes, s.minutes + 5);
      patch.enddate = null;
    }
    return patch;
  }

  return {
    exclusiveEndToInclusive, inclusiveEndToExclusive,
    addDays, daysBetween, ymdToUtc, utcToYmd,
    fmtOffset, parseOffset, parseRfc3339,
    wallToInstant, toRfc3339, fromRfc3339, timedToLocalFields
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['SyncDates'] = SyncDates; }

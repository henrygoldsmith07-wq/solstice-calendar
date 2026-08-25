'use strict';
/* ------------------------------------------------------------------ *
 * TZ — IANA timezone math built on Intl (no dependencies).
 *
 * Wall-clock model: an event's date + minutes are wall time in the
 * event's IANA zone (ev.tz). This module converts between wall time
 * and absolute instants, handling DST transitions deterministically:
 *   - spring-forward gap (nonexistent wall time) → shifted forward
 *   - fall-back overlap (ambiguous wall time)    → earlier instant
 * Also derives minimal RFC 5545 VTIMEZONE components for export.
 * ------------------------------------------------------------------ */
const TZ = (() => {

  const localZone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
    catch (e) { return 'UTC'; }
  })();

  const pad2 = n => String(n).padStart(2, '0');
  const ymdOf = p => `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;

  const dtfCache = new Map();
  function dtf(zone) {
    let f = dtfCache.get(zone);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
      });
      dtfCache.set(zone, f);
    }
    return f;
  }

  function isValidZone(name) {
    if (!name || typeof name !== 'string') return false;
    try {
      // Resolving a bogus zone throws in all modern engines.
      new Intl.DateTimeFormat('en-US', { timeZone: name }).format(0);
      return true;
    } catch (e) { return false; }
  }
  const zoneOf = ev => (isValidZone(ev && ev.tz) ? ev.tz : localZone);

  /* wall-clock parts of an instant in a zone */
  function wallParts(epochMs, zone) {
    const parts = dtf(zone).formatToParts(new Date(epochMs));
    const get = t => Number(parts.find(p => p.type === t).value);
    let h = get('hour');
    if (h === 24) h = 0; // some engines emit hour 24 for midnight
    return { y: get('year'), m: get('month'), d: get('day'), h, min: get('minute') };
  }

  /* offset (minutes east of UTC) of `zone` at instant `epochMs` */
  function offsetAt(epochMs, zone) {
    const w = wallParts(epochMs, zone);
    return Math.round((Date.UTC(w.y, w.m - 1, w.d, w.h, w.min) - epochMs) / 60000);
  }

  function utcToWall(epochMs, zone) {
    const w = wallParts(epochMs, zone);
    return { ymd: ymdOf(w), min: w.h * 60 + w.min };
  }

  /* naive wall time in `zone` → UTC instant. Deterministic at DST edges:
     - unambiguous        → exact instant
     - ambiguous (fall-back overlap) → earlier instant
     - gap (spring-forward) → pre-transition-offset reading, i.e. the
       instant just after the jump ("02:30 → 03:30"), matching common
       calendar implementations */
  function wallToUtc(ymd, min, zone) {
    const [y, m, d] = ymd.split('-').map(Number);
    const t0 = Date.UTC(y, m - 1, d, Math.floor(min / 60), min % 60);
    const off1 = offsetAt(t0, zone);        // offset candidate #1
    const t1 = t0 - off1 * 60000;
    if (offsetAt(t1, zone) === off1) return t1;
    const off2 = offsetAt(t1, zone);        // offset candidate #2 (other side)
    const t2 = t0 - off2 * 60000;
    if (offsetAt(t2, zone) === off2) return Math.min(t1, t2); // ambiguous
    return t1;                              // gap: jump forward past the hole
  }

  /* UTC instant ↔ "YYYYMMDDThhmmssZ" compact helpers for ICS */
  function toUtcCompact(epochMs) {
    const d = new Date(epochMs);
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) +
      'T' + pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds()) + 'Z';
  }
  function fromUtcCompact(s) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(s).trim());
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  }

  /* '+HHMM' / '-HHMM' label for a minute offset */
  const offsetLabel = min => {
    const sign = min < 0 ? '-' : '+';
    const a = Math.abs(min);
    return sign + pad2(Math.floor(a / 60)) + pad2(a % 60);
  };

  /* ---------------- transition detection (for VTIMEZONE) ---------------- */

  /* Offsets at DST transitions within [janYear .. janYear+years]. Minute precision. */
  function transitions(zone, startYear, years) {
    const out = [];
    let t = Date.UTC(startYear, 0, 1);
    const end = Date.UTC(startYear + years, 0, 1);
    let prevOff = offsetAt(t, zone);
    const step = 6 * 3600000; // 6h coarse scan
    while (t < end) {
      const next = t + step;
      const off = offsetAt(next, zone);
      if (off !== prevOff) {
        // binary search (t, next] down to the minute
        let lo = t, hi = next;
        while (hi - lo > 60000) {
          const mid = Math.floor((lo + hi) / 2 / 60000) * 60000;
          if (offsetAt(mid, zone) === prevOff) lo = mid; else hi = mid;
        }
        out.push({ at: hi, before: prevOff, after: off });
        prevOff = off;
      }
      t = next;
    }
    return out;
  }

  /* nth-weekday selector from a day-of-month: 1..7→1st, 8..14→2nd, ≥25→last(-1) */
  function bydaySelector(dayOfMonth, dowShort) {
    if (dayOfMonth >= 25) return '-1' + dowShort;
    return String(Math.ceil(dayOfMonth / 7)) + dowShort;
  }

  /* Minimal VTIMEZONE covering [year .. year+1]. Good enough for calendar
     interop: consumers apply OFFSETFROM/TO and the yearly RRULEs. */
  function vtimezone(zoneId, year) {
    const trs = transitions(zoneId, year, 2);
    const L = ['BEGIN:VTIMEZONE', 'TZID:' + zoneId];
    if (!trs.length) {
      const off = offsetAt(Date.UTC(year, 6, 1), zoneId);
      L.push('BEGIN:STANDARD',
        'DTSTART:' + year + '0101T000000',
        'TZOFFSETFROM:' + offsetLabel(off),
        'TZOFFSETTO:' + offsetLabel(off),
        'END:STANDARD');
    } else {
      for (const tr of trs) {
        const wallBefore = utcToWall(tr.at - 60000, zoneId); // last pre-transition wall clock
        const kind = tr.after > tr.before ? 'DAYLIGHT' : 'STANDARD';
        const w = wallBefore.ymd.split('-');
        const sel = bydaySelector(Number(w[2]), ['SU','MO','TU','WE','TH','FR','SA'][new Date(Date.UTC(+w[0], +w[1] - 1, +w[2])).getUTCDay()]);
        L.push('BEGIN:' + kind,
          'DTSTART:' + w[0] + w[1] + w[2] + 'T' + pad2(Math.floor(wallBefore.min / 60)) + pad2(wallBefore.min % 60) + '00',
          'RRULE:FREQ=YEARLY;BYMONTH=' + Number(w[1]) + ';BYDAY=' + sel,
          'TZOFFSETFROM:' + offsetLabel(tr.before),
          'TZOFFSETTO:' + offsetLabel(tr.after),
          'END:' + kind);
      }
    }
    L.push('END:VTIMEZONE');
    return L;
  }

  /* ---------------- display helpers (timezone UI) ---------------- */

  /* Curated IANA list for pickers (editor, display zone, secondary axis). */
  const COMMON_ZONES = [
    'UTC',
    'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid', 'Europe/Athens',
    'America/New_York', 'America/Toronto', 'America/Chicago', 'America/Denver',
    'America/Los_Angeles', 'America/Vancouver', 'America/Sao_Paulo',
    'Africa/Cairo', 'Africa/Johannesburg',
    'Asia/Jerusalem', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Shanghai',
    'Asia/Hong_Kong', 'Asia/Singapore', 'Asia/Tokyo', 'Asia/Seoul',
    'Australia/Sydney', 'Pacific/Auckland'
  ];

  /* wall time in one zone → wall time in another (same instant) */
  function convertWall(ymd, min, fromZone, toZone) {
    const from = isValidZone(fromZone) ? fromZone : localZone;
    const to = isValidZone(toZone) ? toZone : localZone;
    if (from === to) return { ymd, min };
    return utcToWall(wallToUtc(ymd, min, from), to);
  }

  /* short zone label: 'Europe/London' → 'GMT'/'BST' etc. */
  function shortZone(zone) {
    if (!isValidZone(zone)) return '';
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, timeZoneName: 'short'
      }).formatToParts(new Date());
      const t = parts.find(p => p.type === 'timeZoneName');
      return t ? t.value : zone;
    } catch (e) { return zone; }
  }

  return {
    COMMON_ZONES,
    localZone, isValidZone, zoneOf,
    offsetAt, utcToWall, wallToUtc, convertWall, shortZone,
    toUtcCompact, fromUtcCompact, offsetLabel,
    transitions, vtimezone
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["TZ"] = TZ; }

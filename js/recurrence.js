'use strict';
/* ------------------------------------------------------------------ *
 * Recur — hardened RRULE engine (pure functions, no DOM).
 *
 * Rule shape (as stored on events):
 *   { freq: 'D'|'W'|'M'|'Y', interval >= 1, count?,
 *     until?: { date:'YYYY-MM-DD' } | { utc:<ms> } | { ymd, min },  // floating
 *     byday?: ['-1FR','2MO','WE'],       // optional ordinal prefix
 *     bymonthday?: [1,-1,15],
 *     bymonth?: [1..12],
 *     bysetpos?: [1,-1],
 *     wkst?: 'MO' }                      // default MO (RFC 5545)
 *
 * Semantics follow RFC 5545 for the supported subset:
 *   - BY* parts filter/expand candidates inside each period.
 *   - COUNT counts generated occurrences from the series start
 *     (before EXDATE removal).
 *   - Expansion jumps whole periods (no day-by-day scan), so large
 *     series stay cheap; COUNT still forces full enumeration.
 * ------------------------------------------------------------------ */
const Recur = (() => {

  const DAY_RE = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i;
  const IDX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
  const NAMES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

  const pad2 = n => String(n).padStart(2, '0');
  const fromYMD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const ymdOf = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  /* Civil-date day arithmetic (Howard Hinnant's days-from-civil): the weekly
     and daily expanders call this per candidate, and allocating a Date for
     every step dominated expansion of large series. Same output as the Date
     version for every valid YYYY-MM-DD. */
  const addDays = (s, n) => {
    let y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10);
    y -= m <= 2 ? 1 : 0;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    const z = era * 146097 + doe + n;
    const era2 = Math.floor(z / 146097);
    const doe2 = z - era2 * 146097;
    const yoe2 = Math.floor((doe2 - Math.floor(doe2 / 1460) + Math.floor(doe2 / 36524) - Math.floor(doe2 / 146096)) / 365);
    let yy = yoe2 + era2 * 400;
    const doy2 = doe2 - (365 * yoe2 + Math.floor(yoe2 / 4) - Math.floor(yoe2 / 100));
    const mp = Math.floor((5 * doy2 + 2) / 153);
    const dd = doy2 - Math.floor((153 * mp + 2) / 5) + 1;
    const mm = mp + (mp < 10 ? 3 : -9);
    yy += mm <= 2 ? 1 : 0;
    return `${yy}-${pad2(mm)}-${pad2(dd)}`;
  };
  const addMonthsKeep = (y, m, n) => { const t = y * 12 + (m - 1) + n; return { y: Math.floor(t / 12), m: (t % 12 + 12) % 12 + 1 }; };
  const dowOf = s => fromYMD(s).getDay();
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const daysInMonth = (y, m) => new Date(y, m, 0).getDate();

  const parseDay = s => {
    const m = DAY_RE.exec(String(s).trim().toUpperCase());
    return m ? { ord: m[1] ? parseInt(m[1], 10) : null, day: m[2] } : { ord: null, day: "__NONE__" };
  };

  /* ---------------- parse / serialize ---------------- */

  /* 'FREQ=WEEKLY;INTERVAL=2;BYDAY=-1FR' → rule | null */
  function parse(str) {
    if (!str) return null;
    const r = { interval: 1 };
    for (const partRaw of String(str).split(';')) {
      const eq = partRaw.indexOf('=');
      if (eq < 0) continue;
      const k = partRaw.slice(0, eq).toUpperCase();
      const v = partRaw.slice(eq + 1).trim();
      switch (k) {
        case 'FREQ':
          r.freq = { DAILY: 'D', WEEKLY: 'W', MONTHLY: 'M', YEARLY: 'Y' }[v.toUpperCase()] || null;
          break;
        case 'INTERVAL': {
          const n = parseInt(v, 10);
          if (Number.isFinite(n) && n > 0) r.interval = n;
          break;
        }
        case 'COUNT': {
          const n = parseInt(v, 10);
          if (Number.isFinite(n) && n > 0) r.count = n;
          break;
        }
        case 'UNTIL': {
          let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
          if (m) { r.until = { date: `${m[1]}-${m[2]}-${m[3]}` }; break; }
          m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
          if (m) {
            if (m[7]) r.until = { utc: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) };
            else r.until = { ymd: `${m[1]}-${m[2]}-${m[3]}`, min: (+m[4]) * 60 + (+m[5]) };
          }
          break;
        }
        case 'BYDAY':
          r.byday = v.split(',').map(s => {
            const mm = DAY_RE.exec(s.trim());
            if (!mm) return null;
            return (mm[1] || '') + mm[2].toUpperCase();
          }).filter(Boolean);
          break;
        case 'BYMONTHDAY':
          r.bymonthday = v.split(',').map(s => parseInt(s, 10))
            .filter(n => Number.isFinite(n) && n !== 0 && Math.abs(n) <= 31);
          break;
        case 'BYMONTH':
          r.bymonth = v.split(',').map(s => parseInt(s, 10))
            .filter(n => Number.isFinite(n) && n >= 1 && n <= 12);
          break;
        case 'BYSETPOS':
          r.bysetpos = v.split(',').map(s => parseInt(s, 10))
            .filter(n => Number.isFinite(n) && n !== 0);
          break;
        case 'WKST': {
          const mm = DAY_RE.exec(v);
          if (mm) r.wkst = mm[2].toUpperCase();
          break;
        }
      }
    }
    if (!r.freq) return null;
    // normalize empty lists away
    for (const k of ['byday', 'bymonthday', 'bymonth', 'bysetpos']) {
      if (Array.isArray(r[k]) && !r[k].length) delete r[k];
    }
    return r;
  }

  function serialize(rule) {
    if (!rule || !rule.freq) return null;
    const F = { D: 'DAILY', W: 'WEEKLY', M: 'MONTHLY', Y: 'YEARLY' }[rule.freq];
    const p = ['FREQ=' + F];
    if ((rule.interval | 0) > 1) p.push('INTERVAL=' + rule.interval);
    if (rule.wkst && rule.wkst !== 'MO') p.push('WKST=' + rule.wkst);
    if (rule.byday && rule.byday.length) p.push('BYDAY=' + rule.byday.join(','));
    if (rule.bymonthday && rule.bymonthday.length) p.push('BYMONTHDAY=' + rule.bymonthday.join(','));
    if (rule.bymonth && rule.bymonth.length) p.push('BYMONTH=' + rule.bymonth.join(','));
    if (rule.bysetpos && rule.bysetpos.length) p.push('BYSETPOS=' + rule.bysetpos.join(','));
    if (rule.until) {
      if (rule.until.date) p.push('UNTIL=' + rule.until.date.replace(/-/g, ''));
      else if (rule.until.utc != null) p.push('UNTIL=' + TZ.toUtcCompact(rule.until.utc));
      else if (rule.until.ymd) p.push('UNTIL=' + rule.until.ymd.replace(/-/g, '') +
        'T' + pad2(Math.floor((rule.until.min || 0) / 60)) + pad2((rule.until.min || 0) % 60) + '00');
    }
    if (rule.count) p.push('COUNT=' + rule.count);
    return p.join(';');
  }

  /* ---------------- candidate generation ---------------- */

  const dayOrd = s => parseDay(s);

  function startOfWeek(ymd, wkstIdx) {
    return addDays(ymd, -(((dowOf(ymd) - wkstIdx) % 7) + 7) % 7);
  }

  /* nth (ord ±n) weekday `day` inside month y-m; null when absent */
  function nthDowOfMonth(y, m, day, ord) {
    const target = IDX[day];
    const last = daysInMonth(y, m);
    if (ord > 0) {
      const first = new Date(y, m - 1, 1).getDay();
      const d = 1 + ((target - first + 7) % 7) + (ord - 1) * 7;
      return d <= last ? d : null;
    }
    const lastDow = new Date(y, m - 1, last).getDay();
    const d = last - ((lastDow - target + 7) % 7) - (-ord - 1) * 7;
    return d >= 1 ? d : null;
  }

  /* all dates in month y-m whose dow matches a plain byday list */
  function dowsInMonth(y, m, dayNames, sink) {
    const want = new Set(dayNames.map(d => IDX[d]));
    for (let d = 1, n = daysInMonth(y, m); d <= n; d++) {
      if (want.has(new Date(y, m - 1, d).getDay())) sink.push(d);
    }
  }

  function monthCandidates(rule, y, m, anchorDom) {
    let cands = [];
    if (rule.bymonthday && rule.bymonthday.length) {
      const last = daysInMonth(y, m);
      for (const md of rule.bymonthday) {
        const d = md > 0 ? md : last + md + 1;
        if (d >= 1 && d <= last) cands.push(d);
      }
    } else if (rule.byday && rule.byday.some(b => dayOrd(b).ord != null)) {
      for (const b of rule.byday) {
        const { ord, day } = dayOrd(b);
        if (ord == null) continue;
        const d = nthDowOfMonth(y, m, day, ord);
        if (d) cands.push(d);
      }
    } else if (rule.byday && rule.byday.length) {
      dowsInMonth(y, m, rule.byday.map(b => dayOrd(b).day), cands);
    } else {
      const last = daysInMonth(y, m);
      if (anchorDom <= last) cands.push(anchorDom);
    }
    // plain byday acts as a further filter on explicit day candidates
    if ((rule.bymonthday && rule.bymonthday.length) && rule.byday && rule.byday.length) {
      const want = new Set(rule.byday.map(b => IDX[dayOrd(b).day]));
      cands = cands.filter(d => want.has(new Date(y, m - 1, d).getDay()));
    }
    return [...new Set(cands)].sort((a, b) => a - b);
  }

  function yearCandidates(rule, y, m, anchorM, anchorDom) {
    let cands = [];
    if (rule.byday && rule.byday.some(b => dayOrd(b).ord != null)) {
      for (const b of rule.byday) {
        const { ord, day } = dayOrd(b);
        if (ord == null) continue;
        const d = nthDowOfMonth(y, m, day, ord);
        if (d) cands.push(d);
      }
    } else if (rule.byday && rule.byday.length) {
      dowsInMonth(y, m, rule.byday.map(b => dayOrd(b).day), cands);
    } else if (rule.bymonthday && rule.bymonthday.length) {
      const last = daysInMonth(y, m);
      for (const md of rule.bymonthday) {
        const d = md > 0 ? md : last + md + 1;
        if (d >= 1 && d <= last) cands.push(d);
      }
    } else if (m === anchorM) {
      const last = daysInMonth(y, m);
      if (anchorDom <= last) cands.push(anchorDom);
    }
    return [...new Set(cands)].sort((a, b) => a - b);
  }

  /* n-th weekday of the YEAR (RFC: ordinal BYDAY under FREQ=YEARLY
     without BYMONTH counts within the year) */
  function nthDowOfYear(y, dayName, ord) {
    const target = IDX[dayName];
    const leap = ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
    const jan1 = new Date(y, 0, 1).getDay();
    if (ord > 0) {
      const d = 1 + ((target - jan1 + 7) % 7) + (ord - 1) * 7;
      return d <= leap ? d : null;
    }
    const dec31 = new Date(y, 11, 31).getDay();
    const d = leap - ((dec31 - target + 7) % 7) - (-ord - 1) * 7;
    return d >= 1 ? d : null;
  }
  function allDowsOfYear(y, dayName) {
    const target = IDX[dayName];
    const leap = ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
    const jan1 = new Date(y, 0, 1).getDay();
    const out = [];
    for (let d = 1 + ((target - jan1 + 7) % 7); d <= leap; d += 7) out.push(d);
    return out;
  }

  function passesByFilters(rule, ymd) {
    const d = fromYMD(ymd);
    if (rule.bymonth && rule.bymonth.length && !rule.bymonth.includes(d.getMonth() + 1)) return false;
    if (rule.bymonthday && rule.bymonthday.length) {
      const dim = daysInMonth(d.getFullYear(), d.getMonth() + 1);
      const hit = rule.bymonthday.some(md => d.getDate() === (md > 0 ? md : dim + md + 1));
      if (!hit) return false;
    }
    if (rule.byday && rule.byday.length) {
      const ok = rule.byday.some(b => {
        const { ord, day } = dayOrd(b);
        if (ord != null) {
          const nd = nthDowOfMonth(d.getFullYear(), d.getMonth() + 1, day, ord);
          return nd === d.getDate();
        }
        return IDX[day] === d.getDay();
      });
      if (!ok) return false;
    }
    return true;
  }

  function applySetPos(rule, cands) {
    if (!rule.bysetpos || !rule.bysetpos.length) return cands;
    const out = [];
    for (const pos of rule.bysetpos) {
      const i = pos > 0 ? pos - 1 : cands.length + pos;
      if (i >= 0 && i < cands.length) out.push(cands[i]);
    }
    return out;
  }

  function untilAllows(rule, ymd, opts) {
    if (!rule.until) return true;
    if (rule.until.date) return cmpStr(ymd, rule.until.date) <= 0;
    if (rule.until.utc != null) {
      const untilYmd = TZ.utcToWall(rule.until.utc, 'UTC').ymd;
      if (!opts || !opts.tz) return cmpStr(ymd, untilYmd) < 0; // conservative: exclude boundary day
      const inst = TZ.wallToUtc(ymd, opts.startMin != null ? opts.startMin : 0, opts.tz);
      return inst <= rule.until.utc;
    }
    return cmpStr(ymd, rule.until.ymd) <= 0; // floating datetime → date granularity
  }

  /* Expand rule anchored at anchorYmd; return occurrence dates in
     [fromYmd .. toYmd], ascending, unique. */
  function expand(rule, anchorYmd, fromYmd, toYmd, opts = {}) {
    if (!rule || !rule.freq) return [];
    const wkstIdx = IDX[rule.wkst || 'MO'];
    const out = [];
    const seen = new Set();
    let produced = 0;
    const guardCap = 250000;

    const pushPeriod = dates => {
      // COUNT counts every generated occurrence (even out-of-window ones)
      const room = rule.count == null ? Infinity : Math.max(0, rule.count - produced);
      for (const d of dates.slice(0, room)) {
        produced++;
        if (d >= fromYmd && d <= toYmd && !seen.has(d)) { seen.add(d); out.push(d); }
      }
    };
    const done = () => rule.count != null && produced >= rule.count;

    if (rule.freq === 'D') {
      const interval = Math.max(1, rule.interval | 0);
      /* For DAILY, BYDAY is a filter (not a generator), so only a rule with
         no BY* parts at all can skip passesByFilters. */
      const plain = !rule.bymonth && !rule.bymonthday && !(rule.byday && rule.byday.length);
      const noSetPos = !rule.bysetpos || !rule.bysetpos.length;
      const noUntil = !rule.until;
      let d = anchorYmd;
      /* Without COUNT there is no cross-period state: skip straight to the
         first period that can reach the window instead of walking from the
         series anchor (a daily series anchored years back used to iterate
         every day before fromYmd). */
      if (rule.count == null && cmpStr(d, fromYmd) < 0) {
        const diff = Math.round((fromYMD(fromYmd) - fromYMD(anchorYmd)) / 86400000);
        d = addDays(anchorYmd, Math.max(0, Math.ceil(diff / interval)) * interval);
      }
      let steps = 0;
      while (cmpStr(d, toYmd) <= 0 && steps++ < guardCap) {
        if ((plain || passesByFilters(rule, d)) && (noSetPos || applySetPos(rule, [d]).length) &&
            (noUntil || untilAllows(rule, d, opts))) pushPeriod([d]);
        if (done()) break;
        d = addDays(d, interval);
      }
    } else if (rule.freq === 'W') {
      const interval = Math.max(1, rule.interval | 0);
      const dows = (rule.byday && rule.byday.length
        ? rule.byday.map(b => IDX[dayOrd(b).day])
        : [dowOf(anchorYmd)]).sort((a, b) => a - b);
      /* A plain weekly rule (no BYMONTH/BYMONTHDAY/ordinal BYDAY) already
         generated its candidates from BYDAY, so the per-date filter can only
         re-confirm the weekday — skip the Date round-trip per candidate. */
      const plain = !rule.bymonth && !rule.bymonthday && !(rule.byday && rule.byday.some(b => dayOrd(b).ord != null));
      const noSetPos = !rule.bysetpos || !rule.bysetpos.length;
      const noUntil = !rule.until;
      const offsets = dows.map(dw => (dw - wkstIdx + 7) % 7);
      let wStart = startOfWeek(anchorYmd, wkstIdx);
      if (rule.count == null && cmpStr(wStart, fromYmd) < 0) {
        const fromWeek = startOfWeek(fromYmd, wkstIdx);
        const weeks = Math.round((fromYMD(fromWeek) - fromYMD(wStart)) / (7 * 86400000));
        wStart = addDays(wStart, Math.max(0, Math.ceil(weeks / interval)) * 7 * interval);
      }
      let steps = 0;
      while (cmpStr(wStart, toYmd) <= 0 && steps++ < guardCap / 7) {
        const week = [];
        for (const off of offsets) {
          const d = addDays(wStart, off);
          if (cmpStr(d, anchorYmd) < 0) continue;
          if (plain || passesByFilters(rule, d)) week.push(d);
        }
        const picked = noSetPos ? week : applySetPos(rule, week);
        const dated = [];
        for (const d of picked) if (noUntil || untilAllows(rule, d, opts)) dated.push(d);
        dated.sort(cmpStr);
        pushPeriod(dated);
        if (done()) break;
        wStart = addDays(wStart, 7 * interval);
      }
    } else if (rule.freq === 'M') {
      const interval = Math.max(1, rule.interval | 0);
      const a = fromYMD(anchorYmd);
      let cur = { y: a.getFullYear(), m: a.getMonth() + 1 };
      if (rule.count == null) {
        const f = fromYMD(fromYmd);
        const aIdx = a.getFullYear() * 12 + a.getMonth();
        const fIdx = f.getFullYear() * 12 + f.getMonth();
        if (fIdx > aIdx) cur = addMonthsKeep(cur.y, cur.m, Math.ceil((fIdx - aIdx) / interval) * interval);
      }
      let steps = 0;
      while (mk(cur) <= toYmd && steps++ < guardCap) {
        if ((!rule.bymonth || !rule.bymonth.length || rule.bymonth.includes(cur.m))) {
          const doms = applySetPos(rule, monthCandidates(rule, cur.y, cur.m, a.getDate()));
          const dates = doms.map(d => `${cur.y}-${pad2(cur.m)}-${pad2(d)}`)
            .filter(d => cmpStr(d, anchorYmd) >= 0 && passesByFilters(rule, d) && untilAllows(rule, d, opts));
          dates.sort(cmpStr);
          pushPeriod(dates);
        }
        if (done()) break;
        cur = addMonthsKeep(cur.y, cur.m, interval);
      }
    } else { // Y
      const interval = Math.max(1, rule.interval | 0);
      const a = fromYMD(anchorYmd);
      const anchorM = a.getMonth() + 1;
      const doyToYmd = (y, doy) => {
        let m = 1, rest = doy;
        while (rest > daysInMonth(y, m)) { rest -= daysInMonth(y, m); m++; }
        return `${y}-${pad2(m)}-${pad2(rest)}`;
      };
      let y = a.getFullYear();
      if (rule.count == null) {
        const fy = Number(fromYmd.slice(0, 4));
        if (fy > y) y += Math.ceil((fy - y) / interval) * interval;
      }
      let steps = 0;
      while (y <= Number(toYmd.slice(0, 4)) && steps++ < guardCap) {
        const dates = [];
        const accept = ds => {
          if (cmpStr(ds, anchorYmd) >= 0 && passesByFilters(rule, ds) && untilAllows(rule, ds, opts)) dates.push(ds);
        };
        const months = (rule.bymonth && rule.bymonth.length) ? [...rule.bymonth].sort((x, z) => x - z) : null;
        if (months) {
          for (const m of months) {
            for (const dom of applySetPos(rule, yearCandidates(rule, y, m, anchorM, a.getDate()))) {
              accept(`${y}-${pad2(m)}-${pad2(dom)}`);
            }
          }
        } else if (rule.byday && rule.byday.some(b => dayOrd(b).ord != null)) {
          // ordinal BYDAY without BYMONTH → n-th weekday of the whole year
          const doys = rule.byday.map(b => { const { ord, day } = dayOrd(b); return ord == null ? null : nthDowOfYear(y, day, ord); })
            .filter(d => d != null).sort((x, z) => x - z);
          for (const doy of applySetPos(rule, doys)) accept(doyToYmd(y, doy));
        } else if (rule.byday && rule.byday.length) {
          // plain BYDAY without BYMONTH → every such weekday of the year
          const all = [];
          for (const b of rule.byday) all.push(...allDowsOfYear(y, dayOrd(b).day));
          all.sort((x, z) => x - z);
          for (const doy of applySetPos(rule, all)) accept(doyToYmd(y, doy));
        } else {
          for (const dom of applySetPos(rule, yearCandidates(rule, y, anchorM, anchorM, a.getDate()))) {
            accept(`${y}-${pad2(anchorM)}-${pad2(dom)}`);
          }
        }
        dates.sort(cmpStr);
        pushPeriod(dates);
        if (done()) break;
        y += interval;
      }
    }

    out.sort(cmpStr);
    return out;
    function mk(c) { return `${c.y}-${pad2(c.m)}-01`; }
  }

  return { parse, serialize, expand, parseDay, IDX, NAMES };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Recur"] = Recur; }

'use strict';
/* ------------------------------------------------------------------ *
 * U — date/time + DOM utilities. All dates are naive local strings
 * 'YYYY-MM-DD'; times are minutes from midnight (may exceed 1440 for
 * end-times that spill past midnight).
 * ------------------------------------------------------------------ */
const U = (() => {

  const $  = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const MONTHS   = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const MONTHS_S = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DOWS     = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const DOWS_S   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const DOWS_M   = ['S','M','T','W','T','F','S'];
  const BYDAY    = ['SU','MO','TU','WE','TH','FR','SA'];

  const pad2 = n => String(n).padStart(2, '0');

  const ymdOf = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const today = () => ymdOf(new Date());
  const nowMin = () => { const n = new Date(); return n.getHours() * 60 + n.getMinutes(); };

  const fromYMD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = fromYMD(s); d.setDate(d.getDate() + n); return ymdOf(d); };
  const diffDays = (a, b) => Math.round((fromYMD(b).getTime() - fromYMD(a).getTime()) / 86400000);
  const dowOf = s => fromYMD(s).getDay();
  const addMonths = (s, n) => {
    const d = fromYMD(s), day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() + n);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return ymdOf(d);
  };
  const startOfWeek = (s, ws) => addDays(s, -((dowOf(s) - ws + 7) % 7));
  const startOfMonth = s => s.slice(0, 7) + '-01';
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /* 12/24h formatting; toggled from settings at boot */
  let TIME24 = false;
  const set24 = v => { TIME24 = !!v; };
  const fmtTime = min => {
    if (min == null) return '';
    min = ((Math.round(min) % 1440) + 1440) % 1440;
    const h = Math.floor(min / 60), m = min % 60;
    if (TIME24) return m ? `${pad2(h)}:${pad2(m)}` : `${pad2(h)}:00`;
    const h12 = h % 12 || 12;
    const ap = h < 12 ? 'AM' : 'PM';
    return m ? `${h12}:${pad2(m)} ${ap}` : `${h12} ${ap}`;
  };
  const fmtTimeShort = min => { // "9 AM", "9:30 AM"
    if (min == null) return '';
    min = ((Math.round(min) % 1440) + 1440) % 1440;
    const h = Math.floor(min / 60), m = min % 60;
    if (TIME24) return m ? `${pad2(h)}:${pad2(m)}` : `${h}:00`;
    const h12 = h % 12 || 12, ap = h < 12 ? 'am' : 'pm';
    return m ? `${h12}:${pad2(m)}${ap}` : `${h12}${ap}`;
  };
  const toHHMM = min => `${pad2(Math.floor((((min % 1440) + 1440) % 1440) / 60))}:${pad2(((min % 60) + 60) % 60)}`;
  const fromHHMM = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

  const fmtDayLong  = s => { const d = fromYMD(s); return `${DOWS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`; };
  const fmtDayMed   = s => { const d = fromYMD(s); return `${DOWS_S[d.getDay()]}, ${MONTHS_S[d.getMonth()]} ${d.getDate()}`; };
  const fmtDayShort = s => { const d = fromYMD(s); return `${MONTHS_S[d.getMonth()]} ${d.getDate()}`; };
  const fmtRange = (a, b) => {
    const da = fromYMD(a), db = fromYMD(b);
    if (a === b) return `${MONTHS_S[da.getMonth()]} ${da.getDate()}, ${da.getFullYear()}`;
    if (da.getFullYear() === db.getFullYear()) {
      if (da.getMonth() === db.getMonth()) return `${MONTHS[da.getMonth()]} ${da.getDate()} – ${db.getDate()}, ${da.getFullYear()}`;
      return `${MONTHS_S[da.getMonth()]} ${da.getDate()} – ${MONTHS_S[db.getMonth()]} ${db.getDate()}, ${da.getFullYear()}`;
    }
    return `${MONTHS_S[da.getMonth()]} ${da.getDate()}, ${da.getFullYear()} – ${MONTHS_S[db.getMonth()]} ${db.getDate()}, ${db.getFullYear()}`;
  };

  /* ISO week number */
  const isoWeek = s => {
    const d = fromYMD(s);
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    t.setDate(t.getDate() + 3 - ((t.getDay() + 6) % 7));
    const week1 = new Date(t.getFullYear(), 0, 4);
    return 1 + Math.round(((t.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
  };

  const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-5);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const overlaps = (aS, aE, bS, bE) => aS < bE && bS < aE;

  /**
   * Applies a style string property-by-property through CSSOM.
   *
   * A strict Content-Security-Policy with `style-src 'self'` blocks inline
   * style ATTRIBUTES — which includes both setAttribute('style', …) and
   * `element.style.cssText = …`, because both re-parse the attribute. Setting
   * individual properties is a CSSOM mutation, not an inline-style parse, so it
   * is permitted and the strict policy can stay strict.
   *
   * Declarations are split naively on ';' and the first ':' only, which is
   * correct for the flat declarations this app passes (custom properties such as
   * '--accent' included) and avoids shipping a CSS parser to satisfy a policy.
   */
  function applyStyle(n, css) {
    for (const decl of String(css).split(';')) {
      const i = decl.indexOf(':');
      if (i <= 0) continue;
      const prop = decl.slice(0, i).trim();
      const value = decl.slice(i + 1).trim();
      if (prop && value) n.style.setProperty(prop, value);
    }
  }

  /**
   * Applies `data-var="--name:value; --other:value"` markers found under
   * `root` to real CSSOM custom properties, then removes the marker.
   *
   * Markup templates (the simulator and health sheets) need per-result colours
   * and scores. Expressing those as `style="--x:…"` is an inline style
   * ATTRIBUTE, which a strict `style-src 'self'` blocks at parse time — the
   * violation is logged while the markup is inserted, so cleaning up afterwards
   * is too late. Carrying the value in a data attribute keeps the template
   * readable and CSP-clean, and this applies it the way applyStyle does: one
   * property at a time through CSSOM.
   */
  function applyVars(root) {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll('[data-var]')) {
      for (const decl of el.getAttribute('data-var').split(';')) {
        const i = decl.indexOf(':');
        if (i <= 0) continue;
        const prop = decl.slice(0, i).trim();
        const value = decl.slice(i + 1).trim();
        if (prop && value) el.style.setProperty(prop, value);
      }
      el.removeAttribute('data-var');
    }
  }

  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null) continue;
      if (k === 'class') n.className = v;
      else if (k === 'html') n.innerHTML = v;
      else if (k === 'style') applyStyle(n, v);
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null) continue;
      n.append(kid.nodeType ? kid : document.createTextNode(kid));
    }
    return n;
  }

  const debounce = (fn, ms = 150) => {
    let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  /* readable text color on a solid background */
  const hexRgb = h => { const n = h.replace('#', ''); return [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)); };
  const luminance = h => { const [r, g, b] = hexRgb(h); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
  const readableOn = h => (luminance(h) > 0.55 ? '#1f2328' : '#ffffff');

  /* Overlap lane layout (FullCalendar-style columns with spanning).
     items: [{ s, e, ... }] (any numeric domain). Annotates each item with
     { col, laneCols, totalCols } so width% = laneCols/totalCols,
     left% = col/totalCols within its overlap cluster. */
  function layoutLanes(items) {
    const list = [...items].sort((a, b) => (a.s - b.s) || (b.e - a.e));
    let cluster = [], clusterEnd = -Infinity;
    const flush = () => {
      if (!cluster.length) return;
      lanes(cluster);
      cluster = [];
      clusterEnd = -Infinity;
    };
    for (const it of list) {
      if (cluster.length && it.s >= clusterEnd) flush();
      cluster.push(it);
      clusterEnd = Math.max(clusterEnd, it.e);
    }
    flush();
    return list;
    function lanes(g) {
      const colEnds = [];
      for (const it of g) {
        let c = colEnds.findIndex(end => end <= it.s);
        if (c < 0) { c = colEnds.length; colEnds.push(it.e); }
        else colEnds[c] = it.e;
        it.col = c;
      }
      const total = colEnds.length;
      for (const it of g) {
        let endC = it.col;
        outer: while (endC + 1 < total) {
          for (const o of g) {
            if (o !== it && o.col === endC + 1 && o.s < it.e && o.e > it.s) break outer;
          }
          endC++;
        }
        it.laneCols = endC - it.col + 1;
        it.totalCols = total;
      }
    }
  }

  /* duration in minutes → "1h 30m" */
  function fmtDur(min) {
    min = Math.round(min);
    const h = Math.floor(min / 60), m = min % 60;
    if (h && m) return `${h}h ${m}m`;
    if (h) return `${h}h`;
    return `${m}m`;
  }

  /* minutes since midnight of a Date (local) */
  const minOfDay = d => d.getHours() * 60 + d.getMinutes();

  return {
    $, $$, MONTHS, MONTHS_S, DOWS, DOWS_S, DOWS_M, BYDAY,
    pad2, ymdOf, today, nowMin, fromYMD, addDays, addMonths, diffDays, dowOf,
    startOfWeek, startOfMonth, cmp,
    set24, fmtTime, fmtTimeShort, toHHMM, fromHHMM,
    fmtDayLong, fmtDayMed, fmtDayShort, fmtRange, isoWeek,
    escapeHtml, uid, clamp, overlaps, el, debounce, applyStyle, applyVars,
    readableOn, luminance, layoutLanes, fmtDur, minOfDay
  };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["U"] = U; }

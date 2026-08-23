'use strict';
/* ------------------------------------------------------------------ *
 * Store — data layer: localStorage persistence, calendars, events,
 * recurrence expansion, US holidays, snapshot-based undo/redo,
 * per-occurrence overrides for recurring events.
 *
 * Event model:
 *   { id, uid, calId, title, location, notes,
 *     date: 'YYYY-MM-DD',            // first day
 *     enddate: 'YYYY-MM-DD' | null,  // last day (null = single day)
 *     start: minutes|null,           // null = all-day
 *     end:   minutes|null,           // end <= start means "spills past midnight"
 *   recur: { freq:'D'|'W'|'M'|'Y', interval, byday:['MO'..,'-1FR'], count,
 *            until:{date}|{utc}|{ymd,min}, bymonth, bymonthday, wkst } | null,
 *     exdates: ['YYYY-MM-DD'],       // deleted occurrences
 *     rdates:  ['YYYY-MM-DD'],       // extra occurrences added to the set
 *     tz:      'Area/City' | unset,  // IANA zone; unset = floating local
 *     overrides: { 'YYYY-MM-DD': {date,start,end,title,...} }, // edited occurrences (keyed by slot)
 *     reminder: minutes|null }
 * ------------------------------------------------------------------ */
const Store = (() => {

  const LS_KEY = 'solstice.v1';

  const COLORS = [
    { n: 'Blue',    h: '#4263eb' }, { n: 'Teal',   h: '#0c8599' },
    { n: 'Green',   h: '#2f9e44' }, { n: 'Lime',   h: '#66a80f' },
    { n: 'Amber',   h: '#f08c00' }, { n: 'Orange', h: '#e8590c' },
    { n: 'Red',     h: '#c92a2a' }, { n: 'Pink',   h: '#e64980' },
    { n: 'Purple',  h: '#ae3ec9' }, { n: 'Violet', h: '#5f3dc4' },
    { n: 'Cyan',    h: '#1098ad' }, { n: 'Graphite', h: '#5c6773' }
  ];

  const HOLIDAY_CAL = { id: 'holidays', name: 'Holidays (US)', color: '#7a5195', visible: true, system: true };

  const DEFAULT_SETTINGS = {
    theme: 'system', weekStart: 0, time24: false, defaultDur: 60,
    hourH: 48, defaultView: 'week', showWeekNum: false, holidays: true,
    firstRunDone: false
  };

  let db = null;           // { events, cals, settings }
  let memOnly = false;     // localStorage unavailable — keep in memory
  const undoStack = [];
  const redoStack = [];
  const listeners = [];

  /* ---------------- change bus ---------------- */

  function onChange(fn) { listeners.push(fn); }
  function notify() { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } }

  /* ---------------- persistence ---------------- */

  function seed() {
    const cals = [
      { id: U.uid(), name: 'Personal', color: '#4263eb', visible: true },
      { id: U.uid(), name: 'Work',     color: '#e8590c', visible: true },
      { id: U.uid(), name: 'Family',   color: '#2f9e44', visible: true }
    ];
    return { events: [], cals, settings: { ...DEFAULT_SETTINGS } };
  }

  function load() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      db = raw ? JSON.parse(raw) : seed();
    } catch (e) { db = seed(); }
    if (!Array.isArray(db.events) || !Array.isArray(db.cals)) db = seed();
    db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
    save();
    if (!db.settings.firstRunDone) {
      db.settings.firstRunDone = true;
      loadSample();
    }
  }

  function save() {
    if (memOnly) return;
    try { localStorage.setItem(LS_KEY, JSON.stringify(db)); }
    catch (e) { memOnly = true; }
  }

  /* ---------------- accessors ---------------- */

  const events    = () => db.events;
  const cals      = () => db.cals;
  const settings  = () => db.settings;
  const setSetting = (k, v) => { db.settings[k] = v; save(); notify(); };
  const findEvent = id => db.events.find(e => e.id === id);
  const calById   = id => (id === 'holidays') ? HOLIDAY_CAL : db.cals.find(c => c.id === id);
  const allCals   = () => [...db.cals, HOLIDAY_CAL];
  const visibleCalIds = () => {
    const ids = new Set(db.cals.filter(c => c.visible).map(c => c.id));
    if (db.settings.holidays) ids.add('holidays');
    return ids;
  };
  const getData = () => JSON.parse(JSON.stringify({ events: db.events, cals: db.cals, settings: db.settings }));

  /* ---------------- undo / redo (snapshot per user action) ---------------- */

  const snap = () => JSON.stringify({ events: db.events, cals: db.cals });
  function tx(label, fn) {
    const undoState = snap();
    fn();
    undoStack.push({ label, undoState, redoState: snap() });
    if (undoStack.length > 80) undoStack.shift();
    redoStack.length = 0;
    save();
    notify();
  }
  function undo() {
    const entry = undoStack.pop();
    if (!entry) return null;
    const restore = JSON.parse(entry.undoState);
    db.events = restore.events;
    db.cals = restore.cals;
    redoStack.push(entry);
    save();
    notify();
    return entry.label;
  }
  function redo() {
    const entry = redoStack.pop();
    if (!entry) return null;
    const restore = JSON.parse(entry.redoState);
    db.events = restore.events;
    db.cals = restore.cals;
    undoStack.push(entry);
    save();
    notify();
    return entry.label;
  }
  const canUndo = () => undoStack.length > 0;
  const canRedo = () => redoStack.length > 0;
  const lastUndoLabel = () => (undoStack.length ? undoStack[undoStack.length - 1].label : null);

  /* ---------------- calendar CRUD ---------------- */

  function addCal(name, color) {
    let created;
    tx('Calendar added', () => {
      created = { id: U.uid(), name, color, visible: true };
      db.cals.push(created);
    });
    return created;
  }
  function updateCal(id, patch) {
    tx('Calendar updated', () => {
      const c = db.cals.find(c => c.id === id);
      if (c) Object.assign(c, patch);
    });
  }
  function setCalVisible(id, visible) { // visibility is a preference, not undoable
    if (id === 'holidays') { db.settings.holidays = visible; }
    else { const c = db.cals.find(c => c.id === id); if (c) c.visible = visible; }
    save();
    notify();
  }
  function deleteCal(id) {
    tx('Calendar deleted', () => {
      db.cals = db.cals.filter(c => c.id !== id);
      db.events = db.events.filter(e => e.calId !== id);
    });
  }

  /* ---------------- event CRUD ---------------- */

  function normalize(ev) {
    ev.title = (ev.title || '').trim();
    ev.location = ev.location || '';
    ev.notes = ev.notes || '';
    if (!TZ.isValidZone(ev.tz)) delete ev.tz; // '' / undefined = floating local
    ev.exdates = [...new Set((ev.exdates || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    ev.rdates = [...new Set((ev.rdates || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    ev.overrides = ev.overrides || {};
    if (ev.start == null) {
      ev.end = null;
      if (!ev.enddate || ev.enddate < ev.date) ev.enddate = null;
    } else {
      if (ev.end == null) ev.end = ev.start + 60;
      if (ev.end <= ev.start) { // spills past midnight — needs a following enddate
        if (!ev.enddate || ev.enddate <= ev.date) ev.enddate = U.addDays(ev.date, 1);
      } else if (!ev.enddate || ev.enddate < ev.date) {
        ev.enddate = null;
      }
    }
    if (ev.recur) {
      const r = ev.recur;
      r.interval = Math.max(1, parseInt(r.interval, 10) || 1);
      if (!['D', 'W', 'M', 'Y'].includes(r.freq)) { ev.recur = null; }
      else {
        if (Array.isArray(r.byday)) {
          r.byday = r.byday.filter(b => /^[+-]?\d{0,2}(SU|MO|TU|WE|TH|FR|SA)$/i.test(String(b).trim()))
            .map(b => String(b).trim().toUpperCase());
          if (!r.byday.length) delete r.byday;
        }
        for (const k of ['bymonthday']) {
          if (Array.isArray(r[k])) {
            r[k] = r[k].filter(n => Number.isFinite(n) && n !== 0 && Math.abs(n) <= 31);
            if (!r[k].length) delete r[k];
          }
        }
        if (Array.isArray(r.bymonth)) {
          r.bymonth = r.bymonth.filter(n => n >= 1 && n <= 12);
          if (!r.bymonth.length) delete r.bymonth;
        }
        if (r.until != null) {
          // accept legacy 'YYYY-MM-DD' strings → { date }
          if (typeof r.until === 'string') r.until = /^\d{4}-\d{2}-\d{2}$/.test(r.until)
            ? { date: r.until } : Recur.parse('FREQ=DAILY;UNTIL=' + r.until)?.until || undefined;
        }
        if (r.until == null) delete r.until;
        if (!(r.count = parseInt(r.count, 10) || 0)) delete r.count;
        if (r.wkst && !/^(SU|MO|TU|WE|TH|FR|SA)$/.test(r.wkst)) delete r.wkst;
      }
    }
    return ev;
  }

  function addEvent(ev) {
    ev.id = ev.id || U.uid();
    ev.uid = ev.uid || ev.id;
    ev.created = ev.created || Date.now();
    ev.updated = Date.now();
    normalize(ev);
    tx('Event created', () => { db.events.push(ev); });
    return ev;
  }

  function updateEvent(id, patch) {
    tx('Event updated', () => {
      const ev = db.events.find(e => e.id === id);
      if (ev) { Object.assign(ev, patch, { updated: Date.now() }); normalize(ev); }
    });
  }

  function replaceEvent(ev) { // full-object replace (keeps identity)
    tx('Event updated', () => {
      const i = db.events.findIndex(e => e.id === ev.id);
      ev.updated = Date.now();
      normalize(ev);
      if (i >= 0) db.events[i] = ev; else db.events.push(ev);
    });
  }

  function removeEvent(id) {
    tx('Event deleted', () => { db.events = db.events.filter(e => e.id !== id); });
  }

  /* delete / edit scope helpers for recurring events */

  function addException(id, date) {
    tx('Occurrence deleted', () => {
      const ev = db.events.find(e => e.id === id);
      if (ev && !ev.exdates.includes(date)) ev.exdates.push(date);
    });
  }

  /* Replace a single occurrence of a recurring series.
     patch: { date, start, end, title, location, notes, reminder } — any subset. */
  function addOverride(id, slotDate, patch) {
    tx('Occurrence updated', () => {
      const ev = db.events.find(e => e.id === id);
      if (!ev) return;
      ev.overrides = ev.overrides || {};
      ev.overrides[slotDate] = { ...(ev.overrides[slotDate] || {}), ...patch };
      if (Object.keys(ev.overrides[slotDate]).length === 0) delete ev.overrides[slotDate];
    });
  }

  /* Cut a series at `date` (first occurrence of the tail): base keeps only
     occurrences before `date`; returns the new tail event. */
  function splitAt(id, date) {
    const ev = db.events.find(e => e.id === id);
    if (!ev || !ev.recur) return null;
    const tail = JSON.parse(JSON.stringify(ev));
    tail.id = U.uid(); tail.uid = U.uid();
    tail.date = date;
    tail.created = Date.now();
    // weekly-with-byday anchored so `date` isn't a listed day → add its dow
    if (ev.recur.freq === 'W' && ev.recur.byday && ev.recur.byday.length) {
      const d = U.BYDAY[U.dowOf(date)];
      const plain = tail.recur.byday.filter(b => !/[+-]?\d/.test(b.slice(0, -2)));
      if (!plain.includes(d)) tail.recur.byday = [...tail.recur.byday, d];
    }
    tail.enddate = ev.enddate ? U.addDays(tail.date, U.diffDays(ev.date, ev.enddate)) : null;
    tx('Series split', () => {
      ev.recur.until = U.addDays(date, -1);
      if (ev.recur.count) ev.recur.count = null;
      // overrides and exdates on/after the split point move to the tail
      const ovBase = {}, ovTail = {};
      for (const [k, v] of Object.entries(ev.overrides || {})) {
        (k >= date ? ovTail : ovBase)[k] = v;
      }
      ev.overrides = ovBase;
      tail.overrides = ovTail;
      const exBase = [], exTail = [];
      for (const k of ev.exdates || []) ((k >= date ? exTail : exBase).push(k));
      ev.exdates = exBase;
      tail.exdates = exTail;
      db.events.push(tail);
    });
    return tail;
  }

  /* Replace the whole dataset (backup restore). */
  function replaceData(data) {
    tx('Data restored', () => {
      db.events = Array.isArray(data.events) ? data.events : [];
      db.cals = Array.isArray(data.cals) && data.cals.length ? data.cals : seed().cals;
      db.settings = { ...DEFAULT_SETTINGS, ...(data.settings || db.settings) };
    });
  }

  /* ---------------- recurrence expansion ---------------- */

  /* effective span (in days, ≥0) of an event occurrence */
  function spanDays(ev) {
    return ev.enddate ? Math.max(0, U.diffDays(ev.date, ev.enddate)) : 0;
  }

  function makeOcc(ev, date, isRec) {
    const occ = {
      key: ev.id + '|' + date,
      id: ev.id, ev,
      title: ev.title || '(untitled)',
      location: ev.location, notes: ev.notes,
      calId: ev.calId, reminder: ev.reminder,
      date,
      enddate: ev.enddate ? U.addDays(date, spanDays(ev)) : date,
      start: ev.start, end: ev.end,
      recur: ev.recur || null,
      isRec, isHoliday: ev.calId === 'holidays',
      baseDate: date, isOverride: false
    };
    const ov = ev.overrides && ev.overrides[date];
    if (ov) {
      occ.isOverride = true;
      if (ov.date && ov.date !== date) occ.date = ov.date;
      if (ov.start != null) occ.start = ov.start;
      if (ov.end != null) occ.end = ov.end;
      if (ov.title != null) occ.title = ov.title;
      if (ov.location != null) occ.location = ov.location;
      if (ov.notes != null) occ.notes = ov.notes;
      if (ov.reminder != null) occ.reminder = ov.reminder;
      // recompute effective last day
      if (ov.start == null) occ.start = null;
      if (occ.start == null) {
        occ.end = null;
        occ.enddate = ev.enddate ? U.addDays(occ.date, spanDays(ev)) : occ.date;
      } else {
        const spills = occ.end <= occ.start;
        const natural = U.diffDays(date, ev.enddate || date); // day offset of stored end
        occ.enddate = U.addDays(occ.date, spills ? 1 : Math.max(0, natural));
      }
    }
    return occ;
  }

  /* Expand events overlapping [fromYmd, toYmd] (inclusive). */
  function expand(fromYmd, toYmd, opts = {}) {
    const vis = opts.all ? null : visibleCalIds();
    const out = [];
    for (const ev of db.events) {
      if (vis && !vis.has(ev.calId)) continue;
      if (opts.text) {
        const t = opts.text.toLowerCase();
        const hay = `${ev.title} ${ev.location} ${ev.notes}`.toLowerCase();
        if (!hay.includes(t)) continue;
      }
      expandOne(ev, fromYmd, toYmd, null, out);
    }
    if (!opts.text && db.settings.holidays) {
      const y0 = Number(fromYmd.slice(0, 4)), y1 = Number(toYmd.slice(0, 4));
      const hol = [];
      for (let y = y0; y <= y1; y++) hol.push(...holidaysFor(y));
      const cal = HOLIDAY_CAL;
      for (const h of hol) {
        if (h.date < fromYmd || h.date > toYmd) continue;
        out.push({
          key: 'hol|' + h.date, id: 'hol-' + h.date, ev: null,
          title: h.name, location: '', notes: '',
          calId: 'holidays', reminder: null,
          date: h.date, enddate: h.date, start: null, end: null,
          recur: null, isRec: false, isHoliday: true,
          baseDate: h.date, isOverride: false
        });
      }
    }
    out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.start ?? -1) - (b.start ?? -1)));
    return out;
  }

  /* Occurrence dates of a recurring event overlapping the scan window,
     computed by the hardened engine. Returns slot dates ascending,
     EXDATEs removed, RDATEs merged in, COUNT/UNTIL honored. */
  function recurSlots(ev, scanFrom, toYmd) {
    const dates = Recur.expand(ev.recur, ev.date, scanFrom, toYmd, { tz: TZ.zoneOf(ev), startMin: ev.start });
    const set = new Set(dates);
    for (const rd of ev.rdates || []) if (rd >= scanFrom && rd <= toYmd) set.add(rd);
    for (const ex of ev.exdates || []) set.delete(ex);
    return [...set].sort(U.cmp);
  }

  function expandOne(ev, fromYmd, toYmd, horizon, out) {
    if (!ev.recur) {
      const occ = makeOcc(ev, ev.date, false);
      let occEnd = occ.enddate;
      if (ev.start != null && ev.end != null && ev.end <= ev.start) occEnd = U.addDays(occEnd, 1);
      if (occEnd >= fromYmd && ev.date <= toYmd) out.push(occ);
      return;
    }
    // an occurrence starting earlier can still overlap the window via its span
    const back = spanDays(ev) + (ev.start != null && ev.end != null && ev.end <= ev.start ? 1 : 0);
    const scanFrom = U.addDays(fromYmd, -back);
    for (const d of recurSlots(ev, scanFrom, toYmd)) {
      const occ = makeOcc(ev, d, true);
      let occEnd = occ.enddate;
      if (ev.start != null && ev.end != null && ev.end <= ev.start) occEnd = U.addDays(occEnd, 1);
      if (occEnd >= fromYmd) out.push(occ);
    }
  }

  /* Find a single occurrence by base event id + occurrence slot date. */
  function occurrenceOf(evId, date) {
    const ev = findEvent(evId);
    if (!ev) return null;
    return makeOcc(ev, date, !!ev.recur);
  }

  /* ---------------- US federal holidays (computed, any year) ---------------- */

  const nthDow = (y, m, dow, n) => { // n-th weekday of month
    const d = new Date(y, m, 1);
    let count = 0;
    while (true) {
      if (d.getDay() === dow && ++count === n) return U.ymdOf(d);
      d.setDate(d.getDate() + 1);
    }
  };
  const lastDow = (y, m, dow) => {
    const d = new Date(y, m + 1, 0);
    while (d.getDay() !== dow) d.setDate(d.getDate() - 1);
    return U.ymdOf(d);
  };
  const easter = y => { // Anonymous Gregorian algorithm
    const a = y % 19, b = Math.floor(y / 100), c = y % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31);
    const da = ((h + l - 7 * m + 114) % 31) + 1;
    return U.ymdOf(new Date(y, mo - 1, da));
  };

  const holidayCache = {};
  function holidaysFor(year) {
    if (holidayCache[year]) return holidayCache[year];
    const y = year;
    const list = [
      { date: `${y}-01-01`, name: "New Year's Day" },
      { date: nthDow(y, 0, 1, 3), name: 'MLK Jr. Day' },
      { date: nthDow(y, 1, 1, 3), name: "Presidents' Day" },
      { date: lastDow(y, 4, 1), name: 'Memorial Day' },
      { date: `${y}-06-19`, name: 'Juneteenth' },
      { date: `${y}-07-04`, name: 'Independence Day' },
      { date: nthDow(y, 8, 1, 1), name: 'Labor Day' },
      { date: nthDow(y, 9, 1, 2), name: 'Columbus Day' },
      { date: `${y}-11-11`, name: 'Veterans Day' },
      { date: nthDow(y, 10, 4, 4), name: 'Thanksgiving' },
      { date: U.addDays(nthDow(y, 10, 4, 4), 1), name: 'Day after Thanksgiving' },
      { date: `${y}-12-24`, name: 'Christmas Eve' },
      { date: `${y}-12-25`, name: 'Christmas Day' },
      { date: `${y}-12-31`, name: "New Year's Eve" },
      { date: U.addDays(easter(y), -2), name: 'Good Friday' }
    ];
    holidayCache[year] = list;
    return list;
  }

  /* ---------------- sample data ---------------- */

  function loadSample() {
    const t = U.today();
    const ws = U.startOfWeek(t, 0);
    const personal = db.cals[0] ? db.cals[0].id : 'x';
    const work = db.cals[1] ? db.cals[1].id : personal;
    const fam = db.cals[2] ? db.cals[2].id : personal;
    const mk = o => {
      const ev = Object.assign({
        id: U.uid(), uid: U.uid(), calId: personal, title: '', location: '', notes: '',
        enddate: null, start: null, end: null, recur: null, exdates: [], overrides: {},
        reminder: null
      }, o);
      ev.created = ev.updated = Date.now();
      db.events.push(normalize(ev));
    };
    tx('Sample data loaded', () => {
      mk({ calId: work, title: 'Team standup', date: ws, start: 9 * 60 + 15, end: 9 * 60 + 30,
           recur: { freq: 'W', interval: 1, byday: ['MO','TU','WE','TH','FR'] }, reminder: 5 });
      mk({ calId: work, title: 'Sprint planning', date: U.addDays(ws, 1), start: 11 * 60, end: 12 * 60 + 30,
           location: 'Room 4 / Zoom', notes: 'Bring board estimates.' });
      mk({ calId: work, title: '1:1 with Maya', date: U.addDays(ws, 2), start: 14 * 60, end: 14 * 60 + 30 });
      mk({ calId: work, title: 'Design review', date: U.addDays(ws, 3), start: 10 * 60, end: 11 * 60 });
      mk({ calId: personal, title: 'Gym', date: U.addDays(ws, 1), start: 18 * 60 + 30, end: 19 * 60 + 30,
           recur: { freq: 'W', interval: 1, byday: ['TU','TH'] } });
      mk({ calId: personal, title: 'Lunch with Sam', date: U.addDays(t, 1), start: 12 * 60 + 30, end: 13 * 60 + 30,
           location: 'Blue Bottle', reminder: 15 });
      mk({ calId: fam, title: 'Camping trip', date: U.addDays(ws, 5), enddate: U.addDays(ws, 6), start: null, end: null });
      mk({ calId: personal, title: 'Dentist', date: U.addDays(t, 9), start: 8 * 60, end: 9 * 60, reminder: 60 });
      mk({ calId: personal, title: 'Pay rent', date: U.addDays(t, 6), start: null, end: null,
           recur: { freq: 'M', interval: 1 } });
    });
  }

  load();

  return {
    COLORS, HOLIDAY_CAL,
    events, cals, settings, setSetting, findEvent, calById, allCals, visibleCalIds, getData,
    onChange,
    tx, undo, redo, canUndo, canRedo, lastUndoLabel,
    addCal, updateCal, setCalVisible, deleteCal,
    addEvent, updateEvent, replaceEvent, removeEvent,
    addException, addOverride, splitAt, replaceData,
    normalize, expand, occurrenceOf, holidaysFor, loadSample
  };
})();

if (typeof globalThis !== "undefined") globalThis.Store = Store;

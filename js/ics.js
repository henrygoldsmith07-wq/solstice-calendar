'use strict';
/* ------------------------------------------------------------------ *
 * ICS — RFC 5545 (iCalendar) import & export.
 *
 * Timezones: events with an IANA `tz` export as wall-clock local time
 * with a TZID param, plus minimal VTIMEZONE components; floating
 * (tz-less) events stay floating for portability. UTC "Z" timestamps
 * on import convert into the event's zone (or browser-local when no
 * TZID is present). Date-only values map to all-day events (DTEND is
 * exclusive, per spec).
 * ------------------------------------------------------------------ */
const ICS = (() => {

  const CRLF = '\r\n';

  /* ---------------- export ---------------- */

  const esc = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;')
    .replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const unesc = s => String(s ?? '').replace(/\\n/gi, '\n').replace(/\\,/g, ',')
    .replace(/\\;/g, ';').replace(/\\\\/g, '\\');

  function fold(line) {
    if (line.length <= 74) return [line];
    const out = [];
    let rest = line;
    out.push(rest.slice(0, 74));
    rest = rest.slice(74);
    while (rest.length) { out.push(' ' + rest.slice(0, 73)); rest = rest.slice(73); }
    return out;
  }

  const dCompact = ymd => ymd.replace(/-/g, '');
  const dtLocal = (ymd, min) => {
    min = ((min % 1440) + 1440) % 1440;
    return `${dCompact(ymd)}T${U.toHHMM(min).replace(':', '')}00`;
  };
  const nowUtcCompact = () => TZ.toUtcCompact(Date.now());

  function rruleOf(ev) {
    if (!ev.recur) return null;
    return Recur.serialize(ev.recur);
  }

  /* DTSTART line for a timed event, honoring its IANA zone */
  const dtStartLine = (ev, ymd, min) =>
    (TZ.isValidZone(ev.tz)
      ? `DTSTART;TZID=${ev.tz}:` + dtLocal(ymd, min)
      : 'DTSTART:' + dtLocal(ymd, min));

  function veventLines(ev) {
    const L = [];
    L.push('BEGIN:VEVENT');
    L.push('UID:' + (ev.uid || ev.id) + '@solstice.local');
    L.push('DTSTAMP:' + nowUtcCompact());
    if (ev.allDayExport || ev.start == null) {
      const last = ev.enddate || ev.date;
      L.push('DTSTART;VALUE=DATE:' + dCompact(ev.date));
      L.push('DTEND;VALUE=DATE:' + dCompact(U.addDays(last, 1))); // exclusive
    } else {
      // timed: effective end datetime (handles spill & multi-day)
      const dur = ev.end - ev.start;
      const lastDay = ev.enddate || (dur > 0 ? ev.date : U.addDays(ev.date, 1));
      L.push(dtStartLine(ev, ev.date, ev.start));
      L.push(dtStartLine(ev, lastDay, ev.end).replace('DTSTART', 'DTEND'));
    }
    const rr = rruleOf(ev);
    if (rr) L.push('RRULE:' + rr);
    if (ev.exdates && ev.exdates.length) L.push('EXDATE;VALUE=DATE:' + ev.exdates.map(dCompact).join(','));
    if (ev.rdates && ev.rdates.length) L.push('RDATE;VALUE=DATE:' + ev.rdates.map(dCompact).join(','));
    if (ev.title) L.push('SUMMARY:' + esc(ev.title));
    if (ev.location) L.push('LOCATION:' + esc(ev.location));
    if (ev.notes) L.push('DESCRIPTION:' + esc(ev.notes));
    if (ev.reminder != null) {
      L.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT' + ev.reminder + 'M',
        'DESCRIPTION:Reminder', 'END:VALARM');
    }
    // edited single occurrences → standalone VEVENTs (recurrence-id)
    for (const [slot, ov] of Object.entries(ev.overrides || {})) {
      L.push('BEGIN:VEVENT');
      L.push('UID:' + (ev.uid || ev.id) + '@solstice.local');
      L.push('DTSTAMP:' + nowUtcCompact());
      L.push((TZ.isValidZone(ev.tz)
        ? `RECURRENCE-ID;TZID=${ev.tz}:` + dtLocal(slot, ev.start || 0)
        : (ev.start == null
          ? 'RECURRENCE-ID;VALUE=DATE:' + dCompact(slot)
          : 'RECURRENCE-ID:' + dtLocal(slot, ev.start))));
      const od = ov.date || slot;
      if (ov.start == null) {
        L.push('DTSTART;VALUE=DATE:' + dCompact(od));
        L.push('DTEND;VALUE=DATE:' + dCompact(U.addDays(ov.enddate || od, 1)));
      } else {
        const dur = (ov.end ?? ov.start + 60) - ov.start;
        L.push(dtStartLine({ tz: ev.tz }, od, ov.start));
        L.push(dtStartLine({ tz: ev.tz }, dur > 0 ? od : U.addDays(od, 1), ov.end ?? ov.start + 60).replace('DTSTART', 'DTEND'));
      }
      L.push('SUMMARY:' + esc(ov.title != null ? ov.title : ev.title));
      if (ov.location != null ? ov.location : ev.location) L.push('LOCATION:' + esc(ov.location != null ? ov.location : ev.location));
      if (ov.notes != null ? ov.notes : ev.notes) L.push('DESCRIPTION:' + esc(ov.notes != null ? ov.notes : ev.notes));
      L.push('END:VEVENT');
    }
    L.push('END:VEVENT');
    return L;
  }

  /* VTIMEZONE blocks for every distinct event zone in the store */
  function vtimezoneBlocks() {
    const zones = [...new Set(Store.events()
      .filter(ev => TZ.isValidZone(ev.tz))
      .map(ev => ev.tz))];
    const year = new Date().getFullYear();
    return zones.flatMap(z => TZ.vtimezone(z, year));
  }

  function exportString(calName) {
    const lines = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'PRODID:-//Solstice Calendar//EN', 'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];
    if (calName) lines.push('X-WR-CALNAME:' + esc(calName));
    lines.push(...vtimezoneBlocks());
    for (const ev of Store.events()) lines.push(...veventLines(ev));
    lines.push('END:VCALENDAR');
    return lines.flatMap(fold).join(CRLF);
  }

  function download(name, text, mime) {
    const blob = new Blob([text], { type: (mime || 'text/calendar') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function exportAll() {
    download('solstice-calendar.ics', exportString('Solstice Calendar'));
    UI.toast(`Exported ${Store.events().length} event${Store.events().length === 1 ? '' : 's'} to .ics`);
  }

  /* ---------------- import ---------------- */

  function unfold(text) {
    return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter(Boolean);
  }

  /* 'DTSTART;VALUE=DATE:20260821' → { name:'DTSTART', params:{VALUE:'DATE'}, value:'20260821' } */
  function parseProp(line) {
    const i = line.indexOf(':');
    if (i < 0) return null;
    let name = line.slice(0, i), value = line.slice(i + 1);
    const params = {};
    const j = name.indexOf(';');
    if (j >= 0) {
      for (const pv of name.slice(j + 1).split(';')) {
        const eq = pv.indexOf('=');
        if (eq > 0) params[pv.slice(0, eq).toUpperCase()] = pv.slice(eq + 1);
      }
      name = name.slice(0, j);
    }
    return { name: name.toUpperCase(), params, value };
  }

  /* '20260821', '20260821T140000', '...Z' → { ymd?, min?, dateOnly?, utc? } */
  function parseDt(value, params) {
    value = value.trim();
    if ((params.VALUE || '').toUpperCase() === 'DATE' || /^\d{8}$/.test(value)) {
      return { ymd: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`, min: null, dateOnly: true };
    }
    const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
    if (!m) return null;
    if (m[7] === 'Z') {
      return { utc: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), dateOnly: false };
    }
    return { ymd: `${m[1]}-${m[2]}-${m[3]}`, min: (+m[4]) * 60 + (+m[5]), dateOnly: false };
  }

  /* resolve parsed dt against an IANA zone: UTC instants become wall
     time there; explicit wall values pass through untouched */
  function resolveDt(dt, zone) {
    if (!dt) return null;
    if (dt.utc != null) return { ...TZ.utcToWall(dt.utc, zone), dateOnly: false };
    return dt;
  }

  /* ISO 8601 duration → minutes (days count as 1440) */
  function parseDuration(v) {
    const m = v.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    if (!m) return null;
    let min = ((+m[2] || 0) * 7 * 24 * 60) + ((+m[3] || 0) * 1440) + ((+m[4] || 0) * 60) + (+m[5] || 0);
    return m[1] === '-' ? -min : min;
  }

  const parseRRule = v => Recur.parse(v);

  /* → { events: [...solstice models], skipped: n } */
  function parse(text) {
    const lines = unfold(text);
    const raw = [];
    let cur = null, inAlarm = 0;
    for (const line of lines) {
      const p = parseProp(line);
      if (!p) continue;
      if (p.name === 'BEGIN') {
        if (p.value.toUpperCase() === 'VEVENT') cur = { exdates: [], rdates: [], alarms: [] };
        else if (cur && p.value.toUpperCase() === 'VALARM') inAlarm++;
        continue;
      }
      if (p.name === 'END') {
        if (p.value.toUpperCase() === 'VALARM' && inAlarm) { inAlarm--; continue; }
        if (p.value.toUpperCase() === 'VEVENT' && cur) { raw.push(cur); cur = null; }
        continue;
      }
      if (!cur) continue;
      if (inAlarm) { cur.alarms.push(p); continue; }
      if (p.name === 'EXDATE') {
        for (const v of p.value.split(',')) {
          const dt = parseDt(v, p.params);
          if (dt) cur.exdates.push({ dt, params: p.params });
        }
      } else if (p.name === 'RDATE') {
        for (const v of p.value.split(',')) {
          const val = v.includes('/') ? v.slice(0, v.indexOf('/')) : v; // PERIOD → start
          const dt = parseDt(val, p.params);
          if (dt) cur.rdates.push({ dt, params: p.params });
        }
      } else if (p.name === 'RECURRENCE-ID') {
        const dt = parseDt(p.value, p.params);
        if (dt) cur.rid = { dt, params: p.params };
      } else if (['DTSTART', 'DTEND', 'DURATION', 'RRULE', 'SUMMARY', 'LOCATION',
                  'DESCRIPTION', 'UID', 'STATUS', 'TRANSP'].includes(p.name)) {
        cur[p.name] = p.value;
        if (p.name === 'DTSTART') cur.dtstartParams = p.params;
        if (p.name === 'DTEND') cur.dtendParams = p.params;
      }
    }

    const events = [];
    const byUid = new Map(); // uid → model (for override attach)
    let skipped = 0;

    for (const r of raw) {
      if (r.STATUS === 'CANCELLED') { skipped++; continue; }
      const startParams = r.dtstartParams || {};
      // event zone: TZID on DTSTART, else floating/UTC → browser-local
      const evTz = TZ.isValidZone(startParams.TZID) ? startParams.TZID : null;
      const baseZone = evTz || TZ.localZone;
      const ds = r.DTSTART ? resolveDt(parseDt(r.DTSTART, startParams), baseZone) : null;
      if (!ds) { skipped++; continue; }
      let de = r.DTEND ? parseDt(r.DTEND, r.dtendParams || {}) : null;
      if (de && de.utc != null) de = resolveDt(de, baseZone);
      if (!de && r.DURATION) {
        const dmin = parseDuration(r.DURATION);
        if (dmin != null) {
          const endMinTotal = (ds.min || 0) + dmin;
          const dayShift = Math.floor(endMinTotal / 1440);
          de = { ymd: U.addDays(ds.ymd, dayShift), min: ((endMinTotal % 1440) + 1440) % 1440, dateOnly: ds.dateOnly };
        }
      }
      const slotOf = e => resolveDt(e.dt, TZ.isValidZone(e.params.TZID) ? e.params.TZID : baseZone).ymd;
      const recur = r.RRULE ? parseRRule(r.RRULE) : null;
      const alarm = r.alarms.find(a => a.name === 'TRIGGER' && /-P/.test(a.value));
      let reminder = null;
      if (alarm) {
        const dm = parseDuration(alarm.value);
        if (dm != null) reminder = Math.min(7 * 24 * 60, Math.max(0, -dm));
      }

      const uid = r.UID || U.uid();
      const model = {
        uid, id: U.uid(),
        title: unesc(r.SUMMARY || '(imported event)'),
        location: unesc(r.LOCATION || ''),
        notes: unesc(r.DESCRIPTION || ''),
        date: ds.ymd,
        start: ds.dateOnly ? null : ds.min,
        end: null, enddate: null,
        recur,
        exdates: [...new Set(r.exdates.map(slotOf))],
        rdates: [...new Set(r.rdates.map(slotOf))],
        overrides: {},
        reminder
      };
      if (evTz) model.tz = evTz;

      if (ds.dateOnly) {
        // DTEND is exclusive → inclusive last day = dtend - 1
        model.enddate = de && de.ymd > ds.ymd ? U.addDays(de.ymd, -1) : null;
      } else {
        model.start = ds.min;
        if (de) {
          model.end = de.min;
          if (de.ymd > ds.ymd) model.enddate = de.ymd;
        } else {
          model.end = model.start + 60;
        }
        if (model.enddate && model.enddate <= ds.ymd) model.enddate = null;
      }

      if (r.rid) {
        // edited occurrence of a series already imported?
        const ridSlot = slotOf(r.rid);
        const parent = byUid.get(uid);
        if (parent) {
          const patch = { date: model.date, start: model.start, end: model.end, title: model.title,
                          location: model.location, notes: model.notes, reminder: model.reminder };
          if (model.start == null && model.enddate) patch.enddate = model.enddate;
          parent.overrides[ridSlot] = patch;
          continue;
        }
        // no parent seen (or ordering) — import as standalone
      }
      byUid.set(uid, model);
      events.push(model);
    }
    return { events, skipped };
  }

  /* File → confirm modal → single undoable import */
  function importText(text, sourceName) {
    let res;
    try { res = parse(text); }
    catch (e) { console.error(e); UI.toast('Could not read that .ics file'); return; }
    if (!res.events.length) { UI.toast('No events found in that file'); return; }

    UI.confirmModal({
      title: 'Import .ics',
      body: U.el('div', null,
        U.el('p', { style: 'margin-bottom:12px' },
          `Found ${res.events.length} event${res.events.length === 1 ? '' : 's'} in “${sourceName}”.${res.skipped ? ` ${res.skipped} skipped.` : ''} Add them to:`),
        calendarPicker()),
      confirmLabel: 'Import',
      danger: false,
      onConfirm: (scrim) => {
        const sel = scrim.querySelector('#imp-cal');
        let calId = sel.value;
        if (calId === '__new') {
          const c = Store.addCal(`Imported ${U.fmtDayShort(U.today())}`, Store.COLORS[8].h);
          calId = c.id;
        }
        Store.tx(`Imported ${res.events.length} events`, () => {
          for (const ev of res.events) {
            ev.calId = calId;
            ev.id = U.uid();
            ev.created = ev.updated = Date.now();
            Store.events().push(Store.normalize(ev));
          }
        });
        UI.toast(`Imported ${res.events.length} event${res.events.length === 1 ? '' : 's'}`, {
          label: 'Undo', onClick: () => Store.undo()
        });
      }
    });
  }

  function calendarPicker() {
    const s = U.el('select', { id: 'imp-cal' });
    for (const c of Store.cals()) s.append(U.el('option', { value: c.id }, c.name));
    s.append(U.el('option', { value: '__new' }, '➕ New calendar…'));
    return s;
  }

  return { exportAll, exportString, download, parse, importText };
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["ICS"] = ICS; }

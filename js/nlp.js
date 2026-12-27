'use strict';
/* ------------------------------------------------------------------ *
 * NLP — quick-add natural language parser.
 * Examples:
 *   "Lunch with Sam tomorrow 12:30pm for 1h"
 *   "Team standup every weekday 9:15am #work"
 *   "Dentist aug 30 2-3pm @ Elm Clinic"
 *   "Flight to NYC 9/3 6:00-9:30am note bring headphones"
 * ------------------------------------------------------------------ */
const NLP = (() => {

  const MON_FULL = U.MONTHS.map(m => m.toLowerCase());

  /* Weekday words accepted in recurrence phrases: full names, the common
     abbreviations and plural forms ("every monday", "every mon and wed",
     "mondays recurring"). Each maps to its RFC 5545 BYDAY code. */
  const DAY_WORD = '(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues|tue|wed|thurs|thur|thu|fri|sat)s?';
  const DAY_CODE = { sun: 'SU', mon: 'MO', tue: 'TU', wed: 'WE', thu: 'TH', fri: 'FR', sat: 'SA' };
  const dayCode = word => DAY_CODE[String(word).toLowerCase().slice(0, 3)];

  /* A real calendar date only — never a string like 2026-02-31 that Date
     would silently roll into March and no view would ever render. */
  const isRealYmd = (y, m, d) => {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const probe = new Date(Date.UTC(y, m - 1, d));
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
  };
  const ymdStr = (y, m, d) => isRealYmd(y, m, d) ? `${y}-${U.pad2(m)}-${U.pad2(d)}` : null;

  function parse(text, ctx = {}) {
    const res = {
      ok: false, title: text.trim(), date: null, enddate: null,
      start: null, end: null, allDay: false,
      recur: null, calId: null, location: '', notes: '',
      summary: '', matched: /** @type {string[]} */ ([]),
    };
    if (!text.trim()) return res;
    let s = ' ' + text.trim() + ' ';
    const note = m => { res.matched.push(m); };

    /* ---- calendar tag: #word matched against calendar names ---- */
    s = s.replace(/\s#([\w-]+)\b/i, (m, tag) => {
      const cals = Store.cals();
      const hit = cals.find(c => c.name.toLowerCase().replace(/\s+/g, '') === tag.toLowerCase()) ||
                  cals.find(c => c.name.toLowerCase().includes(tag.toLowerCase()));
      if (hit) { res.calId = hit.id; note(`#${hit.name}`); return ' '; }
      return m;
    });

    /* ---- recurrence ---- */
    const recPatterns = [
      [/\bevery\s+day\b|\bdaily\b|\beach\s+day\b/i, () => ({ freq: 'D', interval: 1 })],
      [/\bevery\s+weekdays?\b|\bon\s+weekdays\b|\bweekdays\b/i, () => ({ freq: 'W', interval: 1, byday: ['MO','TU','WE','TH','FR'] })],
      [/\bevery\s+weekend\b|\bon\s+weekends\b/i, () => ({ freq: 'W', interval: 1, byday: ['SA','SU'] })],
      [/\bevery\s+(\d+)\s+days?\b/i, m => ({ freq: 'D', interval: +m[1] })],
      [/\bevery\s+(\d+)\s+weeks?\b/i, m => ({ freq: 'W', interval: +m[1] })],
      [/\bevery\s+(\d+)\s+months?\b/i, m => ({ freq: 'M', interval: +m[1] })],
      [/\bevery\s+(\d+)\s+years?\b|\bevery\s+(\d+)\s+yrs?\b/i, m => ({ freq: 'Y', interval: +(m[1] || m[2]) })],
      [/\bweekly\b|\bevery\s+week\b/i, () => ({ freq: 'W', interval: 1 })],
      [/\bmonthly\b|\bevery\s+month\b/i, () => ({ freq: 'M', interval: 1 })],
      [/\byearly\b|\bannually\b|\bevery\s+year\b/i, () => ({ freq: 'Y', interval: 1 })],
      [/\bevery\s+other\s+week\b/i, () => ({ freq: 'W', interval: 2 })],
      // "every monday", "every mon and wed", "every tue & thu", "every mon/wed/fri"
      [new RegExp(`\\bevery\\s+((?:${DAY_WORD})(?:\\s*(?:,|and|&|or|\\+|\\/)\\s*)?)+\\b`, 'i'), m => {
        const days = new Set();
        const re = new RegExp(DAY_WORD, 'gi');
        let mm;
        while ((mm = re.exec(m[0]))) days.add(dayCode(mm[0]));
        return { freq: 'W', interval: 1, byday: [...days] };
      }],
      [/\b(?:on\s+)?(sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?)\s+recurring\b/i, m => ({ freq: 'W', interval: 1, byday: [dayCode(m[1])] })]
    ];
    for (const pair of recPatterns) {
      const re = /** @type {any} */ (pair[0]);
      const fn = /** @type {(m:any)=>any} */ (pair[1]);
      const m = s.match(re);
      if (m) { res.recur = fn(m); s = s.replace(m[0], ' '); note(m[0].trim()); break; }
    }

    /* ---- date ---- */
    const today = ctx.today || U.today();
    /** @type {any} */ let date = null;
    /** @type {any} */ let endDate = null;
    let hasDate = false, sameDowToday = false, nextDow = false;

    // relative words
    let m;
    if ((m = s.match(/\bday\s+after\s+tomorrow\b|\bin\s+two\s+days\b/i))) { date = U.addDays(today, 2); }
    else if ((m = s.match(/\btomorrow\b|\btmrw\b|\btmr\b/i))) { date = U.addDays(today, 1); }
    else if ((m = s.match(/\btoday\b|\btonight\b/i))) { date = today; }
    else if ((m = s.match(/\bnext\s+week\b/i))) { date = U.addDays(today, 7); }
    else if ((m = s.match(/\bin\s+(\d+)\s+days?\b/i))) { date = U.addDays(today, +m[1]); }
    else if ((m = s.match(/\bthis\s+weekend\b|\bnext\s+weekend\b/i))) {
      const dow = U.dowOf(today);
      const isNext = /\bnext\b/i.test(m[0]);
      if (!isNext && (dow === 6 || dow === 0)) date = today;
      else date = U.addDays(today, (6 - dow + 7) % 7 || 7);
    }
    // date ranges: "9/12-9/14", "aug 28 - aug 30", "aug 28-30"
    else if ((m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:-|–|—|\bto\b)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/))) {
      const y1 = m[3] ? (+m[3] < 100 ? +m[3] + 2000 : +m[3]) : null;
      const y2 = m[6] ? (+m[6] < 100 ? +m[6] + 2000 : +m[6]) : null;
      let d1 = null, d2 = null;
      if (y1 != null) {
        d1 = ymdStr(y1, +m[1], +m[2]);
        d2 = ymdStr(y2 != null ? y2 : y1, +m[4], +m[5]);
      } else {
        for (let y = +today.slice(0, 4), i = 0; i < 8 && !d1; i++, y++) {
          const cand = ymdStr(y, +m[1], +m[2]);
          if (cand && cand >= today) d1 = cand;
        }
        if (d1) {
          const y = +d1.slice(0, 4);
          d2 = ymdStr(y, +m[4], +m[5]);
          if (d2 && d2 < d1 && +m[4] < +m[1]) d2 = ymdStr(y + 1, +m[4], +m[5]);
        }
      }
      if (d1 && d2) { date = d1; endDate = d2; }
    }
    else if ((m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:-|–|—|\bto\b)\s*(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i))) {
      const mi1 = MON_FULL.findIndex(x => x.startsWith(m[1].toLowerCase().slice(0, 3)));
      const mi2 = m[3] ? MON_FULL.findIndex(x => x.startsWith(m[3].toLowerCase().slice(0, 3))) : mi1;
      const explicitYear = m[5] ? +m[5] : null;
      let d1 = null, d2 = null;
      if (explicitYear != null) {
        d1 = ymdStr(explicitYear, mi1 + 1, +m[2]);
        d2 = ymdStr(explicitYear, mi2 + 1, +m[4]);
      } else {
        for (let y = +today.slice(0, 4), i = 0; i < 8 && !d1; i++, y++) {
          const cand = ymdStr(y, mi1 + 1, +m[2]);
          if (cand && cand >= today) d1 = cand;
        }
        if (d1) {
          const y = +d1.slice(0, 4);
          d2 = ymdStr(y, mi2 + 1, +m[4]);
          if (d2 && d2 < d1 && mi2 < mi1) d2 = ymdStr(y + 1, mi2 + 1, +m[4]);
        }
      }
      if (d1 && d2) {
        if (d2 < d1) d2 = d1;
        date = d1; endDate = d2;
      }
    }
    // "on the 1st", "the 21st" → day of month
    else if ((m = s.match(/\b(?:on\s+the\s+|on\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i))) {
      const day = +m[1];
      if (day >= 1 && day <= 31) {
        const y0 = +today.slice(0, 4), mo0 = +today.slice(5, 7);
        for (let i = 0; i < 12 && !date; i++) {
          const t = y0 * 12 + (mo0 - 1) + i;
          const cand = ymdStr(Math.floor(t / 12), (t % 12) + 1, day);
          if (cand && cand >= today) date = cand;
        }
      }
    }
    else if ((m = s.match(/\b(next\s+|this\s+|on\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i))) {
      const names = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
      let idx = names.findIndex(n => n.startsWith(m[2].toLowerCase().slice(0, 3)));
      if (idx < 0) idx = 0;
      const cur = U.dowOf(today);
      let delta = (idx - cur + 7) % 7;
      sameDowToday = delta === 0;
      nextDow = /\bnext\b/i.test(m[1] || '');
      if (delta === 0) delta = 7;
      date = U.addDays(today, delta);
    }
    else if ((m = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/))) {
      date = ymdStr(+m[1], +m[2], +m[3]);
    }
    else if ((m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i)) ||
             (m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:,?\s*(\d{4}))?\b/i))) {
      let monStr, dayStr, yr = m[3];
      if (isNaN(+m[1][0])) { monStr = m[1]; dayStr = m[2]; }
      else { monStr = m[2]; dayStr = m[1]; }
      const mi = MON_FULL.findIndex(x => x.startsWith(monStr.toLowerCase().slice(0, 3)));
      const day = +dayStr;
      if (mi >= 0 && day >= 1 && day <= 31) {
        if (yr) {
          date = ymdStr(+yr, mi + 1, day);
        } else {
          for (let y = +today.slice(0, 4), i = 0; i < 8 && !date; i++, y++) {
            const cand = ymdStr(y, mi + 1, day);
            if (cand && cand >= today) date = cand;
          }
        }
      }
    }
    else if ((m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/))) {
      const mo = +m[1], day = +m[2];
      if (m[3]) {
        let yr = +m[3]; if (yr < 100) yr += 2000;
        date = ymdStr(yr, mo, day);
      } else {
        for (let y = +today.slice(0, 4), i = 0; i < 8 && !date; i++, y++) {
          const cand = ymdStr(y, mo, day);
          if (cand && cand >= today) date = cand;
        }
      }
    }
    if (date) { hasDate = true; s = s.replace(m[0], ' '); note(m[0].trim()); }

    /* ---- times ---- */
    /** @type {any} */ let t1 = null;
    /** @type {any} */ let t2 = null, hasTime = false;
    const timeWord = s.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) || s.match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
    const noonMid = s.match(/\b(noon|midnight)\b/i);

    // explicit range: "9-11", "9am-11:30am", "10 to 11:30", "14:00 - 15:30"
    const rangeRe = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|—|\bto\b|\buntil\b|\btill\b)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
    let m2 = s.match(rangeRe);
    if (m2) {
      const from = toMin24(m2[1], m2[2], m2[3] || m2[6]);
      const to = toMin24(m2[4], m2[5], m2[6] || m2[3]);
      // An impossible clock value is not a time: leave the words in the title
      // rather than silently creating an event at minute 1500 or 9:99.
      if (validTime(from) && validTime(to)) {
        t1 = from;
        t2 = to;
        if (t2 <= t1) {
          /* end carries its own meridiem/minutes ("11pm-1am") → next day;
             a bare-hour end ("10-2") already resolved into the afternoon */
          t2 += (m2[6] || m2[5]) ? 24 * 60 : 12 * 60;
        }
        hasTime = true;
        s = s.replace(m2[0], ' ');
        note(m2[0].trim());
      }
    } else if (noonMid) {
      t1 = /midnight/i.test(noonMid[1]) ? 0 : 12 * 60;
      hasTime = true;
      s = s.replace(noonMid[0], ' ');
      note(noonMid[0].trim());
    } else if (timeWord) {
      const parsed = toMin24(timeWord[1], timeWord[2], timeWord[3]);
      if (validTime(parsed)) {
        t1 = parsed;
        hasTime = true;
        s = s.replace(timeWord[0], ' ');
        note(timeWord[0].trim());
      }
      // look for a second time right after ("from 9 to 10" already covered; "9 am to 10" covered)
    } else if ((m2 = s.match(/\b(\d{1,2}):(\d{2})\b/))) {
      // bare colon time: "9:30", "14:05"
      const parsed = toMin24(m2[1], m2[2], null);
      if (validTime(parsed)) {
        t1 = parsed;
        hasTime = true;
        s = s.replace(m2[0], ' ');
        note(m2[0].trim());
      }
    }

    /* ---- duration ---- */
    let dur = null;
    const dm = s.match(/\bfor\s+(\d+(?:\.\d+)?(?:\s*\d\/\d)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/i);
    if (dm) {
      let v = parseFloat(dm[1].replace(/\s+\d\/\d/, ''));
      const frac = dm[1].match(/(\d)\s*\/\s*(\d)/);
      if (frac) v = parseFloat(dm[1].split(/\s+/)[0]) + (+frac[1] / +frac[2]);
      dur = /^h/i.test(dm[2]) ? Math.round(v * 60) : Math.round(v);
      s = s.replace(dm[0], ' ');
      note(dm[0].trim());
    } else if ((m = s.match(/\b(\d+(?:\.\d+)?)\s*(?:h|hr|hrs)\b(?!\w)/i)) && !hasTimeRange(s)) {
      dur = Math.round(parseFloat(m[1]) * 60);
      s = s.replace(m[0], ' ');
      note(m[0].trim());
    }

    /* ---- location: trailing "@ place" or "at place" (after time removal) ---- */
    const lm = s.match(/(?:^|\s)@\s*([^\s].*?)(?=\s+note\s|\s+every\b|\s*$)/i);
    if (lm) { res.location = lm[1].trim().replace(/\s+$/, ''); s = s.replace(lm[0], ' '); }
    else {
      const am = s.match(/(?:^|\s)(?:at|from)\s+([A-Z][\w'&.-]*(?:\s+[A-Z][\w'&.-]*)*)\s*$/);
      if (am) { res.location = am[1].trim(); s = s.replace(am[0], ' '); }
    }

    /* ---- notes marker ---- */
    const nm = s.match(/\bnote\s*:?\s+(.*)$/i);
    if (nm) { res.notes = nm[1].trim(); s = s.replace(nm[0], ' '); }

    /* ---- title = leftovers ---- */
    res.title = s.replace(/\s+/g, ' ').replace(/\s*[,;:.-]\s*$/, '').trim()
      .replace(/\b(on|at|from|for)\s*$/i, '').trim() || text.trim();

    /* ---- assemble ---- */
    res.date = hasDate ? date : today;
    res.enddate = endDate && endDate >= res.date ? endDate : null;
    // "friday" typed ON Friday with the time still ahead → today
    const nowM0 = ctx.nowMin ?? U.nowMin();
    if (sameDowToday && !nextDow && res.date === U.addDays(today, 7) && (t1 == null || t1 > nowM0)) res.date = today;
    // weekly-byday series: anchor on the next matching weekday
    if (res.recur && res.recur.freq === 'W' && res.recur.byday && res.recur.byday.length && !hasDate) {
      const nowM = ctx.nowMin ?? U.nowMin();
      let d = res.date, guard = 0;
      while (guard++ < 8) {
        const code = U.BYDAY[U.dowOf(d)];
        const ok = res.recur.byday.includes(code) &&
          (d > today || t1 == null || t1 > nowM);
        if (ok) break;
        d = U.addDays(d, 1);
      }
      res.date = d;
    }
    if (hasTime) {
      res.start = t1;
      res.end = t2 != null ? t2 : (t1 + (dur != null ? dur : (ctx.defaultDur || 60)));
      if (res.end >= 1440) {
        // spills past midnight: canonical form is end < 1440 + enddate next day
        res.end -= 1440;
        res.enddate = U.addDays(res.date, 1);
      }
      if (!hasDate && t1 <= (ctx.nowMin ?? U.nowMin()) - 1 && res.date === today) {
        res.date = U.addDays(today, 1); // time already passed today → tomorrow
      }
      if (!hasDate && res.date === today && dur == null && t2 == null && t1 < 8 * 60) {
        // "3am" typed in the evening → tomorrow
        if ((ctx.nowMin ?? U.nowMin()) > 17 * 60) res.date = U.addDays(today, 1);
      }
    } else {
      res.allDay = true;
      res.start = null; res.end = null;
    }
    if (/\btonight\b/i.test(text) && res.start == null) { res.allDay = false; res.start = 19 * 60; res.end = 19 * 60 + (dur || 120); }
    res.ok = !!res.title;
    res.summary = summarize(res);
    return res;
  }

  /* a numeric time range ("9-11", "2 to 4pm") — a bare preposition in a
     title ("Drive to Leeds 2h") is not one */
  function hasTimeRange(s) { return /\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|—|\bto\b|\buntil\b|\btill\b)\s*\d{1,2}/i.test(s); }

  const validTime = v => Number.isInteger(v) && v >= 0 && v < 1440;

  function toMin24(hStr, mStr, ap) {
    let h = parseInt(hStr, 10);
    const m = mStr ? parseInt(mStr, 10) : 0;
    if (ap) {
      const pm = /p/i.test(ap);
      if (pm && h < 12) h += 12;
      if (!pm && h === 12) h = 0;
    } else if (mStr == null && h >= 1 && h <= 7) {
      // bare hour like "at 3" or "2-4" → afternoon; "9-11" stays morning
      h += 12;
    }
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
  }

  function summarize(r) {
    const bits = [];
    const d = r.date === U.today() ? 'Today' : r.date === U.addDays(U.today(), 1) ? 'Tomorrow' :
      U.fmtDayShort(r.date) + (r.date.slice(0, 4) !== U.today().slice(0, 4) ? ', ' + r.date.slice(0, 4) : '');
    bits.push(d);
    if (r.allDay) bits.push('All day');
    else bits.push(`${U.fmtTimeShort(r.start)} – ${U.fmtTimeShort(r.end)}`);
    if (r.recur) {
      const names = { D: r.recur.byday ? '' : 'daily', W: 'weekly', M: 'monthly', Y: 'yearly' };
      let rr = names[r.recur.freq] || '';
      if (r.recur.freq === 'W' && r.recur.byday) {
        if (r.recur.byday.length === 5 && ['MO','TU','WE','TH','FR'].every(d => r.recur.byday.includes(d))) rr = 'weekdays';
        else if (r.recur.byday.length === 2 && r.recur.byday.includes('SA') && r.recur.byday.includes('SU')) rr = 'weekends';
        else rr = 'weekly';
      }
      if (r.recur.interval > 1) rr = `every ${r.recur.interval} ${({ D: 'days', W: 'weeks', M: 'months', Y: 'years' })[r.recur.freq]}`;
      if (rr) bits.push('· ' + rr);
    }
    if (r.location) bits.push(`· @ ${r.location}`);
    return bits.join(' ');
  }

  /* §21 routine-intent detection, shared by quick-add + tests:
     "Gym 3x/week" · "Read 30 min most evenings" · "Admin twice a month" */
  function parseRoutineIntent(txt) {
    const words = { once: 1, twice: 2, 'three times': 3, 'four times': 4, 'five times': 5 };
    let m = txt.match(/^(.+?) +(\d+) *(?:min|minutes) +most +(evenings|mornings|afternoons|days) *$/i);
    if (m) return { title: m[1].trim(), durationMin: +m[2] || 30, frequency: 5, period: 'week' };
      m = txt.match(/^(.+?) +(once|twice|three times|four times|five times|\d+) *[x×]? *(?:\/|per +|a +)(day|week|month) *$/i);
    if (m) {
      const n = words[m[2].toLowerCase()] || +m[2];
      if (!n) return null;
      const per = m[3].toLowerCase();
      return { title: m[1].trim().replace(/ +[x×] *$/, ''),
        frequency: per === 'day' ? n * 7 : n,
        period: per === 'day' ? 'week' : per,
        durationMin: null };
    }
    return null;
  }

  return { parse, parseTaskFields, summarize, parseRoutineIntent };

  /* ------------------------------------------------------------------ *
   * parseTaskFields — offline rule-based task field extraction.
   * No AI needed. Extracts deadline, duration, priority, project,
   * energy level and splitting hints from natural language.
   * ------------------------------------------------------------------ */
  function parseTaskFields(text, ctx = {}) {
    const today = ctx.today || U.today();
    const todayDow = U.dowOf(today);
    const r = {
      title: text.trim(), project: '', location: '', deadline: null,
      estimatedDuration: ctx.defaultDur || 60,
      priority: 'med', splittable: true,
      minimumBlock: 25, maximumBlock: null,
      energyLevel: 'medium'
    };

    let s = ' ' + text.trim() + ' ';

    /** @param {any} m */
    function eat(m) { if (m) s = s.replace(m, ' '); }

    /* ---- project: @word ---- */
    const pm = s.match(/@([\w][\w-]*)/);
    if (pm) { r.project = pm[1]; s = s.replace(pm[0], ' '); }

    /* ---- location: "at <place>" or "in <place>" (after project removal) -- */
    const lm = s.match(/\b(?:at|in)\s+((?:[A-Z][\w'&.-]*(?:\s+)?){1,4})\s*$/);
    if (lm) { r.location = lm[1].trim(); s = s.replace(lm[0], ' '); }

    /* ---- priority ---- */
    /** @type {[RegExp, string][]} */
    const prioPatterns = [
      [/\b(?:high[- ]priority|high[- ]prio|urgent|important|critical|asap)\b/i, 'high'],
      [/\blow[- ]priority\b|\blow[- ]prio\b|\bsomeday\b|\beventually\b/i, 'low']
    ];
    for (const [re, p] of prioPatterns) {
      const m2 = s.match(re);
      if (m2) { r.priority = p; eat(m2[0]); break; }
    }

    /* ---- duration: "90m", "90min", "1h", "1h30m", "2 hours", "45 minutes" -- */
    let dur = null;
    const comp = s.match(/\b(\d+)\s*h(?:r|rs)?\s*(\d+)\s*m(?:in|ins)?\b/i);
    if (comp) {
      dur = parseInt(comp[1], 10) * 60 + parseInt(comp[2], 10);
      eat(comp[0]);
    }
    if (dur == null) {
      const hm = s.match(/\b(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)\b/i);
      if (hm && !hm[0].match(/\d+\/\d/)) {
        dur = Math.round(parseFloat(hm[1]) * 60);
        eat(hm[0]);
      }
    }
    if (dur == null) {
      const mm = s.match(/\b(\d+)\s*(?:m|min|mins|minutes)\b/i);
      if (mm) { dur = parseInt(mm[1], 10); eat(mm[0]); }
    }
    if (dur != null) r.estimatedDuration = Math.max(5, Math.min(6000, dur));

    /* ---- deadline: day names / relative dates ---- */
    const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const dowMatch =
      s.match(/\b(?:by\s+|due\s+|before\s+|on\s+)?(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i) ||
      s.match(/\b(?:by\s+|due\s+|before\s+)(next\s+)?(sun|mon|tue|wed|thu|fri|sat)\b/i);
    if (dowMatch) {
      const name = dowMatch[2].toLowerCase().slice(0, 3);
      const idx = dayNames.findIndex(n2 => n2.startsWith(name));
      let delta = (idx - todayDow + 7) % 7;
      if (delta === 0) delta = 7;
      r.deadline = U.addDays(today, delta);
      eat(dowMatch[0]);
    } else {
      let rel = s.match(/\b(?:by\s+)?tomorrow\b/i);
      if (rel) { r.deadline = U.addDays(today, 1); eat(rel[0]); }
      else if ((rel = s.match(/\bby\s+(?:today|tonight)\b/i))) { r.deadline = today; eat(rel[0]); }
      else if ((rel = s.match(/\bin\s+(\d+)\s+days?\b/i))) { r.deadline = U.addDays(today, +rel[1]); eat(rel[0]); }
      else if ((rel = s.match(/\bnext\s+week\b/i))) { r.deadline = U.addDays(today, 7); eat(rel[0]); }
    }

    /* ---- energy level ---- */
    if (/\bdeep(?:\s+work)?\b|\bfocus(?:ed)?(?:\s+session)?\b|\bfresh\b/i.test(s)) {
      r.energyLevel = 'high';
      s = s.replace(/\bdeep(?:\s+work)?\b|\bfocus(?:ed)?(?:\s+session)?\b|\bfresh\b/gi, ' ');
    } else if (/\blow[- ]energy\b|\btired\b|\beasy\b|\badmin\b/i.test(s)) {
      r.energyLevel = 'low';
      s = s.replace(/\blow[- ]energy\b|\btired\b|\beasy\b|\badmin\b/gi, ' ');
    }

    /* ---- splittable hint ---- */
    if (/\b(?:all[- ]at[- ]once|non[- ]?splittable|one[- ]block|single[- ]block|whole)\b/i.test(s)) {
      r.splittable = false;
      s = s.replace(/\b(?:all[- ]at[- ]once|non[- ]?splittable|one[- ]block|single[- ]block|whole)\b/i, ' ');
    }

    /* ---- minimum block size ---- */
    const minB = s.match(/\bmin(?:imum)?\s*[:\-]?\s*(\d+)\s*m/i);
    if (minB) { r.minimumBlock = Math.max(5, parseInt(minB[1], 10)); s = s.replace(minB[0], ' '); }
    const maxB = s.match(/\bmax(?:imum)?\s*[:\-]?\s*(\d+)\s*m/i);
    if (maxB) { r.maximumBlock = Math.max(5, parseInt(maxB[1], 10)); s = s.replace(maxB[0], ' '); }

    /* ---- title = remaining text, cleaned up ---- */
    s = s.replace(/\s{2,}/g, ' ').trim()
         .replace(/^[\s,;:.–—-]+/, '')
         .replace(/[\s,;:.–—-]+$/, '');
    if (s) r.title = s;

    return r;
  }
})();

if (typeof globalThis !== "undefined") { const _g = /** @type {any} */ (globalThis); _g["NLP"] = NLP; }

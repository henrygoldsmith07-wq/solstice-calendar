'use strict';
/* ------------------------------------------------------------------ *
 * Holidays — locale-aware holiday calendars, computed for any year.
 *
 * Pure and side-effect free apart from a per-year memo cache, so it is a
 * self-contained domain that Store composes and re-exports rather than
 * re-implementing. Dates are the naive local 'YYYY-MM-DD' strings the
 * rest of the app uses; everything is derived, never stored.
 *
 * US federal holidays are the compatibility baseline: `holidaysFor(y)`
 * keeps returning the exact same list and array instance it always has.
 * Locales beyond the US are selectable explicitly (never assumed) and
 * computed from statutory/national rules; regional variants (Scotland
 * bank holidays, Canadian provincial holidays) are honestly labelled as
 * out of scope in each locale's note.
 * ------------------------------------------------------------------ */
const Holidays = (() => {
  const U = () => globalThis.U;

  const nthDow = (y, m, dow, n) => { // n-th weekday of month
    const d = new Date(y, m, 1);
    let count = 0;
    while (true) {
      if (d.getDay() === dow && ++count === n) return U().ymdOf(d);
      d.setDate(d.getDate() + 1);
    }
  };
  const lastDow = (y, m, dow) => {
    const d = new Date(y, m + 1, 0);
    while (d.getDay() !== dow) d.setDate(d.getDate() - 1);
    return U().ymdOf(d);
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
    return U().ymdOf(new Date(y, mo - 1, da));
  };

  const cache = /** @type {any} */ ({});
  function holidaysFor(year) {
    if (cache[year]) return cache[year];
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
      { date: U().addDays(nthDow(y, 10, 4, 4), 1), name: 'Day after Thanksgiving' },
      { date: `${y}-12-24`, name: 'Christmas Eve' },
      { date: `${y}-12-25`, name: 'Christmas Day' },
      { date: `${y}-12-31`, name: "New Year's Eve" },
      { date: U().addDays(easter(y), -2), name: 'Good Friday' }
    ];
    cache[year] = list;
    return list;
  }

  /* ---------------- additional locales (explicit, never assumed) ---- */

  const localeCache = /** @type {any} */ ({});
  function gbHolidays(y) { // England & Wales bank holidays
    const easterMon = U().addDays(easter(y), 1);
    return [
      { date: `${y}-01-01`, name: "New Year's Day" },
      { date: U().addDays(easter(y), -2), name: 'Good Friday' },
      { date: easterMon, name: 'Easter Monday' },
      { date: nthDow(y, 4, 1, 1), name: 'Early May bank holiday' },
      { date: lastDow(y, 4, 1), name: 'Spring bank holiday' },
      { date: lastDow(y, 7, 1), name: 'Summer bank holiday' },
      { date: `${y}-12-25`, name: 'Christmas Day' },
      { date: `${y}-12-26`, name: 'Boxing Day' }
    ];
  }
  function ieHolidays(y) { // Republic of Ireland public holidays (10)
    const easterMon = U().addDays(easter(y), 1);
    const feb1 = `${y}-02-01`;
    const stBrigid = U().dowOf(feb1) === 5 ? feb1 : nthDow(y, 1, 1, 1);
    return [
      { date: `${y}-01-01`, name: "New Year's Day" },
      { date: stBrigid, name: "St Brigid's Day" },
      { date: `${y}-03-17`, name: "St Patrick's Day" },
      { date: easterMon, name: 'Easter Monday' },
      { date: nthDow(y, 4, 1, 1), name: 'May bank holiday' },
      { date: nthDow(y, 5, 1, 1), name: 'June bank holiday' },
      { date: nthDow(y, 7, 1, 1), name: 'August bank holiday' },
      { date: lastDow(y, 9, 1), name: 'October bank holiday' },
      { date: `${y}-12-25`, name: 'Christmas Day' },
      { date: `${y}-12-26`, name: "St Stephen's Day" }
    ];
  }
  function caHolidays(y) { // federal public holidays (CRA list) + common provincial days
    const may25 = `${y}-05-25`;
    const victoria = U().addDays(may25, -(((U().dowOf(may25) + 6) % 7) || 7));
    return [
      { date: `${y}-01-01`, name: 'New Year’s Day' },
      { date: nthDow(y, 1, 1, 3), name: 'Family Day' },
      { date: U().addDays(easter(y), -2), name: 'Good Friday' },
      { date: U().addDays(easter(y), 1), name: 'Easter Monday' },
      { date: victoria, name: 'Victoria Day' },
      { date: `${y}-07-01`, name: 'Canada Day' },
      { date: nthDow(y, 7, 1, 1), name: 'Civic Holiday' },
      { date: nthDow(y, 8, 1, 1), name: 'Labour Day' },
      { date: `${y}-09-30`, name: 'National Day for Truth and Reconciliation' },
      { date: nthDow(y, 9, 1, 2), name: 'Thanksgiving' },
      { date: `${y}-11-11`, name: 'Remembrance Day' },
      { date: `${y}-12-25`, name: 'Christmas Day' },
      { date: `${y}-12-26`, name: 'Boxing Day' }
    ];
  }
  function auHolidays(y) {
    return [
      { date: `${y}-01-01`, name: 'New Year’s Day' },
      { date: `${y}-01-26`, name: 'Australia Day' },
      { date: U().addDays(easter(y), -2), name: 'Good Friday' },
      { date: U().addDays(easter(y), 1), name: 'Easter Monday' },
      { date: `${y}-04-25`, name: 'ANZAC Day' },
      { date: nthDow(y, 5, 1, 1), name: 'King’s Birthday' },
      { date: nthDow(y, 11, 1, 4), name: 'Christmas Day' },
      { date: U().addDays(nthDow(y, 11, 1, 4), 1), name: 'Boxing Day' }
    ];
  }
  function deHolidays(y) {
    return [
      { date: `${y}-01-01`, name: 'Neujahr' },
      { date: U().addDays(easter(y), -2), name: 'Karfreitag' },
      { date: U().addDays(easter(y), 1), name: 'Ostermontag' },
      { date: U().addDays(easter(y), 39), name: 'Christi Himmelfahrt' },
      { date: U().addDays(easter(y), 50), name: 'Pfingstmontag' },
      { date: `${y}-10-03`, name: 'Tag der Deutschen Einheit' },
      { date: `${y}-12-25`, name: '1. Weihnachtstag' },
      { date: `${y}-12-26`, name: '2. Weihnachtstag' }
    ];
  }
  function frHolidays(y) {
    return [
      { date: `${y}-01-01`, name: 'Jour de l’An' },
      { date: U().addDays(easter(y), 1), name: 'Lundi de Pâques' },
      { date: `${y}-05-01`, name: 'Fête du Travail' },
      { date: `${y}-05-08`, name: 'Victoire 1945' },
      { date: U().addDays(easter(y), 39), name: 'Ascension' },
      { date: U().addDays(easter(y), 50), name: 'Lundi de Pentecôte' },
      { date: `${y}-07-14`, name: 'Fête nationale' },
      { date: `${y}-08-15`, name: 'Assomption' },
      { date: `${y}-11-01`, name: 'Toussaint' },
      { date: `${y}-11-11`, name: 'Armistice 1918' },
      { date: `${y}-12-25`, name: 'Noël' }
    ];
  }
  function nlHolidays(y) {
    const apr27 = `${y}-04-27`;
    const koningsdag = U().dowOf(apr27) === 0 ? U().addDays(apr27, -1) : apr27;
    return [
      { date: `${y}-01-01`, name: 'Nieuwjaarsdag' },
      { date: U().addDays(easter(y), -2), name: 'Goede Vrijdag' },
      { date: U().addDays(easter(y), 1), name: 'Tweede paasdag' },
      { date: koningsdag, name: 'Koningsdag' },
      { date: `${y}-05-05`, name: 'Bevrijdingsdag' },
      { date: U().addDays(easter(y), 39), name: 'Hemelvaartsdag' },
      { date: U().addDays(easter(y), 50), name: 'Tweede pinksterdag' },
      { date: `${y}-12-25`, name: 'Eerste kerstdag' },
      { date: `${y}-12-26`, name: 'Tweede kerstdag' }
    ];
  }

  const LOCALES = [
    { id: 'us', name: 'United States', note: 'US federal holidays.', list: y => holidaysFor(y) },
    { id: 'gb', name: 'United Kingdom', note: 'England & Wales bank holidays — Scotland and Northern Ireland differ.', list: gbHolidays },
    { id: 'ie', name: 'Ireland', note: 'Republic of Ireland public holidays.', list: ieHolidays },
    { id: 'ca', name: 'Canada', note: 'Federal Canadian public holidays — provincial holidays vary.', list: caHolidays },
    { id: 'au', name: 'Australia', note: 'Common Australian public holidays — state holidays vary.', list: auHolidays },
    { id: 'de', name: 'Germany', note: 'Nationwide German public holidays — some states add more.', list: deHolidays },
    { id: 'fr', name: 'France', note: 'French public holidays (Alsace-Moselle adds two).', list: frHolidays },
    { id: 'nl', name: 'Netherlands', note: 'Dutch official public holidays — days off depend on your CAO or contract.', list: nlHolidays }
  ];

  function locales() {
    return LOCALES.map(l => ({ id: l.id, name: l.name, note: l.note }));
  }

  function localeById(id) {
    return LOCALES.find(l => l.id === id) || null;
  }

  /* Merged holidays for explicit locale selection. `['us']` (or nothing)
     returns the SAME array instance as holidaysFor(year) — the US list is
     the compatibility contract. */
  function holidaysForLocales(year, localeIds) {
    const ids = (localeIds && localeIds.length ? [...localeIds] : ['us']).slice().sort();
    if (ids.length === 1 && ids[0] === 'us') return holidaysFor(year);
    const key = year + '|' + ids.join(',');
    if (localeCache[key]) return localeCache[key];
    const seen = new Map();
    for (const id of ids) {
      const loc = localeById(id);
      if (!loc) continue;
      for (const h of loc.list(year)) {
        if (!seen.has(h.date)) seen.set(h.date, { date: h.date, name: h.name, locale: id });
      }
    }
    const merged = [...seen.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
    localeCache[key] = merged;
    return merged;
  }

  function summaryLine(localeIds) {
    const ids = localeIds && localeIds.length ? localeIds : ['us'];
    const names = ids.map(id => {
      const l = localeById(id);
      return l ? l.name : id;
    });
    const notes = [...new Set(ids.map(id => (localeById(id) || {}).note).filter(Boolean))];
    return `Holidays: ${names.join(' + ')} — computed from national rules` +
      (notes.length ? ` (${notes.join('; ')})` : '') + '.';
  }

  return { holidaysFor, locales, localeById, holidaysForLocales, summaryLine };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Holidays'] = Holidays; }

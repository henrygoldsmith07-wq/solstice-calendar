'use strict';
/* ------------------------------------------------------------------ *
 * Holidays — holiday calendars for the locales the user can select,
 * computed for any year.
 *
 * Pure and side-effect free apart from a per-(region, year) memo cache, so
 * it is a self-contained domain that Store composes and re-exports rather
 * than re-implementing. Dates are the naive local 'YYYY-MM-DD' strings the
 * rest of the app uses; everything is derived, never stored. This is an
 * optional read-only calendar: nothing here knows about selection UI or
 * Store settings — callers ask for a region and get its list. Omitting the
 * region (or passing anything that is not a known region) gives the US
 * list exactly as it has always been.
 *
 * Coverage rules:
 *  - Dates are derived algorithmically (fixed dates, nth/last-weekday-of-
 *    month, first weekday on/after a month-day, last weekday on/before a
 *    month-day, Easter via the Anonymous Gregorian algorithm), never tabled.
 *  - Weekend substitute-day shifting where the countries do it (GB, CA, AU,
 *    NZ): a holiday landing on Saturday or Sunday is observed on the next
 *    weekday no other holiday already holds — a Saturday and a lone Sunday
 *    both move to the following Monday, stepping to Tuesday only when that
 *    Monday is already a holiday (GB Christmas Day/Boxing Day 2022 -> Tue 27,
 *    NZ's New Year pair). Good Friday and Easter Monday are always weekdays
 *    and never move.
 *  - Where a country's holidays vary by state/province (CA, AU, DE) only
 *    the nationwide set is listed and the region name says so.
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
  const dowOf = ymd => new Date(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)).getDay();
  const firstDowOnAfter = (y, m, dow, day) => {
    const d = new Date(y, m, day);
    while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
    return U().ymdOf(d);
  };
  const lastDowOnBefore = (y, m, dow, day) => {
    const d = new Date(y, m, day);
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

  /* Rule literals: F fixed MM-DD, N nth weekday of month, L last weekday of
     month, SB first weekday on/after a month-day, SP last weekday on/before
     a month-day, E Easter-relative offset, A anchored to another holiday by
     name (US Thanksgiving + 1). */
  const F = (date, name) => ({ kind: 'fixed', date, name });
  const N = (month, dow, n, name) => ({ kind: 'nth', month, dow, n, name });
  const L = (month, dow, name) => ({ kind: 'last', month, dow, name });
  const SB = (month, dow, day, name) => ({ kind: 'onAfter', month, dow, day, name });
  const SP = (month, dow, day, name) => ({ kind: 'onBefore', month, dow, day, name });
  const E = (offset, name) => ({ kind: 'easter', offset, name });
  const A = (anchorName, offset, name) => ({ kind: 'anchor', anchorName, offset, name });

  const REGIONS = [
    { code: 'US', name: 'United States' },
    { code: 'GB', name: 'United Kingdom (England, Wales & Northern Ireland)' },
    { code: 'CA', name: 'Canada (nationwide)' },
    { code: 'AU', name: 'Australia (nationwide)' },
    { code: 'NZ', name: 'New Zealand' },
    { code: 'IE', name: 'Ireland' },
    { code: 'DE', name: 'Germany (nationwide)' },
    { code: 'FR', name: 'France' },
    { code: 'NL', name: 'Netherlands' },
    { code: 'BE', name: 'Belgium' },
    { code: 'ES', name: 'Spain (nationwide)' },
    { code: 'IT', name: 'Italy' },
    { code: 'SE', name: 'Sweden' },
    { code: 'NO', name: 'Norway' },
    { code: 'DK', name: 'Denmark' },
    { code: 'FI', name: 'Finland' },
    { code: 'AT', name: 'Austria' },
    { code: 'PL', name: 'Poland' }
  ];

  const SHIFTED = new Set(['GB', 'CA', 'AU', 'NZ']);

  const SPECS = {
    US: [
      F('01-01', "New Year's Day"),
      N(0, 1, 3, 'MLK Jr. Day'),
      N(1, 1, 3, "Presidents' Day"),
      L(4, 1, 'Memorial Day'),
      F('06-19', 'Juneteenth'),
      F('07-04', 'Independence Day'),
      N(8, 1, 1, 'Labor Day'),
      N(9, 1, 2, 'Columbus Day'),
      F('11-11', 'Veterans Day'),
      N(10, 4, 4, 'Thanksgiving'),
      A('Thanksgiving', 1, 'Day after Thanksgiving'),
      F('12-24', 'Christmas Eve'),
      F('12-25', 'Christmas Day'),
      F('12-31', "New Year's Eve"),
      E(-2, 'Good Friday')
    ],
    GB: [
      F('01-01', "New Year's Day"),
      E(-2, 'Good Friday'),
      E(1, 'Easter Monday'),
      N(4, 1, 1, 'Early May Bank Holiday'),
      L(4, 1, 'Spring Bank Holiday'),
      L(7, 1, 'Summer Bank Holiday'),
      F('12-25', 'Christmas Day'),
      F('12-26', 'Boxing Day')
    ],
    CA: [
      F('01-01', "New Year's Day"),
      E(-2, 'Good Friday'),
      SP(4, 1, 24, 'Victoria Day'),
      F('07-01', 'Canada Day'),
      N(8, 1, 1, 'Labour Day'),
      F('09-30', 'National Day for Truth and Reconciliation'),
      N(9, 1, 1, 'Thanksgiving'),
      F('11-11', 'Remembrance Day'),
      F('12-25', 'Christmas Day'),
      F('12-26', 'Boxing Day')
    ],
    AU: [
      F('01-01', "New Year's Day"),
      F('01-26', 'Australia Day'),
      E(-2, 'Good Friday'),
      E(1, 'Easter Monday'),
      F('04-25', 'ANZAC Day'),
      F('12-25', 'Christmas Day'),
      F('12-26', 'Boxing Day')
    ],
    NZ: [
      F('01-01', "New Year's Day"),
      F('01-02', "Day after New Year's Day"),
      F('02-06', 'Waitangi Day'),
      E(-2, 'Good Friday'),
      E(1, 'Easter Monday'),
      F('04-25', 'ANZAC Day'),
      N(5, 1, 1, "King's Birthday"),
      N(9, 1, 4, 'Labour Day'),
      F('12-25', 'Christmas Day'),
      F('12-26', 'Boxing Day')
    ],
    IE: [
      F('01-01', "New Year's Day"),
      N(1, 1, 1, "Saint Brigid's Day"),
      F('03-17', "Saint Patrick's Day"),
      E(1, 'Easter Monday'),
      N(4, 1, 1, 'May Bank Holiday'),
      N(5, 1, 1, 'June Bank Holiday'),
      N(7, 1, 1, 'August Bank Holiday'),
      N(9, 1, 1, 'October Bank Holiday'),
      F('12-25', 'Christmas Day'),
      F('12-26', "Saint Stephen's Day")
    ],
    DE: [
      F('01-01', 'Neujahr'),
      E(-2, 'Karfreitag'),
      E(1, 'Ostermontag'),
      F('05-01', 'Tag der Arbeit'),
      E(39, 'Christi Himmelfahrt'),
      E(50, 'Pfingstmontag'),
      F('10-03', 'Tag der Deutschen Einheit'),
      F('12-25', 'Erster Weihnachtstag'),
      F('12-26', 'Zweiter Weihnachtstag')
    ],
    FR: [
      F('01-01', "Jour de l'An"),
      E(1, 'Lundi de Pâques'),
      F('05-01', 'Fête du Travail'),
      F('05-08', 'Victoire 1945'),
      E(39, 'Ascension'),
      E(50, 'Lundi de Pentecôte'),
      F('07-14', 'Bastille Day'),
      F('08-15', 'Assomption'),
      F('11-01', 'Toussaint'),
      F('11-11', 'Armistice 1918'),
      F('12-25', 'Noël')
    ],
    NL: [
      F('01-01', 'Nieuwjaarsdag'),
      E(-2, 'Goede Vrijdag'),
      E(1, 'Tweede paasdag'),
      F('04-27', 'Koningsdag'),
      E(39, 'Hemelvaartsdag'),
      E(50, 'Tweede pinksterdag'),
      F('12-25', 'Eerste kerstdag'),
      F('12-26', 'Tweede kerstdag')
    ],
    BE: [
      F('01-01', 'Nieuwjaar'),
      E(1, 'Paasmaandag'),
      F('05-01', 'Dag van de Arbeid'),
      E(39, 'Hemelvaartsdag'),
      E(50, 'Pinkstermaandag'),
      F('07-21', 'Nationale feestdag'),
      F('08-15', 'O.L.V.-Hemelvaart'),
      F('11-01', 'Allerheiligen'),
      F('11-11', 'Wapenstilstand'),
      F('12-25', 'Kerstmis')
    ],
    ES: [
      F('01-01', 'Año Nuevo'),
      F('01-06', 'Epifanía del Señor'),
      E(-2, 'Viernes Santo'),
      F('05-01', 'Fiesta del Trabajo'),
      F('08-15', 'Asunción de la Virgen'),
      F('10-12', 'Fiesta Nacional de España'),
      F('11-01', 'Todos los Santos'),
      F('12-06', 'Día de la Constitución'),
      F('12-08', 'Inmaculada Concepción'),
      F('12-25', 'Navidad')
    ],
    IT: [
      F('01-01', 'Capodanno'),
      F('01-06', 'Epifania'),
      E(1, "Lunedì dell'Angelo"),
      F('04-25', 'Festa della Liberazione'),
      F('05-01', 'Festa del Lavoro'),
      F('06-02', 'Festa della Repubblica'),
      F('08-15', 'Ferragosto'),
      F('11-01', 'Ognissanti'),
      F('12-08', 'Immacolata Concezione'),
      F('12-25', 'Natale'),
      F('12-26', 'Santo Stefano')
    ],
    SE: [
      F('01-01', 'Nyårsdagen'),
      F('01-06', 'Trettondedag jul'),
      E(-2, 'Långfredagen'),
      E(1, 'Annandag påsk'),
      F('05-01', 'Första maj'),
      F('06-06', 'Nationaldagen'),
      E(39, 'Kristi himmelsfärdsdag'),
      SB(5, 6, 19, "Midsummer's Day"),
      SB(9, 6, 31, 'Alla helgons dag'),
      F('12-25', 'Juldagen'),
      F('12-26', 'Annandag jul')
    ],
    NO: [
      F('01-01', 'Første nyttårsdag'),
      E(-3, 'Skjærtorsdag'),
      E(-2, 'Langfredag'),
      E(1, 'Andre påskedag'),
      E(39, 'Kristi himmelfartsdag'),
      E(50, 'Andre pinsedag'),
      F('05-01', 'Arbeidernes dag'),
      F('05-17', 'Grunnlovsdag'),
      F('12-25', 'Første juledag'),
      F('12-26', 'Andre juledag')
    ],
    DK: [
      F('01-01', 'Nytårsdag'),
      E(-3, 'Skærtorsdag'),
      E(-2, 'Langfredag'),
      E(1, 'Anden påskedag'),
      E(39, 'Kristi himmelfartsdag'),
      E(50, 'Anden pinsedag'),
      F('06-05', 'Grundlovsdag'),
      F('12-24', 'Juleaften'),
      F('12-25', 'Juledag'),
      F('12-26', 'Anden juledag'),
      F('12-31', 'Nytårsaften')
    ],
    FI: [
      F('01-01', 'Uudenvuodenpäivä'),
      F('01-06', 'Loppiainen'),
      E(-2, 'Pitkäperjantai'),
      E(1, '2. pääsiäispäivä'),
      F('05-01', 'Vappu'),
      E(39, 'Helatorstai'),
      E(50, '2. helluntaipäivä'),
      SB(5, 6, 20, 'Juhannuspäivä'),
      SB(9, 6, 31, 'Pyhäinpäivä'),
      F('12-06', 'Itsenäisyyspäivä'),
      F('12-25', 'Joulupäivä'),
      F('12-26', 'Tapaninpäivä')
    ],
    AT: [
      F('01-01', 'Neujahr'),
      F('01-06', 'Heilige Drei Könige'),
      E(1, 'Ostermontag'),
      F('05-01', 'Staatsfeiertag'),
      E(39, 'Christi Himmelfahrt'),
      E(50, 'Pfingstmontag'),
      E(60, 'Fronleichnam'),
      F('08-15', 'Mariä Himmelfahrt'),
      F('10-26', 'Nationalfeiertag'),
      F('11-01', 'Allerheiligen'),
      F('12-08', 'Mariä Empfängnis'),
      F('12-25', 'Christtag'),
      F('12-26', 'Stefanitag')
    ],
    PL: [
      F('01-01', 'Nowy Rok'),
      F('01-06', 'Trzech Króli'),
      E(1, 'Poniedziałek Wielkanocny'),
      F('05-01', 'Święto Pracy'),
      F('05-03', 'Święto Konstytucji 3 Maja'),
      E(60, 'Boże Ciało'),
      F('08-15', 'Wniebowzięcie NMP'),
      F('11-01', 'Wszystkich Świętych'),
      F('11-11', 'Święto Niepodległości'),
      F('12-25', 'Boże Narodzenie (pierwszy dzień)'),
      F('12-26', 'Boże Narodzenie (drugi dzień)')
    ]
  };

  const resolve = (rule, y, byName) => {
    switch (rule.kind) {
      case 'fixed': return `${y}-${rule.date}`;
      case 'nth': return nthDow(y, rule.month, rule.dow, rule.n);
      case 'last': return lastDow(y, rule.month, rule.dow);
      case 'onAfter': return firstDowOnAfter(y, rule.month, rule.dow, rule.day);
      case 'onBefore': return lastDowOnBefore(y, rule.month, rule.dow, rule.day);
      case 'easter': return U().addDays(easter(y), rule.offset);
      case 'anchor': {
        const anchor = byName[rule.anchorName];
        return anchor ? U().addDays(anchor, rule.offset) : null;
      }
      default: return null;
    }
  };

  const build = (code, y) => {
    const rules = SPECS[code] || SPECS.US;
    const byName = {};
    const entries = [];
    for (const rule of rules) {
      const date = resolve(rule, y, byName);
      if (!date) continue;
      byName[rule.name] = date;
      entries.push({ date, name: rule.name });
    }

    if (SHIFTED.has(code)) {
      /* Weekend substitute days (GB, CA, AU, NZ): a holiday landing on
         Saturday or Sunday is observed on the next weekday no other holiday
         already holds — Saturday and Sunday both go to the following Monday,
         stepping one day further when that Monday is taken (GB Christmas Day
         / Boxing Day 2022 -> Tue 27, NZ's New Year pair). Never moves
         backwards. This is the "next available weekday" rule the countries
         actually apply; the Tuesday shift is only the collision case. */
      const held = new Set(entries.map(e => e.date));
      for (const e of entries.slice().sort((a, b) => (a.date < b.date ? -1 : 1))) {
        const dow = dowOf(e.date);
        if (dow !== 6 && dow !== 0) continue;
        let target = U().addDays(e.date, 1);
        while (dowOf(target) === 6 || dowOf(target) === 0 || held.has(target)) {
          target = U().addDays(target, 1);
        }
        held.delete(e.date);
        e.date = target;
        held.add(target);
      }
    }

    /* The default US list keeps its historical entry order so a region-less
       call is byte-for-byte the list it has always been; every other region
       is returned in date order. */
    return code === 'US' ? entries : entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  };

  const regionKey = region => {
    if (region == null) return 'US';
    const raw = String(region).trim().toUpperCase();
    return Object.prototype.hasOwnProperty.call(SPECS, raw) ? raw : 'US';
  };

  const cache = /** @type {any} */ ({});
  function holidaysFor(year, region) {
    const code = regionKey(region);
    const y = Math.trunc(Number(year));
    const yr = Number.isFinite(y) ? y : new Date().getFullYear();
    const key = `${code}|${yr}`;
    if (cache[key]) return cache[key];
    const list = build(code, yr);
    cache[key] = list;
    return list;
  }

  const hasRegion = code => code != null
    && Object.prototype.hasOwnProperty.call(SPECS, String(code).trim().toUpperCase());

  const regionName = code => {
    const entry = REGIONS.find(r => r.code === regionKey(code));
    return entry ? entry.name : REGIONS[0].name;
  };

  return { REGIONS, holidaysFor, hasRegion, regionName };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Holidays'] = Holidays; }

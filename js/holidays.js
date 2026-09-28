'use strict';
/* ------------------------------------------------------------------ *
 * Holidays — US federal holiday dates, computed for any year.
 *
 * Pure and side-effect free apart from a per-year memo cache, so it is a
 * self-contained domain that Store composes and re-exports rather than
 * re-implementing. Dates are the naive local 'YYYY-MM-DD' strings the
 * rest of the app uses; everything is derived, never stored.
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
    cache[y] = list;
    return list;
  }

  return { holidaysFor };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Holidays'] = Holidays; }

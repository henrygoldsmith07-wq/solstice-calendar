'use strict';
/* js/holidays.js is a pure, self-contained domain Store composes and
   re-exports. This locks its contract so the extraction cannot silently change
   the dates the scheduler treats as non-working, and proves Store.holidaysFor
   is the very same function (not a re-derived copy). */
require('../js/util.js');
require('../js/holidays.js');
const Holidays = globalThis.Holidays;
require('../js/idb.js');
require('../js/store-events.js'); require('../js/store.js');
const Store = globalThis.Store;

let pass = 0, fail = 0;
const eq = (a, e, l) => {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
};
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* fixed known dates — computed once, asserted forever */
const byName = (y, n) => (Holidays.holidaysFor(y) || []).find(h => h.name === n);

eq(byName(2026, 'New Year\'s Day').date, '2026-01-01', 'New Year is Jan 1');
eq(byName(2026, 'Independence Day').date, '2026-07-04', 'Independence Day is Jul 4');
eq(byName(2026, 'MLK Jr. Day').date, '2026-01-19', 'MLK is the 3rd Monday of January');
eq(byName(2026, 'Presidents\' Day').date, '2026-02-16', 'Presidents is the 3rd Monday of February');
eq(byName(2026, 'Memorial Day').date, '2026-05-25', 'Memorial is the last Monday of May');
eq(byName(2026, 'Labor Day').date, '2026-09-07', 'Labor is the 1st Monday of September');
eq(byName(2026, 'Columbus Day').date, '2026-10-12', 'Columbus is the 2nd Monday of October');
eq(byName(2026, 'Veterans Day').date, '2026-11-11', 'Veterans Day is Nov 11');
eq(byName(2026, 'Thanksgiving').date, '2026-11-26', 'Thanksgiving is the 4th Thursday of November');
eq(byName(2026, 'Juneteenth').date, '2026-06-19', 'Juneteenth is Jun 19');
/* Easter-derived: Easter 2026 is Apr 5, so Good Friday is Apr 3 */
eq(byName(2026, 'Good Friday').date, '2026-04-03', 'Good Friday is two days before Easter');
eq(byName(2027, 'Good Friday').date, '2027-03-26', 'Good Friday tracks Easter across years');

/* every entry is a well-formed, unique date within the requested year */
{
  const list = Holidays.holidaysFor(2031);
  eq(list.length, 15, 'a stable set of holidays is produced');
  ok(list.every(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date)), 'all dates are YYYY-MM-DD');
  ok(list.every(h => h.date.slice(0, 4) === '2031'), 'all dates fall in the requested year');
  eq(new Set(list.map(h => h.date)).size, list.length, 'no duplicate holiday dates');
  ok(list.every(h => typeof h.name === 'string' && h.name.length > 0), 'all holidays are named');
}

/* memoised, and the same reference is returned (callers rely on a stable list) */
ok(Holidays.holidaysFor(2032) === Holidays.holidaysFor(2032), 'per-year results are memoised');

/* the facade must be the same implementation, not a second copy of the maths */
ok(Store.holidaysFor(2033) === Holidays.holidaysFor(2033),
  'Store.holidaysFor delegates to the Holidays module (single source of truth)');

/* ---------- degradation contract ----------
   Holidays are an optional enrichment. A load-order slip (module missing, or
   a partially-cached offline shell serving a new store.js without its sibling)
   must degrade to "no holidays", never throw out of hydration, capacity maths
   or the scheduler. Before this contract, holidays were inline in store.js and
   structurally could not fail this way — so this is a restored tolerance, not
   a new one. */
{
  const saved = globalThis.Holidays;
  const realErr = console.error;
  let warned = 0;
  console.error = () => { warned++; };
  try {
    delete globalThis.Holidays;
    let threw = false, out = null;
    try { out = Store.holidaysFor(2034); } catch (e) { threw = true; }
    ok(!threw, 'Store.holidaysFor does not throw when the holidays module is absent');
    ok(Array.isArray(out) && out.length === 0, 'it degrades to an empty (no-holiday) list');
    ok(warned > 0, 'the missing module is reported rather than failing silently');
  } finally {
    console.error = realErr;
    globalThis.Holidays = saved;
  }
  eq(Store.holidaysFor(2035).length, 15, 'holidays recover once the module is present again');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

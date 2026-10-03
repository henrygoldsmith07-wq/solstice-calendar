'use strict';
/* js/holidays.js now serves locale-aware holiday calendars the user picks,
   not a US default baked into the domain. This locks each region's pinned
   dates — including weekend substitute-day shifting (GB, CA, AU, NZ) — plus
   the contracts callers rely on: well-formed lists, per-(region, year)
   memoisation, unknown-region fallback to US, no throws on bad input, and
   holidaysFor(year) with no region still being exactly the 15-entry US list.
   Weekday-derived pins are recomputed here from the rule, not copied from
   the module's output, so a wrong rule cannot bless itself. */
require('../js/util.js');
require('../js/holidays.js');
const Holidays = globalThis.Holidays;

let pass = 0, fail = 0;
const eq = (a, e, l) => {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); }
};
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* independent weekday maths — the pins below are derived here, never read
   back out of the module under test */
const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dowOf = ymd => new Date(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)).getDay();
const addDays = (ymd, n) => {
  const d = new Date(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10));
  d.setDate(d.getDate() + n);
  return fmt(d);
};
const nthDow = (y, m, dow, n) => {
  const d = new Date(y, m, 1);
  let count = 0;
  while (true) {
    if (d.getDay() === dow && ++count === n) return fmt(d);
    d.setDate(d.getDate() + 1);
  }
};
const lastDow = (y, m, dow) => {
  const d = new Date(y, m + 1, 0);
  while (d.getDay() !== dow) d.setDate(d.getDate() - 1);
  return fmt(d);
};
const firstDowOnAfter = (y, m, dow, day) => {
  const d = new Date(y, m, day);
  while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
  return fmt(d);
};
const lastDowOnBefore = (y, m, dow, day) => {
  const d = new Date(y, m, day);
  while (d.getDay() !== dow) d.setDate(d.getDate() - 1);
  return fmt(d);
};

const dateOf = (y, r, n) => {
  const h = (Holidays.holidaysFor(y, r) || []).find(x => x.name === n);
  return h ? h.date : null;
};

/* ---------------- registry ---------------- */
{
  const codes = Holidays.REGIONS.map(r => r.code);
  eq(codes.length, 18, 'REGIONS lists every supported locale');
  ok(codes.includes('US') && codes.includes('GB') && codes.includes('DE') && codes.includes('PL'),
    'REGIONS spans the UK, US, Canada, Australia and major European locales');
  ok(codes.every(c => /^[A-Z]{2}$/.test(c)), 'every region code is two uppercase letters');
  eq(new Set(codes).size, codes.length, 'region codes are unique');
  ok(Holidays.REGIONS.every(r => typeof r.name === 'string' && r.name.length > 0), 'every region is named');
  ok(codes.every(c => Holidays.hasRegion(c)), 'hasRegion accepts every advertised region');
}

/* ---------------- per-region pinned dates (2+ years, incl. 2026) ---------------- */

/* US — the default list, unchanged */
eq(dateOf(2026, 'US', 'Independence Day'), '2026-07-04', 'US Independence Day is Jul 4');
eq(dateOf(2026, 'US', 'Thanksgiving'), nthDow(2026, 10, 4, 4), 'US Thanksgiving 2026 is the 4th Thursday of November');
eq(dateOf(2026, 'US', 'Thanksgiving'), '2026-11-26', 'US Thanksgiving 2026 is Nov 26');
eq(dateOf(2025, 'US', 'Memorial Day'), lastDow(2025, 4, 1), 'US Memorial Day 2025 is the last Monday of May');
eq(dateOf(2025, 'US', 'Memorial Day'), '2025-05-26', 'US Memorial Day 2025 is May 26');

/* GB — bank holidays, Monday rules and substitute days */
eq(dateOf(2026, 'GB', 'Early May Bank Holiday'), nthDow(2026, 4, 1, 1), 'GB early May 2026 is the first Monday of May');
eq(dateOf(2026, 'GB', 'Early May Bank Holiday'), '2026-05-04', 'GB early May bank holiday 2026 is May 4');
eq(dateOf(2025, 'GB', 'Spring Bank Holiday'), lastDow(2025, 4, 1), 'GB spring bank holiday 2025 is the last Monday of May');
eq(dateOf(2025, 'GB', 'Spring Bank Holiday'), '2025-05-26', 'GB spring bank holiday 2025 is May 26');
eq(dateOf(2026, 'GB', 'Christmas Day'), '2026-12-25', 'GB Christmas 2026 stays on Dec 25');
eq(dateOf(2026, 'GB', 'Boxing Day'), '2026-12-28', 'GB Boxing Day 2026 substitutes to Mon Dec 28');
ok(dowOf('2026-12-26') === 6, 'sanity: Dec 26 2026 is a Saturday');

/* CA */
eq(dateOf(2026, 'CA', 'Victoria Day'), lastDowOnBefore(2026, 4, 1, 24), 'CA Victoria Day 2026 is the Monday preceding May 25');
eq(dateOf(2026, 'CA', 'Victoria Day'), '2026-05-18', 'CA Victoria Day 2026 is May 18');
eq(dateOf(2025, 'CA', 'Victoria Day'), '2025-05-19', 'CA Victoria Day 2025 is May 19');
eq(dateOf(2025, 'CA', 'Canada Day'), '2025-07-01', 'CA Canada Day is Jul 1');
eq(dateOf(2025, 'CA', 'Labour Day'), nthDow(2025, 8, 1, 1), 'CA Labour Day 2025 is the first Monday of September');

/* AU */
eq(dateOf(2026, 'AU', 'ANZAC Day'), '2026-04-27', 'AU ANZAC Day 2026 observes Sat Apr 25 on Mon Apr 27');
eq(dateOf(2025, 'AU', 'Australia Day'), '2025-01-27', 'AU Australia Day 2025 observes Sun Jan 26 on Mon Jan 27');
eq(dateOf(2025, 'AU', 'Good Friday'), '2025-04-18', 'AU Good Friday 2025 is the Friday before Easter');
eq(dateOf(2026, 'AU', 'Easter Monday'), '2026-04-06', 'AU Easter Monday 2026 is the Monday after Easter');

/* NZ */
eq(dateOf(2025, 'NZ', "King's Birthday"), nthDow(2025, 5, 1, 1), "NZ King's Birthday 2025 is the first Monday of June");
eq(dateOf(2026, 'NZ', 'Labour Day'), nthDow(2026, 9, 1, 4), 'NZ Labour Day 2026 is the 4th Monday of October');
eq(dateOf(2025, 'NZ', 'Waitangi Day'), '2025-02-06', 'NZ Waitangi Day 2025 (a weekday) stays on Feb 6');
eq(dateOf(2026, 'NZ', 'Waitangi Day'), '2026-02-06', 'NZ Waitangi Day 2026 stays on Feb 6');

/* IE */
eq(dateOf(2026, 'IE', "Saint Brigid's Day"), nthDow(2026, 1, 1, 1), "IE Saint Brigid's Day 2026 is the first Monday of February");
eq(dateOf(2025, 'IE', "Saint Patrick's Day"), '2025-03-17', "IE Saint Patrick's Day is Mar 17");
eq(dateOf(2025, 'IE', 'October Bank Holiday'), nthDow(2025, 9, 1, 1), 'IE October bank holiday 2025 is the first Monday of October');

/* DE */
eq(dateOf(2026, 'DE', 'Tag der Arbeit'), '2026-05-01', 'DE Tag der Arbeit is May 1');
eq(dateOf(2026, 'DE', 'Tag der Deutschen Einheit'), '2026-10-03', 'DE Tag der Deutschen Einheit is Oct 3');
eq(dateOf(2025, 'DE', 'Karfreitag'), '2025-04-18', 'DE Karfreitag 2025 is Good Friday');

/* FR */
eq(dateOf(2026, 'FR', 'Bastille Day'), '2026-07-14', 'FR Bastille Day is Jul 14');
eq(dateOf(2025, 'FR', 'Victoire 1945'), '2025-05-08', 'FR Victoire 1945 is May 8');
eq(dateOf(2026, 'FR', 'Ascension'), '2026-05-14', 'FR Ascension 2026 is Easter + 39 days');

/* NL */
eq(dateOf(2025, 'NL', 'Koningsdag'), '2025-04-27', 'NL Koningsdag is Apr 27');
eq(dateOf(2026, 'NL', 'Tweede paasdag'), '2026-04-06', 'NL Tweede paasdag 2026 is Easter Monday');
eq(dateOf(2025, 'NL', 'Eerste kerstdag'), '2025-12-25', 'NL Eerste kerstdag is Dec 25');

/* BE */
eq(dateOf(2025, 'BE', 'Nationale feestdag'), '2025-07-21', 'BE Nationale feestdag is Jul 21');
eq(dateOf(2026, 'BE', 'Paasmaandag'), '2026-04-06', 'BE Paasmaandag 2026 is Easter Monday');
eq(dateOf(2025, 'BE', 'Wapenstilstand'), '2025-11-11', 'BE Wapenstilstand is Nov 11');

/* ES */
eq(dateOf(2026, 'ES', 'Viernes Santo'), '2026-04-03', 'ES Viernes Santo 2026 is Good Friday');
eq(dateOf(2025, 'ES', 'Epifanía del Señor'), '2025-01-06', 'ES Epifanía is Jan 6');
eq(dateOf(2025, 'ES', 'Fiesta Nacional de España'), '2025-10-12', 'ES Fiesta Nacional is Oct 12');

/* IT */
eq(dateOf(2026, 'IT', 'Festa della Liberazione'), '2026-04-25', 'IT Festa della Liberazione is Apr 25');
eq(dateOf(2025, 'IT', 'Ferragosto'), '2025-08-15', 'IT Ferragosto is Aug 15');
eq(dateOf(2026, 'IT', 'Santo Stefano'), '2026-12-26', 'IT Santo Stefano is Dec 26');

/* SE */
eq(dateOf(2026, 'SE', "Midsummer's Day"), firstDowOnAfter(2026, 5, 6, 19), "SE Midsummer's Day 2026 is the Saturday on/after June 19");
eq(dateOf(2026, 'SE', "Midsummer's Day"), '2026-06-20', "SE Midsummer's Day 2026 is June 20");
eq(dateOf(2025, 'SE', "Midsummer's Day"), '2025-06-21', "SE Midsummer's Day 2025 is June 21");
eq(dateOf(2025, 'SE', 'Alla helgons dag'), firstDowOnAfter(2025, 9, 6, 31), 'SE Alla helgons dag 2025 is the Saturday on/after Oct 31');

/* NO */
eq(dateOf(2026, 'NO', 'Grunnlovsdag'), '2026-05-17', 'NO Grunnlovsdag is May 17');
eq(dateOf(2025, 'NO', 'Kristi himmelfartsdag'), '2025-05-29', 'NO Kristi himmelfartsdag 2025 is Easter + 39 days');
eq(dateOf(2025, 'NO', 'Skjærtorsdag'), '2025-04-17', 'NO Skjærtorsdag 2025 is Maundy Thursday');

/* DK */
eq(dateOf(2026, 'DK', 'Grundlovsdag'), '2026-06-05', 'DK Grundlovsdag is Jun 5');
eq(dateOf(2025, 'DK', 'Juleaften'), '2025-12-24', 'DK Juleaften is Dec 24');
eq(dateOf(2025, 'DK', 'Langfredag'), '2025-04-18', 'DK Langfredag 2025 is Good Friday');

/* FI */
eq(dateOf(2026, 'FI', 'Juhannuspäivä'), firstDowOnAfter(2026, 5, 6, 20), 'FI Juhannuspäivä 2026 is the Saturday on/after June 20');
eq(dateOf(2025, 'FI', 'Itsenäisyyspäivä'), '2025-12-06', 'FI Itsenäisyyspäivä is Dec 6');
eq(dateOf(2025, 'FI', 'Helatorstai'), '2025-05-29', 'FI Helatorstai 2025 is Ascension');

/* AT */
eq(dateOf(2026, 'AT', 'Fronleichnam'), '2026-06-04', 'AT Fronleichnam 2026 is Easter + 60 days');
eq(dateOf(2025, 'AT', 'Nationalfeiertag'), '2025-10-26', 'AT Nationalfeiertag is Oct 26');
eq(dateOf(2025, 'AT', 'Heilige Drei Könige'), '2025-01-06', 'AT Heilige Drei Könige is Jan 6');

/* PL */
eq(dateOf(2026, 'PL', 'Boże Ciało'), '2026-06-04', 'PL Boże Ciało 2026 is Easter + 60 days');
eq(dateOf(2025, 'PL', 'Święto Konstytucji 3 Maja'), '2025-05-03', 'PL Święto Konstytucji is May 3');
eq(dateOf(2025, 'PL', 'Wszystkich Świętych'), '2025-11-01', 'PL Wszystkich Świętych is Nov 1');

/* ---------------- weekend substitute-day shifting ---------------- */

/* GB: Christmas Day and Boxing Day shift as a pair (Sat->Mon, Sun->Tue),
   and New Year's Day gets its own substitute. */
{
  ok(dowOf('2026-12-25') === 5 && dowOf('2026-12-26') === 6, 'sanity: Dec 25 2026 is a Friday and Dec 26 a Saturday');
  eq(dateOf(2026, 'GB', 'Christmas Day'), '2026-12-25', 'GB Christmas 2026 (Friday) does not move');
  eq(dateOf(2026, 'GB', 'Boxing Day'), addDays('2026-12-26', 2), 'GB Boxing Day 2026 substitutes from Saturday to Monday');

  ok(dowOf('2021-12-25') === 6 && dowOf('2021-12-26') === 0, 'sanity: Christmas 2021 falls at a weekend');
  eq(dateOf(2021, 'GB', 'Christmas Day'), '2021-12-27', 'GB Christmas 2021 substitutes Sat -> Mon');
  eq(dateOf(2021, 'GB', 'Boxing Day'), '2021-12-28', 'GB Boxing Day 2021 substitutes Sun -> Tue');

  ok(dowOf('2022-12-25') === 0 && dowOf('2022-12-26') === 1, 'sanity: Christmas 2022 is a Sunday, Boxing Day a Monday');
  eq(dateOf(2022, 'GB', 'Christmas Day'), '2022-12-27', 'GB Christmas 2022 substitutes Sun -> Tue because Boxing Day holds the Monday');
  eq(dateOf(2022, 'GB', 'Boxing Day'), '2022-12-26', 'GB Boxing Day 2022 (a Monday) does not move');

  eq(dateOf(2023, 'GB', "New Year's Day"), '2023-01-02', "GB New Year's Day 2023 substitutes Sun -> Mon");
  eq(dateOf(2026, 'GB', 'Good Friday'), '2026-04-03', 'GB Good Friday never takes a substitute day');
}

/* CA */
{
  ok(dowOf('2021-12-25') === 6 && dowOf('2021-12-26') === 0, 'sanity: Christmas 2021 falls at a weekend');
  eq(dateOf(2021, 'CA', 'Christmas Day'), '2021-12-27', 'CA Christmas 2021 substitutes Sat -> Mon');
  eq(dateOf(2021, 'CA', 'Boxing Day'), '2021-12-28', 'CA Boxing Day 2021 substitutes Sun -> Tue');
  ok(dowOf('2023-07-01') === 6, 'sanity: Canada Day 2023 is a Saturday');
  eq(dateOf(2023, 'CA', 'Canada Day'), '2023-07-03', 'CA Canada Day 2023 substitutes Sat -> Mon');
  eq(dateOf(2025, 'CA', 'Canada Day'), '2025-07-01', 'CA Canada Day 2025 (a Tuesday) does not move');
}

/* AU */
{
  ok(dowOf('2022-12-25') === 0 && dowOf('2022-12-26') === 1, 'sanity: Christmas 2022 is a Sunday, Boxing Day a Monday');
  eq(dateOf(2022, 'AU', 'Christmas Day'), '2022-12-27', 'AU Christmas 2022 substitutes Sun -> Tue because Boxing Day holds the Monday');
  eq(dateOf(2022, 'AU', 'Boxing Day'), '2022-12-26', 'AU Boxing Day 2022 (a Monday) does not move');
  ok(dowOf('2025-01-26') === 0, 'sanity: Australia Day 2025 is a Sunday');
  eq(dateOf(2025, 'AU', 'Australia Day'), '2025-01-27', 'AU Australia Day 2025 substitutes Sun -> Mon');
}

/* NZ */
{
  ok(dowOf('2023-01-01') === 0 && dowOf('2023-01-02') === 1, 'sanity: New Year 2023 falls at a weekend');
  eq(dateOf(2023, 'NZ', "New Year's Day"), '2023-01-03', "NZ New Year's Day 2023 substitutes Sun -> Tue because the Monday is taken");
  eq(dateOf(2023, 'NZ', "Day after New Year's Day"), '2023-01-02', "NZ Day after New Year's 2023 lands on the Monday");
  ok(dowOf('2022-02-06') === 0, 'sanity: Waitangi Day 2022 is a Sunday');
  eq(dateOf(2022, 'NZ', 'Waitangi Day'), '2022-02-07', 'NZ Waitangi Day 2022 substitutes Sun -> Mon (plain Sunday case)');
}

/* ---------------- well-formedness, every region, both years ---------------- */
for (const region of Holidays.REGIONS.map(r => r.code)) {
  for (const year of [2025, 2026]) {
    const list = Holidays.holidaysFor(year, region);
    const tag = `${region} ${year}`;
    ok(Array.isArray(list) && list.length > 0, `${tag} produces a non-empty list`);
    ok(list.every(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date)), `${tag} dates are YYYY-MM-DD`);
    ok(list.every(h => h.date.slice(0, 4) === String(year)), `${tag} dates fall in the requested year`);
    eq(new Set(list.map(h => h.date)).size, list.length, `${tag} has no duplicate holiday dates`);
    ok(list.every(h => typeof h.name === 'string' && h.name.length > 0), `${tag} holidays are all named`);
    if (region !== 'US') {
      ok(list.every((h, i) => i === 0 || list[i - 1].date < h.date), `${tag} entries are ordered by date`);
    }
  }
}

/* ---------------- memoisation per (region, year) ---------------- */
{
  ok(Holidays.holidaysFor(2033, 'GB') === Holidays.holidaysFor(2033, 'GB'), 'GB results are memoised per year');
  ok(Holidays.holidaysFor(2033, 'DE') === Holidays.holidaysFor(2033, 'DE'), 'DE results are memoised per year');
  ok(Holidays.holidaysFor(2033, 'GB') !== Holidays.holidaysFor(2034, 'GB'), 'memo entries differ across years');
  ok(Holidays.holidaysFor(2033, 'GB') !== Holidays.holidaysFor(2033, 'FR'), 'memo entries differ across regions');
  ok(Holidays.holidaysFor(2033) === Holidays.holidaysFor(2033, 'US'),
    'the no-region call shares the US memo entry');
  ok(Holidays.holidaysFor(2033) === Holidays.holidaysFor(2033),
    'holidaysFor(year) with no region is memoised exactly as before');
}

/* ---------------- unknown region falls back to US, nothing throws ---------------- */
{
  const us = Holidays.holidaysFor(2036, 'US');
  for (const bad of ['ZZ', 'zz', '', '  ', '??', 42, {}, [], true]) {
    eq(Holidays.holidaysFor(2036, bad), us, `unknown region ${JSON.stringify(bad)} yields the US list`);
    ok(Holidays.holidaysFor(2036, bad) === us, `unknown region ${JSON.stringify(bad)} shares the US memo entry`);
  }
  ok(!Holidays.hasRegion('ZZ') && !Holidays.hasRegion(null) && !Holidays.hasRegion({}), 'hasRegion rejects unknown codes');
  eq(Holidays.regionName('ZZ'), Holidays.regionName('US'), 'an unknown region name falls back to the US name');
  eq(Holidays.regionName('gb'), Holidays.regionName('GB'), 'regionName is case-insensitive');
  eq(Holidays.regionName('DE'), 'Germany (nationwide)', 'regionName surfaces the regional-variation note');
  eq(Holidays.regionName('CA'), 'Canada (nationwide)', 'regionName notes Canada is nationwide-only');
  eq(Holidays.regionName('AU'), 'Australia (nationwide)', 'regionName notes Australia is nationwide-only');

  const silent = [
    () => Holidays.holidaysFor(),
    () => Holidays.holidaysFor(null),
    () => Holidays.holidaysFor(undefined, 'GB'),
    () => Holidays.holidaysFor('not a year', 'GB'),
    () => Holidays.holidaysFor(2036, null),
    () => Holidays.holidaysFor(2036, undefined),
    () => Holidays.holidaysFor(2036, {}),
    () => Holidays.holidaysFor(NaN, 'FR'),
    () => Holidays.holidaysFor(2036, 7)
  ];
  for (const call of silent) {
    let threw = false, out = null;
    try { out = call(); } catch (e) { threw = true; }
    ok(!threw && Array.isArray(out), 'no input makes holidaysFor throw');
  }
}

/* ---------------- the unchanged default contract ---------------- */
eq(Holidays.holidaysFor(2037).length, 15, 'holidaysFor(year) with no region still has exactly 15 US entries');
eq(Holidays.holidaysFor(2037, 'US').length, 15, 'the explicit US list is the same 15 entries');
{
  const list = Holidays.holidaysFor(2037);
  ok(list.every(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date)), 'default dates are YYYY-MM-DD');
  ok(list.every(h => h.date.slice(0, 4) === '2037'), 'default dates fall in the requested year');
  eq(new Set(list.map(h => h.date)).size, list.length, 'no duplicate dates in the default list');
  ok(list.every(h => typeof h.name === 'string' && h.name.length > 0), 'all default holidays are named');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

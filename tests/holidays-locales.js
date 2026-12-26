'use strict';
/* Locale-aware holiday calendars + reminder honesty: node tests/holidays-locales.js
   The US list is a compatibility contract (identity), and every locale is
   honest about its regional approximations. Reminders must never claim
   closed-app delivery, and multiple offsets each get their own entry. */
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'holidays.js']) require(ROOT + '/js/' + f);
globalThis.window = undefined;
globalThis.document = undefined;
require(ROOT + '/js/reminders.js');
require(ROOT + '/js/reminder-status.js');
const Holidays = globalThis.Holidays, Reminders = globalThis.Reminders,
  ReminderStatus = globalThis.ReminderStatus;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* ---------------- locales ---------------- */
{
  const locales = Holidays.locales();
  ok(locales.length >= 6, 'at least six locales are offered');
  for (const id of ['us', 'gb', 'ca', 'au', 'de', 'fr', 'nl', 'ie']) {
    ok(locales.some(l => l.id === id), `locale ${id} is available`);
  }
  for (const loc of locales) ok(typeof loc.note === 'string' && loc.note.length > 0,
    `locale ${loc.id} carries an honest note`);
}

/* US identity contract */
for (const y of [2026, 2027]) {
  ok(Holidays.holidaysForLocales(y, ['us']) === Holidays.holidaysFor(y),
    `US selection returns the exact compatibility array instance (${y})`);
  ok(Holidays.holidaysForLocales(y) === Holidays.holidaysFor(y),
    `default selection is US (${y})`);
}

/* well-formed lists for every locale, both years */
for (const loc of Holidays.locales()) {
  for (const y of [2026, 2027]) {
    const list = Holidays.holidaysForLocales(y, [loc.id]);
    ok(list.length >= 4, `${loc.id} ${y} has a real list`);
    ok(list.every(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date) && h.date.slice(0, 4) === String(y)),
      `${loc.id} ${y} dates are well-formed and in-year`);
    ok(new Set(list.map(h => h.date)).size === list.length, `${loc.id} ${y} has no duplicate dates`);
    ok(list.every(h => typeof h.name === 'string' && h.name.length > 0), `${loc.id} ${y} names are present`);
    if (loc.id !== 'us') {
      ok(list.every(h => h.locale === loc.id), `${loc.id} ${y} entries carry their locale tag`);
    }
    // US is the compatibility array (identity contract) and predates tags.
  }
}

/* UK (England & Wales) 2026 anchors */
{
  const gb = Holidays.holidaysForLocales(2026, ['gb']);
  const byName = n => gb.find(h => h.name === n);
  eq(byName('New Year’s Day')?.date || byName("New Year's Day")?.date, '2026-01-01', 'GB New Year');
  eq(byName('Good Friday')?.date, '2026-04-03', 'GB Good Friday');
  eq(byName('Easter Monday')?.date, '2026-04-06', 'GB Easter Monday');
  eq(byName('Christmas Day')?.date, '2026-12-25', 'GB Christmas');
  eq(byName('Boxing Day')?.date, '2026-12-26', 'GB Boxing Day');
}

/* Australia 2026 anchors — fixed dates must not drift with the weekday */
{
  const au = Holidays.holidaysForLocales(2026, ['au']);
  const byName = n => au.find(h => h.name === n);
  eq(byName('New Year’s Day')?.date, '2026-01-01', 'AU New Year');
  eq(byName('Australia Day')?.date, '2026-01-26', 'AU Australia Day');
  eq(byName('Good Friday')?.date, '2026-04-03', 'AU Good Friday');
  eq(byName('Easter Monday')?.date, '2026-04-06', 'AU Easter Monday');
  eq(byName('ANZAC Day')?.date, '2026-04-25', 'AU ANZAC Day');
  eq(byName('King’s Birthday')?.date, '2026-06-08', 'AU King’s Birthday is the 2nd Monday of June');
  eq(byName('Christmas Day')?.date, '2026-12-25', 'AU Christmas Day is Dec 25');
  eq(byName('Boxing Day')?.date, '2026-12-26', 'AU Boxing Day is Dec 26');
  const au27 = Holidays.holidaysForLocales(2027, ['au']);
  const byName27 = n => au27.find(h => h.name === n);
  eq(byName27('King’s Birthday')?.date, '2027-06-14', 'AU King’s Birthday tracks the 2nd Monday across years');
  eq(byName27('Christmas Day')?.date, '2027-12-25', 'AU Christmas Day stays Dec 25 across years');
  eq(byName27('Boxing Day')?.date, '2027-12-26', 'AU Boxing Day stays Dec 26 across years');
}

/* merged multi-locale dedupe + memoisation */
{
  const merged = Holidays.holidaysForLocales(2026, ['us', 'gb']);
  ok(merged.some(h => h.name === 'Good Friday'), 'merged set keeps shared holidays');
  ok(new Set(merged.map(h => h.date)).size === merged.length, 'merged set dedupes by date');
  ok(Holidays.holidaysForLocales(2026, ['us', 'gb']) === merged, 'merged results are memoised');
  ok(Holidays.holidaysForLocales(2026, ['gb', 'us']) === merged, 'locale order does not fragment the cache');
}

/* summary line is honest */
{
  const s = Holidays.summaryLine(['gb', 'us']);
  ok(/United Kingdom/.test(s) && /United States/.test(s), 'summary names the selected locales');
  ok(/computed|differ|vary/i.test(s), 'summary admits computed/approximate provenance');
}

/* ---------------- multiple reminder offsets ---------------- */
{
  const TODAY = '2026-06-15';
  const occ = {
    key: 'multi', title: 'Multi', date: TODAY, start: 10 * 60,
    reminders: [10, 0], enddate: TODAY
  };
  const at0950 = Reminders.computeDue([occ], new Date(TODAY + 'T09:50:00'), new Set());
  eq(at0950.due.length, 1, 'the 10-min offset fires first');
  eq(at0950.due[0].offsetMin, 10, 'the 10-min offset is the one due at 09:50');
  const fired = new Set(at0950.due.map(d => d.key));
  const at0959 = Reminders.computeDue([occ], new Date(TODAY + 'T09:59:00'), fired);
  eq(at0959.due.map(d => d.offsetMin), [], 'the at-start offset is not due before the start');
  ok(at0959.nextAt && at0959.nextAt.getTime() === new Date(TODAY + 'T10:00:00').getTime(),
    'the pending at-start offset drives the next wake-up');
  const at1000 = Reminders.computeDue([occ], new Date(TODAY + 'T10:00:00'), fired);
  const surfaced = [...at1000.due, ...at1000.missed];
  eq(surfaced.map(d => d.offsetMin), [0], 'the at-start offset surfaces at the start');
  ok(surfaced[0].key !== at0950.due[0].key, 'each offset has its own stable key');

  // legacy single-field occurrences still work (15-min reminder fires 09:45)
  const legacy = { key: 'leg', title: 'L', date: TODAY, start: 10 * 60, reminder: 15, enddate: TODAY };
  eq(Reminders.computeDue([legacy], new Date(TODAY + 'T09:46:00'), new Set()).due.length, 1,
    'legacy reminder field still fires');

  // malformed offsets ignored
  const bad = { key: 'bad', title: 'B', date: TODAY, start: 10 * 60, reminders: ['x', -5, null], enddate: TODAY };
  const r = Reminders.computeDue([bad], new Date(TODAY + 'T20:00:00'), new Set());
  eq([r.due.length, r.missed.length, r.stale.length], [0, 0, 0], 'malformed offsets are ignored entirely');

  // missed queue lifecycle — runOnce compares against the REAL wall clock,
  // so the fixture occurrence is anchored to now, not to a fixed date.
  const nowD = new Date();
  const realToday = U.ymdOf(nowD);
  const startMin = Math.max(0, nowD.getHours() * 60 + nowD.getMinutes() - 30);
  const missedOcc = { key: 'm1', title: 'Missed one', date: realToday, start: startMin, reminders: [10], enddate: realToday };
  Reminders.runOnce([missedOcc]);
  const pending = Reminders.pendingMissed();
  ok(pending.length >= 1, 'missed reminders are queued for resurfacing');
  ok(pending.some(m => m.title === 'Missed one'), 'queued entries carry their title');
  for (const m of pending) Reminders.clearMissed(m.key);
  eq(Reminders.pendingMissed().length, 0, 'clearMissed empties the queue');
}

/* ---------------- reminder honesty ---------------- */
{
  const caps = ReminderStatus.capabilities();
  eq(caps.closedAppDelivery, false, 'closed-app delivery is never claimed');
  const lines = ReminderStatus.explainLines().join(' ');
  ok(!/remind you (when|while) (the app|Solstice) is closed[^.]*\.(?!\s*a future)/i.test(lines.replace(/cannot remind you while it is closed — a future desktop version will add true OS-level reminders\./i, '')),
    'no line promises closed-app reminders');
  ok(/cannot remind you/i.test(lines), 'the limitation is stated openly');
  ok(/open in a tab/i.test(lines), 'the working condition is stated');
  ok(caps.notificationPermission === 'unsupported', 'no Notification API in node → honest unsupported');
}

/* Ireland: official 10 public holidays (Citizens Information) */
{
  const byName = (y, n) => Holidays.holidaysForLocales(y, ['ie']).find(h => h.name === n);
  const ie26 = Holidays.holidaysForLocales(2026, ['ie']);
  eq(ie26.length, 10, 'IE 2026 lists the official 10 public holidays');
  eq(byName(2026, "St Brigid's Day")?.date, '2026-02-02', 'IE St Brigid’s Day 2026 is the first Monday of February');
  eq(byName(2027, "St Brigid's Day")?.date, '2027-02-01', 'IE St Brigid’s Day 2027 is Feb 1 (a Monday)');
  eq(byName(2030, "St Brigid's Day")?.date, '2030-02-01', 'IE St Brigid’s Day 2030 is Feb 1 when it falls on a Friday');
  eq(byName(2026, 'Easter Monday')?.date, '2026-04-06', 'IE Easter Monday 2026');
  eq(byName(2026, 'May bank holiday')?.date, '2026-05-04', 'IE May bank holiday 2026');
  eq(byName(2026, 'October bank holiday')?.date, '2026-10-26', 'IE October bank holiday 2026');
  ok(!ie26.some(h => h.name === 'Good Friday'), 'IE does not list Good Friday as a public holiday');
}

/* Canada: federal public holidays (CRA list) */
{
  const byName = (y, n) => Holidays.holidaysForLocales(y, ['ca']).find(h => h.name === n);
  eq(byName(2026, 'Victoria Day')?.date, '2026-05-18', 'CA Victoria Day 2026 is the Monday preceding May 25');
  eq(byName(2027, 'Victoria Day')?.date, '2027-05-24', 'CA Victoria Day 2027 is the Monday preceding May 25');
  eq(byName(2025, 'Victoria Day')?.date, '2025-05-19', 'CA Victoria Day 2025');
  eq(byName(2026, 'Easter Monday')?.date, '2026-04-06', 'CA Easter Monday 2026');
  eq(byName(2026, 'National Day for Truth and Reconciliation')?.date, '2026-09-30', 'CA Truth and Reconciliation 2026');
  eq(byName(2026, 'Labour Day')?.date, '2026-09-07', 'CA Labour Day 2026');
  eq(byName(2026, 'Thanksgiving')?.date, '2026-10-12', 'CA Thanksgiving 2026');
}

/* Netherlands: Koningsdag moves off Sunday; Bevrijdingsdag is an official holiday */
{
  const byName = (y, n) => Holidays.holidaysForLocales(y, ['nl']).find(h => h.name === n);
  eq(byName(2026, 'Koningsdag')?.date, '2026-04-27', 'NL Koningsdag 2026 is 27 April');
  eq(byName(2027, 'Koningsdag')?.date, '2027-04-27', 'NL Koningsdag 2027 is 27 April');
  eq(byName(2025, 'Koningsdag')?.date, '2025-04-26', 'NL Koningsdag 2025 moves to 26 April when the 27th is Sunday');
  eq(byName(2031, 'Koningsdag')?.date, '2031-04-26', 'NL Koningsdag 2031 moves to 26 April when the 27th is Sunday');
  eq(byName(2026, 'Bevrijdingsdag')?.date, '2026-05-05', 'NL Bevrijdingsdag 2026');
  eq(byName(2026, 'Hemelvaartsdag')?.date, '2026-05-14', 'NL Hemelvaartsdag 2026');
  eq(byName(2026, 'Tweede pinksterdag')?.date, '2026-05-25', 'NL Tweede pinksterdag 2026');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

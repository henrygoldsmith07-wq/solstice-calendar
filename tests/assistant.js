'use strict';
/* Assistant tests: node tests/assistant.js — AI mocked, everything
   downstream (resolution, validation, simulation, apply) is real. */

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','scheduler.js', 'planning.js','idb.js','holidays.js', 'store.js','ledger.js','monitor.js','explain.js','learning.js', 'nlp.js','ai.js','advisor.js','assistant.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, Store = globalThis.Store, AI = globalThis.AI, Assistant = globalThis.Assistant;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n   expected: ${JSON.stringify(e)}\n   actual:   ${JSON.stringify(a)}`); }
}
function ok(c, l) { if (c) pass++; else { fail++; console.error('✗ ' + l); } }

(async () => {
await Store.ready;

/* mock the interpretation layer with canned commands, AND spy on it: the
   §24 local-first contract means some requests must never reach this fetch. */
let canned = null;
let fetched = 0;
AI.setMode('openrouter'); AI.setKey('openrouter', 'k');
AI._setFetch(async () => { fetched++; return { ok: true, status: 200, json: async () => ({
  choices: [{ message: { content: JSON.stringify(canned) } }] }) }; });
async function ask(cmd, text) { canned = cmd; return Assistant.ask(text || 'req', CTX); }

const CTX = { today: U.today() };
const TODAY = CTX.today;
const D = n => U.addDays(CTX.today, n);

/* ---------------- deterministic day resolution ---------------- */
{
  const base = '2026-09-22'; // Tuesday
  eq(Assistant.dayToYmd('today', base), '2026-09-22', 'day resolver: today');
  eq(Assistant.dayToYmd('tomorrow', base), '2026-09-23', 'day resolver: tomorrow');
  eq(Assistant.dayToYmd('weekend', base), '2026-09-26', 'day resolver: weekend -> Saturday');
  eq(Assistant.dayToYmd('wednesday', base), '2026-09-23', 'day resolver: next Wednesday');
  eq(Assistant.dayToYmd('friday', base), '2026-09-25', 'day resolver: next Friday');
  eq(Assistant.dayToYmd('monday', base), '2026-09-28', 'day resolver: wraps to next Monday');
  eq(Assistant.dayToYmd('tuesday', base), '2026-09-29', 'day resolver: same weekday means next week');
  eq(Assistant.dayToYmd('next tuesday', base), '2026-09-29', 'day resolver: explicit next same weekday');
  eq(Assistant.dayToYmd(' Next Friday ', base), '2026-09-25', 'day resolver: trims and ignores case');
  eq(Assistant.dayToYmd('2026-10-03', base), '2026-10-03', 'day resolver: explicit ISO date');
  eq(Assistant.dayToYmd('someday', base), null, 'day resolver: unknown word rejected');
}

/* seed: fixed maths event (overruns scenario), recurring French, gym task */
const calId = Store.cals()[0].id;
Store.events().push(Store.normalize({
  id: 'ev-maths', uid: 'ev-maths', calId, title: 'Maths revision',
  date: TODAY, start: 960, end: 1020, recur: null, exdates: [], overrides: {}
}));
Store.events().push(Store.normalize({
  id: 'ev-french', uid: 'ev-french', calId, title: 'French revision',
  date: TODAY, start: 1080, end: 1110,
  recur: { freq: 'W', interval: 1, byday: [U.BYDAY[new Date(TODAY + 'T00:00').getDay()]] },
  exdates: [], overrides: {}
}));
const gym = Store.addTask({ title: 'Gym session', estimatedDuration: 60, minimumBlock: 60, energyLevel: 'low' });
Store.scheduleTasks([gym.id], { scope: 'week' });

/* ---------------- §24 local-first routing (privacy contract) ----------------
   A question ABOUT the plan must be answered by Advisor locally — the fetch spy
   (fetched) must stay 0. This locks the guarantee "questions about your week
   never leave the device" that the §24 short-circuit exists to provide. */
{
  fetched = 0;
  const r = await Assistant.ask('Is my week realistic?', CTX);
  ok(fetched === 0, '§24: plan question routed to Advisor, no cloud fetch');
  ok(r.command.startsWith('ask · '), '§24: local reply shaped as an ask, not an operation');
  ok(r.notes.length > 0, '§24: local reply carries observed facts, not an empty shell');
  ok(r.changes.length === 0, '§24: Advisor proposes no changes of its own');
}

/* ---------------- move ---------------- */
{
  const r = await ask({ operation: 'move', target: { title: 'maths', type: 'any' },
    day: 'today', timeMinutes: 900 }, 'Move maths to 3pm today');
  ok(r.changes.some(c => c.kind === 'event_move' && c.eventId === 'ev-maths'),
    'move: event matched by title substring');
  const c = r.changes.find(c2 => c2.kind === 'event_move');
  eq([c.to.start, c.to.end], [900, 960], 'move: duration preserved at new start');
  // apply → real change, undo restores
  const before = JSON.parse(JSON.stringify(Store.findEvent('ev-maths')));
  Store.applyChanges(r.changes);
  ok(Store.findEvent('ev-maths').start === 900, 'move applied');
  Store.undo();
  eq(JSON.stringify(Store.findEvent('ev-maths')), JSON.stringify(before), 'move undo restores');
}

/* overnight move keeps a positive wall-clock duration across midnight */
{
  const nightDate = D(1);
  Store.events().push(Store.normalize({
    id: 'ev-night', uid: 'ev-night', calId, title: 'Night shift',
    date: nightDate, start: 23 * 60, end: 60, recur: null, exdates: [], overrides: {}
  }));
  const before = JSON.parse(JSON.stringify(Store.findEvent('ev-night')));
  const r = await ask({ operation: 'move', target: { title: 'night shift', type: 'event' },
    day: nightDate, timeMinutes: 21 * 60 }, 'Move night shift to 9pm');
  const c = r.changes.find(c2 => c2.kind === 'event_move' && c2.eventId === 'ev-night');
  ok(c, 'move overnight: event matched');
  eq([c.to.start, c.to.end], [21 * 60, 23 * 60],
    'move overnight: two-hour duration stays positive across midnight');
  Store.applyChanges(r.changes);
  const moved = Store.findEvent('ev-night');
  eq([moved.start, moved.end, moved.enddate],
    [21 * 60, 23 * 60, null],
    'move overnight: stored result is a valid same-day two-hour event');
  Store.undo();
  eq(JSON.stringify(Store.findEvent('ev-night')), JSON.stringify(before),
    'move overnight: undo restores original overnight event');
}

/* ---------------- find_slot (task block add) ---------------- */
{
  const phys = Store.addTask({ title: 'Physics homework', estimatedDuration: 90,
    minimumBlock: 90, deadline: D(4) });
  const r = await ask({ operation: 'find_slot', durationMinutes: 90,
    target: { title: 'physics', type: 'task' }, byDate: D(4) },
    'Find me 90 minutes for physics before Thursday');
  ok(r.changes.length === 1 && r.changes[0].kind === 'add', 'find_slot: proposes one add');
  const b = r.changes[0].block;
  const clash = Store.expand(b.date, b.date, { all: true }).some(o =>
    o.start != null && o.reminder !== undefined && o.start < b.end && b.start < o.end);
  ok(!clash, 'find_slot: slot free of fixed events');
}

/* ---------------- shift_until ---------------- */
{
  const day = D(1);
  const mkBlock = (id, s, e) => {
    const t = Store.addTask({ id, title: id, estimatedDuration: e - s, minimumBlock: e - s,
      flexibility: 'movable' });
    t.blocks = [{ date: day, start: s, end: e, done: false }];
    return t;
  };
  mkBlock('shift-a', 17 * 60, 17 * 60 + 30);
  mkBlock('shift-b', 18 * 60, 18 * 60 + 40);
  const r = await ask({ operation: 'shift_until', finishByMinutes: 19 * 60, day: 'today'.length ? D(1) : null },
    'Move anything flexible so I finish by 7 that night');
  ok(r.changes.length >= 1, 'shift_until: produced moves');
  const lastEnd = Math.max(...r.changes.map(c => c.to.end));
  ok(lastEnd <= 19 * 60, 'shift_until: everything ends by the target');
}

/* ---------------- cancel_after (recurring series) ---------------- */
{
  const r = await ask({ operation: 'cancel_after',
    target: { title: 'french', type: 'event' }, afterDate: TODAY },
    'Cancel every French revision session after my exam');
  const ex = r.changes.filter(c => c.kind === 'event_exdate');
  ok(ex.length >= 3, 'cancel_after: weekly occurrences after exam get exdates');
  ok(ex.every(c => c.date > TODAY), 'cancel_after: keeps sessions up to exam date');
  Store.applyChanges(r.changes);
  const ev = Store.findEvent('ev-french');
  ok(ev.exdates.length >= 3, 'cancel_after applied durably');
  Store.undo();
  ok(Store.findEvent('ev-french').exdates.length === 0, 'cancel_after undo restores series');
}

/* ---------------- options (bike ride) ---------------- */
{
  const r = await ask({ operation: 'options', durationMinutes: 120, optionsCount: 3,
    target: { title: 'bike ride', type: 'event' }, day: 'weekend' }, 'bike ride this weekend');
  ok(Array.isArray(r.notes) && r.notes.filter(l => /^\d\./.test(l)).length >= 1,
    'options: numbered suggestions returned');
}

/* ---------------- distribute ---------------- */
{
  const rev = Store.addTask({ title: 'Revision sprint', estimatedDuration: 300,
    minimumBlock: 60, maximumBlock: 90 });
  const r = await ask({ operation: 'distribute', durationMinutes: 300, days: 4,
    target: { title: 'revision sprint', type: 'task' } }, 'plan 5 hours of revision over 4 days');
  const addsMoves = r.changes.filter(c => c.kind === 'add' || c.kind === 'move');
  const placedMin = addsMoves.reduce((n, c) => n + ((c.to || c.block).end - (c.to || c.block).start), 0);
  ok(placedMin >= 240, `distribute: most of 5h placed across days (${placedMin}m)`);
  ok(addsMoves.every(c => daysWithin((c.to || c.block).date, 4)), 'distribute: within requested window');
  function daysWithin(date, n) { return date >= CTX.today && date <= D(n - 1); }
}

/* ---------------- query ---------------- */
{
  const r = await ask({ operation: 'query', day: 'tomorrow', timeAfterMinutes: 15 * 60 },
    'What am I doing tomorrow afternoon?');
  eq(r.changes.length, 0, 'query: read-only, zero changes');
  ok(r.notes.length >= 1, 'query: answer lines present');
}

/* weekday command resolves against the calendar, not a fixed day offset */
{
  const friday = Assistant.dayToYmd('friday', TODAY);
  Store.events().push(Store.normalize({
    id: 'ev-friday-morning', uid: 'ev-friday-morning', calId, title: 'Friday morning fixture',
    date: friday, start: 9 * 60, end: 10 * 60, recur: null, exdates: [], overrides: {}
  }));
  Store.events().push(Store.normalize({
    id: 'ev-friday-afternoon', uid: 'ev-friday-afternoon', calId, title: 'Friday afternoon fixture',
    date: friday, start: 16 * 60, end: 17 * 60, recur: null, exdates: [], overrides: {}
  }));

  const wholeDay = await ask({ operation: 'query', day: 'friday' },
    'What am I doing Friday?');
  ok(wholeDay.notes.some(n2 => /Friday morning fixture/.test(n2)),
    'query: no time filter includes morning events');
  ok(wholeDay.notes.some(n2 => /Friday afternoon fixture/.test(n2)),
    'query: no time filter includes afternoon events');

  const afterThree = await ask({ operation: 'query', day: 'friday', timeAfterMinutes: 15 * 60 },
    'What am I doing Friday after 3pm?');
  ok(!afterThree.notes.some(n2 => /Friday morning fixture/.test(n2)),
    'query: explicit time filter excludes earlier events');
  ok(afterThree.notes.some(n2 => /Friday afternoon fixture/.test(n2)),
    'query: explicit time filter keeps later events');
}

/* ---------------- sanitization ---------------- */
{
  const r = await ask({ operation: 'reformat_hard_drive', target: {} }, 'do something impossible');
  eq(r.changes.length, 0, 'unknown operations produce zero changes');
  ok(r.notes.some(n2 => /unsupported/i.test(n2)), 'unknown operations explained in notes');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

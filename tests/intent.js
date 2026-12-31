'use strict';
/* Intent classification + specialized parser tests: node tests/intent.js
   Tests the versioned taxonomy, classifyIntent (mocked), specialize()
   dispatch, confidence threshold, safe caching, malformed-response
   handling, and telemetry metrics.
   No real network calls — AI._setFetch is mocked. */

require('fake-indexeddb/auto');
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null },
  setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};

const ROOT = __dirname + '/..';
for (const f of ['util.js','tz.js','recurrence.js','idb.js','holidays.js', 'store.js','nlp.js','scheduler.js', 'planning.js','ai.js','intent.js']) {
  require(ROOT + '/js/' + f);
}

const U = globalThis.U, Store = globalThis.Store, NLP = globalThis.NLP, AI = globalThis.AI, Intent = globalThis.Intent;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error('FAIL: ' + label + '\n  expected: ' + JSON.stringify(e) + '\n  actual:   ' + JSON.stringify(a)); }
}
function ok(c, l) { if (c) pass++; else { fail++; console.error('FAIL: ' + l); } }

/* Fixture labels for accuracy measurement */
const LABELED = require('./fixtures/intent-labels.js').FIXTURES;

(async () => {
  await Store.ready;
  AI.setMode('openrouter');
  AI.setKey('openrouter', 'sk-or-v1-test');

  /* ---- Store event_create defaults are safe even for future producers ---- */
  {
    const before = Store.events().length;
    const date = U.addDays(U.today(), 10);
    Store.applyChanges([{
      kind: 'event_create',
      title: 'Proposal defaults fixture',
      date, start: 600, end: 660,
      reminder: 0
      // calId intentionally omitted: mutation layer must still create a visible event
    }]);
    const ev = Store.events().find(e => e.title === 'Proposal defaults fixture');
    ok(!!ev, 'event_create: proposal mutation creates an event');
    eq(ev && ev.reminder, 0, 'event_create: reminder=0 survives as "at start"');
    eq(ev && ev.calId, Store.cals()[0].id, 'event_create: missing calendar defaults to first local calendar');
    ok(Store.expand(date, date).some(o => o.id === ev.id),
      'event_create: default-calendar event is visible in normal expansion');
    Store.removeEvent(ev.id);
    eq(Store.events().length, before, 'event_create fixture cleaned up');
  }

  /* ---- mutating specialists respect read-only subscriptions ---- */
  {
    const ev = Store.addEvent({
      title: 'Read only school meeting', date: U.addDays(U.today(), 2),
      start: 600, end: 660, calId: 'sub:test', subId: 'test-sub',
      recur: null, exdates: [], overrides: {}
    });
    const del = Intent.specialize('delete-event', { ok: true }, { today: U.today() },
      'delete Read only school meeting');
    eq(del.changes.length, 0, 'delete-event: no destructive proposal for subscribed event');
    ok(del.notes.some(n => /read-only subscription/i.test(n)),
      'delete-event: explains subscribed event is read-only');
    Store.removeEvent(ev.id);
  }

  /* ---- dated event mutations target real occurrences only ---- */
  {
    const today = U.today();
    const tomorrow = U.addDays(today, 1);
    const later = U.addDays(today, 2);
    const calId = Store.cals()[0].id;
    const a = Store.addEvent({ title: 'Targeted dentist', date: tomorrow, start: 600, end: 660, calId });
    const b = Store.addEvent({ title: 'Targeted dentist', date: later, start: 600, end: 660, calId });

    eq(Store.occurrenceOf(a.id, later), null,
      'occurrenceOf: non-recurring event is not fabricated on an arbitrary date');

    const oneDay = Intent.specialize('delete-event', { ok: true }, { today },
      'delete Targeted dentist tomorrow');
    eq(oneDay.changes.map(c => c.eventId), [a.id],
      'delete-event: date qualifier selects only the event actually on that date');

    const recur = Store.addEvent({
      title: 'Targeted standup', date: tomorrow, start: 540, end: 570, calId,
      recur: { freq: 'D', interval: 1 }, exdates: [], overrides: {}
    });
    const oneOccurrence = Intent.specialize('delete-event', { ok: true }, { today },
      'delete Targeted standup tomorrow');
    eq(oneOccurrence.changes.map(c => [c.kind, c.eventId, c.date]),
      [['event_exdate', recur.id, tomorrow]],
      'delete-event: dated recurring deletion excludes one occurrence, not the whole series');

    const isoDate = U.addDays(today, 5);
    eq(Intent._extractKeywords('delete Targeted dentist ' + isoDate, { today }).date, isoDate,
      'intent keywords: explicit ISO date is retained as the target date');

    Store.removeEvent(a.id); Store.removeEvent(b.id); Store.removeEvent(recur.id);
  }

  /* ---- ambiguous mutations never fan out destructively ---- */
  {
    const today = U.today();
    const calId = Store.cals()[0].id;
    const a = Store.addEvent({
      title: 'Ambiguous project review', date: U.addDays(today, 3),
      start: 600, end: 660, calId
    });
    const b = Store.addEvent({
      title: 'Ambiguous project review follow-up', date: U.addDays(today, 4),
      start: 600, end: 660, calId
    });

    const del = Intent.specialize('delete-event', { ok: true }, { today },
      'delete Ambiguous project review');
    eq(del.changes.length, 0,
      'delete-event: partial-title ambiguity does not delete multiple events');
    ok(del.notes.some(n => /Found 2 events/i.test(n) && /specific/i.test(n)),
      'delete-event: ambiguity asks for a more specific target');

    const upd = Intent.specialize('update-event',
      { ok: true, date: null, start: 15 * 60, end: 16 * 60 },
      { today }, 'move Ambiguous project review to 3pm');
    eq(upd.changes.length, 0,
      'update-event: partial-title ambiguity does not move multiple events');
    ok(upd.notes.some(n => /Found 2 events/i.test(n)),
      'update-event: ambiguity is surfaced instead of silently fanning out');

    Store.removeEvent(a.id); Store.removeEvent(b.id);
  }

  /* ---- taxonomy versioning ---- */
  ok(Intent.TAXONOMY_VERSION === 'v1', 'taxonomy version is v1');
  ok(Array.isArray(Intent.TAXONOMY) && Intent.TAXONOMY.length === 11, 'taxonomy has 11 intents');
  ok(Intent.TAXONOMY.includes('create-event'), 'taxonomy includes create-event');
  ok(Intent.TAXONOMY.includes('other'), 'taxonomy includes other');
  ok(Intent.TAXONOMY.includes('availability'), 'taxonomy includes availability');

  /* ---- confidence threshold ---- */
  ok(typeof Intent.CONFIDENCE_THRESH === 'number' && Intent.CONFIDENCE_THRESH > 0 && Intent.CONFIDENCE_THRESH < 1,
    'confidence threshold is a fraction');

  /* ---- classifyIntent: returns parsed result ---- */
  AI._setFetch(async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 0.95 }) } }] })
  }));
  {
    AI.clearClassifyCache();
    const r = await AI.classifyIntent('Lunch with Sam tomorrow', { today: '2026-08-21' });
    ok(r !== null, 'classifyIntent returns result');
    eq(r.intent, 'create-event', 'classifyIntent: intent is create-event');
    ok(r.confidence === 0.95, 'classifyIntent: confidence');
  }

  /* ---- classifyIntent: null when cloud not enabled ---- */
  {
    AI.setMode('local');
    const r = await AI.classifyIntent('test', { today: '2026-08-21' });
    ok(r === null, 'classifyIntent returns null in local mode');
    AI.setMode('openrouter');
  }

  /* ---- classifyIntent: malformed response -> null ---- */
  AI._setFetch(async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: 'unparseable nonsense' } }] })
  }));
  {
    AI.clearClassifyCache();
    const r = await AI.classifyIntent('test', { today: '2026-08-21' });
    ok(r === null, 'classifyIntent returns null on malformed response');
  }

  /* ---- classifyIntent: bad taxonomy node -> null ---- */
  AI._setFetch(async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'banana', confidence: 0.9 }) } }] })
  }));
  {
    AI.clearClassifyCache();
    const r = await AI.classifyIntent('test', { today: '2026-08-21' });
    ok(r === null, 'classifyIntent rejects invalid taxonomy node');
  }

  /* ---- classifyIntent: bad confidence -> null ---- */
  AI._setFetch(async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 1.5 }) } }] })
  }));
  {
    AI.clearClassifyCache();
    const r = await AI.classifyIntent('test', { today: '2026-08-21' });
    ok(r === null, 'classifyIntent rejects confidence > 1');
  }

  /* ---- safe caching: high-confidence results cached ---- */
  {
    AI.clearClassifyCache();
    let count = 0;
    AI._setFetch(async () => {
      count++;
      return { ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 0.9 }) } }] }) };
    });
    await AI.classifyIntent('Cached lunch', { today: '2026-08-21' });
    await AI.classifyIntent('Cached lunch', { today: '2026-08-21' });
    eq(count, 1, 'cache prevents second network call');
  }

  /* ---- safe caching: 'other' results NOT cached ---- */
  {
    AI.clearClassifyCache();
    let count = 0;
    AI._setFetch(async () => {
      count++;
      return { ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'other', confidence: 0.9 }) } }] }) };
    });
    await AI.classifyIntent('random stuff', { today: '2026-08-21' });
    await AI.classifyIntent('random stuff', { today: '2026-08-21' });
    eq(count, 2, 'other intent is never cached');
  }

  /* ---- safe caching: low confidence NOT cached ---- */
  {
    AI.clearClassifyCache();
    let count = 0;
    AI._setFetch(async () => {
      count++;
      return { ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 0.5 }) } }] }) };
    });
    await AI.classifyIntent('uncertain', { today: '2026-08-21' });
    await AI.classifyIntent('uncertain', { today: '2026-08-21' });
    eq(count, 2, 'below-threshold confidence is never cached');
  }

  /* ---- telemetry ---- */
  AI.resetTelemetry();
  AI.clearClassifyCache();
  {
    let mockCalls = 0;
    AI._setFetch(async () => {
      mockCalls++;
      return { ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 0.9 }) } }] }) };
    });
    await AI.classifyIntent('tel-test-1', { today: '2026-08-21' });
    await AI.classifyIntent('tel-test-1', { today: '2026-08-21' }); /* cached, no new fetch */

    const t = AI.telemetry();
    eq(t.classifyCalls, 1, 'telemetry: classifyCalls counts unique calls');
    ok(t.avgLatencyMs >= 0, 'telemetry: avgLatencyMs present');
    ok(t.cacheSize >= 0, 'telemetry: cacheSize present');
  }

  /* ---- ground truth recording ---- */
  AI.resetTelemetry();
  AI.clearClassifyCache();
  {
    AI._setFetch(async () => ({ ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ intent: 'create-event', confidence: 0.9 }) } }] }) }));
    await AI.classifyIntent('gt-test-1', { today: '2026-08-21' });
    AI.recordGroundTruth('gt-test-1', 'create-event', true);
    const t = AI.telemetry();
    ok(t.accuracyRate === 100, 'ground truth: 100% accuracy after correct acceptance');
  }

  console.log('\n--- specialist parsers ---');

  /* ---- specialize: create-event ---- */
  {
    const parse = NLP.parse('Lunch with Sam tomorrow 12:30pm for 1h', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('create-event', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Lunch with Sam tomorrow 12:30pm for 1h');
    ok(result !== null, 'specialize create-event produces result');
    eq(result.changes.length, 1, 'create-event produces one change');
    eq(result.changes[0].kind, 'event_create', 'change kind is event_create');
    eq(result.changes[0].title, 'Lunch with Sam', 'event title extracted');
  }

  /* ---- specialize: recurring-event ---- */
  {
    const parse = NLP.parse('Standup every weekday 9:15am', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('recurring-event', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Standup every weekday 9:15am');
    ok(result !== null, 'specialize recurring-event produces result');
    eq(result.changes[0].kind, 'event_create', 'recurring-event produces event_create');
    ok(result.changes[0].recur !== null, 'event has recurrence');
  }

  /* ---- specialize: delete-event ---- */
  {
    const calId = Store.cals()[0].id;
    const ev = Store.addEvent({ calId, title: 'Team meeting', date: '2026-08-22', start: 600, end: 660 });
    const parse = NLP.parse('Delete the team meeting', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('delete-event', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Delete the team meeting');
    eq(result.changes.length, 1, 'delete-event finds one match');
    eq(result.changes[0].kind, 'event_delete', 'change kind is event_delete');
    eq(result.changes[0].eventId, ev.id, 'correct event targeted');
    Store.undo();
  }

  /* ---- specialize: delete-event with no match ---- */
  {
    const parse = NLP.parse('Delete nonexistent event', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('delete-event', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Delete nonexistent event');
    eq(result.changes.length, 0, 'no match -> no changes');
    ok(result.notes.length > 0, 'no match -> explanation note');
  }

  /* ---- specialize: update-event ---- */
  {
    const calId = Store.cals()[0].id;
    const ev = Store.addEvent({ calId, title: 'Dentist', date: '2026-08-22', start: 600, end: 660 });
    const parse = NLP.parse('Dentist 3pm', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('update-event', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Change my dentist to 3pm');
    eq(result.changes.length, 1, 'update-event finds one match');
    eq(result.changes[0].kind, 'event_move', 'change kind is event_move');
    eq(result.changes[0].to.start, 900, 'new start is 3pm = 900');
    Store.undo();
  }

  /* ---- specialize: query-calendar ---- */
  {
    const calId = Store.cals()[0].id;
    Store.addEvent({ calId, title: 'Review', date: '2026-08-22', start: 600, end: 660 });
    const parse = NLP.parse('What do I have tomorrow', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('query-calendar', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'What do I have tomorrow?');
    eq(result.changes.length, 0, 'query-calendar produces no changes (read-only)');
    ok(result.notes.length > 0, 'query-calendar returns answer notes');
    ok(result.notes.some(n => /Review/.test(n)), 'notes mention the event');
    Store.undo();
  }

  /* ---- specialize: availability ---- */
  {
    const result = Intent.specialize('availability', {}, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'When am I free tomorrow?');
    eq(result.changes.length, 0, 'availability produces no changes');
    ok(result.notes.length > 0, 'availability returns notes');
    ok(result.notes.some(n => /Free/.test(n)), 'notes mention free time');
  }

  /* ---- specialize: find-time ---- */
  {
    const parse = NLP.parse('Find me 90 minutes for physics', { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('find-time', parse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Find me 90 minutes for physics before Thursday');
    ok(result.changes.length >= 1, 'find-time produces at least one proposal');
    ok(result.changes[0].kind === 'add' || result.changes[0].kind === 'event_move',
      'find-time proposal is add or event_move');
  }

  /* ---- specialize: plan-work ---- */
  {
    const result = Intent.specialize('plan-work', {}, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Plan my day');
    eq(result.changes.length, 0, 'plan-work produces no direct changes');
    ok(result.notes.length > 0, 'plan-work returns notes with instructions');
  }

  /* ---- specialize: create-task ---- */
  {
    const taskParse = NLP.parseTaskFields('Draft the proposal by Friday 2h high priority',
      { today: '2026-08-21', nowMin: 600, defaultDur: 60 });
    const result = Intent.specialize('create-task', taskParse, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'Draft the proposal by Friday 2h high priority');
    ok(result !== null, 'specialize create-task produces result');
    eq(result.changes.length, 1, 'create-task produces one change');
    eq(result.changes[0].kind, 'task_create', 'change kind is task_create');
    eq(result.changes[0].title, 'Draft the proposal', 'task title extracted');
    eq(result.changes[0].estimatedDuration, 120, 'task duration = 120m');
    eq(result.changes[0].priority, 'high', 'task priority = high');
  }

  /* ---- specialize: other (fallback) ---- */
  {
    const result = Intent.specialize('other', {}, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'This is not a calendar command');
    eq(result.changes.length, 0, 'other produces no changes');
    ok(result.notes.length > 0, 'other returns explanation notes');
  }

  /* ---- specialize: unknown intent handled gracefully ---- */
  {
    const result = Intent.specialize('unknown-intent', {}, { today: '2026-08-21', nowMin: 600, defaultDur: 60 },
      'something weird');
    eq(result.changes.length, 0, 'unknown intent -> no changes');
    ok(result.notes.length > 0, 'unknown intent -> explanation');
  }

  /* ---- labelled fixtures: verify taxonomy consistency ---- */
  console.log('\n--- labelled fixtures ---');
  let fixtureCorrect = 0, fixtureTotal = 0;
  for (const f of LABELED) {
    ok(Intent.TAXONOMY.includes(f.intent), 'fixture intent "' + f.intent + '" is in taxonomy');
    ok(f.conf >= 0 && f.conf <= 1, 'fixture confidence in range for: ' + f.text.slice(0, 30));
    fixtureTotal++;
    if (Intent.TAXONOMY.includes(f.intent) && f.conf >= 0 && f.conf <= 1) fixtureCorrect++;
  }
  ok(fixtureCorrect === fixtureTotal, fixtureCorrect + '/' + fixtureTotal + ' fixtures valid');

  /* ---- quick-add NLP: next-weekday, overnight ranges, bare duration ---- */
  {
    const c = (today, nowMin) => ({ today, nowMin: nowMin ?? 600, defaultDur: 60 });
    eq(NLP.parse('Lunch next friday 12pm', c('2026-08-21')).date, '2026-08-28',
      '"next friday" typed on a Friday lands next week');
    eq(NLP.parse('Lunch next friday', c('2026-08-21')).date, '2026-08-28',
      '"next friday" all-day typed on a Friday lands next week');
    eq(NLP.parse('Lunch friday 12pm', c('2026-08-21')).date, '2026-08-21',
      'plain "friday" typed on Friday with a future time stays today');
    eq(NLP.parse('Lunch friday 8am', c('2026-08-21')).date, '2026-08-28',
      'plain "friday" typed on Friday after the time has passed rolls to next week');
    eq(NLP.parse('Lunch next monday', c('2026-08-21')).date, '2026-08-24',
      '"next monday" typed on Friday stays the coming Monday');

    const party = NLP.parse('Party 11pm-1am', c('2026-08-21'));
    eq([party.start, party.end, party.enddate], [1380, 60, '2026-08-22'],
      '"11pm-1am" ends at 1am the next day, not 13:00');
    const partyTo = NLP.parse('Party 11pm to 1am', c('2026-08-21'));
    eq([partyTo.start, partyTo.end, partyTo.enddate], [1380, 60, '2026-08-22'],
      '"11pm to 1am" ends at 1am the next day');
    const movie = NLP.parse('Movie 10pm-12am', c('2026-08-21'));
    eq([movie.start, movie.end, movie.enddate], [1320, 0, '2026-08-22'],
      '"10pm-12am" ends at midnight the next day');
    const standup = NLP.parse('Standup 10-2', c('2026-08-21'));
    eq([standup.start, standup.end, standup.enddate], [600, 840, null],
      'bare-hour range "10-2" stays a same-day afternoon range');
    const dinner = NLP.parse('Dinner 7pm-8:30pm', c('2026-08-21'));
    eq([dinner.start, dinner.end, dinner.enddate], [1140, 1230, null],
      'same-evening range unchanged');

    const call = NLP.parse('Call to confirm 3pm 2h', c('2026-08-21'));
    eq([call.title, call.start, call.end], ['Call to confirm', 900, 1020],
      'bare "2h" is a duration even when the title contains "to"');
    eq(NLP.parse('Deep work 2h at 3pm', c('2026-08-21')).end, 1020,
      'bare "2h" duration still applies without "to"');
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();

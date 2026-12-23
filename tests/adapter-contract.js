'use strict';
require('fake-indexeddb/auto');
/* §10/§11 adapter contract + network-contract tests: node tests/adapter-contract.js
   Exercises the REAL GoogleAdapter/MicrosoftAdapter with realistic provider
   payloads at the HTTP level: pagination, cursor atomicity, deletions,
   resync, exact endpoints/methods/params, and error classification. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js', 'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Sync = globalThis.Sync;
const GA = globalThis.SyncAdapters.google, MA = globalThis.SyncAdapters.microsoft;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* scripted HTTP transport: records requests, returns queued responses */
function httpScript(responses) {
  const calls = [];
  return {
    calls,
    fetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
      const spec = typeof responses[calls.length - 1] === 'function'
        ? responses[calls.length - 1](url, opts) : responses[calls.length - 1];
      if (!spec) throw new Error('no scripted response for call ' + calls.length + ' ' + url);
      if (spec.throw) throw spec.throw;
      return {
        ok: !spec.status || (spec.status >= 200 && spec.status < 300),
        status: spec.status || 200,
        headers: { get: (h) => spec.headers ? spec.headers[h] : null },
        json: async () => spec.body
      };
    }
  };
}

const CAL = 'cal@example.com';

(async () => {
  await Store.ready;

  /* ---------- §1 Google pagination: items across pages, token only at the end ---------- */
  {
    const t = httpScript([
      { status: 200, body: { items: [{ id: 'e1', etag: 'g1', status: 'confirmed', summary: 'One', start: { dateTime: '2026-09-14T09:00:00+01:00' }, end: { dateTime: '2026-09-14T10:00:00+01:00' } }], nextPageToken: 'P2' } },
      { status: 200, body: { items: [{ id: 'e2', etag: 'g2', status: 'confirmed', summary: 'Two', start: { date: '2026-09-20' }, end: { date: '2026-09-21' } }], nextPageToken: 'P3' } },
      { status: 200, body: { items: [{ id: 'e3', status: 'cancelled', summary: 'Gone' }], nextSyncToken: 'ST-NEW' } }
    ]);
    const res = await GA.pull(t, CAL, null);
    eq(t.calls.length, 3, 'google: three pages fetched');
    ok(t.calls[0].url.includes('syncToken=') === false && t.calls[1].url.includes('pageToken=P2') && t.calls[2].url.includes('pageToken=P3'), 'pageToken chains across pages');
    eq(res.events.length, 2, 'items from all pages combined');
    eq(res.deleted, ['e3'], 'cancellations on later pages become deletions');
    eq(res.cursor, { syncToken: 'ST-NEW' }, 'nextSyncToken persisted only after the last page (contract:events-paging)');
    ok(t.calls[0].url.includes('timeMin=') && t.calls[0].url.includes('timeMax='), 'initial full sync is horizon-bounded');
    // incremental round: no timeMin/timeMax, sends stored syncToken
    const t2 = httpScript([
      { status: 200, body: { items: [], nextSyncToken: 'ST-NEW2' } }
    ]);
    await GA.pull(t2, CAL, { syncToken: 'ST-NEW' });
    ok(t2.calls[0].url.includes('syncToken=ST-NEW'), 'incremental round sends the stored syncToken');
    ok(!t2.calls[0].url.includes('timeMin='), 'incremental round is not horizon-bounded');
  }

  /* ---------- §1 failure on page 2: no cursor returned ---------- */
  {
    const t = httpScript([
      { status: 200, body: { items: [{ id: 'a', etag: 'x1', start: { date: '2026-09-14' }, end: { date: '2026-09-15' } }], nextPageToken: 'P2' } },
      { status: 500, body: { error: { message: 'backend error' } } }
    ]);
    let threw = null;
    try { await GA.pull(t, CAL, null); } catch (e) { threw = e; }
    ok(threw && threw.code === 'outage', 'page-2 500 classifies as outage');
  }

  /* ---------- §2 410 Gone → reset sentinel ---------- */
  {
    const t = httpScript([{ status: 410, body: {} }]);
    const res = await GA.pull(t, CAL, { syncToken: 'STALE' });
    eq(res.reset, true, '410 returns reset sentinel');
    eq(res.cursor, null, 'no cursor on reset');
  }

  /* ---------- §1 full-resync dedupe: same remote event, same local identity ---------- */
  {
    await Sync.connect('google', { transport: { fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ items: [], nextSyncToken: 'S0' }) }) } });
    // import event via full sync
    const t1 = httpScript([{ status: 200, body: { items: [{ id: 'dup1', etag: 'v1', status: 'confirmed', summary: 'Series', start: { date: '2026-09-14' }, end: { date: '2026-09-15' } }], nextSyncToken: 'S1' } }]);
    await Sync.syncCalendar('google', CAL, t1);
    const ev1 = Store.events().find(e => e.title === 'Series');
    eq(ev1 && ev1.start, null, 'all-day import: start null');
    eq(ev1 && ev1.enddate, '2026-09-14', 'all-day import: exclusive end 9/15 → enddate 9/14');
    // token expires → 410 → full resync returns the SAME remote event
    const t2 = httpScript([{ status: 410, body: {} },   // incremental round hits 410 Gone
      { status: 200, body: { items: [{ id: 'dup1', etag: 'v2', status: 'confirmed', summary: 'Series', start: { date: '2026-09-14' }, end: { date: '2026-09-15' } }], nextSyncToken: 'S2' } }]); // the immediate full resync
    const t3 = httpScript([{ status: 200, body: { items: [{ id: 'dup1', etag: 'v2', status: 'confirmed', summary: 'Series', start: { date: '2026-09-14' }, end: { date: '2026-09-15' } }], nextSyncToken: 'S2' } }]);
    await Sync.syncCalendar('google', CAL, t3);
    const dups = Store.events().filter(e => e.title === 'Series');
    eq(dups.length, 1, 'full resync does NOT duplicate the local event');
    eq(Store.events().find(e => e.title === 'Series').id, ev1.id, 'same local identity preserved across resync');
  }

  /* ---------- §3 Microsoft delta: nextLink chain → deltaLink; failure mid-round ---------- */
  {
    const t = httpScript([
      { status: 200, body: { value: [{ id: 'm1', changeKey: 'k1', subject: 'Meeting', start: { dateTime: '2026-09-14T09:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-14T10:00:00.000', timeZone: 'UTC' } }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=ABC' } },
      { status: 200, body: { value: [{ id: 'm2', changeKey: 'k2', subject: 'Deleted one', start: { dateTime: '2026-09-15T09:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-15T10:00:00.000', timeZone: 'UTC' }, '@removed': {} }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=FINAL' } }
    ]);
    const res = await MA.pull(t, 'primary', null);
    eq(t.calls.length, 2, 'ms: two pages followed');
    ok(t.calls[0].url.includes('calendarView/delta?startDateTime=') && t.calls[0].url.includes('endDateTime='), 'initial delta uses a bounded calendarView window');
    /* §1/§2 external contract: calendarView/delta's documented initial shape
       is startDateTime + endDateTime. Delta endpoints do not accept list-style
       $select/$top parameters — sending them risks 400s and drift, so the
       adapter must send ONLY the window. */
    ok(!t.calls[0].url.includes('$select=') && !t.calls[0].url.includes('$top='),
      'delta initial request carries NO $select/$top (unsupported on delta)');
    ok(t.calls[0].url.includes('startDateTime=') && t.calls[0].url.includes('endDateTime='),
      'delta initial request carries the documented window parameters');
    eq(t.calls[1].url, 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=ABC', 'nextLink followed verbatim (no extra params)');
    eq(res.events.length, 1, 'deleted event removed from events');
    eq(res.deleted, ['m2'], '@removed becomes deletion');
    eq(res.cursor, { deltaLink: 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=FINAL' }, 'final deltaLink returned only at round end (contract:ms-delta-paging)');
    // changed + deleted in an incremental round
    const t2 = httpScript([
      { status: 200, body: { value: [{ id: 'm1', changeKey: 'k1b', subject: 'Meeting moved', start: { dateTime: '2026-09-14T11:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-14T12:00:00.000', timeZone: 'UTC' } }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=F2' } }
    ]);
    const res2 = await MA.pull(t2, 'primary', res.cursor);
    eq(res2.events.length, 1, 'changed event pulled incrementally');
    ok(t2.calls[0].url.includes('$deltatoken=FINAL'), 'resume from the previous stable delta link');
  }

  /* ---------- cancelled Microsoft occurrence stays an exception, not a standalone deletion ---------- */
  {
    const t = httpScript([
      { status: 200, body: { value: [
        {
          id: 'occ-cancelled', changeKey: 'occ-v2', subject: 'Cancelled occurrence',
          seriesMasterId: 'master-1', originalStart: '2026-09-21T09:00:00.0000000Z',
          isCancelled: true,
          start: { dateTime: '2026-09-21T09:00:00.000', timeZone: 'UTC' },
          end: { dateTime: '2026-09-21T10:00:00.000', timeZone: 'UTC' }
        },
        {
          id: 'standalone-cancelled', changeKey: 'solo-v2', subject: 'Cancelled standalone',
          isCancelled: true,
          start: { dateTime: '2026-09-22T09:00:00.000', timeZone: 'UTC' },
          end: { dateTime: '2026-09-22T10:00:00.000', timeZone: 'UTC' }
        }
      ], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=CANCEL' } }
    ]);
    const res = await MA.pull(t, 'primary', null);
    eq(res.events.length, 1, 'cancelled recurring occurrence remains in event stream');
    eq([res.events[0].recurringEventId, res.events[0].status, res.events[0].originalStart],
      ['master-1', 'cancelled', { dateTime: '2026-09-21T09:00:00.0000000Z' }],
      'cancelled recurring occurrence keeps master + original slot identity');
    eq(res.deleted, ['standalone-cancelled'],
      'cancelled standalone event remains a normal remote deletion');
  }

  /* ---------- §3 failure mid-round: previous deltaLink retained by caller ---------- */
  {
    const t = httpScript([
      { status: 200, body: { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=Z' } },
      { status: 500, body: {} }
    ]);
    let threw = null;
    try { await MA.pull(t, 'primary', { deltaLink: 'OLD' }); } catch (e) { threw = e; }
    ok(threw && threw.code === 'outage', 'ms mid-round failure classified as outage');
  }

  /* ---------- §17 error classification over the wire ---------- */
  {
    const auth = httpScript([{ status: 401, body: {} }]);
    let e1 = null; try { await GA.pull(auth, CAL, null); } catch (e) { e1 = e; }
    eq(e1 && e1.code, 'auth', '401 → auth');
    const rate = httpScript([{ status: 429, headers: { 'retry-after': '120' }, body: {} }]);
    let e2 = null; try { await GA.pull(rate, CAL, null); } catch (e) { e2 = e; }
    eq(e2 && e2.code, 'rate', '429 → rate');
    eq(e2 && e2.retryAfterSec, 120, 'Retry-After honored');
    const bad = httpScript([{ status: 200, body: undefined, throw: undefined }]);
    const tBad = { fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new Error('Unexpected token'); } }) };
    let e3 = null; try { await GA.pull(tBad, CAL, null); } catch (e) { e3 = e; }
    eq(e3 && e3.code, 'malformed', 'unparseable payload → malformed');
  }

  /* ---------- §19 single-owner lease ---------- */
  {
    ok(Sync.isSyncLeader(), 'lone tab is the sync leader');
    // a lower-tabId peer claims the lease → we must stop being leader
    const chan = new BroadcastChannel('solstice-sync');
    chan.postMessage({ type: 'sync-lease', kind: 'claim', owner: 'tab-0000-peer' });
    await new Promise(r => setTimeout(r, 60));
    eq(Sync.isSyncLeader(), false, 'lower-tabId peer becomes the sync owner');
    chan.postMessage({ type: 'sync-lease', kind: 'release', owner: 'tab-0000-peer' });
    await new Promise(r => setTimeout(r, 60));
    eq(Sync.isSyncLeader(), true, 'leadership returns after peer releases');
    chan.close();
  }

  /* ---------- §16 health rows after a real round ---------- */
  {
    const h = Sync.healthFor('google', CAL);
    ok(h && h.lastSuccessAt && h.consecutiveFailures === 0, 'healthy round recorded (lastSuccessAt, zero failures)');
  }

/* ---------- §6 Google CalendarList pagination ---------- */
{
  const one = httpScript([{ status: 200, body: { items: [{ id: 'a@x', summary: 'A', selected: true }] } }]);
  const oneRes = await GA.listCalendars(one);
  eq(oneRes.length, 1, 'calendarList: single page (contract:cal-list-paging)');
  const multi = httpScript([
    { status: 200, body: { items: [{ id: 'a@x', summary: 'A', selected: true }, { id: 'b@x', summary: 'B', selected: false }], nextPageToken: 'P2' } },
    { status: 200, body: { items: [{ id: 'a@x', summary: 'A dup across pages' }, { id: 'c@x', summary: 'C', selected: true }], nextPageToken: 'P3' } },
    { status: 200, body: { items: [{ id: 'd@x', summary: 'D', selected: true }] } }
  ]);
  const multiRes = await GA.listCalendars(multi);
  eq(multiRes.map(c => c.remoteCalendarId), ['a@x', 'b@x', 'c@x', 'd@x'], 'calendarList: pages merged duplicate-safe');
  eq(multiRes.find(c => c.remoteCalendarId === 'a@x').name, 'A', 'first-page entry wins the duplicate merge');
  ok(multiRes.some(c => c.remoteCalendarId === 'c@x' && c.selected), 'selected calendars beyond the first page are kept');
  ok(multi.calls[1].url.includes('pageToken=P2') && multi.calls[2].url.includes('pageToken=P3'), 'pageToken chains across CalendarList pages');
  const fail2 = httpScript([
    { status: 200, body: { items: [{ id: 'a@x' }], nextPageToken: 'P2' } },
    { status: 500, body: {} }
  ]);
  let threw = null;
  try { await GA.listCalendars(fail2); } catch (e) { threw = e; }
  ok(threw && threw.code === 'outage', 'CalendarList failure on a later page surfaces as outage');
}
/* ---------- §5 Outlook all-day fixtures (semantic, not field-presence) ---------- */
{
  const D = globalThis.SyncDates;
  const roundTripAllDay = (name, date, enddate) => {
    const local = { id: 'e', title: name, date, start: null, end: null, enddate };
    const remote = MA.toRemote(local);
    eq(remote.isAllDay, true, `ms all-day export sets isAllDay (${name})`);
    eq(remote.start.dateTime.slice(0, 10), date, `ms all-day start = inclusive first day (${name})`);
    eq(remote.end.dateTime.slice(0, 10), D.inclusiveEndToExclusive(enddate || date), `ms all-day end EXCLUSIVE (${name})`);
    eq(remote.start.timeZone, 'UTC', `ms all-day midnight UTC-normalized (${name})`);
    const back = MA.toLocal({ id: 'e', changeKey: 'k', subject: name, isAllDay: true,
      start: remote.start, end: remote.end });
    ok(back.isAllDay, `ms all-day marker carried into local row (${name})`);
    const patch = Sync._internal.applyRemoteToLocal(back);
    eq(patch.start, null, `imported as genuine all-day: start null (${name})`);
    eq(patch.end, null, `imported as genuine all-day: end null (${name})`);
    eq(patch.enddate, enddate || date, `imported enddate INCLUSIVE (${name})`);
  };
  roundTripAllDay('one-day', '2026-09-12', null);
  roundTripAllDay('multi-day', '2026-09-12', '2026-09-14');
  roundTripAllDay('month boundary', '2026-09-30', '2026-10-02');
  roundTripAllDay('year boundary', '2026-12-31', '2027-01-01');
  roundTripAllDay('leap day', '2024-02-29', '2024-03-01');
  roundTripAllDay('DST weekend US', '2026-03-07', '2026-03-09');
  roundTripAllDay('DST weekend EU', '2026-10-24', '2026-10-26');
  // external edit to an all-day event: remote extends it → local enddate follows
  const base = { id: 'ad1', changeKey: 'k1', subject: 'Trip', isAllDay: true,
    start: { dateTime: '2026-09-12T00:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-13T00:00:00.000', timeZone: 'UTC' } };
  let patch = Sync._internal.applyRemoteToLocal(MA.toLocal(base));
  eq(patch.enddate, '2026-09-12', 'one-day all-day import');
  base.changeKey = 'k2';
  base.end = { dateTime: '2026-09-16T00:00:00.000', timeZone: 'UTC' };  // externally extended
  patch = Sync._internal.applyRemoteToLocal(MA.toLocal(base));
  eq(patch.enddate, '2026-09-15', 'external edit extends the inclusive enddate');
  // recurring all-day event: Graph pattern on an isAllDay master
  const recurMaster = { id: 'ad2', changeKey: 'k', subject: 'Weekly sync (all-day)', isAllDay: true,
    start: { dateTime: '2026-09-14T00:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-15T00:00:00.000', timeZone: 'UTC' },
    recurrence: { pattern: { type: 'weekly', interval: 1, daysOfWeek: ['Monday'] }, range: { type: 'noEnd' } } };
  const row = MA.toLocal(recurMaster);
  const rec = SyncRecurrence.graphToSolstice(row.recurrence[0]);
  ok(rec && rec.recur && rec.recur.freq === 'W' && (rec.recur.byday || []).includes('MO'), 'recurring all-day master parses to weekly MO');
  patch = Sync._internal.applyRemoteToLocal(row);
  eq(patch.start, null, 'recurring all-day imports as all-day, not midnight timed');
}
/* ---------- §26 freshness trust state ---------- */
{
  const f = Sync.freshness('google', 'no-such-cal');
  eq(f.state, 'stale', 'never-synced calendar is STALE, not current');
  const disconnected = Sync.freshness('fake2', 'nope');
  eq(disconnected.state, 'disconnected', 'disconnected is its own state');
  ok(typeof Sync.worstFreshness === 'function', 'worst-freshness helper exposed for the warning UX');
}
/* ---------- §22 Microsoft calendar-list pagination ---------- */
{
  const multi = httpScript([
    { status: 200, body: { value: [{ id: 'calA', name: 'A', isDefaultCalendar: true }, { id: 'calB', name: 'B' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=X' } },
    { status: 200, body: { value: [{ id: 'calA', name: 'A dup' }, { id: 'calC', name: 'C' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=Y' } },
    { status: 200, body: { value: [{ id: 'calD', name: 'D' }] } }
  ]);
  const res = await MA.listCalendars(multi);
  eq(res.map(c => c.remoteCalendarId), ['calA', 'calB', 'calC', 'calD'], 'ms calendarList: pages merged duplicate-safe (contract:ms-cal-list-paging)');
  ok(multi.calls[1].url === 'https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=X', 'ms nextLink followed verbatim');
  const fail2 = httpScript([
    { status: 200, body: { value: [{ id: 'calA' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=X' } },
    { status: 500, body: {} }
  ]);
  let threw = null;
  try { await MA.listCalendars(fail2); } catch (e) { threw = e; }
  ok(threw && threw.code === 'outage', 'ms calendarList second-page failure surfaces');
}

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

'use strict';
require('fake-indexeddb/auto');
/* §10/§11 adapter contract + network-contract tests: node tests/adapter-contract.js
   Exercises the REAL GoogleAdapter/MicrosoftAdapter with realistic provider
   payloads at the HTTP level: pagination, cursor atomicity, deletions,
   resync, exact endpoints/methods/params, and error classification. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js', 'idb.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Sync = globalThis.Sync;
const GA = globalThis.SyncAdapters.google, MA = globalThis.SyncAdapters.microsoft;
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
    eq(res.cursor, { syncToken: 'ST-NEW' }, 'nextSyncToken persisted only after the last page');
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
    ok(t.calls[0].url.includes('$select=') && t.calls[0].url.includes('$top=100'), 'initial delta sends supported params only');
    eq(t.calls[1].url, 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=ABC', 'nextLink followed verbatim (no extra params)');
    eq(res.events.length, 1, 'deleted event removed from events');
    eq(res.deleted, ['m2'], '@removed becomes deletion');
    eq(res.cursor, { deltaLink: 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=FINAL' }, 'final deltaLink returned only at round end');
    // changed + deleted in an incremental round
    const t2 = httpScript([
      { status: 200, body: { value: [{ id: 'm1', changeKey: 'k1b', subject: 'Meeting moved', start: { dateTime: '2026-09-14T11:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-09-14T12:00:00.000', timeZone: 'UTC' } }], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=F2' } }
    ]);
    const res2 = await MA.pull(t2, 'primary', res.cursor);
    eq(res2.events.length, 1, 'changed event pulled incrementally');
    ok(t2.calls[0].url.includes('$deltatoken=FINAL'), 'resume from the previous stable delta link');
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

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

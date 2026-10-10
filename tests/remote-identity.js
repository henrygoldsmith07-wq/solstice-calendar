'use strict';
require('fake-indexeddb/auto');
/* §1–§7 remote identity correctness: node tests/remote-identity.js
   Uses the REAL Google/Microsoft adapters with raw provider payloads through
   adapter.toLocal() → SyncCore. Proves: A/B/C imports create three distinct
   mappings/local identities; updates and deletes touch only their target;
   full resync preserves identity without duplicates; malformed rows are
   skipped and never mapped under undefined. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js',
  'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Sync = globalThis.Sync;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* RAW provider payloads (what the provider API would return) */
const RAW = {
  google: (id, etag, title, date) => ({
    id, etag, status: 'confirmed', summary: title,
    start: { dateTime: date + 'T09:00:00+01:00' }, end: { dateTime: date + 'T10:00:00+01:00' }
  }),
  microsoft: (id, changeKey, title, date) => ({
    id, changeKey, subject: title,
    start: { dateTime: date + 'T09:00:00.000', timeZone: 'UTC' },
    end: { dateTime: date + 'T10:00:00.000', timeZone: 'UTC' }
  })
};

function scriptTransport(rowsByCall) {
  const calls = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      const spec = rowsByCall[calls.length - 1];
      if (!spec) throw new Error('no scripted response for call ' + calls.length);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => spec };
    }
  };
}
const net = () => ({ fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }) });
const CAL = 'cal@test';

(async () => {
  await Store.ready;
  for (const P of [
    { provider: 'google', adapter: globalThis.SyncAdapters.google, raw: RAW.google, calId: CAL, listKey: 'items' },
    { provider: 'microsoft', adapter: globalThis.SyncAdapters.microsoft, raw: RAW.microsoft, calId: 'primary', listKey: 'value' }
  ]) {
    const tag = P.provider;
    const d1 = U.addDays(U.today(), 3), d2 = U.addDays(U.today(), 4), d3 = U.addDays(U.today(), 5);
    const rows = [P.raw('A1', 'vA', 'Event A', d1), P.raw('B1', 'vB', 'Event B', d2), P.raw('C1', 'vC', 'Event C', d3)];

    /* ---------- §5: A/B/C import → 3 ids, 3 mappings, 3 locals ---------- */
    await Sync.connect(P.provider, { transport: net(), accountLabel: 't' });
    const pullScript = scriptTransport(P.provider === 'google'
      ? [{ items: rows, nextSyncToken: 'T1' }]
      : [{ value: rows, '@odata.deltaLink': 'DL1' }]);
    const rep = await Sync.syncCalendar(P.provider, P.calId, pullScript);
    eq(rep.pulled, 3, `${tag}: three rows pulled`);
    const locals = Store.events().filter(e => ['Event A', 'Event B', 'Event C'].includes(e.title));
    eq(locals.length, 3, `${tag}: three DISTINCT local events (no collapse onto undefined)`);
    const remoteIds = locals.map(e => {
      const m = Store.getSyncRow('mapl:' + P.provider + ':' + e.id);
      return m && m.remoteEventId;
    }).sort();
    eq(remoteIds, ['A1', 'B1', 'C1'], `${tag}: three remote ids via reverse maps`);
    ok(['A1', 'B1', 'C1'].every(id => Store.getSyncRow('map:' + P.provider + ':' + P.calId + ':' + id)), `${tag}: three distinct mapping keys`);
    eq(Sync.mapDiagnostics().undefinedRemoteIds, 0, `${tag}: zero undefined remote ids (§34)`);

    /* ---------- §6: update isolation — only B changes ---------- */
    const beforeA = JSON.stringify(Store.events().find(e => e.title === 'Event A'));
    const beforeC = JSON.stringify(Store.events().find(e => e.title === 'Event C'));
    const updatedRows = rows.map(r => r.id === 'B1'
      ? Object.assign({}, r, P.provider === 'google' ? { etag: 'vB2', summary: 'Event B moved' } : { changeKey: 'vB2', subject: 'Event B moved' })
      : r);
    const updScript = scriptTransport(P.provider === 'google'
      ? [{ items: updatedRows, nextSyncToken: 'T2' }]
      : [{ value: updatedRows, '@odata.deltaLink': 'DL2' }]);
    await Sync.syncCalendar(P.provider, P.calId, updScript);
    ok(Store.events().find(e => e.title === 'Event B moved'), `${tag}: B updated`);
    eq(JSON.stringify(Store.events().find(e => e.title === 'Event A')), beforeA, `${tag}: A untouched by B's update`);
    eq(JSON.stringify(Store.events().find(e => e.title === 'Event C')), beforeC, `${tag}: C untouched by B's update`);
    ok(['A1', 'B1', 'C1'].every(id => {
      const m = Store.getSyncRow('map:' + P.provider + ':' + P.calId + ':' + id);
      return m && m.syncStatus === 'synced';
    }), `${tag}: mappings stable after update`);

    /* ---------- §6: delete isolation — deleting B spares A/C ---------- */
    const delRows = updatedRows.filter(r => r.id !== 'B1');
    const delBody = P.provider === 'google'
      ? { items: delRows.concat([Object.assign({}, updatedRows.find(r => r.id === 'B1'), { status: 'cancelled' })]), nextSyncToken: 'T3' }
      : { value: delRows.concat([Object.assign({}, updatedRows.find(r => r.id === 'B1'), { '@removed': {} })]), '@odata.deltaLink': 'DL3' };
    await Sync.syncCalendar(P.provider, P.calId, scriptTransport([delBody]));
    ok(!Store.events().find(e => e.title === 'Event B moved'), `${tag}: B deleted`);
    ok(Store.events().find(e => e.title === 'Event A') && Store.events().find(e => e.title === 'Event C'), `${tag}: A and C survive B's deletion`);

    /* ---------- §7: full resync preserves identities, zero duplicates ---------- */
    const resyncScript = scriptTransport(P.provider === 'google'
      ? [{ items: rows, nextSyncToken: 'T4' }]
      : [{ value: rows, '@odata.deltaLink': 'DL4' }]);
    await Sync.syncCalendar(P.provider, P.calId, resyncScript);
    eq(Store.events().filter(e => ['Event A', 'Event B', 'Event C'].includes(e.title)).length, 3, `${tag}: resync recreates exactly A/B/C (zero duplicates)`);
    eq(Store.events().filter(e => ['Event A', 'Event B', 'Event C'].includes(e.title)).map(e => e.id).length, 3, `${tag}: three identities after resync`);
    eq(Sync.mapDiagnostics().undefinedRemoteIds, 0, `${tag}: resync created no undefined-key mappings`);

    /* cleanup between providers */
    Store.tx('cleanup', () => { Store.events().length = 0; Store.tasks().length = 0; });
    for (const k of Object.keys(Store.allSyncRows())) {
      if (k.startsWith('map:') || k.startsWith('mapl:') || k.startsWith('cursor:')) Store.delSyncRow(k);
    }
    await Store.flush();
  }

  /* ---------- §3: malformed rows are skipped, never mapped ---------- */
  {
    await Sync.connect('google', { transport: net(), accountLabel: 't' });
    const t = scriptTransport([
      { items: [
        { etag: 'e', status: 'confirmed', summary: 'No id', start: { date: U.addDays(U.today(), 2) }, end: { date: U.addDays(U.today(), 3) } },
        { id: '', etag: 'e2', status: 'confirmed', summary: 'Empty id', start: { date: U.addDays(U.today(), 2) }, end: { date: U.addDays(U.today(), 3) } },
        { id: 'good1', etag: 'e3', status: 'confirmed', summary: 'Good row', start: { date: U.addDays(U.today(), 2) }, end: { date: U.addDays(U.today(), 3) } }
      ], nextSyncToken: 'TX' }
    ]);
    const rep = await Sync.syncCalendar('google', CAL, t);
    ok(rep.errors >= 2, `malformed rows isolated and counted (errors=${rep.errors})`);
    eq(Store.events().filter(e => e.title === 'Good row').length, 1, 'valid row imported alongside malformed ones');
    eq(Object.keys(Store.allSyncRows()).filter(k => k.includes(':undefined') || k.includes(':null')).length, 0, 'no mapping key ever contains undefined/null');
    eq(Sync.mapDiagnostics().healthy, true, '§34: diagnostics healthy after malformed-row sync');
  }

  /* ---------- §35/§36/§37: legacy malformed mapping quarantine ---------- */
  {
    const ev = Store.addEvent({ title: 'Locally edited', date: U.addDays(U.today(), 2), start: 600, end: 660 });
    Store.setSyncRow('map:google:cal@test:undefined', { provider: 'google', remoteCalendarId: 'cal@test', remoteEventId: 'undefined', localId: ev.id, syncStatus: 'synced' });
    Store.setSyncRow('mapl:google:' + ev.id, { provider: 'google', remoteCalendarId: 'cal@test', remoteEventId: 'undefined' });
    const t = scriptTransport([
      { items: [RAW.google('fresh1', 'fv', 'Locally edited', U.addDays(U.today(), 2))], nextSyncToken: 'TF' }
    ]);
    const rep = await Sync.syncCalendar('google', CAL, t);
    ok(rep.quarantined >= 1, '§35: malformed legacy mapping quarantined at sync');
    eq(Store.getSyncRow('map:google:cal@test:undefined').syncStatus, 'quarantined', '§35: bad mapping detached, not trusted');
    ok(Store.findEvent(ev.id), '§36: local event PRESERVED through mapping repair');
    eq(Store.findEvent(ev.id).title, 'Locally edited', '§36: local edits preserved');
    const newMap = Store.getSyncRow('map:google:cal@test:fresh1');
    ok(newMap && newMap.syncStatus === 'synced', '§37: resync created a correct new mapping');
    eq(newMap && newMap.localId, ev.id, '§37: new mapping adopted the preserved local event (no duplicate)');
    eq(Store.events().filter(e => e.title === 'Locally edited').length, 1, '§37: no duplicate/collapsed identities');
    await Store.flush();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 50);
})().catch(e => { console.error(e); process.exit(1); });

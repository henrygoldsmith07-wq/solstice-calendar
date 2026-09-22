'use strict';
require('fake-indexeddb/auto');
/* §15–§19 connector layer: node tests/sync.js
   Proves with a scripted FAKE provider (same adapter contract as Google/
   Microsoft): shared core pull/push mapping, per-remote-item versioning,
   external-edit adoption, conflict detection with explicit resolution only,
   and an offline mutation queue that survives reload and pushes or conflicts
   on network return — while local-only mode stays untouched. */
globalThis.localStorage = {
  s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) },
  removeItem(k) { delete this.s[k] }, clear() { this.s = {} }
};
const path = require('path');
const ROOT = __dirname + '/..';
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store, Sync = globalThis.Sync;
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

async function reload() { IDB._reset(); await Store.init(); }

/* ---- scripted fake provider: full adapter contract routed through the
   transport exactly like Google/Microsoft adapters (so a dead transport
   really is offline) ---- */
function makeFakeAdapter() {
  const state = { seq: 1, events: new Map(), deleted: [], calls: [], reset: false };
  return {
    provider: 'fake',
    remoteIdOf: r => r.remoteEventId,
    versionOf: r => r.remoteVersion,
    toLocal: r => r,
    toRemote: ev => ({ title: ev.title, date: ev.date, start: ev.start, end: ev.end }),
    async listCalendars(t) {
      const r = await t.fetch('fake://calendars');
      return r;
    },
    async pull(t, calId, cursor) {
      const r = await t.fetch('fake://pull', { body: { calId } });
      if (r.reset) return { reset: true, events: [], deleted: [], cursor: null };
      const dels = r.deleted.splice(0);
      return { events: r.events, deleted: dels, cursor: { token: 't' + (state.seq++) } };
    },
    async pushCreate(t, calId, remoteEvent) {
      const r = await t.fetch('fake://create', { body: remoteEvent });
      return r;
    },
    async pushUpdate(t, calId, id, remoteEvent) {
      const r = await t.fetch('fake://update/' + id, { body: remoteEvent });
      return r;
    },
    async pushDelete(t, calId, id) { await t.fetch('fake://delete/' + id); },
    state
  };
}

function fakeTransport(A) {
  return { fetch: async (url, opts) => {
    if (url === 'fake://calendars') return [{ remoteCalendarId: 'cal1', name: 'Fake cal', primary: true, selected: true }];
    if (url === 'fake://pull') {
      A.state.calls.push('pull');
      const events = A.state.events.get('cal1') || [];
      A.state.events.set('cal1', []);
      return { events, deleted: A.state.deleted, reset: false };
    }
    if (url === 'fake://create') { A.state.calls.push('create');
      return { remoteEventId: 'r' + (A.state.seq++), remoteVersion: 'v' + (A.state.seq++), ...opts.body }; }
    const um = url.match(/fake:\/\/update\/(.+)/);
    if (um) { A.state.calls.push('update:' + um[1]); return { remoteEventId: um[1], remoteVersion: 'v' + (A.state.seq++), ...opts.body }; }
    const dm = url.match(/fake:\/\/delete\/(.+)/);
    if (dm) { A.state.calls.push('delete:' + dm[1]); return {}; }
    throw new Error('no route ' + url);
  } };
}

const offlineTransport = { fetch: () => { const e = new Error('fetch failed: network down'); throw e; } };
const A = makeFakeAdapter();
globalThis.SyncAdapters.fake = A;   // register like a real provider
const onlineTransport = () => fakeTransport(A);

(async () => {
  await Store.ready;

  /* ---------- . connect + incremental pull creates mirrored locals ---------- */
  {
    const cals = await Sync.connect('fake', { transport: onlineTransport(), accountLabel: 'tester@x' });
    eq(cals.length, 1, 'listCalendars returns the fake calendar');
    A.state.events.set('cal1', [
      { remoteEventId: 'r1', remoteVersion: 'e1', title: 'Remote standup', start: { dateTime: U.addDays(U.today(), 1) + 'T09:00:00' }, end: { dateTime: U.addDays(U.today(), 1) + 'T09:30:00' } }
    ]);
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.pulled, 1, 'remote event pulled');
    const ev = Store.events().find(e => e.title === 'Remote standup');
    ok(ev, 'remote event became a local event');
    const m = Store.getSyncRow(`map:fake:cal1:r1`);
    ok(m && m.localId === ev.id, 'map row links remote ↔ local with ownership/syncStatus');
    eq(m.ownership, 'remote', 'ownership tracked');
    eq(m.syncStatus, 'synced', 'syncStatus tracked');
    eq(m.lastSyncedVersion, 'e1', 'lastSyncedVersion tracked');
    await reload();
    ok(Store.getSyncRow('map:fake:cal1:r1'), 'sync metadata survives reload (durable)');
  }

  /* ---------- . external remote edit adopted when local unchanged ---------- */
  {
    const ev = Store.events().find(e => e.title === 'Remote standup');
    A.state.events.set('cal1', [
      { remoteEventId: 'r1', remoteVersion: 'e2', title: 'Remote standup (moved)', start: { dateTime: ev.date + 'T10:00:00' }, end: { dateTime: ev.date + 'T11:00:00' } }
    ]);
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    const ev2 = Store.findEvent(ev.id);
    eq(ev2.title, 'Remote standup (moved)', 'external remote edit adopted');
    eq(ev2.start, 600, 'external remote time adopted');
  }

  /* ---------- . both changed → CONFLICT, explicit resolution only ---------- */
  {
    const ev = Store.events().find(e => e.title === 'Remote standup (moved)');
    const m = Store.getSyncRow('map:fake:cal1:r1');
    Store.updateEvent(ev.id, { title: 'Local override' });   // local edit AFTER lastSyncedAt
    A.state.events.set('cal1', [
      { remoteEventId: 'r1', remoteVersion: 'e3', title: 'Google override', start: { dateTime: ev.date + 'T10:30:00' }, end: { dateTime: ev.date + 'T11:30:00' } }
    ]);
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.conflicts, 1, 'both-sides-changed detected as conflict');
    eq(Store.findEvent(ev.id).title, 'Local override', 'local value NOT silently overwritten');
    const conflicts = Sync.listConflicts();
    eq(conflicts.length, 1, 'conflict record persisted');
    ok(conflicts[0].local && conflicts[0].remote, 'conflict shows both sides');
    // explicit resolution keeps local
    await Sync.resolveConflict('fake', 'cal1', 'r1', 'local', onlineTransport());
    eq(Store.findEvent(ev.id).title, 'Local override', 'resolve(local) keeps the local value');
    eq(Sync.listConflicts().length, 0, 'conflict cleared after resolution');
    ok(A.state.calls.includes('update:r1'), 'resolve(local) pushed the local value to the provider');
  }

  /* ---------- . remote deletion with local edit → conflict, not wipe ---------- */
  {
    const ev = Store.events().find(e => e.title === 'Local override');
    Store.updateEvent(ev.id, { title: 'Local override v2' });
    A.state.deleted.push('r1');
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.conflicts, 1, 'remote delete + local edit = conflict');
    ok(Store.findEvent(ev.id), 'local event NOT silently destroyed');
    await Sync.resolveConflict('fake', 'cal1', 'r1', 'local', onlineTransport());
    ok(Store.findEvent(ev.id), 'resolve(local) preserves the event');
    eq(Sync.listConflicts().length, 0, 'conflict cleared');
  }

  /* ---------- . offline local change → queued → survives reload → pushes ---------- */
  {
    const ev = Store.addEvent({ title: 'Queued creation', date: U.addDays(U.today(), 2), start: 480, end: 540 });
    // offline push: queue grows, nothing lost
    await Sync.pushLocalChange(ev.id, 'update', offlineTransport).catch(() => {});
    ok(Sync.queueDepth() >= 1, 'offline change is queued, not dropped');
    await reload();
    ok(Sync.queueDepth() >= 1, 'queued mutation SURVIVES reload');
    // network returns → queue flushes, mapping created
    const before = A.state.seq;
    await Sync.flushQueue('fake', onlineTransport());
    eq(Sync.queueDepth(), 0, 'queue drains on network return');
    ok(A.state.calls.includes('create'), 'queued creation pushed as pushCreate');
    const maps = Object.entries(Store.allSyncRows()).filter(([k]) => k.startsWith('mapl:fake:' + ev.id));
    ok(maps.length === 1, 'remote mapping recorded for the pushed local event');
    try { await Store.flush(); } catch (e) { console.error("FLUSH FAIL", e.message, JSON.stringify(Store.persistenceStatus())); } }
  

  /* ---------- . local delete while offline → queued delete, remote sees it ---------- */
  {
    const ev = Store.events().find(e => e.title === 'Local override v2');
    const m = Store.getSyncRow(`mapl:fake:${ev.id}`);
    ok(m, 'event has remote mapping');
    Store.removeEvent(ev.id);
    await Sync.pushLocalChange(ev.id, 'delete', offlineTransport).catch(() => {});
    ok(Sync.queueDepth() >= 1, 'offline delete queued');
    await Sync.flushQueue('fake', onlineTransport());
    ok(A.state.calls.includes('delete:' + m.remoteEventId), 'queued delete pushed to provider');
    eq(Sync.queueDepth(), 0, 'delete queue drained');
  }

  /* ---------- . version verification: stale push becomes conflict ---------- */
  {
    const ev = Store.addEvent({ title: 'Stale check', date: U.addDays(U.today(), 3), start: 480, end: 540 });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    const rev = Store.getSyncRow(`mapl:fake:${ev.id}`);
    const m = Store.getSyncRow(`map:fake:cal1:${rev.remoteEventId}`);
    // simulate an external edit that our sync hasn't seen: remote moved under us
    Store.setSyncRow(`map:fake:cal1:${rev.remoteEventId}`, { ...m, remoteVersion: 'vExternal', lastSyncedVersion: m.lastSyncedVersion });
    // a local edit arrives → push should REFUSE and record a conflict
    Store.updateEvent(ev.id, { title: 'Stale check (edited)' });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    ok(Sync.listConflicts().some(c => c.remoteEventId === rev.remoteEventId),
      'stale push detected; recorded as conflict instead of clobbering the external edit');
    eq(Store.findEvent(ev.id).title, 'Stale check (edited)', 'local change retained through the stale push');
    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'local', onlineTransport());
    eq(Sync.listConflicts().length, 0, 'conflict resolved explicitly');
    await Store.flush();
  }

  /* ---------- recurring local edits are first-class sync mutations ---------- */
  {
    const date = U.addDays(U.today(), 7);
    const ev = Store.addEvent({
      title: 'Recurring sync edit', date, start: 540, end: 600,
      recur: { freq: 'W', interval: 1, byday: [U.BYDAY[U.dowOf(date)]] },
      exdates: [], overrides: {}
    });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    const rev = Store.getSyncRow(`mapl:fake:${ev.id}`);
    ok(rev && rev.remoteEventId, 'recurring event receives a remote mapping');
    const mapKey = `map:fake:cal1:${rev.remoteEventId}`;
    const baseline = Store.getSyncRow(mapKey);

    const beforeOverrideStamp = Store.findEvent(ev.id).updated;
    Store.addOverride(ev.id, date, {
      date: U.addDays(date, 1), start: 660, end: 720, title: 'Recurring sync edit moved'
    });
    ok(Store.findEvent(ev.id).updated > beforeOverrideStamp,
      'single-occurrence override advances the event updated stamp');

    // Simulate an unseen provider edit. A local occurrence override must make
    // localChanged=true; otherwise the remote edit could overwrite silently.
    Store.setSyncRow(mapKey, {
      ...baseline, remoteVersion: 'external-recurring-version',
      lastSyncedVersion: baseline.lastSyncedVersion
    });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    ok(Sync.listConflicts().some(c2 => c2.remoteEventId === rev.remoteEventId),
      'single-occurrence override participates in sync conflict detection');

    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'local', onlineTransport());
    const resolved = Store.getSyncRow(mapKey);
    eq(resolved.remoteVersion, resolved.lastSyncedVersion,
      'keep-local resolution adopts the provider version it just wrote');
    ok(resolved.remoteVersion !== 'external-recurring-version',
      'keep-local resolution replaces the stale remote version');
    eq(Sync.listConflicts().filter(c2 => c2.remoteEventId === rev.remoteEventId).length, 0,
      'keep-local resolution clears the recurring conflict');

    // A later genuine remote edit should now be compared against the refreshed
    // local baseline and adopted, not bounce into the same conflict again.
    A.state.events.set('cal1', [{
      remoteEventId: rev.remoteEventId,
      remoteVersion: 'remote-after-recurring-resolution',
      title: 'Recurring remote follow-up',
      start: { dateTime: date + 'T09:00:00' },
      end: { dateTime: date + 'T10:00:00' }
    }]);
    const follow = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(follow.conflicts, 0, 'resolved recurring edit does not immediately re-conflict');
    eq(Store.findEvent(ev.id).title, 'Recurring remote follow-up',
      'remote follow-up is adopted after local conflict rebaseline');

    // Timestamp behavior is independent of sync conflict state; use a separate
    // unmapped recurring event so these local edits do not intentionally make
    // the rebaseline fixture dirty again.
    const stampEv = Store.addEvent({
      title: 'Recurring stamp fixture', date: U.addDays(date, 21),
      start: 600, end: 660,
      recur: { freq: 'W', interval: 1, byday: [U.BYDAY[U.dowOf(U.addDays(date, 21))]] },
      exdates: [], overrides: {}
    });
    const beforeExceptionStamp = stampEv.updated;
    Store.addException(stampEv.id, U.addDays(stampEv.date, 7));
    ok(Store.findEvent(stampEv.id).updated > beforeExceptionStamp,
      'single-occurrence deletion advances the event updated stamp');

    const beforeAppliedExdate = Store.findEvent(stampEv.id).updated;
    Store.applyChanges([{
      kind: 'event_exdate', eventId: stampEv.id, date: U.addDays(stampEv.date, 14)
    }]);
    ok(Store.findEvent(stampEv.id).updated > beforeAppliedExdate,
      'proposal-applied recurring deletion advances the event updated stamp');
  }

  /* ---------- . local-only mode untouched ---------- */
  {
    const n = Store.events().length;
    const ev = Store.addEvent({ title: 'Pure local', date: U.addDays(U.today(), 4), start: 480, end: 540 });
    Store.updateEvent(ev.id, { title: 'Pure local v2' });
    Store.removeEvent(ev.id);
    eq(Store.events().length - n, 0, 'local-only add/update/delete unaffected by sync layer');
    eq(Sync.getStatus().find(s => s.provider === 'google').connected, false, 'google reports disconnected by default');
  }

  /* ---------- . disconnect detaches maps but keeps local data ---------- */
  {
    await Sync.connect('fake', { transport: onlineTransport(), accountLabel: 're' });
    const before = Store.events().length;
    Sync.disconnect('fake');
    eq(Store.events().length, before, 'disconnect keeps every local event');
    const st = Sync.getStatus().find(s => s.provider === 'fake');
    eq(st.connected, false, 'disconnected state recorded');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

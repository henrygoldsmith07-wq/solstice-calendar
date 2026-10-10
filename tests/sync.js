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
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(ROOT + '/js/' + f);
const U = globalThis.U, IDB = globalThis.IDB, Store = globalThis.Store, Sync = globalThis.Sync;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
function eq(a, e, l) { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } }
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

async function reload() { IDB._reset(); await Store.init(); }

/* ---- scripted fake provider: full adapter contract routed through the
   transport exactly like Google/Microsoft adapters (so a dead transport
   really is offline) ---- */
function makeFakeAdapter() {
  const state = { seq: 1, events: new Map(), deleted: [], calls: [], createCalendarIds: [], reset: false };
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
      state.createCalendarIds.push(calId);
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
    const connectedCal = Store.getSyncRow('conn:fake').calendars.cal1;
    ok(connectedCal.localCalId && Store.calById(connectedCal.localCalId),
      'connect creates a local counterpart for an empty selected remote calendar');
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
    ok(ev.calId && Store.calById(ev.calId), 'remote event is assigned to a real local calendar');
    ok(Store.expand(ev.date, ev.date).some(o => o.id === ev.id),
      'remote event is visible through normal filtered calendar expansion');
    const remoteCal = Store.getSyncRow('conn:fake').calendars.cal1;
    eq(remoteCal.localCalId, ev.calId, 'connection stores remote-to-local calendar identity');
    await reload();
    ok(Store.getSyncRow('map:fake:cal1:r1'), 'sync metadata survives reload (durable)');
    const reloaded = Store.events().find(e => e.title === 'Remote standup');
    ok(reloaded && Store.expand(reloaded.date, reloaded.date).some(o => o.id === reloaded.id),
      'synced event stays visible after persistence reload');
  }

  /* ---------- provider pulls never echo through app-style local wrappers ---------- */
  {
    const original = {
      addEvent: Store.addEvent,
      updateEvent: Store.updateEvent,
      removeEvent: Store.removeEvent
    };
    let autoQueueAttempts = 0;
    const queue = (id, kind) => {
      if (!Sync.shouldQueueLocalMutation()) return;
      autoQueueAttempts++;
      void Sync.pushLocalChange(id, kind, onlineTransport());
    };
    Store.addEvent = ev => { const out = original.addEvent(ev); queue(out.id, 'update'); return out; };
    Store.updateEvent = (id, patch) => { const out = original.updateEvent(id, patch); queue(id, 'update'); return out; };
    Store.removeEvent = id => { queue(id, 'delete'); return original.removeEvent(id); };

    const echoDate = U.addDays(U.today(), 6);
    const createCalls0 = A.state.calls.filter(x => x === 'create').length;
    A.state.events.set('cal1', [{
      remoteEventId: 'echo-remote', remoteVersion: 'echo-v1', title: 'Remote echo guard',
      start: { dateTime: echoDate + 'T13:00:00' },
      end: { dateTime: echoDate + 'T14:00:00' }
    }]);
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    await new Promise(res => setTimeout(res, 0));
    eq(autoQueueAttempts, 0, 'remote create is not mistaken for a local mutation');
    eq(A.state.calls.filter(x => x === 'create').length, createCalls0,
      'remote create does not echo back as provider pushCreate');

    A.state.events.set('cal1', [{
      remoteEventId: 'echo-remote', remoteVersion: 'echo-v2', title: 'Remote echo guard moved',
      start: { dateTime: echoDate + 'T14:00:00' },
      end: { dateTime: echoDate + 'T15:00:00' }
    }]);
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    A.state.deleted.push('echo-remote');
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    await new Promise(res => setTimeout(res, 0));
    eq(autoQueueAttempts, 0, 'remote update/delete also bypass local mutation queue');

    Store.addEvent = original.addEvent;
    Store.updateEvent = original.updateEvent;
    Store.removeEvent = original.removeEvent;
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
    const providerCalId = Store.getSyncRow('conn:fake').calendars.cal1.localCalId;
    const ev = Store.addEvent({ title: 'Queued creation', calId: providerCalId,
      date: U.addDays(U.today(), 2), start: 480, end: 540 });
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
    const providerCalId = Store.getSyncRow('conn:fake').calendars.cal1.localCalId;
    const ev = Store.addEvent({ title: 'Stale check', calId: providerCalId,
      date: U.addDays(U.today(), 3), start: 480, end: 540 });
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
    const unavailable = Sync.listConflicts().find(c => c.remoteEventId === rev.remoteEventId);
    ok(unavailable.remoteUnavailable, 'stale push conflict marks remote snapshot as unavailable');
    eq(await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'remote', onlineTransport()), false,
      'cannot choose remote without a current provider snapshot');
    ok(Sync.listConflicts().some(c => c.remoteEventId === rev.remoteEventId),
      'unresolved remote choice keeps the conflict visible');
    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'local', onlineTransport());
    eq(Sync.listConflicts().length, 0, 'conflict resolved explicitly');
    await Store.flush();
  }

  /* ---------- . recurring occurrence edits are real local sync changes ---------- */
  {
    const slot = U.addDays(U.today(), 7);
    const providerCalId = Store.getSyncRow('conn:fake').calendars.cal1.localCalId;
    const ev = Store.addEvent({
      title: 'Recurring sync exception', date: slot, start: 540, end: 600,
      calId: providerCalId,
      recur: { freq: 'W', interval: 1, byday: [U.BYDAY[U.dowOf(slot)]] },
      exdates: [], overrides: {}
    });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    const rev = Store.getSyncRow(`mapl:fake:${ev.id}`);
    ok(rev && rev.remoteEventId, 'recurring event received a remote mapping');

    const beforeOverride = Store.findEvent(ev.id).updated;
    Store.addOverride(ev.id, slot, {
      date: U.addDays(slot, 1), start: 660, end: 720, title: 'Recurring sync exception moved'
    });
    const afterOverride = Store.findEvent(ev.id).updated;
    ok(afterOverride > beforeOverride, 'single-occurrence override advances event updated stamp');

    const skipSlot = U.addDays(slot, 7);
    Store.applyChanges([{ kind: 'event_exdate', eventId: ev.id, date: skipSlot }]);
    const afterException = Store.findEvent(ev.id).updated;
    ok(afterException > afterOverride, 'proposal-driven occurrence deletion advances event updated stamp');
    ok(Store.findEvent(ev.id).exdates.includes(skipSlot), 'proposal-driven occurrence deletion stores the exdate');

    // If the remote series disappears now, our local exception means the
    // series changed locally and must be protected by a conflict.
    A.state.deleted.push(rev.remoteEventId);
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.conflicts, 1, 'remote delete + local recurrence override is detected as a conflict');
    ok(Store.findEvent(ev.id), 'local recurring series with an override is not silently deleted');
    ok(Store.findEvent(ev.id).overrides[slot], 'local recurring override survives remote deletion conflict');

    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'local', onlineTransport());
    eq(Sync.listConflicts().length, 0, 'recurring override conflict resolves explicitly');

    const rebased = Store.getSyncRow(`map:fake:cal1:${rev.remoteEventId}`);
    eq(rebased.remoteVersion, rebased.lastSyncedVersion,
      'keep-local resolution adopts the provider version as the new baseline');

    A.state.events.set('cal1', [{
      remoteEventId: rev.remoteEventId, remoteVersion: 'after-resolve',
      title: 'Recurring sync exception remote follow-up',
      start: { dateTime: slot + 'T13:00:00' },
      end: { dateTime: slot + 'T14:00:00' }
    }]);
    const followUp = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(followUp.conflicts, 0,
      'remote update after keep-local resolution does not repeat the old conflict');
    eq(Store.findEvent(ev.id).title, 'Recurring sync exception remote follow-up',
      'unchanged local series accepts later remote updates after rebaseline');
  }

  /* ---------- . keep-remote preserves full remote metadata ---------- */
  {
    const calId = Store.cals()[0].id;
    const ev = Store.addEvent({
      title: 'Metadata baseline', notes: 'Local notes', location: 'Local room',
      calId, date: U.addDays(U.today(), 5), start: 600, end: 660
    });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    const rev = Store.getSyncRow(`mapl:fake:${ev.id}`);
    Store.updateEvent(ev.id, { title: 'Metadata local edit' });

    A.state.events.set('cal1', [{
      remoteEventId: rev.remoteEventId,
      remoteVersion: 'metadata-remote-v2',
      title: 'Metadata remote winner',
      notes: 'Remote notes preserved',
      location: 'Remote lab',
      start: { dateTime: ev.date + 'T11:00:00' },
      end: { dateTime: ev.date + 'T12:00:00' }
    }]);
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.conflicts, 1, 'metadata conflict detected');
    const cfl = Sync.listConflicts().find(c2 => c2.remoteEventId === rev.remoteEventId);
    eq([cfl.remote.notes, cfl.remote.location],
      ['Remote notes preserved', 'Remote lab'],
      'conflict snapshot keeps normalized remote metadata');

    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'remote', onlineTransport());
    const remap = Store.getSyncRow(`map:fake:cal1:${rev.remoteEventId}`);
    const adopted = Store.findEvent(remap.localId);
    eq([adopted.title, adopted.notes, adopted.location],
      ['Metadata remote winner', 'Remote notes preserved', 'Remote lab'],
      'keep-remote resolution preserves title, notes and location');
    eq(adopted.calId, calId, 'keep-remote resolution preserves the local calendar assignment');
  }

  /* ---------- . confirmed remote deletion can be accepted ---------- */
  {
    const ev = Store.addEvent({
      title: 'Remote delete winner', calId: Store.cals()[0].id,
      date: U.addDays(U.today(), 6), start: 720, end: 780
    });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    const rev = Store.getSyncRow(`mapl:fake:${ev.id}`);
    Store.updateEvent(ev.id, { title: 'Locally changed before remote delete' });

    A.state.deleted.push(rev.remoteEventId);
    const rep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(rep.conflicts, 1, 'remote deletion conflicts with an unsynced local edit');
    const cfl = Sync.listConflicts().find(c2 => c2.remoteEventId === rev.remoteEventId);
    ok(cfl && cfl.remoteDeleted, 'conflict records a confirmed remote deletion');

    await Sync.resolveConflict('fake', 'cal1', rev.remoteEventId, 'remote', onlineTransport());
    eq(Store.findEvent(ev.id), undefined, 'keep-remote on a deletion removes the local event');
    eq(Store.getSyncRow(`map:fake:cal1:${rev.remoteEventId}`), undefined,
      'accepted remote deletion removes the forward mapping');
    eq(Store.getSyncRow(`mapl:fake:${ev.id}`), undefined,
      'accepted remote deletion removes the reverse mapping');
    ok(!Sync.listConflicts().some(c2 => c2.remoteEventId === rev.remoteEventId),
      'accepted remote deletion clears the conflict');
  }

  /* ---------- remote recurring exceptions preserve destination + master version ---------- */
  {
    const date = U.addDays(U.today(), 8);
    A.state.events.set('cal1', [{
      remoteEventId: 'master-ex',
      remoteVersion: 'master-v1',
      title: 'Exception series master',
      start: { dateTime: date + 'T09:00:00' },
      end: { dateTime: date + 'T10:00:00' }
    }]);
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());

    const masterMapBefore = Store.getSyncRow('map:fake:cal1:master-ex');
    ok(masterMapBefore && masterMapBefore.localId, 'recurring master receives a sync mapping');
    eq([masterMapBefore.remoteVersion, masterMapBefore.lastSyncedVersion],
      ['master-v1', 'master-v1'], 'master mapping starts on the master provider version');

    const movedDate = U.addDays(date, 1);
    A.state.events.set('cal1', [{
      remoteEventId: 'exception-ex-1',
      remoteVersion: 'exception-v9',
      recurringEventId: 'master-ex',
      originalStart: { dateTime: date + 'T09:00:00' },
      title: 'Exception moved',
      start: { dateTime: movedDate + 'T11:00:00' },
      end: { dateTime: movedDate + 'T12:00:00' }
    }]);
    const exRep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(exRep.pulled, 1, 'remote recurring exception applied');

    const master = Store.findEvent(masterMapBefore.localId);
    ok(master.overrides && master.overrides[date], 'remote exception attaches under original recurrence slot');
    eq([master.overrides[date].date, master.overrides[date].start, master.overrides[date].end],
      [movedDate, 660, 720], 'cross-day remote exception preserves its moved destination');

    const masterMapAfterException = Store.getSyncRow('map:fake:cal1:master-ex');
    eq([masterMapAfterException.remoteVersion, masterMapAfterException.lastSyncedVersion],
      ['master-v1', 'master-v1'],
      'exception provider version never overwrites the master mapping version');

    A.state.events.set('cal1', [{
      remoteEventId: 'master-ex',
      remoteVersion: 'master-v2',
      title: 'Exception master refreshed',
      start: { dateTime: date + 'T09:00:00' },
      end: { dateTime: date + 'T10:00:00' }
    }]);
    const masterRep = await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    eq(masterRep.conflicts, 0, 'later master version is not confused with exception version');
    eq(Store.findEvent(masterMapBefore.localId).title, 'Exception master refreshed',
      'later master update is adopted normally');
    eq(Store.getSyncRow('map:fake:cal1:master-ex').remoteVersion, 'master-v2',
      'master mapping advances only when the master itself advances');
  }

  /* ---------- Microsoft DateTimeOffset exception identity reaches recurrence core ---------- */
  {
    const ms = globalThis.SyncAdapters.microsoft.toLocal({
      id: 'ms-exception-1',
      changeKey: 'ck-ex-1',
      subject: 'Moved Outlook occurrence',
      seriesMasterId: 'ms-master-1',
      originalStart: '2026-10-12T09:00:00.0000000Z',
      start: { dateTime: '2026-10-13T11:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-10-13T12:00:00.0000000', timeZone: 'UTC' }
    });
    eq(ms.originalStart, { dateTime: '2026-10-12T09:00:00.0000000Z' },
      'Microsoft adapter normalizes originalStart string to shared dateTime shape');
  }

  /* ---------- . connected provider does not upload local-only calendar events ---------- */
  {
    const localCal = Store.addCal('Local only routing fixture', '#123456');
    const ev = Store.addEvent({
      title: 'Stay local', calId: localCal.id,
      date: U.addDays(U.today(), 4), start: 600, end: 660
    });
    const createsBefore = A.state.calls.filter(x => x === 'create').length;
    const calIdsBefore = A.state.createCalendarIds.length;
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    eq(A.state.calls.filter(x => x === 'create').length, createsBefore,
      'local-only event is not pushed merely because a provider is connected');
    eq(A.state.createCalendarIds.length, calIdsBefore,
      'local-only event never chooses a remote calendar');
    eq(Store.getSyncRow(`mapl:fake:${ev.id}`), undefined,
      'local-only event receives no remote mapping');

    const providerCalId = Store.getSyncRow('conn:fake').calendars.cal1.localCalId;
    Store.updateEvent(ev.id, { calId: providerCalId });
    await Sync.pushLocalChange(ev.id, 'update', onlineTransport());
    eq(A.state.createCalendarIds.at(-1), 'cal1',
      'moving a new event onto the mapped provider calendar creates it in that exact remote calendar');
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

  /* ---------- . disconnect detaches maps but keeps local data/calendar identity ---------- */
  {
    await Sync.connect('fake', { transport: onlineTransport(), accountLabel: 're' });
    const connected = Store.getSyncRow('conn:fake');
    const localCalId = connected.calendars.cal1.localCalId;
    const calCount = Store.cals().length;
    const before = Store.events().length;

    Sync.disconnect('fake');
    eq(Store.events().length, before, 'disconnect keeps every local event');
    const st = Sync.getStatus().find(s => s.provider === 'fake');
    eq(st.connected, false, 'disconnected state recorded');
    eq(Store.getSyncRow('conn:fake').calendars.cal1.localCalId, localCalId,
      'disconnect preserves remote-to-local calendar identity');

    await Sync.connect('fake', { transport: onlineTransport(), accountLabel: 'reconnected' });
    eq(Store.getSyncRow('conn:fake').calendars.cal1.localCalId, localCalId,
      'reconnect reuses the same local calendar');

    A.state.events.set('cal1', [{
      remoteEventId: 'r-reconnect', remoteVersion: 'rv1', title: 'Reconnect fixture',
      start: { dateTime: U.addDays(U.today(), 5) + 'T12:00:00' },
      end: { dateTime: U.addDays(U.today(), 5) + 'T12:30:00' }
    }]);
    await Sync.syncCalendar('fake', 'cal1', onlineTransport());
    const fresh = Store.events().find(e => e.title === 'Reconnect fixture');
    eq(fresh.calId, localCalId, 'new remote events after reconnect use the existing local calendar');
    eq(Store.cals().length, calCount, 'reconnect does not create a duplicate provider calendar');
    ok(Store.expand(fresh.date, fresh.date).some(o => o.id === fresh.id),
      'reconnected remote event is visible in normal calendar views');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

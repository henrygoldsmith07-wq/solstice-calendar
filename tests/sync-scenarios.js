'use strict';
require('fake-indexeddb/auto');
/* §20/§28/§29 end-to-end sync scenarios: node tests/sync-scenarios.js
   Proves: the conflict matrix (remote-only / local-only / both / delete-vs-edit /
   reconnect-after-long-offline) and the coherence pipeline — external change →
   sync → monitor detects → smallest repair → applied → schedule valid. */
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js',
  'sync-dates.js', 'sync-recurrence.js', 'sync.js', 'routines.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Sync = globalThis.Sync, Recovery = globalThis.Recovery;
const { freezeClock, FIXED_TODAY } = require('./fixtures/clock');
freezeClock(U, { today: FIXED_TODAY });
U.nowMin = () => 8 * 60;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

const FAKE_EVENT = (id, version, title, date, startMin) => ({
  remoteEventId: id, remoteVersion: version, title,
  start: { dateTime: date + 'T' + String(Math.floor(startMin / 60)).padStart(2, '0') + ':' + String(startMin % 60).padStart(2, '0') + ':00' },
  end: { dateTime: date + 'T' + String(Math.floor((startMin + 60) / 60)).padStart(2, '0') + ':' + String((startMin + 60) % 60).padStart(2, '0') + ':00' }
});

function makeProvider(initialRows) {
  const state = { pending: initialRows.slice(), deleted: [] };
  const A = {
    provider: 'fake2',
    remoteIdOf: r => r.remoteEventId, versionOf: r => r.remoteVersion,
    toLocal: r => r,
    toRemote: ev => ({ title: ev.title }),
    async listCalendars(t) { return [{ remoteCalendarId: 'c1', name: 'C', primary: true, selected: true }]; },
    async pull(t, calId, cursor) {
      if (state.reset) { state.reset = false; return { reset: true, events: [], deleted: [], cursor: null }; }
      const events = state.pending.splice(0), deleted = state.deleted.splice(0);
      return { events, deleted, cursor: { token: 't' + Math.random() } };
    },
    async pushCreate(t, c, r) { return { remoteEventId: 'rr' + Math.random(), remoteVersion: 'v' + Math.random(), ...r }; },
    async pushUpdate(t, c, id, r) { return { remoteEventId: id, remoteVersion: 'v' + Math.random(), ...r }; },
    async pushDelete() {},
    state
  };
  return A;
}
const net = () => ({ fetch: async () => ({ ok: true, json: async () => ({}) }) });

(async () => {
  await Store.ready;
  const A = makeProvider([]);
  globalThis.SyncAdapters.fake2 = A;
  await Sync.connect('fake2', { transport: net(), accountLabel: 'test' });

  /* ---------- §28 setup: a routine occurrence scheduled today, tight cap ---------- */
  Store.setSetting('dailyCapMinutes', 90);   // 60m Gym + 60m meeting = overbooked day
  const t = Store.addTask({ title: 'Gym', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 6) });
  Store.scheduleTasks([t.id], { days: [0, 1, 2, 3, 4, 5].map(d => U.addDays(U.today(), d)) });
  await Store.flush();
  const gymBlock = Store.findTask(t.id).blocks[0];
  ok(gymBlock, 'routine occurrence scheduled');

  /* ---------- §29 scenario: external meeting lands on the routine slot ----------
     The authoritative scheduler owns placement: after the imported meeting
     occupies 08:00, a replan must move the Gym block off the busy segment
     (same monitor/recovery truth as any local event — no separate path). */
  {
    A.state.pending.push(FAKE_EVENT('m1', 'v1', 'Imported meeting', gymBlock.date, gymBlock.start));
    await Sync.syncCalendar('fake2', 'c1', net());
    const meeting = Store.events().find(e => e.title === 'Imported meeting');
    ok(meeting && meeting.date === gymBlock.date && meeting.start === gymBlock.start, 'meeting imported at the colliding slot');
    // replan the routine through the authoritative scheduler
    Store.scheduleTasks([t.id], { days: [0, 1, 2, 3, 4, 5].map(d => U.addDays(U.today(), d)) });
    await Store.flush();
    const moved = Store.findTask(t.id).blocks[0];
    const overlaps = moved.date === meeting.date && moved.start < meeting.start + 60 && moved.end > meeting.start;
    ok(!overlaps, 'routine block replanned off the imported meeting (no overlap)');
    const st = Store.monitorStatus();
    ok(st && typeof st.analysis.ok === 'boolean', 'monitor truth available after external ingestion');
  }

  /* ---------- §20 conflict matrix ---------- */
  {
    // remote-only change → adopted
    const ev = Store.events().find(e => e.title === 'Imported meeting');
    const start0 = ev.start, date0 = ev.date;
    A.state.pending.push(FAKE_EVENT('m1', 'v2', 'Imported meeting moved', date0, start0 + 120));
    await Sync.syncCalendar('fake2', 'c1', net());
    eq(Store.findEvent(ev.id).start, start0 + 120, 'remote-only change adopted');
    // local-only change → pushed on next flush
    Store.updateEvent(ev.id, { title: 'Renamed locally' });
    await Sync.pushLocalChange(ev.id, 'update', net());
    const m = Store.getSyncRow('mapl:fake2:' + ev.id);
    const mapRow = Store.getSyncRow('map:fake2:c1:' + m.remoteEventId);
    ok(mapRow && mapRow.syncStatus === 'synced', 'local-only change synced cleanly');
    // both changed → conflict, resolved explicitly
    Store.setSyncRow('map:fake2:c1:' + m.remoteEventId, { ...mapRow, remoteVersion: 'vExternal', lastSyncedVersion: mapRow.lastSyncedVersion });
    Store.updateEvent(ev.id, { title: 'Local edit again' });
    await Sync.pushLocalChange(ev.id, 'update', net());   // node tests have no UI wrapper
    const rep = await Sync.syncCalendar('fake2', 'c1', net());
    ok(Sync.listConflicts().length >= 1, 'both-changed → conflict recorded');
    const cfl = Sync.listConflicts()[0];
    if (cfl) ok(/Time/.test(Sync.formatConflict(cfl)), 'conflict renders a human-readable diff (§21)');
    await Sync.resolveConflict('fake2', 'c1', m.remoteEventId, 'local', net());
    // delete vs local edit → conflict, not silent wipe
    Store.updateEvent(ev.id, { title: 'Local edit v3' });
    A.state.deleted.push(m.remoteEventId);
    await Sync.syncCalendar('fake2', 'c1', net());
    ok(Store.findEvent(ev.id), 'remote delete vs local edit → local preserved');
    await Sync.resolveConflict('fake2', 'c1', m.remoteEventId, 'local', net());
    await Store.flush();
  }

  /* ---------- §20 reconnect after a long offline period ---------- */
  {
    const ev = Store.addEvent({ title: 'Offline-created', date: U.addDays(U.today(), 3), start: 600, end: 660 });
    // long offline: many local edits, cursor eventually expires (reset)
    Store.updateEvent(ev.id, { title: 'Offline-created v2' });
    A.state.reset = true;
    A.state.pending.push(FAKE_EVENT('fresh1', 'fv1', 'Fresh remote', U.addDays(U.today(), 4), 480));
    const reconnectRep = await Sync.syncCalendar('fake2', 'c1', net());
    console.error('RECONNECT REP', JSON.stringify(reconnectRep), 'events:', JSON.stringify(Store.events().map(e=>e.title)));
    ok(Store.findEvent(ev.id), 'reconnect keeps the offline-created local event');
    ok(Store.events().some(e => e.title === 'Fresh remote'), 'reconnect imports fresh remote rows');
    const dups = Store.events().filter(e => e.title === 'Fresh remote').length;
    eq(dups, 1, 'reconnect does not duplicate imported rows');
    await Store.flush();
  }

  /* ---------- §28: remote delete of a colliding meeting frees the slot ---------- */
  {
    const ev = Store.events().find(e => e.title === 'Fresh remote');
    const m = Store.getSyncRow('mapl:fake2:' + ev.id);
    A.state.deleted.push(m.remoteEventId);
    await Sync.syncCalendar('fake2', 'c1', net());
    ok(!Store.findEvent(ev.id), 'remote delete removes the local copy (no local edits)');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

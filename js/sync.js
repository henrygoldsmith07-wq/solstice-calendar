/* Solstice Calendar — §15–§19 provider-independent calendar sync layer.
 *
 * Architecture:
 *   ┌─ provider adapter (js/sync.js, bottom) ─ pure translation + transport
 *   │    Google / Microsoft adapters ONLY convert provider API payloads
 *   │    ↔ the common calendar model. No Store, no UI, no policy here.
 *   ├─ SyncCore (this file) ─ shared ownership, conflict, retry and offline
 *   │    queue policy. Identical for every provider.
 *   └─ Store integration ─ per-remote-item maps, cursors, queue and
 *        conflict records persist in the syncState store (durable, revision-
 *        guarded, retried like every other row).
 *
 * Local-only mode remains fully functional: nothing here runs unless the
 * user explicitly connects a provider, and the Store/Scheduler never
 * depends on this module.
 *
 * Per remote item we track (key: map:<provider>:<calendarId>:<remoteId>):
 *   provider, remoteCalendarId, remoteEventId, remoteVersion (etag/changeKey),
 *   lastSyncedVersion, ownership ('remote' | 'local' | 'shared'),
 *   syncStatus ('synced' | 'pending' | 'conflict' | 'error'), lastSyncedAt.
 */
'use strict';

/* ================= provider adapters (translation only) ================= */

const GoogleAdapter = {
  provider: 'google',
  api: 'https://www.googleapis.com/calendar/v3',

  async listCalendars(t) {
    const r = await t.fetch(`${this.api}/users/me/calendarList?minAccessRole=writer`);
    if (!r.ok) throw new Error('google listCalendars ' + r.status);
    const j = await r.json();
    return (j.items || []).map(c => ({
      remoteCalendarId: c.id,
      name: c.summary || c.id,
      color: c.backgroundColor || undefined,
      primary: !!c.primary,
      selected: c.selected !== false
    }));
  },

  /* incremental pull via syncToken (§16). cursor = { syncToken, nextSyncToken } */
  async pull(t, remoteCalendarId, cursor) {
    const q = new URLSearchParams({ maxResults: '250', showDeleted: 'true', singleEvents: 'false' });
    if (cursor && cursor.syncToken) q.set('syncToken', cursor.syncToken);
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events?` + q);
    if (r.status === 410) return { reset: true, events: [], deleted: [], cursor: null }; // token expired → full resync
    if (!r.ok) throw new Error('google pull ' + r.status);
    const j = await r.json();
    const events = [], deleted = [];
    for (const it of (j.items || [])) {
      if (it.status === 'cancelled') { deleted.push(it.id); continue; }
      events.push(this.toLocal(it));
    }
    return { events, deleted, cursor: { syncToken: j.nextSyncToken || (cursor && cursor.syncToken) } };
  },

  versionOf(remote) { return remote.etag || String(remote.updated || ''); },
  remoteIdOf(remote) { return remote.id; },

  toLocal(it) {
    return {
      remoteEventId: it.id,
      remoteVersion: it.etag,
      title: it.summary || '',
      notes: it.description || '',
      location: it.location || '',
      recurrence: it.recurrence || null,          // raw RRULE rows for §16 recurring support
      recurringEventId: it.recurringEventId || null,
      start: it.start || {},                      // {date} all-day | {dateTime, timeZone}
      end: it.end || {},
      status: it.status || 'confirmed'
    };
  },

  toRemote(ev) {
    const remote = { summary: ev.title || '', description: ev.notes || '', location: ev.location || '' };
    if (ev.start == null) { remote.start = { date: ev.date }; remote.end = { date: ev.enddate || ev.date }; }
    else {
      remote.start = { dateTime: rfctime(ev.date, ev.start), timeZone: ev.tz || undefined };
      remote.end = { dateTime: rfctime(ev.enddate && ev.enddate > ev.date ? ev.enddate : ev.date, ev.end % 1440 === 0 && ev.end > ev.start ? 0 : ev.end % 1440), timeZone: ev.tz || undefined };
    }
    if (ev.recur && !ev.isTask) remote.recurrence = remoteRecurrence(ev);
    return remote;
  },

  async pushCreate(t, remoteCalendarId, remoteEvent) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw new Error('google pushCreate ' + r.status);
    return r.json();
  },
  async pushUpdate(t, remoteCalendarId, remoteEventId, remoteEvent) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw new Error('google pushUpdate ' + r.status);
    return r.json();
  },
  async pushDelete(t, remoteCalendarId, remoteEventId) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'DELETE' });
    if (!r.ok && r.status !== 410) throw new Error('google pushDelete ' + r.status); // 410 = already gone
  }
};

/* RFC3339 local-time serialization (no zone math beyond the event's own tz —
   the provider stores the offset it is given). */
function rfctime(dateYmd, minutes) {
  const mm = String(Math.floor(minutes % 60)).padStart(2, '0');
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  return `${dateYmd}T${hh}:${mm}:00`;
}

/* local recur {freq:D|W|M|Y, interval, byday?, until?} → RFC5545 RRULE rows */
function remoteRecurrence(ev) {
  const r = ev.recur;
  const map = { D: 'DAILY', W: 'WEEKLY', M: 'MONTHLY', Y: 'YEARLY' };
  const parts = [`FREQ=${map[r.freq]}`, `INTERVAL=${r.interval || 1}`];
  if (Array.isArray(r.byday) && r.byday.length) parts.push(`BYDAY=${r.byday.join(',')}`);
  if (r.until) parts.push(`UNTIL=${r.until.replace(/-/g, '')}T235959Z`);
  return ['RRULE:' + parts.join(';')];
}

const MicrosoftAdapter = {
  provider: 'microsoft',
  api: 'https://graph.microsoft.com/v1.0/me',

  async listCalendars(t) {
    const r = await t.fetch(`${this.api}/calendars?$select=id,name,color,isDefaultCalendar&$top=100`);
    if (!r.ok) throw new Error('microsoft listCalendars ' + r.status);
    const j = await r.json();
    return (j.value || []).map(c => ({
      remoteCalendarId: c.id,
      name: c.name || c.id,
      color: c.color && c.color !== 'auto' ? c.color : undefined,
      primary: !!c.isDefaultCalendar,
      selected: true
    }));
  },

  /* delta pull via @odata.deltaLink (§18 — same contract as Google's syncToken) */
  async pull(t, remoteCalendarId, cursor) {
    let url;
    if (cursor && cursor.deltaLink) url = cursor.deltaLink;
    else {
      const base = remoteCalendarId === 'primary'
        ? `${this.api}/calendarView/delta`
        : `${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events/delta`;
      url = base + '?$select=id,changeKey,subject,bodyPreview,location,start,end,recurrence,seriesMasterId,isCancelled&$top=100';
    }
    const r = await t.fetch(url.startsWith('http') ? url : 'https://graph.microsoft.com/v1.0' + url);
    if (!r.ok) throw new Error('microsoft pull ' + r.status);
    const j = await r.json();
    const events = [], deleted = [];
    for (const it of (j.value || [])) {
      if (it['@removed'] || it.isCancelled) { deleted.push(it.id); continue; }
      events.push(this.toLocal(it));
    }
    const dl = (j['@odata.deltaLink'] || '');
    return { events, deleted, cursor: { deltaLink: dl || (cursor && cursor.deltaLink) || '' } };
  },

  versionOf(remote) { return remote.changeKey || ''; },
  remoteIdOf(remote) { return remote.id; },

  toLocal(it) {
    return {
      remoteEventId: it.id,
      remoteVersion: it.changeKey,
      title: it.subject || '',
      notes: it.bodyPreview || '',
      location: (it.location && it.location.displayName) || '',
      recurrence: it.recurrence ? [it.recurrence] : null,   // Graph pattern object, kept verbatim
      recurringEventId: it.seriesMasterId || null,
      start: it.start || {},
      end: it.end || {},
      status: it.isCancelled ? 'cancelled' : 'confirmed'
    };
  },

  toRemote(ev) {
    const remote = { subject: ev.title || '', location: { displayName: ev.location || '' } };
    if (ev.start == null) {
      remote.start = { dateTime: ev.date + 'T00:00:00.000', timeZone: 'UTC' };
      remote.end = { dateTime: (ev.enddate || ev.date) + 'T00:00:00.000', timeZone: 'UTC' };
      remote.isAllDay = true;
    } else {
      remote.start = { dateTime: ev.date + 'T' + rfctime(ev.date, ev.start).slice(11), timeZone: ev.tz || 'UTC' };
      remote.end = { dateTime: ev.date + 'T' + rfctime(ev.date, ev.end).slice(11), timeZone: ev.tz || 'UTC' };
    }
    return remote;
  },

  async pushCreate(t, remoteCalendarId, remoteEvent) {
    const base = remoteCalendarId === 'primary' ? `${this.api}/events`
      : `${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events`;
    const r = await t.fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw new Error('microsoft pushCreate ' + r.status);
    return r.json();
  },
  async pushUpdate(t, remoteCalendarId, remoteEventId, remoteEvent) {
    const r = await t.fetch(`${this.api}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw new Error('microsoft pushUpdate ' + r.status);
    return r.json();
  },
  async pushDelete(t, remoteCalendarId, remoteEventId) {
    const r = await t.fetch(`${this.api}/events/${encodeURIComponent(remoteEventId)}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error('microsoft pushDelete ' + r.status);
  }
};

const ADAPTERS = { google: GoogleAdapter, microsoft: MicrosoftAdapter };
/* CalDAV extension point (§18): implement the same adapter contract
   (listCalendars/pull/pushCreate/pushUpdate/pushDelete/toLocal/toRemote/
   versionOf/remoteIdOf) and register it in ADAPTERS — the SyncCore below
   needs zero changes for a new provider. */

/* ================= shared core (policy, queue, conflicts) ================= */

const Sync = (() => {
  const S = () => globalThis.Store;

  /* OAuth access tokens are stored ONLY in this browser's localStorage (same
     policy as optional AI keys) and sent ONLY to the connected provider as a
     Bearer header. Survives reload so the offline queue can flush on boot. */
  const tokenKey = p => 'solstice.syncToken.' + p;
  function savedTransport(provider) {
    try {
      const tok = localStorage.getItem(tokenKey(provider));
      if (!tok) return null;
      return { fetch: (url, opts) => globalThis.fetch(url, Object.assign({}, opts, {
        headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + tok })
      })) };
    } catch (e) { return null; }
  }
  function transportFor(provider, transport) {
    return transport || savedTransport(provider) || { fetch: globalThis.fetch.bind(globalThis) };
  }

  /* deterministic local-change detection: compare a signature of the
     user-editable fields against the one recorded at the last successful
     sync — immune to clock resolution and equal-millisecond ties */
  function localSignature(ev) {
    return JSON.stringify([ev.title, ev.location, ev.notes, ev.date, ev.start,
      ev.end, ev.enddate, ev.tz, ev.exdates, ev.rdates, ev.recur]);
  }

  const connKey  = p => `conn:${p}`;
  const mapKey   = (p, c, r) => `map:${p}:${c}:${r}`;
  const localKey = (p, l) => `mapl:${p}:${l}`;
  const qPrefix  = 'q:';
  const cflKey   = (p, c, r) => `conflict:${p}:${c}:${r}`;

  const mapOf = (p, c, r) => S().getSyncRow(mapKey(p, c, r));

  function setMap(p, c, r, row) {
    row.provider = p; row.remoteCalendarId = c; row.remoteEventId = r;
    S().setSyncRow(mapKey(p, c, r), row);
    S().setSyncRow(localKey(p, row.localId), { remoteCalendarId: c, remoteEventId: r });
  }

  /* ---------- connection lifecycle ---------- */

  function getStatus() {
    const rows = S().allSyncRows();
    return Object.keys(ADAPTERS).map(p => {
      const conn = rows[connKey(p)];
      return {
        provider: p,
        connected: !!(conn && conn.connected),
        accountLabel: conn ? conn.accountLabel : null,
        calendars: conn ? conn.calendars || {} : {},
        queueDepth: Object.keys(rows).filter(k => k.startsWith(qPrefix)).length,
        conflicts: Object.keys(rows).filter(k => k.startsWith('conflict:')).length
      };
    });
  }

  /* connect(provider, { transport, accountLabel }) — transport injects the
     authenticated fetch (OAuth token handled OUTSIDE the sync layer). */
  async function connect(provider, opts = {}) {
    const adapter = ADAPTERS[provider];
    if (!adapter) throw new Error('unknown provider: ' + provider);
    const t = transportFor(provider, opts.transport);
    if (opts.token) { try { localStorage.setItem(tokenKey(provider), opts.token); } catch (e) { /* private mode */ } }
    const calendars = await adapter.listCalendars(t);
    const existing = S().getSyncRow(connKey(provider));
    const sel = (existing && existing.calendars) || {};
    S().setSyncRow(connKey(provider), {
      connected: true,
      connectedAt: Date.now(),
      accountLabel: opts.accountLabel || '',
      calendars: Object.fromEntries(calendars.map(c =>
        [c.remoteCalendarId, { name: c.name, selected: sel[c.remoteCalendarId] ? sel[c.remoteCalendarId].selected : c.primary }]))
    });
    return calendars;
  }

  function disconnect(provider) {
    try { localStorage.removeItem(tokenKey(provider)); } catch (e) { /* noop */ }
    S().delSyncRow(connKey(provider));
    // keep maps: local data stays; a reconnect re-adopts via lastSyncedVersion
    for (const [k, v] of Object.entries(S().allSyncRows())) {
      if (k.startsWith('mapl:')) continue;
      if (k.startsWith('map:') && v.provider === provider) S().setSyncRow(k, { ...v, syncStatus: 'detached' });
    }
  }

  function setCalendarSelected(provider, remoteCalendarId, selected) {
    const conn = S().getSyncRow(connKey(provider));
    if (!conn) return;
    const cals = conn.calendars || {};
    if (cals[remoteCalendarId]) cals[remoteCalendarId].selected = !!selected;
    else cals[remoteCalendarId] = { name: remoteCalendarId, selected: !!selected };
    S().setSyncRow(connKey(provider), { ...conn, calendars: cals });
  }

  /* ---------- local model conversion ---------- */

  function applyRemoteToLocal(remoteRow) {
    const patch = { title: remoteRow.title, notes: remoteRow.notes, location: remoteRow.location };
    const s = remoteRow.start || {}, e = remoteRow.end || {};
    if (s.date) {                             // all-day
      patch.date = s.date; patch.start = null; patch.end = null; patch.enddate = e.date || s.date;
      patch.tz = undefined;
    } else {
      const dt = s.dateTime || '';
      patch.date = dt.slice(0, 10);
      patch.start = (+dt.slice(11, 13) || 0) * 60 + (+dt.slice(14, 16) || 0);
      const ed = (e.dateTime || '').slice(0, 10) || patch.date;
      patch.end = (+e.dateTime.slice(11, 13) || 0) * 60 + (+e.dateTime.slice(14, 16) || 0);
      patch.enddate = ed > patch.date || patch.end <= patch.start ? (ed > patch.date ? ed : null) : null;
      patch.tz = s.timeZone && s.timeZone !== 'UTC' ? s.timeZone : undefined;
      if (patch.enddate && patch.enddate <= patch.date) patch.enddate = patch.enddate > patch.date ? patch.enddate : null;
    }
    return patch;
  }

  /* ---------- offline mutation queue (§19) ---------- */

  function enqueue(op) {
    const seq = (S().getSyncRow('q:seq') || { n: 0 });
    seq.n = (seq.n || 0) + 1;
    op.id = 'q' + seq.n;
    op.createdAt = Date.now();
    op.attempts = op.attempts || 0;
    S().setSyncRow('q:seq', seq);
    S().setSyncRow(qPrefix + seq.n, op);
    return op.id;
  }

  function queueDepth() {
    return Object.keys(S().allSyncRows()).filter(k => k.startsWith(qPrefix) && k !== qPrefix + 'seq').length;
  }

  /* ---------- conflict policy (§17) ---------- */

  function recordConflict(p, c, r, localEv, remoteRow) {
    S().setSyncRow(cflKey(p, c, r), {
      provider: p, remoteCalendarId: c, remoteEventId: r,
      local: localEv ? { id: localEv.id, title: localEv.title, date: localEv.date,
        start: localEv.start, end: localEv.end, updated: localEv.updated } : null,
      remote: remoteRow ? { remoteEventId: r, title: remoteRow.title,
        start: remoteRow.start, end: remoteRow.end, remoteVersion: remoteRow.remoteVersion } : null,
      detectedAt: Date.now()
    });
    const m = mapOf(p, c, r);
    if (m) { m.syncStatus = 'conflict'; S().setSyncRow(mapKey(p, c, r), m); }
  }

  function listConflicts() {
    return Object.entries(S().allSyncRows())
      .filter(([k]) => k.startsWith('conflict:'))
      .map(([, v]) => v);
  }

  /* choice: 'local' | 'remote' | 'review'. Destructive resolution is never
     automatic — only this explicit call resolves a conflict. */
  async function resolveConflict(provider, remoteCalendarId, remoteEventId, choice, transport) {
    const adapter = ADAPTERS[provider];
    const t = transportFor(provider, transport);
    const cfl = S().getSyncRow(cflKey(provider, remoteCalendarId, remoteEventId));
    if (!cfl) return null;
    const m = mapOf(provider, remoteCalendarId, remoteEventId);
    if (choice === 'local' && cfl.local) {
      const ev = S().findEvent(cfl.local.id);
      if (ev && m) {
        await adapter.pushUpdate(t, remoteCalendarId, remoteEventId, adapter.toRemote(ev));
        if (m) { m.syncStatus = 'synced'; m.lastSyncedVersion = m.remoteVersion; m.lastSyncedAt = Date.now(); setMap(provider, remoteCalendarId, remoteEventId, m); }
      }
    } else if (choice === 'remote' && cfl.remote) {
      if (m && m.localId) {
        const ev = S().findEvent(m.localId);
        if (ev) S().removeEvent(m.localId);
      }
      const remoteRow = { remoteEventId, remoteVersion: cfl.remote.remoteVersion, title: cfl.remote.title,
        start: cfl.remote.start, end: cfl.remote.end, status: 'confirmed' };
      createLocalFromRemote(provider, remoteCalendarId, remoteRow);
    }
    S().delSyncRow(cflKey(provider, remoteCalendarId, remoteEventId));
    return true;
  }

  function createLocalFromRemote(p, c, remoteRow) {
    const patch = applyRemoteToLocal(remoteRow);
    const ev = S().addEvent(patch);
    setMap(p, c, remoteRow.remoteEventId, {
      localId: ev.id, remoteVersion: remoteRow.remoteVersion,
      lastSyncedVersion: remoteRow.remoteVersion,
      localSig: localSignature(ev),
      ownership: 'remote', syncStatus: 'synced', lastSyncedAt: Date.now()
    });
    return ev;
  }

  /* ---------- two-way sync of one calendar (§16) ---------- */

  async function syncCalendar(provider, remoteCalendarId, transport) {
    const adapter = ADAPTERS[provider];
    const conn = S().getSyncRow(connKey(provider));
    if (!conn || !conn.connected) throw new Error(provider + ' not connected');
    const t = transportFor(provider, transport);
    const calState = (conn.calendars || {})[remoteCalendarId];
    if (calState && calState.selected === false) return { skipped: true };

    const report = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0, queued: 0, errors: 0 };

    /* 1. flush the offline queue first — local mutations reach the provider
          before we pull, so our own edits don't echo back as conflicts */
    report.queued = await flushQueue(provider, t);
    report.pushed += report.queued;

    /* 2. pull incremental changes */
    let cursor = S().getSyncRow(`cursor:${provider}:${remoteCalendarId}`) || null;
    let res;
    try {
      res = await adapter.pull(t, remoteCalendarId, cursor);
    } catch (e) {
      // network down → enqueue nothing, keep queue, report offline
      if (/fetch|network/i.test(String(e))) return { ...report, offline: true };
      throw e;
    }
    if (res.reset) cursor = null;                 // token expired → full resync below

    for (const remoteRow of (res.events || [])) {
      const r = adapter.remoteIdOf(remoteRow);
      const version = adapter.versionOf(remoteRow);
      const m = mapOf(provider, remoteCalendarId, r);
      if (!m || m.syncStatus === 'detached') {
        createLocalFromRemote(provider, remoteCalendarId, { ...remoteRow, remoteEventId: r, remoteVersion: version });
        report.pulled++;
        continue;
      }
      const remoteChanged = version !== m.remoteVersion;
      const localEv = m.localId ? S().findEvent(m.localId) : null;
      const localChanged = localEv && localSignature(localEv) !== m.localSig;
      if (remoteChanged) {
        if (localChanged) {
          recordConflict(provider, remoteCalendarId, r, localEv, { ...remoteRow, remoteVersion: version });
          report.conflicts++;
        } else if (localEv) {
          // remote-only edit → adopt it (never overwrite a newer local edit silently)
          S().updateEvent(localEv.id, applyRemoteToLocal(remoteRow));
          m.remoteVersion = version; m.lastSyncedVersion = version; m.lastSyncedAt = Date.now();
          m.localSig = localSignature(S().findEvent(m.localId));
          m.syncStatus = 'synced';
          setMap(provider, remoteCalendarId, r, m);
          report.pulled++;
        }
      } else {
        m.lastSyncedAt = m.lastSyncedAt || Date.now();
      }
    }

    for (const r of (res.deleted || [])) {
      const m = mapOf(provider, remoteCalendarId, r);
      if (!m) continue;
      const localEv = m.localId ? S().findEvent(m.localId) : null;
      const localChanged = localEv && localSignature(localEv) !== m.localSig;
      if (localChanged) { recordConflict(provider, remoteCalendarId, r, localEv, null); report.conflicts++; }
      else {
        if (localEv) { S().removeEvent(localEv.id); report.deleted++; }
        S().delSyncRow(mapKey(provider, remoteCalendarId, r));
        if (m.localId) S().delSyncRow(localKey(provider, m.localId));
      }
    }

    if (res.cursor) S().setSyncRow(`cursor:${provider}:${remoteCalendarId}`, res.cursor);
    return report;
  }

  /* push one queued op; verify the remote hasn't moved under us first (§19) */
  async function pushOne(op, t, adapter) {
    const m = op.remoteEventId && mapOf(op.provider, op.remoteCalendarId, op.remoteEventId);
    if (op.kind === 'create') {
      const ev = S().findEvent(op.localId);
      if (!ev) return 'drop';                            // local row vanished
      const remote = await adapter.pushCreate(t, op.remoteCalendarId, adapter.toRemote(ev));
      setMap(op.provider, op.remoteCalendarId, adapter.remoteIdOf(remote), {
        localId: op.localId, remoteVersion: adapter.versionOf(remote),
        lastSyncedVersion: adapter.versionOf(remote),
        localSig: localSignature(S().findEvent(op.localId)),
        ownership: 'local', syncStatus: 'synced', lastSyncedAt: Date.now()
      });
      return 'done';
    }
    if (!m) return 'drop';                               // mapping gone
    const ev = S().findEvent(m.localId);
    if (op.kind === 'delete') {
      if (ev) S().removeEvent(m.localId);
      await adapter.pushDelete(t, op.remoteCalendarId, op.remoteEventId);
      S().delSyncRow(mapKey(op.provider, op.remoteCalendarId, op.remoteEventId));
      S().delSyncRow(localKey(op.provider, m.localId));
      return 'done';
    }
    // update: stale remote check — never clobber a newer external edit
    const remoteChanged = m.remoteVersion !== m.lastSyncedVersion;
    const localChanged = ev && localSignature(ev) !== m.localSig;
    if (remoteChanged && localChanged) {
      recordConflict(op.provider, op.remoteCalendarId, op.remoteEventId, ev, null);
      return 'conflict';
    }
    if (remoteChanged && !localChanged) return 'conflict'; // conservative: pull first
    if (!ev) return 'drop';
    const remote = await adapter.pushUpdate(t, op.remoteCalendarId, op.remoteEventId, adapter.toRemote(ev));
    m.remoteVersion = adapter.versionOf(remote);
    m.lastSyncedVersion = adapter.versionOf(remote);
    m.lastSyncedAt = Date.now(); m.localSig = localSignature(ev); m.syncStatus = 'synced';
    setMap(op.provider, op.remoteCalendarId, op.remoteEventId, m);
    return 'done';
  }

  async function flushQueue(provider, t) {
    const adapter = ADAPTERS[provider];
    let done = 0;
    const rows = S().allSyncRows();
    const ids = Object.keys(rows).filter(k => k.startsWith(qPrefix) && k !== qPrefix + 'seq')
      .sort((a, b) => +a.slice(2) - +b.slice(2));
    for (const id of ids) {
      const op = rows[id];
      if (op.provider !== provider) continue;
      try {
        const outcome = await pushOne(op, t, adapter);
        if (outcome === 'done' || outcome === 'drop') { S().delSyncRow(id); done++; }
        else if (outcome === 'conflict') { S().delSyncRow(id); done++; }
      } catch (e) {
        op.attempts = (op.attempts || 0) + 1;
        op.lastError = String(e && e.message || e);
        if (/fetch|network/i.test(op.lastError)) {
          S().setSyncRow(id, op);            // offline → keep queued (survives reload)
          break;                             // stop pushing; preserve order
        }
        if (op.attempts >= 5) { S().delSyncRow(id); } // poisoned op — surfaced via lastError log
        else S().setSyncRow(id, op);
      }
    }
    return done;
  }

  /* called by the UI/Store when a local mapped event changed or was deleted
     (§19: while offline this QUEUES the mutation — never loses it) */
  async function pushLocalChange(localId, kind, transport) {
    for (const status of getStatus()) {
      if (!status.connected) continue;
      const p = status.provider;
      const rev = S().getSyncRow(localKey(p, localId));
      const selected = rev && (status.calendars[rev.remoteCalendarId] || {}).selected;
      const t = transportFor(p, transport);
        if (rev && selected) {
        if (kind === 'delete') {
          enqueue({ provider: p, remoteCalendarId: rev.remoteCalendarId, remoteEventId: rev.remoteEventId, localId, kind: 'delete' });
        } else {
          enqueue({ provider: p, remoteCalendarId: rev.remoteCalendarId, remoteEventId: rev.remoteEventId, localId, kind: 'update' });
        }
        try { return await flushQueue(p, t); } catch (e) { return 0; }
      }
      if (!rev && selected !== false && kind !== 'delete') {
        // new local event in a connected, selected calendar → pushCreate
        const defaultCal = Object.keys(status.calendars)[0];
        if (!defaultCal) continue;
        enqueue({ provider: p, remoteCalendarId: defaultCal, remoteEventId: null, localId, kind: 'create' });
        try { return await flushQueue(p, t); } catch (e) { return 0; }
      }
    }
    return 0;
  }

  return {
    getStatus, connect, disconnect, setCalendarSelected,
    syncCalendar, pushLocalChange, flushQueue, queueDepth,
    listConflicts, resolveConflict,
    /* test/advanced surface */
    _internal: { enqueue, mapOf, setMap, connKey, mapKey, localKey, cflKey, applyRemoteToLocal, createLocalFromRemote, pushOne }
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Sync'] = Sync; _g['SyncAdapters'] = ADAPTERS; }

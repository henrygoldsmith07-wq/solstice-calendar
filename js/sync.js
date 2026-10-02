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

/* ================= shared adapter helpers (§1–§6, §17) ================= */

/* §4: the external-calendar horizon — never sync unlimited history by
   accident. Past 90 days supports editing/conflict context; 18 months of
   future supports planning and recurrence expansion. Internal constant; a
   change is detected via the cursor fingerprint and forces a safe resync. */
const SYNC_HORIZON = { pastDays: 90, futureDays: 545 };

function horizonWindow() {
  const U = globalThis.U;
  const today = U.today();
  return {
    past: globalThis.SyncDates.addDays(today, -SYNC_HORIZON.pastDays),
    future: globalThis.SyncDates.addDays(today, SYNC_HORIZON.futureDays),
    fingerprint: SYNC_HORIZON.pastDays + '/' + SYNC_HORIZON.futureDays
  };
}
function rfc3339Utc(ymd) { return ymd + 'T00:00:00Z'; }

/* is a provider event inside the horizon? (start/end are provider shapes) */
function inHorizon(start, end) {
  if (!start) return false;
  const D = globalThis.SyncDates;
  const dateOf = s => (s && (s.date || (s.dateTime || '').slice(0, 10))) || null;
  const sd = dateOf(start);
  const edIncl = end ? D.exclusiveEndToInclusive(dateOf(end)) : sd;   // provider exclusive → inclusive
  const hz = horizonWindow();
  if (sd && edIncl) return !(edIncl < hz.past || sd > hz.future);
  return true;                                   // recurring masters without parseable dates: keep
}

/* §17 error classes — thrown by adapters, classified by SyncCore */
function httpError(what, r) {
  const e = new Error(what + ' ' + r.status);
  const retryAfter = parseFloat(r.headers && (r.headers.get('retry-after') || ''));
  const anyErr = /** @type {any} */ (e);
  if (r.status === 401 || r.status === 403) { anyErr.code = 'auth'; anyErr.authState = r.status === 401 ? 'expired' : 'forbidden'; }
  else if (r.status === 429) { anyErr.code = 'rate'; anyErr.retryAfterSec = Number.isFinite(retryAfter) ? retryAfter : 60; }
  else if (r.status >= 500) anyErr.code = 'outage';
  else if (r.status === 404 || r.status === 410) anyErr.code = 'invalid-cursor';
  else anyErr.code = 'unknown';
  anyErr.status = r.status;
  return e;
}
async function safeJson(r) {
  try { return await r.json(); }
  catch (e) { const err = /** @type {any} */ (new Error('malformed provider payload (not JSON)')); err.code = 'malformed'; throw err; }
}

/* ================= provider adapters (translation only) ================= */

const GoogleAdapter = {
  provider: 'google',
  api: 'https://www.googleapis.com/calendar/v3',

  /* §6: the CalendarList is paginated — follow nextPageToken until the list
     is complete instead of assuming one response holds every calendar. */
  async listCalendars(t) {
    const out = [], seen = new Set();
    let pageToken;
    for (;;) {
      const q = new URLSearchParams({ minAccessRole: 'writer', maxResults: '250' });
      if (pageToken) q.set('pageToken', pageToken);
      const r = await t.fetch(`${this.api}/users/me/calendarList?` + q);
      if (!r.ok) throw httpError('google listCalendars', r);
      const j = await safeJson(r);
      for (const c of (j.items || [])) {
        if (!c || !c.id || seen.has(c.id)) continue;      // duplicate-safe merge across pages
        seen.add(c.id);
        out.push({
          remoteCalendarId: c.id,
          name: c.summary || c.id,
          color: c.backgroundColor || undefined,
          primary: !!c.primary,
          selected: c.selected !== false
        });
      }
      if (j.nextPageToken) { pageToken = j.nextPageToken; continue; }
      break;
    }
    return out;
  },

  /* §1: paginated incremental pull. Every page is fetched before the new
     syncToken is handed back — the caller persists the cursor only after the
     COMPLETE round, so an intermediate failure keeps the previous cursor. */
  async pull(t, remoteCalendarId, cursor) {
    const events = [], deleted = [];
    let malformed = 0;
    let pageToken, syncToken = cursor && cursor.syncToken;
    for (;;) {
      const q = new URLSearchParams({ maxResults: '250', showDeleted: 'true', singleEvents: 'false' });
      if (syncToken) q.set('syncToken', syncToken);
      if (pageToken) q.set('pageToken', pageToken);
      // §4 horizon bounds the FIRST (full) sync; incremental rounds return changes
      if (!syncToken && !pageToken) {
        q.set('timeMin', rfc3339Utc(Sync.horizon().past));
        q.set('timeMax', rfc3339Utc(Sync.horizon().future));
      }
      const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events?` + q);
      if (r.status === 410) return { reset: true, events: [], deleted: [], cursor: null };
      if (!r.ok) throw httpError('google pull', r);
      const j = await safeJson(r);
      for (const it of (j.items || [])) {
        if (!it || !it.id) { malformed++; continue; }      // §3: malformed — counted, skipped
        if (it.status === 'cancelled') { deleted.push(it.id); continue; }
        if (!inHorizon(it.start, it.end)) continue;        // §4: never import outside the horizon
        events.push(this.toLocal(it));
      }
      if (j.nextPageToken) { pageToken = j.nextPageToken; continue; }
      syncToken = j.nextSyncToken || syncToken;            // only after the last page
      break;
    }
    return { events, deleted, malformed, cursor: syncToken ? { syncToken } : null };
  },

  /* §8 identity-helper contract: these operate ONLY on RAW provider payloads
     (push responses). pull() output is already normalized — SyncCore reads
     remoteEventId/remoteVersion directly and must never call these. */
  versionOf(remote) { return remote.etag || String(remote.updated || ''); },
  remoteIdOf(remote) { return remote.id; },

  toLocal(it) {
    return {
      remoteEventId: it.id,
      remoteVersion: it.etag,
      title: it.summary || '',
      notes: it.description || '',
      location: it.location || '',
      recurrence: it.recurrence || null,
      recurringEventId: it.recurringEventId || null,
      originalStart: it.originalStart || null,
      start: it.start || {},
      end: it.end || {},
      status: it.status || 'confirmed'
    };
  },

  toRemote(ev) {
    const remote = { summary: ev.title || '', description: ev.notes || '', location: ev.location || '' };
    if (ev.start == null) {
      // §5: Solstice enddate INCLUSIVE → provider end EXCLUSIVE
      remote.start = { date: ev.date };
      remote.end = { date: SyncDates.inclusiveEndToExclusive(ev.enddate || ev.date) };
    } else {
      const tz = ev.tz || undefined;
      remote.start = { dateTime: SyncDates.toRfc3339(ev.date, ev.start, tz), timeZone: tz || undefined };
      const endDate = ev.enddate && ev.enddate > ev.date ? ev.enddate : ev.date;
      const endMin = (ev.enddate && ev.enddate > ev.date) ? ev.end : (ev.end % 1440 === 0 && ev.end > ev.start ? 0 : ev.end % 1440);
      remote.end = { dateTime: SyncDates.toRfc3339(endDate, endMin, tz), timeZone: tz || undefined };
    }
    const rows = SyncRecurrence.solsticeToGoogle(ev);
    if (rows) remote.recurrence = rows;
    return remote;
  },

  async pushCreate(t, remoteCalendarId, remoteEvent) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw httpError('google pushCreate', r);
    return safeJson(r);
  },
  async pushUpdate(t, remoteCalendarId, remoteEventId, remoteEvent) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw httpError('google pushUpdate', r);
    return safeJson(r);
  },
  async pushDelete(t, remoteCalendarId, remoteEventId) {
    const r = await t.fetch(`${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'DELETE' });
    if (!r.ok && r.status !== 410 && r.status !== 404) throw httpError('google pushDelete', r);
  }
};

const MicrosoftAdapter = {
  provider: 'microsoft',
  api: 'https://graph.microsoft.com/v1.0/me',

  /* §22: the calendar collection is paginated — follow @odata.nextLink
     until exhausted, merging duplicate-safe by id. */
  async listCalendars(t) {
    const out = [], seen = new Set();
    let url = `${this.api}/calendars?$select=id,name,color,isDefaultCalendar&$top=100`;
    for (;;) {
      const r = await t.fetch(url);
      if (!r.ok) throw httpError('ms listCalendars', r);
      const j = await safeJson(r);
      for (const c of (j.value || [])) {
        if (!c || !c.id || seen.has(c.id)) continue;
        seen.add(c.id);
        out.push({
          remoteCalendarId: c.id,
          name: c.name || c.id,
          color: c.color && c.color !== 'auto' ? c.color : undefined,
          primary: !!c.isDefaultCalendar,
          selected: true
        });
      }
      if (j['@odata.nextLink']) { url = j['@odata.nextLink']; continue; }
      break;
    }
    return out;
  },

  /* §3: Graph delta contract. The initial round uses a BOUNDED calendarView
     window (§4 horizon), follows @odata.nextLink until @odata.deltaLink, and
     returns the deltaLink only after the entire round succeeds — any page
     failure throws, so the caller keeps the previous stable link. */
  async pull(t, remoteCalendarId, cursor) {
    const events = [], deleted = [];
    let malformed = 0;
    let url = cursor && cursor.deltaLink;
    if (!url) {
      const base = remoteCalendarId === 'primary' ? `${this.api}/calendarView/delta`
        : `${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/calendarView/delta`;
      /* §1: the documented initial delta request shape is
         calendarView/delta + startDateTime + endDateTime. Delta endpoints
         do not accept $select/$top the way list endpoints do — sending
         unsupported query parameters risks 400s and contract drift, so the
         adapter sends ONLY the documented window parameters. */
      url = base + '?startDateTime=' + rfc3339Utc(Sync.horizon().past) +
        '&endDateTime=' + rfc3339Utc(Sync.horizon().future);
    }
    for (;;) {
      const r = await t.fetch(url.startsWith('http') ? url : 'https://graph.microsoft.com/v1.0' + url);
      if (!r.ok) throw httpError('ms pull', r);
      const j = await safeJson(r);
      for (const it of (j.value || [])) {
        if (!it || !it.id) { malformed++; continue; }
        if (it['@removed']) { deleted.push(it.id); continue; }
        // A cancelled detached occurrence still carries seriesMasterId +
        // originalStart and must reach the recurrence core so it can become
        // an EXDATE on the master. Only standalone/master cancellations are
        // ordinary remote deletions here.
        if (it.isCancelled && !it.seriesMasterId) { deleted.push(it.id); continue; }
        if (!inHorizon(it.start, it.end)) continue;
        events.push(this.toLocal(it));
      }
      if (j['@odata.nextLink']) { url = j['@odata.nextLink']; continue; }   // follow pages verbatim — no extra params
      if (j['@odata.deltaLink']) return { events, deleted, malformed, cursor: { deltaLink: j['@odata.deltaLink'] } };
      return { events, deleted, malformed, cursor: (cursor && cursor.deltaLink) ? { deltaLink: cursor.deltaLink } : null };
    }
  },

  /* §8 identity-helper contract: RAW provider payloads only (see Google). */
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
      // Graph exposes originalStart as a DateTimeOffset string, while the
      // shared recurrence core consumes provider-neutral date/dateTime fields.
      originalStart: typeof it.originalStart === 'string'
        ? { dateTime: it.originalStart }
        : (it.originalStart || null),
      isAllDay: !!it.isAllDay,                              // §3: carried through explicitly
      start: it.start || {},
      end: it.end || {},
      status: it.isCancelled ? 'cancelled' : 'confirmed'
    };
  },

  toRemote(ev) {
    const remote = { subject: ev.title || '', location: { displayName: ev.location || '' } };
    if (ev.start == null) {
      // §5: exclusive end on export; Graph all-day instants are UTC-normalized
      // §4: genuine Graph all-day marker; midnight boundaries UTC-normalized;
      // provider end stays EXCLUSIVE while Solstice enddate stays INCLUSIVE
      remote.isAllDay = true;
      remote.start = { dateTime: ev.date + 'T00:00:00.000', timeZone: 'UTC' };
      remote.end = { dateTime: SyncDates.inclusiveEndToExclusive(ev.enddate || ev.date) + 'T00:00:00.000', timeZone: 'UTC' };
    } else {
      const tz = ev.tz || 'UTC';
      remote.start = { dateTime: SyncDates.toRfc3339(ev.date, ev.start, tz).slice(0, 19), timeZone: tz };
      const endDate = ev.enddate && ev.enddate > ev.date ? ev.enddate : ev.date;
      const endMin = (ev.enddate && ev.enddate > ev.date) ? ev.end : (ev.end % 1440 === 0 && ev.end > ev.start ? 0 : ev.end % 1440);
      remote.end = { dateTime: SyncDates.toRfc3339(endDate, endMin, tz).slice(0, 19), timeZone: tz };
    }
    const g = SyncRecurrence.solsticeToGraph(ev);
    if (g) remote.recurrence = g;
    return remote;
  },

  async pushCreate(t, remoteCalendarId, remoteEvent) {
    const base = remoteCalendarId === 'primary' ? `${this.api}/events`
      : `${this.api}/calendars/${encodeURIComponent(remoteCalendarId)}/events`;
    const r = await t.fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw httpError('ms pushCreate', r);
    return safeJson(r);
  },
  async pushUpdate(t, remoteCalendarId, remoteEventId, remoteEvent) {
    const r = await t.fetch(`${this.api}/events/${encodeURIComponent(remoteEventId)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(remoteEvent) });
    if (!r.ok) throw httpError('ms pushUpdate', r);
    return safeJson(r);
  },
  async pushDelete(t, remoteCalendarId, remoteEventId) {
    const r = await t.fetch(`${this.api}/events/${encodeURIComponent(remoteEventId)}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404 && r.status !== 410) throw httpError('ms pushDelete', r);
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

  /* app.js wraps Store event methods to enqueue local edits. Sync also calls
     those methods while adopting provider state; mark those writes so a pull
     cannot echo back into the provider as a new local mutation. */
  let syncMutationDepth = 0;
  function mutateStore(fn) {
    syncMutationDepth++;
    try { return fn(); }
    finally { syncMutationDepth--; }
  }
  const shouldQueueLocalMutation = () => syncMutationDepth === 0;

  /* Provider credentials belong to js/credentials.js — the one session-scoped
     vault OAuth also writes to — and are sent ONLY to the connected provider as
     a Bearer header. This layer used to keep its OWN raw copy in localStorage
     under 'solstice.syncToken.<provider>' with no expiry metadata, so an expired
     token was replayed on every sync attempt until the user manually
     disconnected. One vault, and a credential that is known to be dead is never
     sent at all. */
  const credVault = () => (typeof Cred !== 'undefined' && Cred) ? Cred : null;
  function savedTransport(provider) {
    const vault = credVault();
    if (!vault) return null;
    const rec = vault.get(provider);
    if (!rec || !rec.token) return null;
    if (rec.expiresAt && Date.now() >= rec.expiresAt) return null;
    return { fetch: (url, opts) => globalThis.fetch(url, Object.assign({}, opts, {
      headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + rec.token })
    })) };
  }
  function transportFor(provider, transport) {
    return transport || savedTransport(provider) || { fetch: globalThis.fetch.bind(globalThis) };
  }

  /* deterministic local-change detection: compare a signature of the
     user-editable fields against the one recorded at the last successful
     sync — immune to clock resolution and equal-millisecond ties */
  function stableOverrides(overrides) {
    return Object.keys(overrides || {}).sort().map(slot => {
      const patch = overrides[slot] || {};
      return [slot, Object.keys(patch).sort().map(key => [key, patch[key]])];
    });
  }

  function localSignature(ev) {
    return JSON.stringify([ev.title, ev.location, ev.notes, ev.date, ev.start,
      ev.end, ev.enddate, ev.tz, ev.exdates, ev.rdates, ev.recur,
      stableOverrides(ev.overrides)]);
  }

  const connKey  = p => `conn:${p}`;
  const validRemoteId = r => typeof r === 'string' && r.length > 0 && r !== 'undefined' && r !== 'null';
  const mapKey   = (p, c, r) => {
    if (!p || !c || !validRemoteId(r)) {
      const e = /** @type {any} */ (new Error('invalid mapping identity: ' + p + '/' + c + '/' + r));
      e.code = 'malformed';
      throw e;
    }
    return `map:${p}:${c}:${r}`;
  };
  const localKey = (p, l) => `mapl:${p}:${l}`;
  const qPrefix  = 'q:';
  const cflKey   = (p, c, r) => `conflict:${p}:${c}:${r}`;

  const mapOf = (p, c, r) => S().getSyncRow(mapKey(p, c, r));

  function setMap(p, c, r, row) {
    row.provider = p; row.remoteCalendarId = c; row.remoteEventId = r;
    S().setSyncRow(mapKey(p, c, r), row);
    S().setSyncRow(localKey(p, row.localId), { provider: p, remoteCalendarId: c, remoteEventId: r });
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
    if (opts.token && credVault()) credVault().put(provider, { token: opts.token, expiresAt: null });
    const calendars = await adapter.listCalendars(t);
    const existing = S().getSyncRow(connKey(provider));
    const sel = (existing && existing.calendars) || {};
    S().setSyncRow(connKey(provider), {
      connected: true,
      connectedAt: Date.now(),
      accountLabel: opts.accountLabel || '',
      calendars: Object.fromEntries(calendars.map(c =>
        [c.remoteCalendarId, {
          name: c.name,
          selected: sel[c.remoteCalendarId] ? sel[c.remoteCalendarId].selected : c.primary,
          localCalId: sel[c.remoteCalendarId] && sel[c.remoteCalendarId].localCalId || null
        }]))
    });
    const conn = S().getSyncRow(connKey(provider));
    for (const c of calendars) {
      if (conn.calendars[c.remoteCalendarId] && conn.calendars[c.remoteCalendarId].selected) {
        ensureLocalCalendar(provider, c.remoteCalendarId);
      }
    }
    return calendars;
  }

  function disconnect(provider) {
    // Clears the session credential and any legacy persistent copy of it.
    if (credVault()) credVault().clear(provider);
    const conn = S().getSyncRow(connKey(provider));
    if (conn) {
      S().setSyncRow(connKey(provider), {
        ...conn, connected: false, disconnectedAt: Date.now()
      });
    }
    // keep maps + calendar metadata: local data stays and reconnect reuses the
    // same local calendar rather than creating duplicate provider calendars.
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
    else cals[remoteCalendarId] = { name: remoteCalendarId, selected: !!selected, localCalId: null };
    S().setSyncRow(connKey(provider), { ...conn, calendars: cals });
    if (selected) ensureLocalCalendar(provider, remoteCalendarId);
  }

  /* ---------- local model conversion ---------- */

  function applyRemoteToLocal(remoteRow) {
    const patch = { title: remoteRow.title, notes: remoteRow.notes, location: remoteRow.location };
    const st = remoteRow.start || {}, en = remoteRow.end || {};
    const D = globalThis.SyncDates;
    /* §3: a Graph all-day event becomes a GENUINE Solstice all-day event —
       never a midnight timed event. Graph all-day rows carry isAllDay with
       UTC-midnight {dateTime,timeZone:UTC} boundaries; derive the dates. */
    if (remoteRow.isAllDay && st.dateTime) {
      patch.date = String(st.dateTime).slice(0, 10);
      patch.start = null; patch.end = null;
      patch.enddate = D.exclusiveEndToInclusive(String(en.dateTime || st.dateTime).slice(0, 10));
      patch.tz = undefined;
      return patch;
    }
    if (st.date) {                                          // §5 all-day: exclusive end → inclusive enddate
      patch.date = st.date; patch.start = null; patch.end = null;
      patch.enddate = D.exclusiveEndToInclusive(en.date || st.date);
      patch.tz = undefined;
    } else {                                                // §6 timed: instant-based, DST-correct
      const f = D.timedToLocalFields(st.dateTime, en.dateTime || st.dateTime, st.timeZone);
      if (!f) { const e = /** @type {any} */ (new Error('malformed provider datetime')); e.code = 'malformed'; throw e; }
      Object.assign(patch, f);
    }
    return patch;
  }

  /* §9: exceptions on a recurring series → Solstice overrides/exdates on the
     master's local event. Deleted occurrences become exdates; edited ones
     become overrides keyed by the ORIGINAL slot date. */
  function applySeriesException(remoteRow, masterMap) {
    const masterEv = masterMap && masterMap.localId ? S().findEvent(masterMap.localId) : null;
    if (!masterEv) return { applied: false };
    const origDate = remoteRow.originalStart && (remoteRow.originalStart.date ||
      (remoteRow.originalStart.dateTime || '').slice(0, 10));
    if (!origDate) return { applied: false };
    if (remoteRow.status === 'cancelled') {
      if (!masterEv.exdates) masterEv.exdates = [];
      if (!masterEv.exdates.includes(origDate)) {
        mutateStore(() => S().updateEvent(masterEv.id, { exdates: [...masterEv.exdates, origDate] }));
      }
      return { applied: true, exdate: origDate };
    }
    const patch = applyRemoteToLocal(remoteRow);
    const overrides = { ...(masterEv.overrides || {}) };
    // The override KEY identifies the original recurrence slot. patch.date is
    // the occurrence's current destination and must survive cross-day moves.
    overrides[origDate] = { ...(overrides[origDate] || {}), ...patch };
    mutateStore(() => S().updateEvent(masterEv.id, { overrides }));
    return { applied: true, override: origDate };
  }

  /* classify a provider row: series master / exception / standalone (§9) */
  function classifyRemote(provider, remoteRow) {
    const raw = remoteRow;
    if (provider === 'google') return SyncRecurrence.googleMasterToSolstice(raw);
    // Microsoft: seriesMasterId set → exception; own recurrence → master
    if (remoteRow.recurringEventId) {
      const orig = remoteRow.originalStart && (remoteRow.originalStart.dateTime || remoteRow.originalStart.date);
      return { kind: 'exception', originalDate: orig ? String(orig).slice(0, 10) : null };
    }
    if (remoteRow.recurrence) {
      const res = SyncRecurrence.graphToSolstice(remoteRow.recurrence[0]);
      if (res.providerOwned) return { kind: 'master', providerOwned: true, reason: res.reason, raw: remoteRow.recurrence };
      return { kind: 'master', recur: res.recur };
    }
    return { kind: 'standalone', recur: null };
  }

  /* ---- §16 health + §17 error classes + §18 backoff ---- */
  const healthKey = (p, c) => 'health:' + p + ':' + c;
  function noteHealth(p, c, patch) {
    const h = S().getSyncRow(healthKey(p, c)) || { consecutiveFailures: 0 };
    const next = { ...h, ...patch, lastAttemptAt: Date.now() };
    if (patch.lastErrorKind) {
      next.consecutiveFailures = (h.consecutiveFailures || 0) + 1;
      next.lastErrorAt = Date.now();
      if (patch.lastErrorKind === 'auth') next.authState = patch.authState || 'expired';
    }
    if (patch.lastSuccessAt) { next.consecutiveFailures = 0; next.authState = 'ok'; }
    S().setSyncRow(healthKey(p, c), next);
    return next;
  }
  function classifyError(e) {
    if (e && e.code) return e.code;
    const msg = String(e && (e.message || e));
    if (/fetch|network|ECONN|internet/i.test(msg)) return 'offline';
    return 'unknown';
  }
  function backoffSeconds(e, consecutiveFailures) {
    if (e && e.code === 'rate' && e.retryAfterSec) return Math.min(3600, e.retryAfterSec);
    const base = Math.min(1800, 30 * Math.pow(2, Math.max(0, consecutiveFailures - 1)));   // 30s → 30min cap
    return base;
  }

  /* ---- §19 single-owner sync across tabs ---- */
  const syncLease = { owners: new Map(), tabId: (globalThis.Store && globalThis.Store.persistenceStatus ? globalThis.Store.persistenceStatus().tabId : 'tab-' + Math.random().toString(36).slice(2, 10)) };
  let syncBc = null;
  function initSyncLease() {
    try { syncBc = new BroadcastChannel('solstice-sync'); } catch (e) { syncBc = null; }
    if (!syncBc) return;
    syncBc.addEventListener('message', e => {
      const m = e && e.data;
      if (!m || m.type !== 'sync-lease') return;
      if (m.kind === 'claim' && m.owner !== syncLease.tabId) syncLease.owners.set(m.owner, Date.now());
      if (m.kind === 'heartbeat' && m.owner !== syncLease.tabId) syncLease.owners.set(m.owner, Date.now());
      if (m.kind === 'release') syncLease.owners.delete(m.owner);
    });
    const leaseIv = setInterval(() => {
      const now = Date.now();
      for (const [owner, ts] of [...syncLease.owners.entries()]) {
        if (now - ts > 30000) syncLease.owners.delete(owner);
      }
    }, 10000);
    if (leaseIv.unref) leaseIv.unref();
  }
  function isSyncLeader() {
    const mine = syncLease.tabId;
    for (const owner of syncLease.owners.keys()) if (owner < mine) return false;
    return true;
  }
  async function claimSyncLease(provider, fn) {
    if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
      return await new Promise(res => {
        navigator.locks.request('solstice-sync-' + provider, { ifAvailable: true }, lock => {
          if (!lock) { res(false); return; }
          return fn().then(() => res(true)).catch(err => { console.error('sync lease run', err); res(true); });
        }).catch(() => res(false));
      });
    }
    if (!isSyncLeader()) return false;                     // another tab owns provider sync
    try { await fn(); return true; }
    catch (e) { console.error('sync lease run', e); return true; }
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

  function recordConflict(p, c, r, localEv, remoteRow, opts = {}) {
    let remote = null;
    if (remoteRow) {
      const cls = classifyRemote(p, remoteRow);
      remote = {
        ...JSON.parse(JSON.stringify(remoteRow)),
        remoteEventId: r,
        remoteVersion: remoteRow.remoteVersion,
        recur: cls.recur,
        exdates: cls.exdates,
        kind: cls.kind,
        providerOwned: cls.providerOwned || false
      };
    }
    S().setSyncRow(cflKey(p, c, r), {
      provider: p, remoteCalendarId: c, remoteEventId: r,
      local: localEv ? { id: localEv.id, title: localEv.title, date: localEv.date,
        start: localEv.start, end: localEv.end, enddate: localEv.enddate,
        calId: localEv.calId, updated: localEv.updated } : null,
      remote,
      remoteDeleted: !!opts.remoteDeleted,
      remoteUnavailable: !remoteRow && !opts.remoteDeleted,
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
        const remote = await adapter.pushUpdate(t, remoteCalendarId, remoteEventId, adapter.toRemote(ev));
        const version = adapter.versionOf(remote);
        if (version) {
          m.remoteVersion = version;
          m.lastSyncedVersion = version;
        } else {
          m.lastSyncedVersion = m.remoteVersion;
        }
        m.localSig = localSignature(ev);
        m.syncStatus = 'synced';
        m.lastSyncedAt = Date.now();
        setMap(provider, remoteCalendarId, remoteEventId, m);
      }
    } else if (choice === 'remote') {
      if (cfl.remoteDeleted) {
        if (m && m.localId) {
          const ev = S().findEvent(m.localId);
          if (ev) mutateStore(() => S().removeEvent(m.localId));
          S().delSyncRow(localKey(provider, m.localId));
        }
        S().delSyncRow(mapKey(provider, remoteCalendarId, remoteEventId));
      } else if (cfl.remote) {
        let priorCalId = null;
        if (m && m.localId) {
          const ev = S().findEvent(m.localId);
          priorCalId = ev && ev.calId;
          if (ev) mutateStore(() => S().removeEvent(m.localId));
        }
        const adopted = createLocalFromRemote(provider, remoteCalendarId, cfl.remote);
        if (adopted && priorCalId && S().calById(priorCalId)) {
          mutateStore(() => S().updateEvent(adopted.id, { calId: priorCalId }));
        }
      } else {
        // A stale push detected that the provider changed, but no current
        // provider snapshot is available yet. Do not pretend that choosing
        // "remote" resolved anything; the next pull must supply the value.
        return false;
      }
    }
    S().delSyncRow(cflKey(provider, remoteCalendarId, remoteEventId));
    return true;
  }

  function ensureLocalCalendar(p, c) {
    const conn = S().getSyncRow(connKey(p));
    const state = conn && conn.calendars && conn.calendars[c];
    if (!state) return (S().cals()[0] && S().cals()[0].id) || null;

    if (state.localCalId && S().calById(state.localCalId)) return state.localCalId;

    // Recover the mapping from any surviving remote event before creating a
    // new calendar. This keeps reconnects duplicate-free even after older
    // connection metadata has been lost.
    for (const [k, row] of Object.entries(S().allSyncRows())) {
      if (!k.startsWith('map:') || k.startsWith('mapl:')) continue;
      if (!row || row.provider !== p || row.remoteCalendarId !== c || !row.localId) continue;
      const ev = S().findEvent(row.localId);
      if (ev && ev.calId && S().calById(ev.calId)) {
        const calendars = { ...(conn.calendars || {}), [c]: { ...state, localCalId: ev.calId } };
        S().setSyncRow(connKey(p), { ...conn, calendars });
        return ev.calId;
      }
    }

    const label = p === 'google' ? 'Google' : p === 'microsoft' ? 'Outlook'
      : String(p || 'Remote').replace(/^./, x => x.toUpperCase());
    const colors = S().COLORS || [];
    const color = colors.length ? colors[S().cals().length % colors.length].h : '#4263eb';
    const local = S().addCal(`${label} · ${state.name || c}`, color);
    const calendars = { ...(conn.calendars || {}), [c]: { ...state, localCalId: local.id } };
    S().setSyncRow(connKey(p), { ...conn, calendars });
    return local.id;
  }

  function createLocalFromRemote(p, c, remoteRow) {
    const localCalId = ensureLocalCalendar(p, c);
    /* §36 mapping repair: a quarantined malformed mapping may have preserved
       a local event for this calendar — ADOPT it into the new mapping rather
       than duplicating. */
    for (const [k, q] of Object.entries(S().allSyncRows())) {
      if (!k.startsWith('maprepair:')) continue;
      const entry = (q.adopted || []).find(x => x.provider === p && x.remoteCalendarId === c && S().findEvent(x.localId));
      if (entry) {
        S().delSyncRow(k);
        const localEv = S().findEvent(entry.localId);
        const patch = applyRemoteToLocal(remoteRow);
        if (!localEv.calId || !S().calById(localEv.calId)) patch.calId = localCalId;
        if (remoteRow.recur) patch.recur = remoteRow.recur;
        if (remoteRow.exdates && remoteRow.exdates.length) patch.exdates = remoteRow.exdates;
        mutateStore(() => S().updateEvent(localEv.id, patch));
        setMap(p, c, remoteRow.remoteEventId, {
          localId: localEv.id, remoteVersion: remoteRow.remoteVersion,
          lastSyncedVersion: remoteRow.remoteVersion,
          localSig: localSignature(S().findEvent(localEv.id)),
          ownership: 'remote', syncStatus: 'synced', lastSyncedAt: Date.now()
        });
        return localEv;
      }
    }
    /* §2 full-resync dedupe: a mapping for this remote id may already exist
       (reset cursor, changed horizon) — adopt the EXISTING local event. */
    const existing = mapOf(p, c, remoteRow.remoteEventId);
    if (existing && existing.localId && S().findEvent(existing.localId)) {
      const localEv = S().findEvent(existing.localId);
      const patch = applyRemoteToLocal(remoteRow);
      if (!localEv.calId || !S().calById(localEv.calId)) patch.calId = localCalId;
      if (remoteRow.recur !== undefined) patch.recur = remoteRow.recur;
      if (remoteRow.exdates) patch.exdates = remoteRow.exdates;
      if (localSignature(localEv) === existing.localSig) mutateStore(() => S().updateEvent(localEv.id, patch));
      existing.remoteVersion = remoteRow.remoteVersion;
      existing.lastSyncedVersion = remoteRow.remoteVersion;
      existing.lastSyncedAt = Date.now();
      existing.syncStatus = 'synced';
      setMap(p, c, remoteRow.remoteEventId, existing);
      return localEv;
    }
    const patch = applyRemoteToLocal(remoteRow);
    patch.calId = localCalId;
    if (remoteRow.recur) patch.recur = remoteRow.recur;
    if (remoteRow.exdates && remoteRow.exdates.length) patch.exdates = remoteRow.exdates;
    const ev = mutateStore(() => S().addEvent(patch));
    setMap(p, c, remoteRow.remoteEventId, {
      localId: ev.id, remoteVersion: remoteRow.remoteVersion,
      lastSyncedVersion: remoteRow.remoteVersion,
      localSig: localSignature(S().findEvent(ev.id)),
      providerOwned: remoteRow.providerOwned || false,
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

    /* 0. §35: never build on legacy malformed mappings */
    const quarantined = quarantineMalformedMaps();
    const report = { pulled: 0, pushed: 0, deleted: 0, conflicts: 0, queued: 0, errors: 0, quarantined };

    /* 1. flush the offline queue first — local mutations reach the provider
          before we pull, so our own edits don't echo back as conflicts */
    try {
      report.queued = await flushQueue(provider, t);
      report.pushed += report.queued;
    } catch (e) {
      const cls = classifyError(e);
      const h = noteHealth(provider, remoteCalendarId, { lastErrorKind: cls });
      report.backoffSec = backoffSeconds(e, h.consecutiveFailures);
      report.error = cls;
      return report;                                       // queue preserved; pull skipped this round
    }

    /* 2. pull incremental changes. The cursor persists ONLY after the whole
          round succeeds — the adapters throw on any page failure. */
    let cursor = S().getSyncRow(`cursor:${provider}:${remoteCalendarId}`) || null;
    /* §4: a horizon change invalidates every cursor → safe full resync */
    if (cursor && cursor.hz && cursor.hz !== horizonWindow().fingerprint) cursor = null;
    let res;
    try {
      res = await adapter.pull(t, remoteCalendarId, cursor);
      noteHealth(provider, remoteCalendarId, { lastSuccessAt: Date.now() });
    } catch (e) {
      const cls = classifyError(e);
      const h = noteHealth(provider, remoteCalendarId, { lastErrorKind: cls, authState: e && e.authState });
      report.backoffSec = backoffSeconds(e, h.consecutiveFailures);
      report.error = cls;
      return report;                                       // previous cursor retained
    }
    if (res.reset) {
      /* §2: sync token / delta link expired → discard the invalid cursor and
         perform the clean full resynchronization NOW. Mappings make this a
         no-duplicate operation; unresolved local changes stay queued. */
      cursor = null;
      res = await adapter.pull(t, remoteCalendarId, null);
      if (res.reset) res = { events: [], deleted: [], cursor: null };   // provider keeps resetting — give up this round
    }

    /* 3. apply pulled rows: masters, standalone events and §9 exceptions.
       §1/§2: pull() already normalized these rows — SyncCore consumes the
       COMMON REMOTE MODEL (remoteEventId / remoteVersion) directly. Rows
       with missing identity are malformed: isolated, health-noted, skipped. */
    report.malformed = res.malformed || 0;
    report.errors += report.malformed;
    for (const remoteRow of (res.events || [])) {
      const r = remoteRow.remoteEventId;
      const version = remoteRow.remoteVersion;
      if (!provider || !remoteCalendarId || !r) {
        noteHealth(provider, remoteCalendarId, { lastErrorKind: 'malformed' });
        report.errors++;
        continue;                                        // never map under undefined/null/''
      }
      const cls = classifyRemote(provider, remoteRow);

      /* §9 exceptions attach to the MASTER's local event */
      if (cls.kind === 'exception') {
        const masterMap = mapOf(provider, remoteCalendarId, remoteRow.recurringEventId);
        const out = applySeriesException({ ...remoteRow, status: remoteRow.status }, masterMap);
        if (out.applied) report.pulled++;
        const m = masterMap;
        if (m && out.applied) {
          const masterEv = m.localId ? S().findEvent(m.localId) : null;
          if (masterEv) m.localSig = localSignature(masterEv);
          // The exception has its own provider version/identity. Never replace
          // the master map's remoteVersion with an exception version.
          m.lastSyncedAt = Date.now();
          m.syncStatus = 'synced';
          setMap(provider, remoteCalendarId, remoteRow.recurringEventId, m);
        }
        continue;
      }

      const m = mapOf(provider, remoteCalendarId, r);
      const localEv = m && m.localId ? S().findEvent(m.localId) : null;
      const localChanged = localEv && localSignature(localEv) !== m.localSig;

      if (!m || m.syncStatus === 'detached') {
        createLocalFromRemote(provider, remoteCalendarId, { ...remoteRow, remoteEventId: r, remoteVersion: version, recur: cls.recur, exdates: cls.exdates, kind: cls.kind });
        report.pulled++;
        continue;
      }
      const remoteChanged = version !== m.remoteVersion || (cursor == null && res.reset);
      if (remoteChanged) {
        if (localChanged) {
          recordConflict(provider, remoteCalendarId, r, localEv, { ...remoteRow, remoteVersion: version });
          report.conflicts++;
        } else if (localEv) {
          const patch = applyRemoteToLocal(remoteRow);
          if (cls.recur !== undefined) patch.recur = cls.recur;          // master: adopt series rules
          if (cls.exdates) patch.exdates = cls.exdates;
          if (cls.providerOwned) { m.providerOwned = true; m.rawRecurrence = remoteRow.recurrence || null; }
          mutateStore(() => S().updateEvent(localEv.id, patch));
          m.remoteVersion = version; m.lastSyncedVersion = version; m.lastSyncedAt = Date.now();
          m.localSig = localSignature(S().findEvent(localEv.id));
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
      if (localChanged) {
        recordConflict(provider, remoteCalendarId, r, localEv, null, { remoteDeleted: true });
        report.conflicts++;
      }
      else {
        if (localEv) { mutateStore(() => S().removeEvent(localEv.id)); report.deleted++; }
        S().delSyncRow(mapKey(provider, remoteCalendarId, r));
        if (m.localId) S().delSyncRow(localKey(provider, m.localId));
      }
    }

    /* §4: cursor carries the horizon fingerprint so a horizon change forces resync */
    if (res.cursor) S().setSyncRow(`cursor:${provider}:${remoteCalendarId}`, { ...res.cursor, hz: horizonWindow().fingerprint });
    else if (res.reset) S().delSyncRow(`cursor:${provider}:${remoteCalendarId}`);
    return report;
  }

  /* push one queued op; verify the remote hasn't moved under us first (§19) */
  async function pushOne(op, t, adapter) {
    const m = op.remoteEventId && mapOf(op.provider, op.remoteCalendarId, op.remoteEventId);
    if (op.kind === 'create') {
      const ev = S().findEvent(op.localId);
      if (!ev) return 'drop';                            // local row vanished
      const remote = await adapter.pushCreate(t, op.remoteCalendarId, adapter.toRemote(ev));
      const newRemoteId = adapter.remoteIdOf(remote);
      if (!newRemoteId) { const e = /** @type {any} */ (new Error('provider create returned no remote id')); e.code = 'malformed'; throw e; }
      setMap(op.provider, op.remoteCalendarId, newRemoteId, {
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
      if (ev) mutateStore(() => S().removeEvent(m.localId));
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
      if (!rev && kind !== 'delete') {
        const ev = S().findEvent(localId);
        if (!ev) continue;
        const target = Object.entries(status.calendars)
          .find(([, info]) => info && info.selected && info.localCalId === ev.calId);
        if (!target) continue; // local-only calendar, or provider calendar not selected
        const remoteCalendarId = target[0];
        enqueue({ provider: p, remoteCalendarId, remoteEventId: null, localId, kind: 'create' });
        try { return await flushQueue(p, t); } catch (e) { return 0; }
      }
    }
    return 0;
  }

  initSyncLease();                       // §19: single-owner lease bus
  /* §21: human-readable conflict diff — never raw JSON */
  function formatConflict(c) {
    const U = globalThis.U, D = globalThis.SyncDates;
    const localTime = c.local ? (c.local.start == null
      ? 'all day ' + c.local.date + (c.local.enddate && c.local.enddate > c.local.date ? ' – ' + c.local.enddate : '')
      : U.fmtDayShort(c.local.date) + ' ' + U.fmtTimeShort(c.local.start) + '–' + U.fmtTimeShort(c.local.end)) : null;
    const remoteTime = c.remote ? (() => {
      const rs = c.remote.start || {}, re = c.remote.end || {};
      if (rs.date) return 'all day ' + rs.date + (re.date && re.date !== rs.date ? ' – ' + D.exclusiveEndToInclusive(re.date) : '');
      const f = D.timedToLocalFields(rs.dateTime, re.dateTime || rs.dateTime, rs.timeZone);
      return f ? U.fmtDayShort(f.date) + ' ' + U.fmtTimeShort(f.start) + '–' + U.fmtTimeShort(f.end) : '(unreadable time)';
    })() : null;
    const lines = [];
    lines.push('Time');
    lines.push('  Local:  ' + (localTime || '(deleted here)'));
    const remoteLabel = remoteTime || (c.remoteDeleted ? '(deleted remotely)'
      : c.remoteUnavailable ? '(changed remotely — refresh required)' : '(unavailable)');
    lines.push('  ' + (PROVIDER_LABELS[c.provider] || c.provider) + ': ' + remoteLabel);
    lines.push('Title' + (c.local && c.remote && c.local.title !== c.remote.title ? '' : ' (unchanged)'));
    lines.push('  Local:  ' + ((c.local && c.local.title) || '(none)'));
    lines.push('  ' + (PROVIDER_LABELS[c.provider] || c.provider) + ': ' + ((c.remote && c.remote.title) || '(none)'));
    return lines.join('\n');
  }
  const PROVIDER_LABELS = { google: 'Google', microsoft: 'Outlook' };

  initSyncLease();                       // §19: single-owner lease bus
  /* §26: external-calendar freshness — the scheduler's availability input is
     only as trustworthy as the last successful sync. Conservative states:
     current (<2h) / delayed (<24h) / stale (>=24h) / disconnected. */
  function freshness(provider, remoteCalendarId) {
    const conn = S().getSyncRow(connKey(provider));
    if (!conn || !conn.connected) return { provider, state: 'disconnected' };
    const h = S().getSyncRow('health:' + provider + ':' + remoteCalendarId);
    if (!h || !h.lastSuccessAt) return { provider, state: 'stale', detail: 'never synced' };
    if (h.authState && h.authState !== 'ok') return { provider, state: 'stale', detail: 'authentication ' + h.authState };
    const age = Date.now() - h.lastSuccessAt;
    if (age < 2 * 3600000) return { provider, state: 'current', lastSuccessAt: h.lastSuccessAt };
    if (age < 24 * 3600000) return { provider, state: 'delayed', lastSuccessAt: h.lastSuccessAt };
    return { provider, state: 'stale', lastSuccessAt: h.lastSuccessAt };
  }

  function worstFreshness() {
    let worst = null;
    for (const st of getStatus()) {
      if (!st.connected) continue;
      for (const calId of Object.keys(st.calendars)) {
        if (st.calendars[calId].selected === false) continue;
        const f = freshness(st.provider, calId);
        if (!worst || f.state === 'stale' || (f.state === 'delayed' && worst.state !== 'stale')) worst = f;
      }
    }
    return worst;
  }

  /* §34: remote-map integrity diagnostic. Healthy: undefinedRemoteIds = 0,
     duplicateMappingKeys = 0, orphanMaps = 0. */
  function mapDiagnostics() {
    const rows = S().allSyncRows();
    const mapRows = Object.keys(rows).filter(k => k.startsWith('map:') && !k.startsWith('mapl:'));
    const active = mapRows.filter(k => rows[k] && rows[k].syncStatus !== 'quarantined');
    const quarantinedMaps = mapRows.length - active.length;
    const undefinedRemoteIds = active.filter(k => /:(undefined|null)?$/.test(k) || /:(undefined|null)$/.test(k)).length;
    const reverseRows = Object.keys(rows).filter(k => k.startsWith('mapl:'));
    const orphanMaps = active.filter(k => {
      const m = rows[k];
      return !m || !m.localId || !S().findEvent(m.localId);
    }).length;
    const brokenReverseMaps = reverseRows.filter(k => {
      const v = rows[k];
      if (!v || !v.remoteEventId || v.remoteEventId === 'undefined' || v.remoteEventId === 'null') return true;
      // resolve by key structure when the row predates the provider field
      const fromKey = k.startsWith('mapl:') ? k.slice(5).split(':')[0] : v.provider;
      const prov = v.provider || fromKey;
      return !rows['map:' + prov + ':' + v.remoteCalendarId + ':' + v.remoteEventId];
    }).length;
    const localMultiMap = {};
    for (const k of mapRows) {
      const m = rows[k];
      if (m && m.localId) localMultiMap[m.localId] = (localMultiMap[m.localId] || 0) + 1;
    }
    const localEventsWithMultipleMaps = Object.values(localMultiMap).filter(n => n > 1).length;
    return {
      remoteMappingsTotal: mapRows.length,
      quarantinedMaps,
      undefinedRemoteIds,
      orphanMaps,
      brokenReverseMaps,
      localEventsWithMultipleMaps,
      healthy: undefinedRemoteIds === 0 && orphanMaps === 0 && brokenReverseMaps === 0
    };
  }

  /* §35/§36: mappings created by older builds may carry undefined/null remote
     ids. They are NEVER trusted: quarantined (detached, not deleted — local
     edits are preserved), reverse links dropped, and the provider cursor for
     that calendar is removed so the next sync performs a safe full resync
     that recreates correct mappings. */
  function quarantineMalformedMaps() {
    const rows = S().allSyncRows();
    const bad = Object.keys(rows).filter(k => k.startsWith('map:') && !k.startsWith('mapl:') &&
      (/:(undefined|null)?$/.test(k) || (rows[k] && rows[k].remoteEventId != null && !validRemoteId(String(rows[k].remoteEventId)))));
    const adopted = [];
    for (const k of bad) {
      const m = rows[k] || {};
      S().setSyncRow(k, { ...m, syncStatus: 'quarantined', quarantinedAt: Date.now() });
      if (m.localId && S().findEvent(m.localId)) {
        adopted.push({ localId: m.localId, provider: m.provider, remoteCalendarId: m.remoteCalendarId });
      }
      if (m.localId) S().delSyncRow(localKey(m.provider, m.localId));
      S().delSyncRow('cursor:' + m.provider + ':' + m.remoteCalendarId);   // force safe resync
    }
    if (adopted.length) S().setSyncRow('maprepair:' + Date.now(), { adopted, at: Date.now() });
    return bad.length;
  }

  function horizon() { return horizonWindow(); }

  return {
    horizon, freshness, worstFreshness, mapDiagnostics, quarantineMalformedMaps,
    getStatus, connect, disconnect, setCalendarSelected,
    syncCalendar, pushLocalChange, flushQueue, queueDepth, shouldQueueLocalMutation,
    listConflicts, resolveConflict, syncNow: syncCalendar, formatConflict,
    claimSyncLease, isSyncLeader,
    healthFor: (p, c) => S().getSyncRow('health:' + p + ':' + c) || null,
    /* test/advanced surface */
    _internal: { enqueue, mapOf, setMap, connKey, mapKey, localKey, cflKey, applyRemoteToLocal, createLocalFromRemote, pushOne, classifyError, noteHealth, backoffSeconds, classifyRemote, applySeriesException, horizonWindow, initSyncLease, isSyncLeader: isSyncLeader }
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Sync'] = Sync; _g['SyncAdapters'] = ADAPTERS; }

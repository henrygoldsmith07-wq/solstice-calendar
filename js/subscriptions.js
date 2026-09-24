'use strict';
/* ------------------------------------------------------------------ *
 * Subs — read-only calendar subscriptions (Phase 1) and the connector
 * seam for future integrations (Phase 2).
 *
 * Phase 1 (implemented): ICS URL feeds.
 *   - fetch → parse via ICS.parse → Store.replaceSubscriptionEvents
 *   - ETag / If-None-Match support (304 = unchanged, zero work)
 *   - configurable refresh interval per subscription; manual mode
 *
 * Phase 2 (seam only, not implemented): CalDAV, Google, Outlook.
 *   Providers register { id,label,fetchEvents(sub) } in PROVIDERS;
 *   anything without an implementation throws NOT_IMPLEMENTED so UIs
 *   can list them as "coming soon" honestly. Solstice stays
 *   local-first: connectors run entirely client-side against endpoints
 *   the user configures; no third-party relay is ever implied.
 * ------------------------------------------------------------------ */
const Subs = (() => {

  const NOT_IMPLEMENTED = Promise.reject.bind(Promise,
    new Error('Connector not implemented yet'));
  const MAX_ICS_BYTES = 5 * 1024 * 1024;

  let _fetch = (typeof fetch === 'function') ? fetch.bind(globalThis) : null; // injectable (tests)

  const PROVIDERS = {
    'ics-url': {
      id: 'ics-url', label: 'ICS URL (read-only)',
      implemented: true,
      fetchEvents: async sub => {
        const headers = {};
        if (sub.etag) headers['If-None-Match'] = sub.etag;
        const res = await _fetch(sub.url, { headers });
        if (res.status === 304) return { status: 304, events: null, etag: sub.etag };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const contentLength = res.headers && typeof res.headers.get === 'function'
          ? Number(res.headers.get('Content-Length')) : NaN;
        if (Number.isFinite(contentLength) && contentLength > MAX_ICS_BYTES) {
          throw new Error('Calendar feed is too large');
        }
        const text = await res.text();
        // Content-Length can be absent, compressed, or incorrect. Bound the
        // decoded payload too so an unexpectedly huge feed never reaches the
        // synchronous ICS parser and freezes the calendar UI.
        if (new TextEncoder().encode(text).length > MAX_ICS_BYTES) {
          throw new Error('Calendar feed is too large');
        }
        const etag = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('ETag') : null;
        return { status: res.status, events: globalThis["ICS"].parse(text).events, etag };
      }
    },
    caldav: { id: 'caldav', label: 'CalDAV', implemented: false, fetchEvents: NOT_IMPLEMENTED },
    google: { id: 'google', label: 'Google Calendar API', implemented: false, fetchEvents: NOT_IMPLEMENTED },
    outlook: { id: 'outlook', label: 'Outlook Graph API', implemented: false, fetchEvents: NOT_IMPLEMENTED }
  };


  /* Sync one subscription through its provider. Never throws for
     network/parse failures — returns a status record instead. */
  async function syncOne(sub, deps) {
    deps = deps || { replaceSubscriptionEvents: Store.replaceSubscriptionEvents,
                     setSubStatus: Store.setSubStatus };
    const prov = PROVIDERS[sub.provider || 'ics-url'] || PROVIDERS['ics-url'];
    try {
      const r = await prov.fetchEvents(sub);
      if (r.status === 304) {
        deps.setSubStatus(sub.id, { lastStatus: 'unchanged' });
        return { ok: true, unchanged: true, count: 0 };
      }
      const count = deps.replaceSubscriptionEvents(sub.id, r.events, {
        lastStatus: 'ok', etag: r.etag || null
      });
      return { ok: true, count };
    } catch (e) {
      deps.setSubStatus(sub.id, { lastStatus: 'error: ' + (e.message || e) });
      return { ok: false, error: String(e.message || e) };
    }
  }

  /* subscriptions whose interval has elapsed (or never fetched) */
  function due(subs, now) {
    now = now || Date.now();
    return subs.filter(s2 => s2.enabled !== false && s2.refreshMinutes > 0 &&
      (!s2.lastFetched || now - s2.lastFetched >= s2.refreshMinutes * 60000));
  }

  /* sync everything due; returns [{id, ok, count|error}] */
  async function syncDue(subs, now) {
    const targets = due(subs, now);
    const results = [];
    for (const s2 of targets) results.push({ id: s2.id, ...(await syncOne(s2)) });
    return results;
  }

  return { PROVIDERS, syncOne, syncDue, due, _setFetch: f => { _fetch = f; } };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Subs"] = Subs; }

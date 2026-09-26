'use strict';
/* ------------------------------------------------------------------ *
 * Subs — read-only calendar subscriptions (Phase 1) and the connector
 * seam for future integrations (Phase 2).
 *
 * Phase 1 (implemented): ICS URL feeds.
 *   - fetch → parse via ICS.parse → Store.replaceSubscriptionEvents
 *   - ETag / If-None-Match and Last-Modified / If-Modified-Since support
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
  let _fetchTimeoutMs = 30000; // avoid one dead feed blocking refresh indefinitely
  const inFlight = new Map(); // subscription id → current refresh promise

  async function fetchWithTimeout(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), _fetchTimeoutMs);
    try {
      return await _fetch(url, { ...init, signal: controller.signal });
    } catch (e) {
      if (controller.signal.aborted) throw new Error('Subscription request timed out');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function parseIcsFeed(text) {
    const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n').map(line => line.trim().toUpperCase());
    if (!lines.includes('BEGIN:VCALENDAR') || !lines.includes('END:VCALENDAR')) {
      throw new Error('Invalid iCalendar feed');
    }
    return globalThis["ICS"].parse(normalized).events;
  }

  function validatedHttpUrl(value) {
    let url;
    try { url = new URL(String(value || '')); }
    catch (e) { throw new Error('Invalid subscription URL'); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('Subscription URL must use HTTP or HTTPS');
    }
    if (url.username || url.password) {
      throw new Error('Subscription URL must not contain credentials');
    }
    return url.href;
  }

  const PROVIDERS = {
    'ics-url': {
      id: 'ics-url', label: 'ICS URL (read-only)',
      implemented: true,
      fetchEvents: async sub => {
        const headers = {};
        if (sub.etag) headers['If-None-Match'] = sub.etag;
        if (sub.lastModified) headers['If-Modified-Since'] = sub.lastModified;
        const url = validatedHttpUrl(sub.url);
        const res = await fetchWithTimeout(url, { headers });
        const etag = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('ETag') : null;
        const lastModified = res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('Last-Modified') : null;
        if (res.status === 304) return {
          status: 304, events: null, etag: etag || sub.etag || null,
          lastModified: lastModified || sub.lastModified || null
        };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const contentLength = res.headers && typeof res.headers.get === 'function'
          ? Number(res.headers.get('Content-Length')) : NaN;
        if (Number.isFinite(contentLength) && contentLength > MAX_ICS_BYTES) {
          throw new Error('Calendar feed is too large');
        }
        const text = await res.text();
        // Content-Length can be absent, compressed, or wrong. Bound the
        // decoded UTF-8 payload before it reaches the synchronous parser.
        if (new TextEncoder().encode(text).length > MAX_ICS_BYTES) {
          throw new Error('Calendar feed is too large');
        }
        return { status: res.status, events: parseIcsFeed(text), etag, lastModified };
      }
    },
    caldav: { id: 'caldav', label: 'CalDAV', implemented: false, fetchEvents: NOT_IMPLEMENTED },
    google: { id: 'google', label: 'Google Calendar API', implemented: false, fetchEvents: NOT_IMPLEMENTED },
    outlook: { id: 'outlook', label: 'Outlook Graph API', implemented: false, fetchEvents: NOT_IMPLEMENTED }
  };


  /* Sync one subscription through its provider. Never throws for
     network/parse failures — returns a status record instead. Concurrent
     refresh requests for the same subscription share one operation so a
     slower stale response cannot overwrite a newer refresh. */
  async function syncOne(sub, deps) {
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
      return { ok: false, error: 'Invalid subscription' };
    }
    deps = deps || { replaceSubscriptionEvents: Store.replaceSubscriptionEvents,
                     setSubStatus: Store.setSubStatus };
    // Missing provider is the legacy ICS shape. An explicit unknown provider,
    // however, must not silently fall back to ICS: doing so can fetch the wrong
    // endpoint and replace a subscription with data interpreted by the wrong
    // connector after an import, downgrade, or provider typo.
    const providerId = sub.provider || 'ics-url';
    const prov = PROVIDERS[providerId];
    if (!prov) {
      const message = 'Unknown subscription provider: ' + providerId;
      deps.setSubStatus(sub.id, { lastStatus: 'error: ' + message });
      return { ok: false, error: message };
    }
    const key = sub && sub.id;
    if (key && inFlight.has(key)) return inFlight.get(key);

    const work = (async () => {
      try {
        const r = await prov.fetchEvents(sub);
        if (r.status === 304) {
          deps.setSubStatus(sub.id, {
            lastStatus: 'unchanged',
            etag: r.etag || sub.etag || null,
            lastModified: r.lastModified || sub.lastModified || null
          });
          return { ok: true, unchanged: true, count: 0 };
        }
        const count = deps.replaceSubscriptionEvents(sub.id, r.events, {
          lastStatus: 'ok',
          etag: r.etag || null,
          lastModified: r.lastModified || null
        });
        return { ok: true, count };
      } catch (e) {
        deps.setSubStatus(sub.id, { lastStatus: 'error: ' + (e.message || e) });
        return { ok: false, error: String(e.message || e) };
      }
    })();

    if (!key) return work;
    inFlight.set(key, work);
    try { return await work; }
    finally { if (inFlight.get(key) === work) inFlight.delete(key); }
  }

  /* subscriptions whose interval has elapsed (or never fetched).
     A persisted lastFetched in the future means the wall clock moved
     backwards (or the value is corrupt); treat it as due rather than
     freezing refreshes until the future timestamp is reached. */
  function due(subs, now) {
    now = now || Date.now();
    if (!Array.isArray(subs)) return [];
    return subs.filter(s2 => {
      if (!s2 || typeof s2 !== 'object' || Array.isArray(s2)) return false;
      if (s2.enabled === false || !(s2.refreshMinutes > 0)) return false;
      if (!s2.lastFetched) return true;
      const lastFetched = Number(s2.lastFetched);
      if (!Number.isFinite(lastFetched) || lastFetched > now) return true;
      return now - lastFetched >= s2.refreshMinutes * 60000;
    });
  }

  /* Start every due refresh before waiting so one slow endpoint cannot
     delay unrelated calendars. Promise.all preserves the target order;
     syncOne isolates ordinary provider/network failures per feed. */
  async function syncDue(subs, now) {
    const targets = due(subs, now);
    return Promise.all(targets.map(async s2 => ({ id: s2.id, ...(await syncOne(s2)) })));
  }

  return { PROVIDERS, syncOne, syncDue, due,
    _setFetch: f => { _fetch = f; },
    _setFetchTimeout: ms => { _fetchTimeoutMs = ms; } };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g["Subs"] = Subs; }

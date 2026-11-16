'use strict';
require('fake-indexeddb/auto');
/* §9–§11 OAuth lifecycle: node tests/oauth.js
   Covers token expiry honesty, Microsoft refresh + ROTATION, revoked refresh,
   401/403 classification, callback state validation (stale/mismatch), and the
   production/developer client-id separation. Browser popup flows (consent
   windows) are covered by the deployed OAuth smoke checks. */
/* Browser storage doubles. localStorage is PERSISTENT storage and is what the
   credential vault must never put a token into; sessionStorage is the
   session-scoped store it now uses. Both are real enough for length/key, because
   the vault scrubs legacy keys by enumerating them. */
const fakeStorage = () => ({
  s: {},
  getItem(k) { return k in this.s ? this.s[k] : null; },
  setItem(k, v) { this.s[k] = String(v); },
  removeItem(k) { delete this.s[k]; },
  clear() { this.s = {}; },
  key(i) { return Object.keys(this.s)[i] ?? null; },
  get length() { return Object.keys(this.s).length; }
});
globalThis.localStorage = fakeStorage();
globalThis.sessionStorage = fakeStorage();
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js', 'idb.js', 'holidays.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'oauth.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);
const OAuth = globalThis.OAuth;
/* Seed through the public API — the vault is what decides WHERE a credential
   lives, and a test that pokes storage directly bypasses the policy it should
   be checking. */
const seed = (p, rec) => OAuth.write(p, Object.assign({ provider: p }, rec));

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error(`✗ ${l}\n   expected ${JSON.stringify(e)}\n   actual   ${JSON.stringify(a)}`); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

(async () => {
  /* ---------- §9 Google expiry: honest, no silent refresh ---------- */
  {
    seed('google', { token: 'g-tok', expiresAt: Date.now() - 1000 });
    eq(OAuth.authState('google'), 'expired', 'google expired token reported honestly');
    const t = OAuth.transport('google');
    let err = null;
    try { await t.fetch('https://www.googleapis.com/calendar/v3/users/me/calendarList'); } catch (e) { err = e; }
    ok(err && err.code === 'auth' && err.authState === 'expired', 'expired google token fails as auth (no silent refresh — google has no browser refresh)');
    eq(OAuth.authState('google'), 'expired', 'state stays expired until the user reconnects');
  }

  /* ---------- §11 Microsoft refresh success ---------- */
  {
    seed('microsoft', { token: 'old-access', expiresAt: Date.now() - 1000, refreshToken: 'RT-A' });
    let refreshCalls = 0;
    const saved = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('login.microsoftonline.com')) {
        refreshCalls++;
        saved.push(new URLSearchParams(opts.body));
        return { ok: true, json: async () => ({ access_token: 'new-access', expires_in: 3600, refresh_token: null }) };
      }
      if (String(url).includes('graph.microsoft.com')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
      return realFetch(url, opts);
    };
    const t = OAuth.transport('microsoft');
    let ok401 = false;
    try { await t.fetch('https://graph.microsoft.com/v1.0/me'); } catch (e) { ok401 = true; }
    eq(ok401, false, 'expired MS token renews via refresh inside the transport');
    eq(refreshCalls, 1, 'exactly one refresh call');
    const rec = OAuth.read('microsoft');
    eq(rec.token, 'new-access', 'new access token persisted');
    ok(rec.expiresAt > Date.now(), 'expiry timestamp advanced');
    globalThis.fetch = realFetch;
  }

  /* ---------- §10 refresh-token ROTATION: A → B, future refresh uses B ---------- */
  {
    seed('microsoft', { token: 'a1', expiresAt: Date.now() - 1000, refreshToken: 'RT-A' });
    const bodies = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('login.microsoftonline.com')) {
        bodies.push(new URLSearchParams(opts.body));
        return { ok: true, json: async () => ({ access_token: 'a2', expires_in: 3600, refresh_token: 'RT-B' }) };
      }
      if (String(url).includes('graph.microsoft.com')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
      return realFetch(url, opts);
    };
    // first refresh: A → access2 + RT-B
    const t = OAuth.transport('microsoft');
    await t.fetch('https://graph.microsoft.com/v1.0/me');
    eq(OAuth.read('microsoft').refreshToken, 'RT-B', 'rotated refresh token B persisted');
    // expire again; the SECOND refresh must send RT-B (not the obsolete RT-A)
    OAuth.write('microsoft', { ...OAuth.read('microsoft'), expiresAt: Date.now() - 1000 });
    await t.fetch('https://graph.microsoft.com/v1.0/me');
    eq(bodies[1].get('refresh_token'), 'RT-B', 'future refresh uses the rotated token B');
    globalThis.fetch = realFetch;
  }

  /* ---------- concurrent expiry: one refresh, not one per request ---------- */
  {
    seed('microsoft', { token: 'old', expiresAt: Date.now() - 1000, refreshToken: 'RT-A' });
    let refreshCalls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('login.microsoftonline.com')) {
        refreshCalls++;
        // A slow token endpoint makes both requests see the expired record.
        await new Promise(resolve => setTimeout(resolve, 20));
        return { ok: true, json: async () => ({ access_token: 'shared-new', expires_in: 3600, refresh_token: 'RT-B' }) };
      }
      if (String(url).includes('graph.microsoft.com')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
      return realFetch(url, opts);
    };
    const t = OAuth.transport('microsoft');
    await Promise.all([
      t.fetch('https://graph.microsoft.com/v1.0/me'),
      t.fetch('https://graph.microsoft.com/v1.0/users')
    ]);
    eq(refreshCalls, 1, 'simultaneous expired requests share one token refresh');
    eq(OAuth.read('microsoft').token, 'shared-new', 'both requests end up with the refreshed token');
    eq(OAuth.read('microsoft').refreshToken, 'RT-B', 'a single rotation is persisted');
    globalThis.fetch = realFetch;
  }

  /* ---------- §11 revoked refresh token ---------- */
  {
    seed('microsoft', { token: 'x', expiresAt: Date.now() - 1000, refreshToken: 'RT-REVOKED' });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('login.microsoftonline.com')) {
        return { ok: false, json: async () => ({ error: 'invalid_grant' }) };
      }
      if (String(url).includes('graph.microsoft.com')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
      return realFetch(url);
    };
    const t = OAuth.transport('microsoft');
    let err = null;
    try { await t.fetch('https://graph.microsoft.com/v1.0/me'); } catch (e) { err = e; }
    ok(err && err.code === 'auth' && err.authState === 'expired', 'revoked refresh fails as auth/expired — never silently stale');
    globalThis.fetch = realFetch;
  }

  /* ---------- §11 401/403 during sync classify as auth ---------- */
  {
    const D = globalThis.SyncDates;
    // 401 via a transport the sync layer would use
    const httpErrorShape = (status) => {
      const r = { status, headers: { get: () => null }, ok: false, json: async () => ({}) };
      // reuse the sync layer's httpError through a failing adapter pull
      return r;
    };
    const A = globalThis.SyncAdapters.google;
    const t = { fetch: async () => httpErrorShape(401) };
    let e1 = null;
    try { await A.pull(t, 'c', null); } catch (e) { e1 = e; }
    eq(e1 && e1.code, 'auth', '401 during pull classifies as auth');
    const t3 = { fetch: async () => httpErrorShape(403) };
    let e2 = null;
    try { await A.pull(t3, 'c', null); } catch (e) { e2 = e; }
    eq(e2 && e2.code, 'auth', '403 permission loss classifies as auth');
    // SyncCore marks health authState expired
    seed('google', { token: 't', expiresAt: Date.now() + 3600e3 });
    await globalThis.Store.ready;
    await globalThis.Sync.connect('google', { transport: { fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ items: [] }) }) }, accountLabel: 'x' });
    await globalThis.Sync.syncCalendar('google', 'cal1', { fetch: async () => httpErrorShape(401) });
    const h = globalThis.Sync.healthFor('google', 'cal1');
    ok(h && h.lastErrorKind === 'auth', 'sync health records auth failure');
  }

  /* ---------- §11 state validation: mismatch, stale, corrupt, valid ---------- */
  {
    const now = Date.now();
    const pending = JSON.stringify({ provider: 'google', state: 'S1', at: now });
    eq(OAuth.validateCallback(pending, { state: 'S2' }), { ok: false, error: 'oauth state mismatch — ignored stale callback' }, 'state mismatch rejected');
    eq(OAuth.validateCallback(pending, { state: 'S1' }).ok, true, 'matching state accepted');
    eq(OAuth.validateCallback(JSON.stringify({ provider: 'google', state: 'S1', at: now - 999999 }), { state: 'S1' }).ok, false, 'stale callback rejected');
    eq(OAuth.validateCallback('not-json{', { state: 'S1' }).ok, false, 'corrupt pending rejected');
    eq(OAuth.validateCallback(null, { state: 'S1' }).ok, false, 'missing pending rejected');
    eq(OAuth.validateCallback(pending, null).ok, false, 'empty payload rejected');
  }

  /* ---------- §12 production client ids vs developer override ---------- */
  let metaPresent = false;
  const metaTag = { name: 'solstice-oauth-client-ids', content: '', remove() { metaPresent = false; } };
  metaPresent = true;
  globalThis.document = { querySelector: (sel) => (sel.includes && sel.includes('solstice-oauth-client-ids') && metaPresent) ? metaTag : null,
    createElement: () => metaTag, head: { append() {} } };
  {
    // developer override stored in localStorage; production comes from the meta tag
    OAuth.setClientIds({ google: 'dev-google-id' });
    eq(OAuth.clientIds().google, 'dev-google-id', 'developer override applies when no meta tag exists');
    // simulate the deploy-time meta tag
    const meta = document.createElement('meta');
    meta.name = 'solstice-oauth-client-ids';
    meta.content = JSON.stringify({ google: 'prod-google-id', microsoft: 'prod-ms-id' });
    document.head.append(meta);
    eq(OAuth.clientIds().google, 'dev-google-id', 'developer override wins over production config');
    eq(OAuth.clientIds().microsoft, 'prod-ms-id', 'production microsoft id available without user input');
    meta.remove();
    eq(OAuth.clientIds().microsoft, undefined, 'removing the meta tag removes production config');
  }

  /* ---------- disconnect clears tokens (§15) ---------- */
  {
    seed('google', { token: 'secret', expiresAt: Date.now() + 3600e3 });
    OAuth.clear('google');
    eq(OAuth.read('google'), null, 'disconnect clears the stored token');
    eq(OAuth.authState('google'), 'disconnected', 'auth state reports disconnected');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

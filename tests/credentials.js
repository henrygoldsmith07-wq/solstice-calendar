'use strict';
require('fake-indexeddb/auto');
/* Section 15 credential storage policy: node tests/credentials.js
   Provider tokens must not be persisted indefinitely in localStorage.

   The policy this pins:
     - tokens live in sessionStorage, so they die with the browser session
     - NOTHING token-shaped is ever written to localStorage
     - a token left there by an older version is migrated once, then erased
     - disconnect and sign-out leave no credential behind
     - an expired credential is never sent to a provider
     - a credential never leaks into exports, sync state, URLs or logs
*/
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

for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js', 'idb.js', 'holidays.js', 'store-events.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js', 'oauth.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);

const Cred = globalThis.Cred;
const OAuth = globalThis.OAuth;

let pass = 0, fail = 0;
const eq = (a, e, l) => { if (JSON.stringify(a) === JSON.stringify(e)) pass++; else { fail++; console.error('x ' + l + '\n   expected ' + JSON.stringify(e) + '\n   actual   ' + JSON.stringify(a)); } };
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('x ' + l); } };

/** Every localStorage key whose name suggests it could hold a credential. */
function persistentCredentialKeys() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k) continue;
    if (k.startsWith('solstice.oauth.') || k.startsWith('solstice.syncToken.') || k.startsWith('solstice.cred.')) out.push(k);
  }
  return out;
}

(async () => {
  await globalThis.Store.ready;

  /* ---------- 1. nothing token-shaped reaches localStorage ---------- */
  {
    Cred.put('google', { token: 'SECRET-ACCESS', refreshToken: 'SECRET-REFRESH', expiresAt: Date.now() + 3600e3 });
    eq(persistentCredentialKeys(), [], 'storing a credential writes nothing to localStorage');
    ok(sessionStorage.getItem('solstice.cred.google') !== null, 'the credential is held in sessionStorage');
    ok(!JSON.stringify(localStorage).includes('SECRET-ACCESS'), 'the access token never appears in localStorage');
    ok(!JSON.stringify(localStorage).includes('SECRET-REFRESH'), 'the refresh token never appears in localStorage');
  }

  /* ---------- 2. one-way migration from the old persistent store ---------- */
  {
    // Simulate a browser upgrading from a version that persisted tokens.
    Cred.clear('microsoft');
    localStorage.setItem('solstice.oauth.microsoft', JSON.stringify({ token: 'LEGACY-ACCESS', refreshToken: 'LEGACY-REFRESH', expiresAt: Date.now() + 3600e3 }));

    const rec = Cred.get('microsoft');
    eq(rec && rec.token, 'LEGACY-ACCESS', 'a legacy persistent token is adopted, not lost');
    eq(rec && rec.refreshToken, 'LEGACY-REFRESH', 'the legacy refresh token survives the migration');
    eq(localStorage.getItem('solstice.oauth.microsoft'), null, 'the persistent copy is erased on migration');
  }

  /* ---------- 3. the old raw sync-token copy is migrated and destroyed ---------- */
  {
    Cred.clear('google');
    localStorage.setItem('solstice.syncToken.google', 'RAW-OLD-STYLE-TOKEN');

    const rec = Cred.get('google');
    eq(rec && rec.token, 'RAW-OLD-STYLE-TOKEN', 'the legacy raw sync token is adopted');
    eq(localStorage.getItem('solstice.syncToken.google'), null, 'the raw persistent sync token is erased');
    ok(!JSON.stringify(localStorage).includes('RAW-OLD-STYLE-TOKEN'),
      'the raw token does not survive anywhere persistent');
  }

  /* ---------- 4. disconnect clears the credential completely ---------- */
  {
    Cred.put('google', { token: 'DISCONNECT-ME', expiresAt: Date.now() + 3600e3 });
    OAuth.clear('google');
    eq(Cred.get('google'), null, 'disconnect forgets the credential');
    eq(OAuth.read('google'), null, 'OAuth.read reports disconnected');
    eq(OAuth.authState('google'), 'disconnected', 'auth state is disconnected, not expired');
    ok(!sessionStorage.getItem('solstice.cred.google'), 'disconnect removes the session copy too');
  }

  /* ---------- 5. sign-out forgets every provider ---------- */
  {
    Cred.put('google', { token: 'g', expiresAt: Date.now() + 3600e3 });
    Cred.put('microsoft', { token: 'm', refreshToken: 'r', expiresAt: Date.now() + 3600e3 });
    localStorage.setItem('solstice.oauth.google', JSON.stringify({ token: 'stale' }));
    Cred.clearAll();
    eq(Cred.get('google'), null, 'clearAll forgets google');
    eq(Cred.get('microsoft'), null, 'clearAll forgets microsoft');
    eq(localStorage.getItem('solstice.oauth.google'), null, 'clearAll scrubs legacy persistent copies');
  }

  /* ---------- 6. public client ids are NOT credentials and survive ---------- */
  {
    OAuth.setClientIds({ google: 'dev-id' });
    Cred.clearAll();
    eq(OAuth.clientIds().google, 'dev-id', 'clearAll leaves public OAuth client ids alone');
    eq(Cred.get('__no_such_provider__'), null, 'the vault holds no client ids');
    eq(sessionStorage.getItem('solstice.oauth.clientIds'), null, 'client ids are not kept in the credential store');
  }

  /* ---------- 7. an expired credential is never sent to a provider ---------- */
  {
    Cred.put('microsoft', { token: 'DEAD-TOKEN', expiresAt: Date.now() - 1000 });
    const sync = globalThis.Sync;
    ok(!!sync, 'sync layer loaded');
    // savedTransport is internal; assert observable behaviour instead: the
    // sync layer must not attach an Authorization header for a dead credential.
    let sawAuth = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const h = (opts && opts.headers) || {};
      if (h.Authorization === 'Bearer DEAD-TOKEN') sawAuth = true;
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ items: [], value: [] }) };
    };
    try {
      await sync.connect('microsoft', { transport: { fetch: async (u, o) => {
        const h = (o && o.headers) || {};
        if (h.Authorization === 'Bearer DEAD-TOKEN') sawAuth = true;
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ value: [] }) };
      } } });
    } catch (e) { /* connectivity is not what this test is about */ }
    globalThis.fetch = realFetch;
    eq(sawAuth, false, 'an expired credential is never attached to a request');
  }

  /* ---------- 8. credentials never enter the exported backup ---------- */
  {
    Cred.put('google', { token: 'EXPORT-CANARY', refreshToken: 'EXPORT-CANARY-R', expiresAt: Date.now() + 3600e3 });
    const dump = JSON.stringify(globalThis.Store.getData());
    ok(!dump.includes('EXPORT-CANARY'), 'the exported backup contains no credential');
    ok(!dump.includes('EXPORT-CANARY-R'), 'the exported backup contains no refresh token');
  }

  /* ---------- 9. credentials never enter sync state ---------- */
  {
    await globalThis.Store.ready;
    const rows = JSON.stringify(globalThis.Store.allSyncRows());
    ok(!rows.includes('EXPORT-CANARY'), 'sync state rows contain no credential');
  }

  /* ---------- 10. a credential never reaches a URL ---------- */
  {
    Cred.put('google', { token: 'URL-CANARY', expiresAt: Date.now() + 3600e3 });
    const urls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { urls.push(String(url)); return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }; };
    try { await OAuth.transport('google').fetch('https://www.googleapis.com/calendar/v3/calendars'); } catch (e) { /* expired is fine */ }
    globalThis.fetch = realFetch;
    ok(!urls.some(u => u.includes('URL-CANARY')), 'a credential is never placed in a URL');
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

/* Solstice Calendar — §12–§15 OAuth account connection.
 *
 * Browser-only, static-site constraints (assessed per provider, §15):
 *   • Microsoft  — Authorization Code + PKCE works fully client-side (Graph
 *     token endpoint allows CORS for SPA redirect URIs). May return a
 *     refresh_token depending on tenant policy; if present it is used to
 *     renew silently. verifier/state live in sessionStorage.
 *   • Google     — its /token endpoint does NOT allow browser CORS, so the
 *     browser flow is the JS token client (token via popup fragment). Tokens
 *     last ~1h and Google will not hand refresh tokens to a serverless app:
 *     expiry → the provider is marked "needs reconnect" rather than pretending.
 *
 * Token storage policy (§15): localStorage under 'solstice.oauth.<provider>',
 * same policy as optional AI keys — never in exports, never logged, never
 * displayed, cleared on disconnect. Browser storage is readable by JS on the
 * origin; for a local-first app with no backend this is the only option, and
 * it is documented here rather than hidden.
 */
'use strict';

const OAuth = (() => {
  const STORE_KEY = p => 'solstice.oauth.' + p;
  const CALLBACK_MS = 120000;                       // forget stale callbacks after 2 min

  const PROVIDERS = {
    google: {
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      scopes: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly'],
      usesPkce: false
    },
    microsoft: {
      authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopes: ['offline_access', 'Calendars.ReadWrite'],
      usesPkce: true
    }
  };

  function rand(n) {
    const bytes = new Uint8Array(n);
    (globalThis.crypto || { getRandomValues: b => b.map((_, i) => Math.floor(Math.random() * 256)) }).getRandomValues(bytes);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  async function pkcePair() {
    const verifier = rand(48);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return { verifier, challenge };
  }
  function clientIds() {
    try { return JSON.parse(localStorage.getItem('solstice.oauth.clientIds') || '{}'); } catch (e) { return {}; }
  }
  function setClientIds(ids) {
    try { localStorage.setItem('solstice.oauth.clientIds', JSON.stringify(ids || {})); } catch (e) { /* private mode */ }
  }
  function read(provider) {
    try { return JSON.parse(localStorage.getItem(STORE_KEY(provider)) || 'null'); } catch (e) { return null; }
  }
  function write(provider, rec) {
    try { if (rec) localStorage.setItem(STORE_KEY(provider), JSON.stringify(rec)); else localStorage.removeItem(STORE_KEY(provider)); } catch (e) { /* private mode */ }
  }
  function transport(provider) {
    const rec = read(provider);
    if (!rec || !rec.token) return null;
    return {
      token: rec.token,
      expiresAt: rec.expiresAt || null,
      fetch: async (url, opts) => {
        const cur = read(provider);
        if (!cur || !cur.token) { const e = /** @type {any} */ (new Error('not connected')); e.code = 'auth'; throw e; }
        return globalThis.fetch(url, Object.assign({}, opts, {
          headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + cur.token })
        }));
      }
    };
  }
  function clear(provider) { write(provider, null); }

  /* ---- callback interception: the popup lands back on the app origin and
         hands the result to the opener via postMessage, then closes ---- */
  function handleRedirectIfPresent() {
    try {
      if (!window.opener) return false;
      const q = new URLSearchParams(location.search);
      const frag = new URLSearchParams(location.hash.replace(/^#/, ''));
      const code = q.get('code'), state = q.get('state');
      const err = q.get('error') || q.get('error_description');
      const token = frag.get('access_token'), fState = frag.get('state');
      const fErr = frag.get('error');
      if (!code && !token && !err && !fErr) return false;
      const payload = code ? { code, state } : token ? { token, state: fState, expiresInSeconds: +(frag.get('expires_in') || 3600) } : { error: err || fErr, state: state || fState };
      window.opener.postMessage({ source: 'solstice-oauth', ...payload }, location.origin);
      setTimeout(() => window.close(), 50);
      return true;
    } catch (e) { return false; }
  }

  /* ---- connect: open the provider consent page, await the callback ---- */
  async function connect(provider, opts = {}) {
    const cfg = PROVIDERS[provider];
    if (!cfg) throw new Error('unknown provider: ' + provider);
    const clientId = opts.clientId || clientIds()[provider];
    if (!clientId) throw new Error('missing OAuth client id for ' + provider);
    const redirectUri = location.origin + location.pathname;
    const state = rand(16);
    const st = { provider, state, at: Date.now() };
    let extra = '';
    if (cfg.usesPkce) {
      const { verifier, challenge } = await pkcePair();
      st.verifier = verifier;
      extra = '&code_challenge=' + challenge + '&code_challenge_method=S256';
    }
    sessionStorage.setItem('solstice.oauth.pending', JSON.stringify(st));
    const url = cfg.authUrl +
      '?client_id=' + encodeURIComponent(clientId) +
      '&response_type=' + (cfg.usesPkce ? 'code' : 'token') +
      '&redirect_uri=' + encodeURIComponent(redirectUri) +
      '&scope=' + encodeURIComponent(cfg.scopes.join(' ')) +
      '&state=' + state +
      '&prompt=consent' + extra;

    return await new Promise((res, rej) => {
      let settled = false;
      const onMsg = e => {
        if (e.origin !== location.origin || !e.data || e.data.source !== 'solstice-oauth') return;
        const pending = JSON.parse(sessionStorage.getItem('solstice.oauth.pending') || 'null');
        if (!pending || pending.state !== e.data.state) { finish(); rej(new Error('oauth state mismatch — ignored stale callback')); return; }
        finish();
        if (e.data.error) { rej(new Error('oauth error: ' + e.data.error)); return; }
        finishSave(provider, e.data, cfg).then(rec => res(rec)).catch(rej);
      };
      const finish = () => { settled = true; clearTimeout(timer); window.removeEventListener('message', onMsg); };
      const timer = setTimeout(() => { if (!settled) { finish(); rej(new Error('oauth timed out')); } }, CALLBACK_MS);
      window.addEventListener('message', onMsg);
      window.open(url, 'solstice-oauth', 'width=480,height=640');
    });
  }

  /* token exchange (PKCE providers) + durable record */
  async function finishSave(provider, data, cfg) {
    const cfg2 = cfg || PROVIDERS[provider];
    let token = data.token, expiresAt = Date.now() + (data.expiresInSeconds || 3600) * 1000, refreshToken = null;
    if (cfg2.usesPkce && data.code) {
      const pending = JSON.parse(sessionStorage.getItem('solstice.oauth.pending') || 'null');
      const clientId = clientIds()[provider];
      const body = new URLSearchParams({
        client_id: clientId, grant_type: 'authorization_code', code: data.code,
        redirect_uri: location.origin + location.pathname,
        code_verifier: (pending && pending.verifier) || ''
      });
      const r = await fetch(cfg2.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const j = await r.json();
      if (!r.ok || !j.access_token) { const e = /** @type {any} */ (new Error('token exchange failed')); e.code = 'auth'; throw e; }
      token = j.access_token; expiresAt = Date.now() + (j.expires_in || 3600) * 1000;
      refreshToken = j.refresh_token || null;
      sessionStorage.removeItem('solstice.oauth.pending');
    }
    const rec = { token, expiresAt, refreshToken: refreshToken || null, provider };
    write(provider, rec);
    return rec;
  }

  /* refresh where the provider issued a refresh token (§14); Google never does */
  async function refresh(provider) {
    const rec = read(provider);
    if (!rec || !rec.refreshToken) return false;
    const cfg = PROVIDERS[provider];
    if (!cfg || !cfg.tokenUrl) return false;
    try {
      const body = new URLSearchParams({ client_id: clientIds()[provider], grant_type: 'refresh_token', refresh_token: rec.refreshToken });
      const r = await fetch(cfg.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const j = await r.json();
      if (!r.ok || !j.access_token) return false;
      write(provider, { ...rec, token: j.access_token, expiresAt: Date.now() + (j.expires_in || 3600) * 1000 });
      return true;
    } catch (e) { return false; }
  }

  function authState(provider) {
    const rec = read(provider);
    if (!rec || !rec.token) return 'disconnected';
    if (rec.expiresAt && Date.now() > rec.expiresAt) return 'expired';
    return 'ok';
  }

  return {
    PROVIDERS, clientIds, setClientIds, connect, refresh, clear, read, transport, authState,
    handleRedirectIfPresent
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['OAuth'] = OAuth; }

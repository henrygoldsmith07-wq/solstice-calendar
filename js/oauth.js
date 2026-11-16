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
 * Token storage policy (§15): SESSION-SCOPED, held by js/credentials.js in
 * sessionStorage — never in localStorage, never in exports, never logged, never
 * displayed, cleared on disconnect and on sign-out. A credential written here
 * dies with the browser session; reopening the app asks the user to reconnect,
 * which is what an expired OAuth token required anyway.
 *
 * Reading a credential moves any copy left by an older version out of
 * localStorage and deletes the persistent original, so the upgrade does not
 * strand a connected user.
 *
 * Browser storage is readable by JS on the origin. Session scoping bounds how
 * long a token is exposed; it is not a defence against XSS, and the README says
 * so rather than implying the tokens are protected.
 */
'use strict';

const OAuth = (() => {
  /* Credential bytes live in js/credentials.js. This module never touches
     localStorage for a token — only for PUBLIC client ids and developer flags. */
  const sessionOk = () => typeof Cred !== 'undefined' && Cred;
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
  /* §12/§21/§22: production deployments inject PUBLIC client ids at build
     time (scripts/build-config.cjs -> window.SOLSTICE_PUBLIC_CONFIG, from
     SOLSTICE_GOOGLE_CLIENT_ID / SOLSTICE_MICROSOFT_CLIENT_ID env vars). The
     meta-tag path remains for static deployments; the localStorage override
     is a DEVELOPER surface only. */
  function productionClientIds() {
    const win = (typeof window !== 'undefined' && window.SOLSTICE_PUBLIC_CONFIG) || {};
    let meta = {};
    try {
      const el = typeof document !== 'undefined' && document.querySelector('meta[name="solstice-oauth-client-ids"]');
      meta = el ? (JSON.parse(el.content || '{}') || {}) : {};
    } catch (e) { /* noop */ }
    return {
      google: win.googleClientId || meta.google || undefined,
      microsoft: win.microsoftClientId || meta.microsoft || undefined
    };
  }
  function clientIds() {
    const prod = productionClientIds();
    let dev = {};
    try { dev = JSON.parse(localStorage.getItem('solstice.oauth.clientIds') || '{}'); } catch (e) { /* noop */ }
    return Object.assign({}, prod, dev);
  }
  function setClientIds(ids) {
    try { localStorage.setItem('solstice.oauth.clientIds', JSON.stringify(ids || {})); } catch (e) { /* private mode */ }
  }
  function read(provider) {
    return sessionOk() ? Cred.get(provider) : null;
  }
  function write(provider, rec) {
    if (!sessionOk()) return;
    Cred.put(provider, rec);
  }
  function transport(provider) {
    const rec = read(provider);
    if (!rec || !rec.token) return null;
    return {
      token: rec.token,
      expiresAt: rec.expiresAt || null,
      fetch: async (url, opts) => {
        let cur = read(provider);
        if (!cur || !cur.token) { const e = /** @type {any} */ (new Error('not connected')); e.code = 'auth'; throw e; }
        if (cur.expiresAt && Date.now() >= cur.expiresAt) {
          // §9/§14: expiry is honest — renew via refresh where supported,
          // otherwise fail as auth so the UI shows Reconnect. Never silently
          // run against the provider with a dead token.
          const renewed = await refresh(provider);
          if (!renewed) { const e = /** @type {any} */ (new Error(provider + ' token expired')); e.code = 'auth'; e.authState = 'expired'; throw e; }
          cur = read(provider);
        }
        return globalThis.fetch(url, Object.assign({}, opts, {
          headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + cur.token })
        }));
      }
    };
  }
  function clear(provider) {
    // Drops the credential from this session AND from any legacy persistent
    // location, so disconnecting really does leave nothing behind.
    if (sessionOk()) Cred.clear(provider);
  }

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

    /* §17/§19: configuration visibility + origin compatibility. OAuth client
     ids are PUBLIC configuration; secrets never live here. */
  function configurationStatus() {
    const ids = clientIds();
    const prod = productionClientIds();
    return {
      google: { configured: !!ids.google, clientId: ids.google || null },
      microsoft: { configured: !!ids.microsoft, clientId: ids.microsoft || null },
      origin: (typeof location !== 'undefined') ? location.origin : null,
      productionConfigured: !!(prod.google && prod.microsoft),
      note: 'client ids are public configuration injected at deploy time; secrets stay out of the frontend'
    };
  }

  /* §19: verify the current origin can plausibly complete the flow BEFORE
     opening the provider — a meaningful setup error beats an ambiguous
     provider-side failure. Production origins must be https (localhost is
     the explicit development exception). */
  function validateOrigin(provider) {
    if (typeof location === 'undefined') return { ok: true };
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') return { ok: true, dev: true };
    if (location.protocol !== 'https:') {
      return { ok: false, error: provider + ' OAuth requires HTTPS outside localhost — this origin (' + location.origin + ') is not valid as a redirect target' };
    }
    return { ok: true };
  }

  /* §8: Google's supported browser flow is the Google Identity Services
     token client. The legacy hand-built response_type=token URL remains ONLY
     as a fallback for environments where the GIS script cannot load. */
  function loadGis() {
    return new Promise(res => {
      if (globalThis.google && globalThis.google.accounts && globalThis.google.accounts.oauth2) { res(true); return; }
      if (typeof document === 'undefined') { res(false); return; }
      const existing = document.querySelector('script[data-solstice-gis]');
      if (existing) { existing.addEventListener('load', () => res(!!(globalThis.google && globalThis.google.accounts))); return; }
      const sc = document.createElement('script');
      sc.src = 'https://accounts.google.com/gsi/client';
      sc.async = true;
      sc.dataset.solsticeGis = '1';
      sc.onload = () => res(!!(globalThis.google && globalThis.google.accounts));
      sc.onerror = () => res(false);
      document.head.append(sc);
    });
  }

  async function connectGoogleGis(clientId) {
    const ok2 = await loadGis();
    if (!ok2) return null;                             // caller falls back
    return await new Promise((res, rej) => {
      const tc = globalThis.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: PROVIDERS.google.scopes.join(' '),
        callback: resp => {
          if (!resp || !resp.access_token) { rej(new Error('google token client returned no token')); return; }
          finishSave('google', { token: resp.access_token, expiresInSeconds: +(resp.expires_in || 3600) }, PROVIDERS.google)
            .then(res).catch(rej);
        },
        error_callback: err => rej(new Error('google oauth error: ' + (err && err.type || 'unknown')))
      });
      tc.requestAccessToken({ prompt: 'consent' });
    });
  }

/* ---- connect: open the provider consent page, await the callback ---- */
  async function connect(provider, opts = {}) {
    const cfg = PROVIDERS[provider];
    if (!cfg) throw new Error('unknown provider: ' + provider);
    const clientId = opts.clientId || clientIds()[provider];
    if (!clientId) throw new Error('missing OAuth client id for ' + provider);
    const originCheck = validateOrigin(provider);
    if (!originCheck.ok) throw new Error(originCheck.error);
    if (provider === 'google' && typeof document !== 'undefined') {
      /* §20/§21: GIS is the ONLY normal Google route. If it cannot load we
         fail honestly ("temporarily unavailable — Retry") instead of
         silently downgrading to a legacy flow. The hand-built URL below is
         reachable ONLY through the explicit developer fallback flag. */
      const gis = await connectGoogleGis(clientId);
      if (gis) return gis;
      const legacyAllowed = (() => { try { return localStorage.getItem('solstice.oauth.legacyGoogleFallback') === '1'; } catch (e) { return false; } })();
      if (!legacyAllowed) { const e = /** @type {any} */ (new Error('Google sign-in temporarily unavailable — the Identity Services script failed to load. [Retry]')); e.code = 'gis-unavailable'; throw e; }
    }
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

  /* §13: pure callback validation — exact state match and staleness.
     Testable without a browser. */
  function validateCallback(pendingJson, payload) {
    let pending = null;
    try { pending = JSON.parse(pendingJson || 'null'); } catch (e) { return { ok: false, error: 'corrupt pending oauth state' }; }
    if (!pending) return { ok: false, error: 'no pending oauth flow' };
    if (Date.now() - pending.at > CALLBACK_MS) return { ok: false, error: 'stale oauth callback — ignored' };
    if (!payload || typeof payload.state !== 'string' || payload.state !== pending.state) return { ok: false, error: 'oauth state mismatch — ignored stale callback' };
    return { ok: true, pending };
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

  /* concurrent transports must not each fire a refresh with the same (possibly
     about-to-be-rotated) token: one winner, everyone else re-reads the result. */
  const inFlightRefresh = new Map();

  /* refresh where the provider issued a refresh token (§14); Google never does */
  async function refresh(provider) {
    const rec = read(provider);
    if (!rec || !rec.refreshToken) return false;
    const cfg = PROVIDERS[provider];
    if (!cfg || !cfg.tokenUrl) return false;
    const pending = inFlightRefresh.get(provider);
    if (pending) return pending;
    const work = (async () => {
      try {
        const body = new URLSearchParams({ client_id: clientIds()[provider], grant_type: 'refresh_token', refresh_token: rec.refreshToken });
        const r = await fetch(cfg.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
        const j = await r.json();
        if (!r.ok || !j.access_token) return false;
        /* §10 rotation: the provider may rotate refresh tokens — the newest one
           is authoritative; the old is kept only when the response omits one. */
        const newRefreshToken = j.refresh_token != null ? j.refresh_token : rec.refreshToken;
        write(provider, { ...rec, token: j.access_token, expiresAt: Date.now() + (j.expires_in || 3600) * 1000, refreshToken: newRefreshToken });
        return true;
      } catch (e) { return false; }
    })();
    inFlightRefresh.set(provider, work);
    try { return await work; }
    finally { if (inFlightRefresh.get(provider) === work) inFlightRefresh.delete(provider); }
  }

  function authState(provider) {
    const rec = read(provider);
    if (!rec || !rec.token) return 'disconnected';
    if (rec.expiresAt && Date.now() > rec.expiresAt) return 'expired';
    return 'ok';
  }

  return {
    PROVIDERS, clientIds, setClientIds, connect, refresh, clear, read, write, transport, authState,
    handleRedirectIfPresent, validateCallback, loadGis, configurationStatus, validateOrigin
  };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['OAuth'] = OAuth; }

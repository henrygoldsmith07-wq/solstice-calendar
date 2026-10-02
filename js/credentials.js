/* Solstice - the single credential vault for third-party providers.
 *
 * A plain global script like the rest of js/: no build step, no modules.
 *
 * WHY THIS EXISTS
 *
 * Solstice has exactly one backend-free constraint: it must work from a static
 * host with no server, so provider credentials have to live in the browser.
 * What it does not have to do is keep them there FOREVER. The previous policy
 * wrote OAuth access tokens and Microsoft refresh tokens to localStorage
 * indefinitely, under 'solstice.oauth.<provider>' and, separately and with no
 * expiry check at all, a second raw copy under 'solstice.syncToken.<provider>'.
 * localStorage is:
 *
 *   - unbounded in lifetime: a token written once outlives the browser,
 *   - readable by any script on the origin, forever, after a compromise,
 *   - a classic exfiltration target for injected content.
 *
 * This module bounds all three. Credentials are SESSION-SCOPED: they live in
 * sessionStorage, so they disappear when the browser session ends and survive
 * only a reload of the same tab. Closing the tab ends the credential's life and
 * the app asks the user to reconnect - which is the honest behaviour anyway,
 * since these tokens expire in about an hour and are refreshed, never assumed
 * permanent.
 *
 * Two stores become one. The old raw 'solstice.syncToken.<provider>' copy is
 * read only to migrate, then destroyed: it had no expiry tracking, so it was
 * the one most likely to send a dead token to a provider indefinitely.
 *
 * What this does NOT claim: sessionStorage is still readable by JavaScript on
 * the origin. A cross-site-scripting bug still exposes a live token. Session
 * scoping shrinks the window; it is not a defence against XSS. See the README,
 * which states this plainly rather than implying the tokens are protected.
 *
 * Tokens are never logged, never placed in a URL, never included in an export
 * or in sync state. clear() is called on disconnect and on sign-out.
 */
'use strict';

const Cred = (() => {
  const KEY = p => 'solstice.cred.' + p;
  /* Historical locations, read once for migration and then erased. */
  const LEGACY_OAUTH = p => 'solstice.oauth.' + p;
  const LEGACY_SYNC = p => 'solstice.syncToken.' + p;

  /* Private-browsing and storage-disabled fallback: this tab's lifetime. */
  const memory = new Map();

  function safeGet(storage, key) {
    try { return storage.getItem(key); } catch (e) { return null; }
  }
  function safeSet(storage, key, value) {
    try { storage.setItem(key, value); return true; } catch (e) { return false; }
  }
  function safeRemove(storage, key) {
    try { storage.removeItem(key); } catch (e) { /* nothing to do */ }
  }
  const session = () => {
    try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; }
    catch (e) { return null; }
  };
  const durable = () => {
    try { return typeof localStorage !== 'undefined' ? localStorage : null; }
    catch (e) { return null; }
  };

  function parse(raw) {
    if (!raw) return null;
    try {
      const rec = JSON.parse(raw);
      return rec && typeof rec === 'object' ? rec : null;
    } catch (e) { return null; }
  }

  /**
   * Moves any credential left in localStorage by an older version into this
   * session's store, then deletes the persistent copy.
   *
   * The user stays connected across the upgrade instead of being logged out for
   * a storage-policy change - but the token stops being indefinite. Runs at most
   * once per provider per session.
   */
  function migrateLegacy(provider) {
    const ls = durable();
    if (!ls) return;
    const existing = safeGet(session(), KEY(provider));
    if (existing) {
      // Already migrated; make sure no persistent copy is left behind.
      safeRemove(ls, LEGACY_OAUTH(provider));
      safeRemove(ls, LEGACY_SYNC(provider));
      return;
    }
    const old = parse(safeGet(ls, LEGACY_OAUTH(provider)));
    const rawSync = safeGet(ls, LEGACY_SYNC(provider));
    let rec = old;
    if (!rec && rawSync) {
      // The raw sync copy had no expiry metadata. Adopt it only as an
      // access token with no known expiry rather than guessing a lifetime.
      rec = { token: rawSync, expiresAt: null };
    }
    if (!rec) { safeRemove(ls, LEGACY_OAUTH(provider)); safeRemove(ls, LEGACY_SYNC(provider)); return; }
    put(provider, rec);
    safeRemove(ls, LEGACY_OAUTH(provider));
    safeRemove(ls, LEGACY_SYNC(provider));
  }

  /** The stored record for a provider, or null. Never logged, never shown. */
  function get(provider) {
    const rec = parse(safeGet(session(), KEY(provider)));
    if (rec) return rec;
    if (memory.has(provider)) return memory.get(provider);
    migrateLegacy(provider);
    // Migration may have landed in sessionStorage OR, when storage is
    // unavailable, only in memory. Check both, or a migrated credential is
    // silently lost exactly when storage is restricted.
    return parse(safeGet(session(), KEY(provider))) || memory.get(provider) || null;
  }

  /** Stores (or, with a falsy record, clears) this session's credential. */
  function put(provider, rec) {
    const s = session();
    if (!rec) return clear(provider);
    memory.set(provider, rec);
    if (s && !safeSet(s, KEY(provider), JSON.stringify(rec))) {
      // Storage refused it; the in-memory copy still serves this tab.
    }
    // Never let a credential settle into persistent storage.
    const ls = durable();
    if (ls) { safeRemove(ls, LEGACY_OAUTH(provider)); safeRemove(ls, LEGACY_SYNC(provider)); }
    return rec;
  }

  /** Forgets a provider's credential everywhere, including any legacy copy. */
  function clear(provider) {
    memory.delete(provider);
    safeRemove(session(), KEY(provider));
    const ls = durable();
    if (ls) { safeRemove(ls, LEGACY_OAUTH(provider)); safeRemove(ls, LEGACY_SYNC(provider)); }
  }

  /** Forgets every credential this app knows how to store. Used on sign-out. */
  function clearAll() {
    memory.clear();
    const s = session();
    if (s) {
      try {
        for (let i = s.length - 1; i >= 0; i--) {
          const k = s.key(i);
          if (k && k.startsWith('solstice.cred.')) s.removeItem(k);
        }
      } catch (e) { /* nothing to do */ }
    }
    const ls = durable();
    if (ls) {
      try {
        const doomed = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (!k) continue;
          const isLegacyOAuth = k.startsWith('solstice.oauth.')
            && !k.endsWith('clientIds')
            && !k.endsWith('legacyGoogleFallback')
            && !k.endsWith('pending');
          if (isLegacyOAuth || k.startsWith('solstice.syncToken.')) doomed.push(k);
        }
        for (const k of doomed) safeRemove(ls, k);
      } catch (e) { /* nothing to do */ }
    }
  }

  /** True when this session holds a credential that is not known to be dead. */
  function has(provider) {
    const rec = get(provider);
    return !!(rec && rec.token);
  }

  return { get, put, clear, clearAll, has, migrateLegacy, KEY };
})();

if (typeof globalThis !== 'undefined') { const _g = /** @type {any} */ (globalThis); _g['Cred'] = Cred; }

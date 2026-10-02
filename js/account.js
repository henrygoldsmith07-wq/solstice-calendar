/* Solstice - Google account and cross-device sync.
 *
 * A plain global script like the rest of js/: no build step, no modules.
 *
 * Solstice is a local-first calendar and stays one. This module is inert
 * unless a deployment configures accounts: opening index.html from disk, or
 * serving the repo statically without the api/ functions, reaches no endpoint
 * and the account row never appears in Settings.
 *
 * Sync carries exactly the backup Export/Import already produces
 * (Store.getData / Store.replaceData), so there is one shape and one restore
 * path to keep correct rather than two that can drift apart.
 *
 * Conflict detection lives on the SERVER. This client sends the revision it
 * last saw as `base_revision` and the server advances that revision inside the
 * same statement that checks it. The previous shape - GET updated_at, compare
 * in JavaScript, then PUT - was a TOCTOU race in which two devices could both
 * read one revision, both decide nothing had changed, and both PUT, silently
 * destroying whichever upload landed second.
 */
'use strict';

(function () {
  const SIGNED_OUT = { available: false, user: null };

  /** Who is signed in, and whether sign-in exists on this deployment at all. */
  async function fetchAccount() {
    try {
      const res = await fetch('/api/auth/session', { headers: { accept: 'application/json' } });
      if (!res.ok) return SIGNED_OUT;
      const body = await res.json();
      return { available: Boolean(body.available), user: body.user || null };
    } catch {
      // file:// or a plain static host has no API routes. "No accounts" is the
      // right answer there, not a broken screen.
      return SIGNED_OUT;
    }
  }

  function startGoogleSignIn() {
    // A full navigation: the consent screen is Google's page, not ours.
    globalThis.location.href = '/api/auth/google';
  }

  async function signOut() {
    // Drop provider credentials in the same gesture: signing out of Solstice
    // must not leave Google/Microsoft calendar tokens behind in this browser.
    // Failures here are not worth blocking the sign-out over.
    try { if (typeof Cred !== 'undefined' && Cred) Cred.clearAll(); } catch { /* noop */ }
    try { await fetch('/api/auth/signout', { method: 'POST' }); } catch { /* never fails loudly */ }
  }

  /**
   * Reads the stored snapshot's identity - never its payload.
   *
   * `revision` is 0 when the account holds nothing yet. It is the only token
   * the write path needs, so a device does not have to download a whole
   * calendar merely to find out whether it is stale.
   */
  async function fetchRemoteState() {
    try {
      const res = await fetch('/api/sync', { headers: { accept: 'application/json' } });
      if (!res.ok) return null;
      const body = await res.json();
      const state = body.state || null;
      return {
        revision: state ? (Number.isInteger(state.revision) ? state.revision : 1) : 0,
        updatedAt: (state && state.updated_at) || null
      };
    } catch {
      return null;
    }
  }

  /**
   * Uploads `data` (whatever Store.getData() returned) only if the account is
   * still at `baseRevision`.
   *
   * The precondition is enforced by the server in the same statement that
   * writes, so this single request is race-free - there is no read, compare
   * and then write to interleave. A stale device gets `conflict` and never
   * overwrites a copy it has not seen. `force` is the user's explicit,
   * confirmed overwrite and is still applied atomically.
   */
  async function push(data, baseRevision, force) {
    const res = await fetch('/api/sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payload: data,
        version: 1,
        base_revision: Number.isInteger(baseRevision) ? baseRevision : 0,
        force: force === true
      })
    });
    if (res.status === 401) return { status: 'signed-out' };
    if (res.status === 503) return { status: 'unavailable', message: 'Sync is not configured for this deployment.' };
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      return {
        status: 'conflict',
        remoteRevision: Number.isInteger(body.revision) ? body.revision : null,
        remoteUpdatedAt: body.updated_at || null,
        message: body.error || 'Another device saved changes to this account.'
      };
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { status: 'error', message: body.error || ('Sync failed (' + res.status + ')') };
    }
    const body = await res.json();
    return {
      status: 'ok',
      updatedAt: body.updated_at,
      revision: Number.isInteger(body.revision) ? body.revision : null
    };
  }

  /** Downloads this account's backup, for the caller to confirm and restore. */
  async function pull() {
    const res = await fetch('/api/sync', { headers: { accept: 'application/json' } });
    if (res.status === 401) return { status: 'signed-out' };
    if (res.status === 503) return { status: 'unavailable', message: 'Sync is not configured for this deployment.' };
    if (!res.ok) return { status: 'error', message: 'Sync failed (' + res.status + ')' };
    const body = await res.json();
    if (!body.state || !body.state.payload || !Array.isArray(body.state.payload.events)) {
      return { status: 'empty', revision: 0, updatedAt: null };
    }
    return {
      status: 'ok',
      data: body.state.payload,
      updatedAt: body.state.updated_at,
      revision: Number.isInteger(body.state.revision) ? body.state.revision : 1
    };
  }

  /**
   * Removes the account's copy. This device keeps its calendar.
   *
   * `baseRevision` is sent as a precondition when known, so a device cannot
   * delete a snapshot another device replaced in the meantime.
   */
  async function deleteRemote(baseRevision) {
    const headers = {};
    if (Number.isInteger(baseRevision) && baseRevision > 0) {
      headers['x-solstice-base-revision'] = String(baseRevision);
    }
    const res = await fetch('/api/sync', { method: 'DELETE', headers });
    if (res.status === 409) {
      const body = await res.json().catch(() => ({}));
      return {
        status: 'conflict',
        remoteRevision: Number.isInteger(body.revision) ? body.revision : null,
        message: body.error || 'Another device changed this account.'
      };
    }
    if (res.status === 401) return { status: 'signed-out' };
    if (!res.ok) return { status: 'error', message: 'Delete failed (' + res.status + ')' };
    return { status: 'empty', revision: 0 };
  }

  /**
   * Reads and clears the ?signin=... the OAuth callback returns with, so a
   * refresh does not repeat the message.
   */
  function consumeSignInOutcome() {
    const params = new URLSearchParams(globalThis.location.search);
    const outcome = params.get('signin');
    if (!outcome) return null;
    params.delete('signin');
    params.delete('reason');
    const query = params.toString();
    globalThis.history.replaceState({}, '', globalThis.location.pathname + (query ? '?' + query : ''));
    if (outcome === 'ok') return 'Signed in.';
    if (outcome === 'cancelled') return 'Sign-in cancelled.';
    return 'Sign-in failed. Please try again.';
  }

  globalThis.Account = {
    fetchAccount, startGoogleSignIn, signOut, fetchRemoteState,
    push, pull, deleteRemote, consumeSignInOutcome
  };
})();

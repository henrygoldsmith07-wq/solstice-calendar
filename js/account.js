/* Solstice — Google account and cross-device sync.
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
    try { await fetch('/api/auth/signout', { method: 'POST' }); } catch { /* never fails loudly */ }
  }

  async function remoteUpdatedAt() {
    const res = await fetch('/api/sync', { headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body = await res.json();
    return (body.state && body.state.updated_at) || null;
  }

  /**
   * Uploads `data` (whatever Store.getData() returned).
   *
   * `expected` is the timestamp the caller believes is on the server; when the
   * server has moved on the push is refused as a conflict rather than
   * overwriting a copy this device has never seen. `force` overwrites after
   * the user has been asked.
   */
  async function push(data, expected, force) {
    if (!force) {
      const actual = await remoteUpdatedAt();
      if (actual !== expected) return { status: 'conflict', remoteUpdatedAt: actual };
    }
    const res = await fetch('/api/sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: data, version: 1 })
    });
    if (res.status === 401) return { status: 'signed-out' };
    if (res.status === 503) return { status: 'unavailable', message: 'Sync is not configured for this deployment.' };
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { status: 'error', message: body.error || ('Sync failed (' + res.status + ')') };
    }
    const body = await res.json();
    return { status: 'ok', updatedAt: body.updated_at };
  }

  /** Downloads this account's backup, for the caller to confirm and restore. */
  async function pull() {
    const res = await fetch('/api/sync', { headers: { accept: 'application/json' } });
    if (res.status === 401) return { status: 'signed-out' };
    if (res.status === 503) return { status: 'unavailable', message: 'Sync is not configured for this deployment.' };
    if (!res.ok) return { status: 'error', message: 'Sync failed (' + res.status + ')' };
    const body = await res.json();
    if (!body.state || !body.state.payload || !Array.isArray(body.state.payload.events)) {
      return { status: 'empty' };
    }
    return { status: 'ok', data: body.state.payload, updatedAt: body.state.updated_at };
  }

  /** Removes the account's copy. This device keeps its calendar. */
  async function deleteRemote() {
    const res = await fetch('/api/sync', { method: 'DELETE' });
    if (!res.ok) return { status: 'error', message: 'Delete failed (' + res.status + ')' };
    return { status: 'empty' };
  }

  /**
   * Reads and clears the ?signin=… the OAuth callback returns with, so a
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
    fetchAccount, startGoogleSignIn, signOut, remoteUpdatedAt,
    push, pull, deleteRemote, consumeSignInOutcome
  };
})();

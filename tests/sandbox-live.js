'use strict';
/* §13 live-provider sandbox validation: tests/sandbox-live.js
   OPTIONAL integration path against REAL provider APIs using dedicated test
   accounts. Runs ONLY when SOLSTICE_SANDBOX_* variables are set; CI and
   npm test skip it entirely. NEVER point it at a personal calendar.
     SOLSTICE_SANDBOX_GOOGLE_TOKEN / SOLSTICE_SANDBOX_MS_TOKEN
     SOLSTICE_SANDBOX_GOOGLE_CAL  / SOLSTICE_SANDBOX_MS_CAL
   Flow: create remote -> pull -> edit in Solstice -> push -> edit remotely ->
   pull -> delete -> sync. */
const path = require('path');
if (!process.env.SOLSTICE_SANDBOX_GOOGLE_TOKEN && !process.env.SOLSTICE_SANDBOX_MS_TOKEN) {
  console.log('sandbox: skipped (no SOLSTICE_SANDBOX_* credentials configured)');
  process.exit(0);
}
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js',
  'oauth.js', 'sync-dates.js', 'sync-recurrence.js', 'sync.js']) require(__dirname + '/../js/' + f);
const U = globalThis.U, Store = globalThis.Store, Sync = globalThis.Sync;

/* §28: never leak credentials — redact tokens from anything we print */
const secrets = new Set();
function redact(msg) {
  let out = String(msg);
  for (const tok of secrets) if (tok) out = out.split(tok).join('<redacted>');
  return out.replace(/Bearer [A-Za-z0-9-._~+/]+/g, 'Bearer <redacted>');
}
const origErr = console.error;
console.error = (...args) => origErr(...args.map(a => typeof a === 'string' ? redact(a) : a));

(async () => {
  await Store.ready;
  const today = U.today();
  let failures = 0;
  const check = (c, l) => { if (c) console.log('  ok ' + l); else { failures++; console.error('  FAIL ' + l); } };

  for (const [provider, tokenVar, calVar] of [
    ['google', 'SOLSTICE_SANDBOX_GOOGLE_TOKEN', 'SOLSTICE_SANDBOX_GOOGLE_CAL'],
    ['microsoft', 'SOLSTICE_SANDBOX_MS_TOKEN', 'SOLSTICE_SANDBOX_MS_CAL']]) {
    const token = process.env[tokenVar], cal = process.env[calVar];
    if (!token || !cal) continue;
    secrets.add(token);
    console.log('sandbox:' + provider);
    const bearer = { fetch: (url, opts) => globalThis.fetch(url, Object.assign({}, opts, {
      headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + token }) })) };
    const A = globalThis.SyncAdapters[provider];

    const created = await A.pushCreate(bearer, cal, A.toRemote({ id: 'sb1', title: 'Solstice sandbox ' + Date.now(),
      date: U.addDays(today, 2), start: 600, end: 660 }));
    const remoteId = A.remoteIdOf(created);
    check(!!remoteId, 'create remote event');

    const rep1 = await Sync.syncCalendar(provider, cal, bearer);
    check(rep1.pulled >= 1, 'pulled the created event');

    const local = Store.events().find(e => e.title && e.title.startsWith('Solstice sandbox'));
    Store.updateEvent(local.id, { title: local.title + ' (edited)' });
    await Sync.pushLocalChange(local.id, 'update', bearer);
    const map = Store.getSyncRow('mapl:' + provider + ':' + local.id);
    const remote = await A.pull(bearer, cal, null);
    check(remote.events.some(e => A.remoteIdOf(e) === map.remoteEventId && e.title.includes('(edited)')), 'pushed edit visible remotely');

    /* §24: simulate the external edit with a REAL provider payload — build a
       local equivalent, mutate it, and convert through adapter.toRemote so we
       never push common-model rows (title vs summary/subject) at the API. */
    const row = remote.events.find(e => A.remoteIdOf(e) === map.remoteEventId);
    const localEquiv = provider === 'google'
      ? A.toLocal(row)
      : A.toLocal(row);
    const localPatch = globalThis.Sync._internal.applyRemoteToLocal(localEquiv);
    const editedLocal = Object.assign({}, localPatch, { title: (localPatch.title || '') + ' remote', id: 'sb-edit' });
    const editedRemotePayload = A.toRemote(editedLocal);
    await A.pushUpdate(bearer, cal, A.remoteIdOf(row), editedRemotePayload);
    // §25: fetch the remote and verify the edit actually landed there
    const verify = await A.pull(bearer, cal, null);
    check(verify.events.some(e => A.remoteIdOf(e) === A.remoteIdOf(row) &&
      (provider === 'google' ? e.title : e.title).includes('remote')), 'remote edit verified via provider fetch');
    await Sync.syncCalendar(provider, cal, bearer);
    // all-day round trip
    const alldayRemote = A.toRemote({ id: 'sb-allday', title: 'Sandbox allday', date: U.addDays(today, 5), start: null, end: null, enddate: U.addDays(today, 6) });
    const alldayCreated = await A.pushCreate(bearer, cal, alldayRemote);
    await Sync.syncCalendar(provider, cal, bearer);
    check(Store.events().some(e => e.title === 'Sandbox allday' && e.start == null), 'all-day event imported as genuine all-day');
    try { await A.pushDelete(bearer, cal, A.remoteIdOf(alldayCreated)); } catch (e) { /* cleanup */ }

    // timezone event: Europe/London summer
    const tzRemote = provider === 'google'
      ? Object.assign(A.toRemote({ id: 'sb-tz', title: 'Sandbox tz', date: U.addDays(today, 7), start: 600, end: 660 }), { start: { dateTime: U.addDays(today, 7) + 'T10:00:00+01:00' }, end: { dateTime: U.addDays(today, 7) + 'T11:00:00+01:00' } })
      : Object.assign(A.toRemote({ id: 'sb-tz', title: 'Sandbox tz', date: U.addDays(today, 7), start: 600, end: 660 }), { start: { dateTime: U.addDays(today, 7) + 'T10:00:00.000', timeZone: 'Europe/London' }, end: { dateTime: U.addDays(today, 7) + 'T11:00:00.000', timeZone: 'Europe/London' } });
    const tzCreated = await A.pushCreate(bearer, cal, tzRemote);
    await Sync.syncCalendar(provider, cal, bearer);
    const tzLocal = Store.events().find(e => e.title === 'Sandbox tz');
    check(tzLocal && tzLocal.start === 600, 'timezone event keeps its wall time');
    try { await A.pushDelete(bearer, cal, A.remoteIdOf(tzCreated)); } catch (e) { /* cleanup */ }

    const recurBase = A.toRemote({ id: 'sb2', title: 'Sandbox recur', date: U.addDays(today, 3), start: 480, end: 540 });
    const recurPayload = Object.assign({}, recurBase, provider === 'google'
      ? { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }
      : { recurrence: { pattern: { type: 'daily', interval: 1 }, range: { type: 'numbered', numberOfOccurrences: 3 } } });
    const recur = await A.pushCreate(bearer, cal, recurPayload);
    await Sync.syncCalendar(provider, cal, bearer);
    check(Store.events().some(e => e.title === 'Sandbox recur' && e.recur), 'recurring event imported');

    const mid = A.remoteIdOf(created);
    await A.pushDelete(bearer, cal, mid);
    await Sync.syncCalendar(provider, cal, bearer);
    check(!Store.findEvent(local.id), 'remote delete removes the local copy');

    for (const id of [remoteId, A.remoteIdOf(recur)]) { try { await A.pushDelete(bearer, cal, id); } catch (e) { /* already gone */ } }
  }
  console.log('sandbox: ' + (failures ? failures + ' FAILURE(S)' : 'all checks passed'));
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

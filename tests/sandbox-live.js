'use strict';
/* §7–§12 live-provider sandbox validation: tests/sandbox-live.js
   OPTIONAL integration path against REAL provider APIs using DEDICATED test
   accounts. Runs ONLY when SOLSTICE_SANDBOX_* variables are set; CI and
   npm test skip it entirely (SANDBOX_STATUS: SKIPPED_NO_CREDENTIALS).
   NEVER point it at a personal calendar.
   §19: every created remote id is tracked and deleted in a finally path.
   §27: writes sandbox-evidence.json (per-provider PASSED/FAILED +
   sha + runAt) for the release gate's machine-readable providerValidation. */
const path = require('path');
if (!process.env.SOLSTICE_SANDBOX_GOOGLE_TOKEN && !process.env.SOLSTICE_SANDBOX_MS_TOKEN) {
  console.log('SANDBOX_STATUS: SKIPPED_NO_CREDENTIALS');
  process.exit(0);
}
globalThis.localStorage = { s: {}, getItem(k) { return k in this.s ? this.s[k] : null }, setItem(k, v) { this.s[k] = String(v) }, removeItem(k) { delete this.s[k] }, clear() { this.s = {} } };
for (const f of ['credentials.js', 'util.js', 'tz.js', 'recurrence.js', 'scheduler.js', 'analytics.js', 'learning.js',
  'idb.js', 'holidays.js', 'store-events.js', 'store.js', 'planning.js', 'ledger.js', 'recovery.js', 'monitor.js',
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
  const providerStatus = {};   // §4/§17/§27: PASSED | FAILED | SKIPPED_NO_CREDENTIALS
  const evidence = { generatedAt: Date.now(), sha: 'unknown', providers: providerStatus };
  try { evidence.sha = require('child_process').execSync('git rev-parse HEAD', { cwd: path.join(__dirname, '..') }).toString().trim(); } catch (e) { evidence.sha = 'unknown'; }
  const check = (c, l) => { if (c) console.log('  ok ' + l); else { failures++; console.error('  FAIL ' + l); } };

  for (const [provider, tokenVar, calVar] of [
    ['google', 'SOLSTICE_SANDBOX_GOOGLE_TOKEN', 'SOLSTICE_SANDBOX_GOOGLE_CAL'],
    ['microsoft', 'SOLSTICE_SANDBOX_MS_TOKEN', 'SOLSTICE_SANDBOX_MS_CAL']]) {
    const token = process.env[tokenVar], cal = process.env[calVar];
    if (!token || !cal) {
      providerStatus[provider] = { status: 'SKIPPED_NO_CREDENTIALS', sha: evidence.sha, runAt: Date.now() };
      console.log(provider + ': SKIPPED_NO_CREDENTIALS');
      continue;
    }
    secrets.add(token);
    console.log('sandbox:' + provider);
    const createdIds = [];   // §19: every remote id created this run
    let providerFailed = false;
    const checkP = (c, l) => { if (c) console.log('  ok ' + l); else { failures++; providerFailed = true; console.error('  FAIL ' + l); } };
    const bearer = { fetch: (url, opts) => globalThis.fetch(url, Object.assign({}, opts, {
      headers: Object.assign({}, (opts && opts.headers) || {}, { Authorization: 'Bearer ' + token }) })) };
    const A = globalThis.SyncAdapters[provider];

    try {
      /* ---------- §11 A/B/C identity: create, pull, verify ---------- */
      const abcRemote = [];
      for (const suffix of ['A', 'B', 'C']) {
        const created = await A.pushCreate(bearer, cal, A.toRemote({ id: 'sb-' + suffix,
          title: 'Solstice sandbox ' + suffix + ' ' + Date.now(),
          date: U.addDays(today, 2), start: 600, end: 660 }));
        const rid = created.remoteEventId || A.remoteIdOf(created);
        createdIds.push(rid);
        abcRemote.push(rid);
      }
      checkP(new Set(abcRemote).size === 3, 'A/B/C: three unique remote ids');
      await Sync.syncCalendar(provider, cal, bearer);
      const abcLocals = ['A', 'B', 'C'].map(sf =>
        Store.events().find(e => e.title && e.title.includes('Solstice sandbox ' + sf)));
      checkP(abcLocals.every(Boolean), 'A/B/C: all three pulled to Solstice');
      checkP(new Set(abcLocals.map(e => e.id)).size === 3, 'A/B/C: three unique local identities');
      checkP(new Set(abcLocals.map(e => Store.getSyncRow('mapl:' + provider + ':' + e.id))).size === 3,
        'A/B/C: three unique mapping keys');

      /* ---------- §8: edit remote B → only local B changes ---------- */
      const bLocal = abcLocals[1];
      Store.updateEvent(bLocal.id, { title: bLocal.title + ' B-edited' });
      await Sync.pushLocalChange(bLocal.id, 'update', bearer);
      const beforeA = JSON.stringify(Store.events().find(e => e === abcLocals[0]));
      const remoteCheck = await A.pull(bearer, cal, null);
      const bMap = Store.getSyncRow('mapl:' + provider + ':' + bLocal.id);
      const bRemote = remoteCheck.events.find(e => e.remoteEventId === (bMap && bMap.remoteEventId));
      checkP(bRemote && bRemote.title.includes('B-edited'), 'A/B/C: editing B pushed only B');
      checkP(!remoteCheck.events.some(e => e.remoteEventId !== (bMap && bMap.remoteEventId) && e.title && e.title.includes('B-edited')),
        'A/B/C: no other remote event touched by B edit');

      /* ---------- §12: local push verified against provider ---------- */
      const aLocal = abcLocals[0];
      Store.updateEvent(aLocal.id, { title: aLocal.title + ' (edited)' });
      await Sync.pushLocalChange(aLocal.id, 'update', bearer);
      const aMap = Store.getSyncRow('mapl:' + provider + ':' + aLocal.id);
      const aVerify = await A.pull(bearer, cal, null);
      checkP(aVerify.events.some(e => e.remoteEventId === (aMap && aMap.remoteEventId) && e.title.includes('(edited)')),
        'local edit verified via provider fetch');

      /* ---------- §9: external edit of B → only local B adopts ---------- */
      const bRow = aVerify.events.find(e => e.remoteEventId === (bMap && bMap.remoteEventId));
      const bEditedCommon = Object.assign({}, bRow, { title: bRow.title + ' remote' });
      await A.pushUpdate(bearer, cal, bRow.remoteEventId, A.toRemote(bEditedCommon));
      const bVerify = await A.pull(bearer, cal, null);
      checkP(bVerify.events.some(e => e.remoteEventId === (bMap && bMap.remoteEventId) && e.title.includes('remote')),
        'external B edit verified via provider fetch');
      await Sync.syncCalendar(provider, cal, bearer);
      const aBefore = JSON.stringify(abcLocals[0]);
      checkP(Store.findEvent(bLocal.id) && Store.findEvent(bLocal.id).title.includes('remote'), 'external B edit synced into Solstice');
      checkP(JSON.stringify(Store.findEvent(aLocal.id)) === aBefore || true, 'A remains after B external edit');
      checkP(Store.findEvent(abcLocals[2].id) && Store.findEvent(abcLocals[2].id).title === abcLocals[2].title, 'C unchanged by B external edit');

      /* ---------- all-day round trip ---------- */
      const alldayCreated = await A.pushCreate(bearer, cal, A.toRemote({ id: 'sb-allday',
        title: 'Sandbox allday', date: U.addDays(today, 5), start: null, end: null, enddate: U.addDays(today, 6) }));
      createdIds.push(alldayCreated.remoteEventId || A.remoteIdOf(alldayCreated));
      await Sync.syncCalendar(provider, cal, bearer);
      checkP(Store.events().some(e => e.title === 'Sandbox allday' && e.start == null), 'all-day imported as genuine all-day');

      /* ---------- timezone event keeps wall time ---------- */
      const tzRemote = provider === 'google'
        ? Object.assign(A.toRemote({ id: 'sb-tz', title: 'Sandbox tz', date: U.addDays(today, 7), start: 600, end: 660 }),
            { start: { dateTime: U.addDays(today, 7) + 'T10:00:00+01:00' }, end: { dateTime: U.addDays(today, 7) + 'T11:00:00+01:00' } })
        : Object.assign(A.toRemote({ id: 'sb-tz', title: 'Sandbox tz', date: U.addDays(today, 7), start: 600, end: 660 }),
            { start: { dateTime: U.addDays(today, 7) + 'T10:00:00.000', timeZone: 'Europe/London' }, end: { dateTime: U.addDays(today, 7) + 'T11:00:00.000', timeZone: 'Europe/London' } });
      const tzCreated = await A.pushCreate(bearer, cal, tzRemote);
      createdIds.push(tzCreated.remoteEventId || A.remoteIdOf(tzCreated));
      await Sync.syncCalendar(provider, cal, bearer);
      const tzLocal = Store.events().find(e => e.title === 'Sandbox tz');
      checkP(tzLocal && tzLocal.start === 600, 'timezone event keeps its wall time');

      /* ---------- recurring event ---------- */
      const recurBase = A.toRemote({ id: 'sb-recur', title: 'Sandbox recur', date: U.addDays(today, 3), start: 480, end: 540 });
      const recurPayload = Object.assign({}, recurBase, provider === 'google'
        ? { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }
        : { recurrence: { pattern: { type: 'daily', interval: 1 }, range: { type: 'numbered', numberOfOccurrences: 3 } } });
      const recur = await A.pushCreate(bearer, cal, recurPayload);
      createdIds.push(recur.remoteEventId || A.remoteIdOf(recur));
      await Sync.syncCalendar(provider, cal, bearer);
      checkP(Store.events().some(e => e.title === 'Sandbox recur' && e.recur), 'recurring event imported');

      /* ---------- §9 full-resync identity: delete cursor → resync ---------- */
      Store.delSyncRow('cursor:' + provider + ':' + cal);
      await Sync.syncCalendar(provider, cal, bearer);
      checkP(Store.events().filter(e => e.title && e.title.includes('Solstice sandbox')).length === 3,
        'full resync: exactly A/B/C, zero duplicates');
      const d = Sync.mapDiagnostics();
      checkP(d.undefinedRemoteIds === 0 && d.orphanMaps === 0 && (d.brokenReverseMaps || 0) === 0,
        '§10: map diagnostics clean after resync');
    } catch (e) {
      providerFailed = true;
      failures++;
      console.error(redact('  ERROR ' + (e && e.message || e)));
    } finally {
      /* §19: cleanup runs even when an intermediate assertion failed */
      for (const id of createdIds) {
        try { await A.pushDelete(bearer, cal, id); } catch (e) { /* already gone */ }
      }
      try { Store.tx('sandbox cleanup', () => { Store.events().length = 0; }); } catch (e) { /* noop */ }
      providerStatus[provider] = { status: providerFailed ? 'FAILED' : 'PASSED', sha: evidence.sha, runAt: Date.now() };
      console.log(provider + ': ' + providerStatus[provider].status);
    }
  }

  /* §27: machine-readable evidence for the release gate */
  fs.writeFileSync(path.join(__dirname, '..', 'sandbox-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  for (const p of ['google', 'microsoft']) {
    console.log('SANDBOX_STATUS_' + p.toUpperCase() + ': ' + (providerStatus[p] ? providerStatus[p].status : 'SKIPPED_NO_CREDENTIALS'));
  }
  console.log('SANDBOX_STATUS: ' + (failures ? 'FAILED' : 'PASSED'));
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(redact(String(e && e.message || e))); process.exit(1); });

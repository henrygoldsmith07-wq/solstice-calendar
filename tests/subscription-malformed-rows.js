'use strict';

let pass = 0, fail = 0;
function eq(a, e, label) {
  if (JSON.stringify(a) === JSON.stringify(e)) pass++;
  else { fail++; console.error(`✗ ${label}\n  expected ${JSON.stringify(e)}\n  actual   ${JSON.stringify(a)}`); }
}
function ok(value, label) { if (value) pass++; else { fail++; console.error('✗ ' + label); } }

globalThis.Store = {
  replaceSubscriptionEvents() { throw new Error('malformed rows must not replace events'); },
  setSubStatus() { throw new Error('malformed rows without identity must not persist status'); }
};
globalThis.ICS = { parse() { throw new Error('malformed rows must not parse feeds'); } };
require('../js/subscriptions.js');
const Subs = globalThis.Subs;

(async () => {
  let fetches = 0;
  Subs._setFetch(async () => { fetches++; throw new Error('malformed rows must not fetch'); });

  for (const row of [null, undefined, 'broken', 42, []]) {
    const result = await Subs.syncOne(row);
    eq(result, { ok: false, error: 'Invalid subscription' },
      `syncOne rejects malformed row ${String(row)}`);
  }
  eq(fetches, 0, 'malformed rows never reach the network');

  const now = Date.now();
  const valid = {
    id: 'valid', url: 'https://calendar.example/valid.ics',
    enabled: true, refreshMinutes: 15, lastFetched: now - 20 * 60000
  };
  const rows = [null, 'broken', 42, [], valid];
  eq(Subs.due(rows, now).map(s => s.id), ['valid'],
    'due ignores malformed rows while retaining a valid sibling');
  eq(Subs.due(null, now), [], 'due tolerates a malformed top-level collection');

  let synced = 0;
  Subs._setFetch(async () => {
    synced++;
    return { ok: true, status: 304, headers: { get: () => null }, text: async () => '' };
  });
  const deps = { replaceSubscriptionEvents() {}, setSubStatus() {} };
  const direct = await Subs.syncOne(valid, deps);
  ok(direct.ok && direct.unchanged, 'valid sibling remains syncable after malformed rows');
  eq(synced, 1, 'valid sibling performs exactly one request');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

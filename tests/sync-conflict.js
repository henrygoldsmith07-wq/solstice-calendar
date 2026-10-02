'use strict';
/* Node test runner: node tests/sync-conflict.js
   Cross-device sync lost-update protection.

   Before this suite the whole conflict story was "GET updated_at, compare it in
   the client, then PUT". That is a TOCTOU race: two devices can both read the
   same revision, both conclude nothing changed, and both PUT, with the second
   silently destroying the first device's newer calendar.

   These tests pin the replacement contract:
     - every write carries base_revision
     - the server checks AND advances that revision in one statement
     - a stale write is refused with 409 and never overwrites
     - two devices holding the same revision cannot both win

   The store below implements the documented semantics of the SQL in
   api/_lib/db.js, including Postgres' single-statement atomicity: the check and
   the write cannot be interleaved, exactly as a row lock prevents it. */

process.env.AUTH_SECRET = 'test-secret-not-a-real-one';

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('x ' + l); } };

/* ------------------------------------------------------------------ *
 * In-memory stand-in for user_state.
 *
 * FIXED_TIMESTAMP is deliberate: every write reports the same updated_at. A
 * timestamp-based scheme would call these writes indistinguishable; a revision
 * must still tell them apart. That is the clock edge case, tested rather than
 * assumed.
 * ------------------------------------------------------------------ */
const FIXED_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const USER_ID = '11111111-1111-1111-1111-111111111111';

function makeStore() {
  const users = new Map([[USER_ID, { id: USER_ID, email: 'person@example.com' }]]);
  const state = new Map();   // userId -> { payload, version, revision }
  let writes = 0;
  const revOf = (userId) => (state.get(userId) ? state.get(userId).revision : 0);
  const rowFor = (userId) => ({
    user_id: userId, payload: null, updated_at: FIXED_TIMESTAMP, version: 1, revision: revOf(userId)
  });
  const store = { users, state, writeCount: () => writes };
  store.query = async function query(text, params = []) {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (/select \* from users where id/.test(sql)) {
      return [users.get(params[0])].filter(Boolean);
    }

    if (/select payload, updated_at, version, revision from user_state/.test(sql)) {
      const row = state.get(params[0]);
      if (!row) return [];
      return [{ payload: row.payload, updated_at: FIXED_TIMESTAMP, version: row.version, revision: row.revision }];
    }

    if (/^delete from user_state/.test(sql)) { state.delete(params[0]); writes++; return []; }

    /* ---- create-only: INSERT ... ON CONFLICT DO NOTHING ---- */
    if (/^insert into user_state/.test(sql) && /on conflict \(user_id\) do nothing/i.test(sql)) {
      if (state.has(params[0])) return [];          // lost the race
      state.set(params[0], { payload: JSON.parse(params[1]), version: params[2], revision: 1 });
      writes++;
      return [rowFor(params[0])];
    }

    /* ---- forced overwrite: INSERT ... ON CONFLICT DO UPDATE ---- */
    if (/^insert into user_state/.test(sql) && /on conflict \(user_id\) do update/i.test(sql)) {
      const cur = state.get(params[0]);
      const revision = cur ? cur.revision + 1 : 1;
      state.set(params[0], { payload: JSON.parse(params[1]), version: params[2], revision });
      writes++;
      return [rowFor(params[0])];
    }

    /* ---- conditional update: the lost-update fix ---- */
    if (/^update user_state/.test(sql)) {
      if (!/where user_id = \$1 and revision = \$4/i.test(sql)) {
        throw new Error('writeState lost its revision precondition in SQL: ' + sql);
      }
      const [userId, payload, version, expected] = params;
      const cur = state.get(userId);
      // Single-statement atomicity: test and set with nothing in between.
      if (!cur || cur.revision !== expected) return [];
      state.set(userId, { payload: JSON.parse(payload), version, revision: cur.revision + 1 });
      writes++;
      return [rowFor(userId)];
    }

    throw new Error('fake store: unrecognised statement: ' + sql);
  };
  return store;
}

/* ------------------------------------------------------------------ *
 * Minimal req/res over the real handler.
 * ------------------------------------------------------------------ */
function makeReq(method, { body, cookie, headers = {} } = {}) {
  const chunks = body ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
  return {
    method,
    headers: Object.assign({ host: 'calendar.example', cookie: cookie || '' }, headers),
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; }
  };
}
function makeRes() {
  return {
    statusCode: 200, headers: {}, body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(b) { this.body = b; }
  };
}
async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch (e) { /* some responses are empty */ }
  return { status: res.statusCode, json, headers: res.headers };
}

const payload = (n) => ({ events: [{ id: 'e' + n, title: 'Event ' + n }], meta: { n } });

(async () => {
const { issueSession } = await import('../api/_lib/session.js');
const db = await import('../api/_lib/db.js');
const { default: handler } = await import('../api/sync.js');

const cookie = 'solstice_session=' + issueSession(USER_ID);

async function withStore(fn) {
  const store = makeStore();
  db.__setQueryExecutor(store.query);
  try { return await fn(store); } finally { db.__resetQueryExecutor(); }
}

/* ---------------- the regression itself ---------------- */

await withStore(async (store) => {
  // Both devices read the same empty account and both try to be first.
  const a = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));
  const b = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(2), base_revision: 0 } }));

  ok(a.status === 200, 'first upload succeeds (status ' + a.status + ')');
  ok(b.status === 409, 'a second first-upload is a 409, not a silent overwrite (status ' + b.status + ')');
  ok(b.json && b.json.conflict === true, 'conflict response is flagged as a conflict');
  ok(store.state.get(USER_ID).payload.meta.n === 1, 'the first writer kept their calendar');
});

await withStore(async () => {
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));

  // THE BUG. Both devices read revision 1, then both write it back.
  const deviceA = await call(handler, makeReq('GET', { cookie }));
  const deviceB = await call(handler, makeReq('GET', { cookie }));
  ok(deviceA.json.state.revision === 1 && deviceB.json.state.revision === 1,
    'both devices observe the same revision');

  // Genuinely concurrent: both writes are in flight before either resolves.
  const [writeA, writeB] = await Promise.all([
    call(handler, makeReq('PUT', { cookie, body: { payload: payload('A'), base_revision: 1 } })),
    call(handler, makeReq('PUT', { cookie, body: { payload: payload('B'), base_revision: 1 } }))
  ]);

  const statuses = [writeA.status, writeB.status].sort();
  ok(statuses[0] === 200 && statuses[1] === 409,
    'two devices writing the same revision produce exactly one 200 and one 409 (got ' + statuses.join(',') + ')');
  const loser = writeA.status === 409 ? writeA : writeB;
  ok(loser.json && loser.json.conflict === true, 'the losing write is reported as a conflict');
  ok(typeof loser.json.revision === 'number', 'the 409 carries the current revision so the client can recover');
});

await withStore(async (store) => {
  // Same story with five devices racing the same revision. Exactly one may win.
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(0), base_revision: 0 } }));
  const racers = ['a', 'b', 'c', 'd', 'e'];
  const results = await Promise.all(racers.map((r, i) =>
    call(handler, makeReq('PUT', { cookie, body: { payload: payload(i), base_revision: 1 } }))));
  const wins = results.filter(r => r.status === 200).length;
  const conflicts = results.filter(r => r.status === 409).length;
  ok(wins === 1, 'exactly one of five racing devices wins (got ' + wins + ')');
  ok(conflicts === 4, 'every other device gets 409 (got ' + conflicts + ')');
  ok(store.state.get(USER_ID).revision === 2, 'the stored revision advanced exactly once');
});

/* ---------------- stale / missing / malformed preconditions ---------------- */

await withStore(async () => {
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(2), base_revision: 1 } }));

  // The old client shape: PUT with no revision at all.
  const blind = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(99) } }));
  ok(blind.status === 409, 'a PUT with no base_revision is refused, not accepted (status ' + blind.status + ')');

  for (const bad of ['1', -1, 1.5, true, {}]) {
    const r = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(9), base_revision: bad } }));
    ok(r.status === 409 || r.status === 400,
      'a malformed base_revision (' + JSON.stringify(bad) + ') never writes (status ' + r.status + ')');
  }

  const after = await call(handler, makeReq('GET', { cookie }));
  ok(after.json.state.revision === 2, 'none of the rejected writes changed the stored revision');
});

await withStore(async () => {
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));
  const r = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(7), base_revision: 999 } }));
  ok(r.status === 409, 'a wildly stale revision is a 409');
});

/* ---------------- revisions, not timestamps ---------------- */

await withStore(async (store) => {
  // Every write returns the SAME updated_at here, so any scheme keyed on
  // timestamps would call these writes indistinguishable.
  const seen = new Set();
  for (let rev = 0; ; rev++) {
    const r = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(rev), base_revision: rev } }));
    if (r.status !== 200) break;
    seen.add(r.json.updated_at);
    ok(Number.isInteger(r.json.revision) && r.json.revision === rev + 1,
      'revision advances by exactly one per write (' + r.json.revision + ')');
    if (rev >= 5) break;
  }
  ok(seen.size === 1, 'every write really did share one timestamp - the clock edge case is exercised');
  ok(store.state.get(USER_ID).revision === 6, 'six writes produced six distinct revisions');
});

/* ---------------- forced overwrite ---------------- */

await withStore(async (store) => {
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(2), base_revision: 1 } }));

  // force is the user-confirmed overwrite: it may proceed, but must still
  // advance the revision so the other device notices it happened.
  const forced = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(3), base_revision: 1, force: true } }));
  ok(forced.status === 200, 'a confirmed overwrite succeeds');
  ok(forced.json.revision === 3, 'the forced write advanced the revision (got ' + forced.json.revision + ')');
  ok(store.state.get(USER_ID).payload.meta.n === 3, 'the confirmed copy is the one stored');

  // force must not be reachable by accident: only the literal boolean true.
  const truthy = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(4), base_revision: 2, force: 'yes' } }));
  ok(truthy.status === 409, 'a truthy-but-not-true force is still a 409 (status ' + truthy.status + ')');
  ok(store.state.get(USER_ID).payload.meta.n === 3, 'the rejected force did not overwrite anything');
});

/* ---------------- deletion ---------------- */

await withStore(async (store) => {
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(1), base_revision: 0 } }));
  await call(handler, makeReq('PUT', { cookie, body: { payload: payload(2), base_revision: 1 } }));

  // Deleting against a stale revision must not destroy the other device's work.
  const staleDelete = await call(handler, makeReq('DELETE', { cookie, headers: { 'x-solstice-base-revision': '1' } }));
  ok(staleDelete.status === 409, 'deleting with a stale revision is refused (status ' + staleDelete.status + ')');
  ok(store.state.has(USER_ID), 'the snapshot survived the stale delete');

  const goodDelete = await call(handler, makeReq('DELETE', { cookie, headers: { 'x-solstice-base-revision': '2' } }));
  ok(goodDelete.status === 200 && !store.state.has(USER_ID), 'deleting with the current revision works');

  // After a delete the account is empty again, so the next write is a first
  // upload at revision 0 - and must not resurrect the old precondition.
  const reupload = await call(handler, makeReq('PUT', { cookie, body: { payload: payload(5), base_revision: 0 } }));
  ok(reupload.status === 200 && reupload.json.revision === 1,
    're-uploading after a delete starts a fresh revision sequence');
});

/* ---------------- auth and payload guards still hold ---------------- */

await withStore(async () => {
  const anon = await call(handler, makeReq('PUT', { cookie: '', body: { payload: payload(1), base_revision: 0 } }));
  ok(anon.status === 401, 'an unauthenticated write is refused');

  const bad = await call(handler, makeReq('PUT', { cookie, body: { payload: { notevents: [] }, base_revision: 0 } }));
  ok(bad.status === 400, 'a payload that is not a Solstice backup is refused');

  const foreign = await call(handler, makeReq('PUT', {
    cookie, body: { payload: payload(1), base_revision: 0 }, headers: { origin: 'https://evil.example' }
  }));
  ok(foreign.status === 403, 'a cross-origin write is refused');
});

/* ---------------- the SQL itself keeps its precondition ---------------- */

await withStore(async () => {
  const seen = [];
  db.__setQueryExecutor(async (text) => { seen.push(text.replace(/\s+/g, ' ').trim()); return []; });
  try {
    await db.writeState(USER_ID, payload(1), 1, 4, false).catch(() => {});
  } finally { db.__resetQueryExecutor(); }
  const update = seen.find(s => /^update user_state/.test(s));
  ok(!!update, 'writeState issues a conditional UPDATE');
  ok(/where user_id = \$1 and revision = \$4/i.test(update),
    'the UPDATE carries a revision precondition in its WHERE clause');
  ok(/revision = user_state\.revision \+ 1/.test(update),
    'the UPDATE advances the revision server-side');
});

/* ---------------- client contract ---------------- */

{
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'account.js'), 'utf8');
  ok(/base_revision/.test(src), 'account.js sends base_revision with every write');
  ok(!/await remoteUpdatedAt\(\)/.test(src),
    'account.js no longer does a GET-then-compare before writing');
  const syncRoute = fs.readFileSync(path.join(__dirname, '..', 'api', 'sync.js'), 'utf8');
  ok(/409/.test(syncRoute), 'the sync route can return 409');
  ok(/base_revision/.test(syncRoute), 'the sync route reads base_revision');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
})();

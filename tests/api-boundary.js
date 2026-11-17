'use strict';
/* Request-level security checks for the optional API (no live DB needed).
   CAS/revision semantics are covered by tests/sync-conflict.js; this pins the
   other boundaries: origin checks, cookie attributes, body size, and auth
   handler behaviour on a static-style deployment. */
process.env.AUTH_SECRET = 'test-secret-not-a-real-one';

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const USER_ID = '22222222-2222-2222-2222-222222222222';

function makeReq(method, { rawBody, body, cookie, headers = {} } = {}) {
  const chunks = rawBody != null ? [Buffer.from(rawBody)]
    : body != null ? [Buffer.from(JSON.stringify(body))] : [];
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
    end(b) { this.body = b; if (b !== undefined) this.body = String(b); }
  };
}
async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  let json = null;
  try { json = JSON.parse(res.body); } catch (e) { /* empty or non-JSON */ }
  return { status: res.statusCode, json, headers: res.headers };
}

(async () => {
  const { issueSession, setSessionCookie, setFlowCookie } = await import('../api/_lib/session.js');
  const db = await import('../api/_lib/db.js');
  const { default: syncHandler } = await import('../api/sync.js');
  const { default: sessionHandler } = await import('../api/auth/session.js');
  const { default: signoutHandler } = await import('../api/auth/signout.js');
  const cookie = 'solstice_session=' + issueSession(USER_ID);

  const store = {
    query: async (text, params = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (/select \* from users where id/.test(sql)) return [{ id: USER_ID, email: 'a@example.com' }];
      if (/select payload, updated_at, version, revision from user_state/.test(sql)) return [];
      // A first upload against an already-claimed account: keep it a conflict;
      // this suite cares about the origin check, not the CAS result.
      if (/^insert into user_state/.test(sql)) return [];
      throw new Error('unexpected SQL in boundary test: ' + sql);
    }
  };
  db.__setQueryExecutor(store.query);
  try {
    /* ---------- origin / CSRF ---------- */
    for (const method of ['PUT', 'DELETE']) {
      const r = await call(syncHandler, makeReq(method, {
        cookie, headers: { origin: 'https://evil.example' },
        body: { payload: { events: [] }, base_revision: 0 }
      }));
      ok(r.status === 403, `${method} with a foreign Origin is refused (got ${r.status})`);
      ok(!r.json || !r.json.revision, `${method} foreign Origin never reads account state`);
    }
    const same = await call(syncHandler, makeReq('PUT', {
      cookie, headers: { origin: 'https://calendar.example' },
      body: { payload: { events: [] }, base_revision: 0 }
    }));
    ok(same.status === 409 || same.status === 200, 'same-origin PUT is not rejected as CSRF');

    /* ---------- payload limit ---------- */
    const huge = await call(syncHandler, makeReq('PUT', {
      cookie, headers: { origin: 'https://calendar.example' },
      rawBody: JSON.stringify({ payload: { events: [] }, base_revision: 0, pad: 'x'.repeat(4 * 1024 * 1024 + 16) })
    }));
    ok(huge.status === 413, 'a >4MB snapshot is refused with 413 (got ' + huge.status + ')');

    /* ---------- unauthenticated access ---------- */
    const anon = await call(syncHandler, makeReq('GET'));
    ok(anon.status === 401, 'unauthenticated sync GET is 401');

    /* ---------- cookie attributes ---------- */
    const res = makeRes();
    setSessionCookie(res, 'token');
    const raw = res.getHeader('Set-Cookie')[0];
    ok(/HttpOnly/.test(raw) && /SameSite=Lax/.test(raw) && /Max-Age=\d+/.test(raw),
      'session cookie carries HttpOnly, SameSite and Max-Age');
    ok(!/Secure/.test(raw), 'Secure is omitted outside production');
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const prodRes = makeRes();
    setFlowCookie(prodRes, 'flow', 'value');
    ok(/Secure/.test(prodRes.getHeader('Set-Cookie')[0]), 'Secure is added in production');
    if (prior === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prior;

    /* ---------- auth handlers ---------- */
    const anonSession = await call(sessionHandler, makeReq('GET'));
    ok(anonSession.status === 200 && anonSession.json.user === null && anonSession.json.available === false,
      'session endpoint reports a normal signed-out state');
    ok(anonSession.headers['cache-control'] === 'no-store', 'session response is not cached');

    const badMethod = await call(signoutHandler, makeReq('GET'));
    ok(badMethod.status === 405 && badMethod.headers.allow === 'POST', 'signout rejects non-POST methods');
    const out = await call(signoutHandler, makeReq('POST', { cookie }));
    const outCookie = (out.headers['set-cookie'] || ['']).join(' ');
    ok(/Max-Age=0/.test(outCookie), 'signout expires the session cookie');
  } finally {
    db.__resetQueryExecutor();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

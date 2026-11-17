'use strict';
/* Request-level OAuth flow tests with a fake Google token endpoint.
   No network and no database: the DB executor returns the resolved user and
   fetch is replaced just for this process. */
process.env.AUTH_SECRET = 'test-secret-not-a-real-one';
process.env.AUTH_GOOGLE_ID = 'test-client-id.apps.googleusercontent.com';
process.env.AUTH_GOOGLE_SECRET = 'test-client-secret';

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };
const USER_ID = '33333333-3333-3333-3333-333333333333';

function makeReq(method, { cookie = '', query = '' } = {}) {
  return { method, url: '/api/auth/google' + query, headers: { host: 'calendar.example', cookie } };
}
function makeRes() {
  return {
    statusCode: 200, headers: {}, body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(b) { if (b !== undefined) this.body = String(b); }
  };
}
async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  return { status: res.statusCode, headers: res.headers, body: res.body };
}
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = claims => `${b64({ alg: 'RS256' })}.${b64(claims)}.signature`;

(async () => {
  const { FLOW_COOKIE } = await import('../api/auth/google.js');
  const { setFlowCookie, readCookies, SESSION_COOKIE } = await import('../api/_lib/session.js');
  const db = await import('../api/_lib/db.js');
  const { default: startHandler } = await import('../api/auth/google.js');
  const { default: callbackHandler } = await import('../api/auth/callback.js');

  const realFetch = globalThis.fetch;
  const dbExecutor = async text => {
    if (/WITH linked/.test(text)) return [{ id: USER_ID, email: 'person@example.com', name: 'A Person' }];
    throw new Error('unexpected SQL: ' + text);
  };
  db.__setQueryExecutor(dbExecutor);

  try {
    /* ---------- start: state + PKCE land in a cookie, not the URL ---------- */
    const start = await call(startHandler, makeReq('GET'));
    ok(start.status === 302, 'start redirects to the provider (got ' + start.status + ')');
    const location = start.headers.location || '';
    ok(/accounts\.google\.com/.test(location), 'redirect targets Google consent');
    ok(/code_challenge_method=S256/.test(location) && /state=/.test(location), 'PKCE challenge and state are sent');
    const startCookies = start.headers['set-cookie'] || [];
    ok(startCookies.some(c => c.startsWith(FLOW_COOKIE + '=')), 'flow cookie is set');
    ok(startCookies.every(c => /HttpOnly/.test(c) && /SameSite=Lax/.test(c)), 'flow cookie is HttpOnly + SameSite');

    /* ---------- callback: bad state is refused ---------- */
    const noState = await call(callbackHandler, makeReq('GET', { query: '?code=x&state=wrong' }));
    ok(noState.status === 302 && /signin=failed/.test(noState.headers.location),
      'callback with a mismatched state fails closed');

    /* ---------- callback: happy path with a matching flow cookie ---------- */
    const flowRes = makeRes();
    const state = 'state-abc';
    setFlowCookie(flowRes, FLOW_COOKIE, JSON.stringify({ state, verifier: 'verifier-xyz' }));
    const flowCookie = (flowRes.headers['set-cookie'] || [])[0].split(';')[0];
    const cookies = readCookies({ headers: { cookie: flowCookie } });
    ok(cookies[FLOW_COOKIE] && JSON.parse(cookies[FLOW_COOKIE]).state === state,
      'encoded flow cookie round-trips back to JSON');

    const claims = {
      iss: 'https://accounts.google.com', aud: process.env.AUTH_GOOGLE_ID,
      exp: Math.floor(Date.now() / 1000) + 600, sub: '123', email: 'person@example.com',
      email_verified: true, name: 'A Person'
    };
    let exchangeBody = null;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        exchangeBody = new URLSearchParams(opts.body);
        return { ok: true, json: async () => ({ access_token: 'AT', id_token: idToken(claims), expires_in: 3600 }) };
      }
      throw new Error('unexpected fetch: ' + url);
    };
    const done = await call(callbackHandler, makeReq('GET', {
      cookie: flowCookie, query: '?code=auth-code&state=' + state
    }));
    ok(done.status === 302 && /signin=ok/.test(done.headers.location), 'valid callback signs in (got ' + done.status + ')');
    ok(exchangeBody && exchangeBody.get('code') === 'auth-code', 'authorization code is exchanged');
    ok(exchangeBody && exchangeBody.get('code_verifier') === 'verifier-xyz', 'PKCE verifier is sent');
    const sessionCookies = done.headers['set-cookie'] || [];
    ok(sessionCookies.some(c => c.startsWith(SESSION_COOKIE + '=') && /HttpOnly/.test(c)),
      'successful callback issues an HttpOnly session cookie');
    ok(sessionCookies.some(c => c.startsWith(FLOW_COOKIE + '=') && /Max-Age=0/.test(c)),
      'flow cookie is cleared after use');

    /* ---------- callback: user declining consent ---------- */
    const cancelled = await call(callbackHandler, makeReq('GET', { query: '?error=access_denied' }));
    ok(cancelled.status === 302 && /signin=cancelled/.test(cancelled.headers.location),
      'declined consent is a normal cancelled outcome');
  } finally {
    globalThis.fetch = realFetch;
    db.__resetQueryExecutor();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

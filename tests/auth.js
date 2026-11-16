'use strict';
/* Node test runner: node tests/auth.js
   Session tokens and Google id_token claim validation — the two places where a
   mistake means "anyone can sign in as anyone", so they get direct tests
   rather than being covered only through the HTTP handlers. */

process.env.AUTH_SECRET = 'test-secret-not-a-real-one';
process.env.AUTH_GOOGLE_ID = 'test-client-id.apps.googleusercontent.com';
process.env.AUTH_GOOGLE_SECRET = 'test-client-secret';

const { createHmac } = require('node:crypto');

let pass = 0, fail = 0;
function ok(cond, label) { if (cond) pass++; else { fail++; console.error(`✗ ${label}`); } }
function throws(fn, re, label) {
  try { fn(); fail++; console.error(`✗ ${label} (did not throw)`); }
  catch (e) { if (re.test(e.message)) pass++; else { fail++; console.error(`✗ ${label} (${e.message})`); } }
}

const b64url = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
/** A JWT with the given claims. The signature is never checked — see api/_lib/google.js. */
const idToken = claims => `${b64url({ alg: 'RS256' })}.${b64url(claims)}.signature`;
const validClaims = (overrides = {}) => Object.assign({
  iss: 'https://accounts.google.com',
  aud: 'test-client-id.apps.googleusercontent.com',
  exp: Math.floor(Date.now() / 1000) + 3600,
  sub: '1234567890',
  email: 'person@example.com',
  email_verified: true,
  name: 'A Person'
}, overrides);

(async () => {
const { issueSession, readSession, readCookies, setFlowCookie } = await import('../api/_lib/session.js');
const { profileFromIdToken } = await import('../api/_lib/google.js');

/* ---------------- session tokens ---------------- */
ok(readSession(issueSession('user-abc')) === 'user-abc', 'session: round-trips its user id');

{
  // A forged payload must not ride on a signature minted for another one.
  const [, signature] = issueSession('user-abc').split('.');
  const now = Math.floor(Date.now() / 1000);
  const forged = Buffer.from(JSON.stringify({ uid: 'somebody-else', iat: now, exp: now + 3600 }))
    .toString('base64url') + '.' + signature;
  ok(readSession(forged) === null, 'session: rejects a tampered payload');
}

{
  const token = issueSession('user-abc');
  process.env.AUTH_SECRET = 'a-different-secret';
  ok(readSession(token) === null, 'session: rejects a token signed with another secret');
  process.env.AUTH_SECRET = 'test-secret-not-a-real-one';
}

{
  // Signed correctly, so expiry is the only thing that can reject it.
  const past = Math.floor(Date.now() / 1000) - 10;
  const encoded = Buffer.from(JSON.stringify({ uid: 'u', iat: past - 10, exp: past })).toString('base64url');
  const sig = createHmac('sha256', process.env.AUTH_SECRET).update(encoded).digest('base64url');
  ok(readSession(`${encoded}.${sig}`) === null, 'session: rejects an expired token');
}

for (const bad of [undefined, null, '', 'nodot', 'a.b', '....', 42, {}]) {
  ok(readSession(bad) === null, `session: rejects garbage (${String(bad)})`);
}

/* ---------------- cookie parsing ---------------- */
{
  const cookies = readCookies({ headers: { cookie: 'a=hello%20world; b=plain; c=%E2%9C%93' } });
  ok(cookies.a === 'hello world' && cookies.b === 'plain' && cookies.c === '✓',
    'cookies: decodes well-formed percent escapes');
}
{
  // One malformed cookie must not fail the whole request: decodeURIComponent
  // throws on a stray '%', which used to surface as a 500 from the handlers.
  const cookies = readCookies({ headers: { cookie: 'bad=%E0%A4%A; good=ok' } });
  ok(cookies.bad === '%E0%A4%A', 'cookies: keeps a malformed escape as its raw value');
  ok(cookies.good === 'ok', 'cookies: a malformed escape does not lose other cookies');
}
ok(Object.keys(readCookies({ headers: {} })).length === 0, 'cookies: no header yields no cookies');

/* ---------------- OAuth flow cookie ---------------- */
{
  const flow = JSON.stringify({ state: 'state-abc', verifier: 'verifier-xyz' });
  const jar = {};
  const res = { getHeader: name => jar[name], setHeader: (name, value) => { jar[name] = value; } };
  setFlowCookie(res, 'solstice_oauth_flow', flow);

  const setCookie = jar['Set-Cookie'][0];
  ok(/solstice_oauth_flow=%7B%22state%22/.test(setCookie),
    'flow cookie: JSON is percent-encoded before it reaches Set-Cookie');
  ok(!setCookie.includes('{"state"'), 'flow cookie: no raw quotes in the header value');
  ok(readCookies({ headers: { cookie: setCookie.split(';')[0] } }).solstice_oauth_flow === flow,
    'flow cookie: readCookies round-trips the original JSON');
}

/* ---------------- id_token claims ---------------- */
{
  const profile = profileFromIdToken(idToken(validClaims()));
  ok(profile.sub === '1234567890' && profile.email === 'person@example.com', 'id_token: accepts a valid token');
}

// Accounts link by email. Honouring an unverified address would let anyone who
// can create a Google account with someone else's address claim that account.
throws(() => profileFromIdToken(idToken(validClaims({ email_verified: false }))), /not verified/i,
  'id_token: refuses an unverified email');
throws(() => profileFromIdToken(idToken(validClaims({ email_verified: undefined }))), /not verified/i,
  'id_token: refuses a missing email_verified');
throws(() => profileFromIdToken(idToken(validClaims({ aud: 'someone-elses-client-id' }))), /different client/i,
  'id_token: refuses a token for another client');
throws(() => profileFromIdToken(idToken(validClaims({ iss: 'https://evil.example' }))), /issuer/i,
  'id_token: refuses an unexpected issuer');
throws(() => profileFromIdToken(idToken(validClaims({ exp: Math.floor(Date.now() / 1000) - 1 }))), /expired/i,
  'id_token: refuses an expired token');
throws(() => profileFromIdToken(idToken(validClaims({ sub: undefined }))), /subject/i,
  'id_token: refuses a token with no subject');
throws(() => profileFromIdToken(idToken(validClaims({ email: undefined }))), /email/i,
  'id_token: refuses a token with no email');

{
  const profile = profileFromIdToken(idToken(validClaims({ aud: ['other', 'test-client-id.apps.googleusercontent.com'] })));
  ok(profile.email === 'person@example.com', 'id_token: accepts an audience array containing this client');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();

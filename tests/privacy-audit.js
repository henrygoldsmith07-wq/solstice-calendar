'use strict';
/* Static privacy/security checklist across the boundaries that matter.
   Runtime header behaviour is covered by tests/security-headers.js; this
   pins the source-level invariants and, importantly, the USER-FACING copy so
   it cannot drift away from what the code actually does. */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

const vercel = JSON.parse(read('vercel.json'));
const csp = (vercel.headers || []).flatMap(h => h.headers || [])
  .find(h => h.key === 'Content-Security-Policy').value;
const session = read('api/_lib/session.js');
const credentials = read('js/credentials.js');
const ui = read('js/ui.js');
const subs = read('js/subscriptions.js');
const server = read('server.js');

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) pass++; else { fail++; console.error('✗ ' + l); } };

/* CSP */
ok(/default-src 'none'/.test(csp), 'CSP defaults to deny');
ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'no inline scripts allowed');
ok(!/(script|style)-src[^;]*'unsafe-eval'/.test(csp), 'no eval allowed');
ok(/object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp),
  'object/base/frame directives are closed');

/* Session cookies */
ok(/'HttpOnly'/.test(session) && /'SameSite=Lax'/.test(session), 'session cookie is HttpOnly + SameSite');
ok(/useSecureCookies\(\)/.test(session) && /NODE_ENV === 'production'/.test(session),
  'Secure flag follows production');
ok(/timingSafeEqual/.test(session), 'session signature check is constant time');

/* Credential vault */
ok(/'solstice\.cred\.'/.test(credentials) && /sessionStorage/.test(credentials),
  'provider credentials are session-scoped');
ok(/LEGACY_SYNC/.test(credentials) && /safeRemove\(ls, LEGACY_SYNC/.test(credentials),
  'legacy persistent token copies are erased on migration');

/* Subscription feed boundary */
ok(/url\.protocol !== 'https:' && url\.protocol !== 'http:'/.test(subs),
  'only HTTP(S) subscription URLs are accepted');
ok(/url\.username \|\| url\.password/.test(subs), 'subscription URLs with credentials are rejected');

/* Static server containment */
ok(/hasHiddenSegment/.test(server) && /hasHiddenSegment\(realFile\)/.test(server),
  'dotfiles are blocked on both path and realpath');

/* User-facing privacy copy must match the implementation */
ok(!/token stays in this browser\s*\n?\s*'\(localStorage\)/.test(ui),
  'sync copy does not claim localStorage token storage');
ok(/sessionStorage/.test(ui), 'sync copy names sessionStorage');
ok(!/Solstice has no server/.test(ui), 'sync copy does not overclaim for deployments with account sync');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

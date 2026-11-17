'use strict';
/* Security headers must not silently weaken: node tests/security-headers.js
   Guards the Content-Security-Policy in vercel.json.

   A CSP is easy to break by accident - one inline <script>, one eval(), one
   'unsafe-inline' added to make a bug go away - and impossible to notice from
   the diff months later. This suite pins the directives that matter and the
   source facts that make them enforceable, so the weakening has to be a
   deliberate, visible edit to BOTH the policy and this file. */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const ok = (c, label) => { if (c) pass++; else { fail++; console.error('x ' + label); } };
const eq = (a, b, label) => {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.error('x ' + label + '\n   expected ' + JSON.stringify(b) + '\n   actual   ' + JSON.stringify(a)); }
};

const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

/** The catch-all rule is the one that must carry the policy. */
const catchAll = (vercel.headers || []).find(h => h.source === '/(.*)');
ok(!!catchAll, 'vercel.json has a catch-all /(.*) header rule');

const headerValue = (rule, key) => {
  const h = ((rule && rule.headers) || []).find(x => x.key === key);
  return h ? h.value : null;
};
const csp = headerValue(catchAll, 'Content-Security-Policy');
ok(!!csp, 'a Content-Security-Policy is served on every response');

if (csp) {
  const directives = {};
  for (const part of csp.split(';').map(s => s.trim()).filter(Boolean)) {
    const [name, ...vals] = part.split(/\s+/);
    directives[name] = vals;
  }

  ok(!!directives['default-src'], 'CSP declares default-src (deny-by-default posture)');
  eq(directives['default-src'], ["'none'"], 'default-src is none - every resource type is explicit');

  /* The two that actually stop injected script. */
  ok(!!directives['script-src'], 'script-src is declared');
  ok(!directives['script-src'].includes("'unsafe-inline'"),
    "script-src does not allow 'unsafe-inline'");
  ok(!directives['script-src'].includes("'unsafe-eval'"),
    "script-src does not allow 'unsafe-eval'");
  ok(directives['script-src'].includes("'self'"),
    "script-src allows the app's own scripts");
  ok(directives['script-src'].some(v => v.includes('accounts.google.com')),
    'script-src still permits the Google Identity Services client the OAuth flow loads');

  ok(!directives['style-src'].includes("'unsafe-inline'"),
    "style-src does not allow 'unsafe-inline'");

  eq(directives['object-src'], ["'none'"], 'object-src is none');
  eq(directives['base-uri'], ["'none'"], 'base-uri is none');
  eq(directives['frame-ancestors'], ["'none'"], 'frame-ancestors is none - the app cannot be framed');
  ok(!!directives['form-action'], 'form-action is declared');
  ok(!!directives['worker-src'], 'worker-src is declared so the service worker keeps working');
  ok(!!directives['manifest-src'], 'manifest-src is declared so the PWA manifest still loads');

  /* connect-src: documented compromise, asserted so it cannot drift silently. */
  ok(!!directives['connect-src'], 'connect-src is declared');
  ok(directives['connect-src'].includes("'self'"),
    "connect-src allows same-origin API calls");
  const hasHost = (h) => directives['connect-src'].some(v => v.includes(h));
  ok(hasHost('accounts.google.com'),
    'connect-src permits the OAuth providers');
  ok(hasHost('graph.microsoft.com'),
    'connect-src permits Microsoft Graph');
  ok(hasHost('generativelanguage.googleapis.com') && hasHost('api.mistral.ai'),
    'connect-src permits the optional AI providers explicitly, not only via the wildcard');
  ok(directives['connect-src'].includes('https:'),
    'connect-src still permits arbitrary https origins - REQUIRED: ICS subscription feeds are ' +
    'user-supplied URLs fetched directly from the browser because Solstice has no relay server. ' +
    'Narrowing this silently breaks a documented feature.');
}

/* ---- existing headers must survive ---- */
for (const [key, value] of [
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin']
]) {
  eq(headerValue(catchAll, key), value, key + ' is still ' + value);
}
eq(headerValue(catchAll, 'X-Frame-Options'), 'DENY', 'X-Frame-Options is DENY');
ok(!!headerValue(catchAll, 'Permissions-Policy'), 'a Permissions-Policy is set');

/* Cache rules must survive alongside the new headers. */
const sources = (vercel.headers || []).map(h => h.source);
for (const s of ['/', '/sw.js', '/(js|css)/(.*)']) {
  ok(sources.includes(s), 'the ' + s + ' cache rule is still present');
}

/* ---- the source facts that make the policy enforceable ---- */
{
  const inlineScript = html.match(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi) || [];
  ok(inlineScript.length === 0,
    'index.html contains no inline <script> (inline script is why script-src has no unsafe-inline)');
}
{
  // style="" attributes in markup are governed by style-src; the app styles
  // through CSSOM instead, so none may appear in the served HTML.
  const styleAttrs = html.match(/\sstyle\s*=\s*"/gi) || [];
  ok(styleAttrs.length === 0, 'index.html has no inline style attributes');
}
{
  // The same holds for markup TEMPLATES in js/: a style="" inside an innerHTML
  // string is an inline style attribute, blocked at parse time — which is how
  // style-src stays strict. Dynamic values travel as data-var and are applied
  // through CSSOM by U.applyVars.
  const offenders = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
    for (const line of src.split('\n')) {
      const t = line.trim();
      if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) continue;   // comment lines
      if (/(^|[\s"']|\x60)style\s*=\s*["']/.test(t)) offenders.push(f + ': ' + t.slice(0, 60));
    }
  }
  eq(offenders, [],
    'no js/ file emits a style="" attribute (dynamic styling goes through data-var + CSSOM)');
}
{
  const files = fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'));
  const offenders = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
    if (/[^.\w]eval\s*\(/.test(src)) offenders.push(f + ': eval(');
    if (/new\s+Function\s*\(/.test(src)) offenders.push(f + ': new Function(');
  }
  eq(offenders, [], 'no js/ file uses eval() or the Function constructor (unsafe-eval stays unnecessary)');
}
{
  // The boot error collector moved to a file precisely so inline script could
  // be forbidden; make sure it did not creep back.
  ok(fs.existsSync(path.join(ROOT, 'js', 'boot.js')), 'js/boot.js exists');
  ok(html.includes('js/boot.js'), 'index.html loads js/boot.js as a file');
}

/* ---- dev/production parity ----
   The local server must serve the SAME security headers as production,
   otherwise every browser test runs against a CSP-free origin and proves
   nothing about the policy that actually ships. */
(async () => {
  const { spawn } = require('node:child_process');
  const port = 8231;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js'), String(port)], { stdio: 'ignore' });
  try {
    let res = null;
    for (let i = 0; i < 40 && !res; i++) {
      await new Promise(r => setTimeout(r, 100));
      try { res = await fetch('http://127.0.0.1:' + port + '/index.html'); } catch (e) { /* not up yet */ }
    }
    ok(!!res, 'the local server starts');
    if (res) {
      const served = res.headers.get('content-security-policy');
      ok(!!served, 'the local server serves a Content-Security-Policy');
      const devCsp = csp.split(';').map(s => s.trim())
        .filter(s => s !== 'upgrade-insecure-requests').join('; ');
      eq(served, devCsp, 'local CSP matches production except the HTTP-dev upgrade directive');
      ok(!served.includes('upgrade-insecure-requests'), 'local HTTP dev does not force HTTPS upgrades');
      ok(csp.includes('upgrade-insecure-requests'), 'production CSP still upgrades insecure requests');
      eq(res.headers.get('x-content-type-options'), 'nosniff', 'local server sends X-Content-Type-Options');
      ok(!!res.headers.get('permissions-policy'), 'local server sends a Permissions-Policy');
    }
  } catch (e) {
    ok(false, 'local server parity check threw: ' + e.message);
  } finally {
    child.kill();
  }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();

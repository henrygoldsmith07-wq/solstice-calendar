#!/usr/bin/env node
/* Tiny zero-dependency static server for local use:
   node server.js [port]   (default 8123) */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const ROOT_REAL = fs.realpathSync(ROOT);
const PORT = +(process.argv[2] || process.env.PORT || 8123);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function isWithinRoot(file) {
  const rel = path.relative(ROOT_REAL, file);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/* A static origin has no reason to expose dotfiles. The dev server listens on
   all interfaces, so serving .git/ or .env* would leak repository internals to
   anything that can reach the port. Apply the rule to both the requested path
   and its realpath, so a symlink inside the root cannot bypass it. */
function hasHiddenSegment(file) {
  return path.relative(ROOT_REAL, file).split(path.sep).some(seg => seg.startsWith('.'));
}

/* ------------------------------------------------------------------ *
 * Security headers come from vercel.json, the same file production uses.
 *
 * Without this the local server shipped NO Content-Security-Policy at all, so
 * every Playwright run proved nothing about the policy that production
 * actually enforces — an inline <script> or an eval() would have gone green
 * locally and broken on deploy. Loading the one source of truth here gives dev
 * and production the same headers, and lets the browser suite catch a broken
 * policy instead of discovering it in production.
 *
 * Only the catch-all security headers are applied. The per-path Cache-Control
 * rules stay local-only: the offline/service-worker suites depend on this
 * server's no-store behaviour, and dev caching is not what those tests model.
 * ------------------------------------------------------------------ */
function loadSecurityHeaders() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    const rule = (config.headers || []).find(h => h.source === '/(.*)');
    const out = {};
    for (const h of (rule && rule.headers) || []) out[h.key] = h.value;
    /* Production is HTTPS and should upgrade insecure requests. This local
       server is HTTP-only: WebKit honours upgrade-insecure-requests even on
       localhost, silently rewriting every subresource to https and leaving the
       app unbootable. Chromium exempts localhost, which hid the problem. */
    if (out['Content-Security-Policy']) {
      out['Content-Security-Policy'] = out['Content-Security-Policy']
        .split(';').map(s => s.trim()).filter(s => s !== 'upgrade-insecure-requests').join('; ');
    }
    return out;
  } catch {
    // A missing or unreadable vercel.json must not stop the app from running
    // locally; the deployed policy is the one that has to hold.
    return {};
  }
}
const SECURITY_HEADERS = loadSecurityHeaders();

const server = http.createServer((req, res) => {
  // This is a static origin. Reject state-changing methods instead of
  // accidentally treating their bodies as irrelevant GET requests.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
    return res.end();
  }
  let p;
  try {
    p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch (err) {
    if (!(err instanceof URIError || err instanceof TypeError)) throw err;
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('bad request');
  }
  if (p === '/') p = '/index.html';
  const file = path.resolve(ROOT, '.' + p);
  const rel = path.relative(ROOT, file);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel) || hasHiddenSegment(file)) {
    res.writeHead(403);
    return res.end();
  }
  fs.realpath(file, (realErr, realFile) => {
    if (realErr) { res.writeHead(404); return res.end('not found'); }
    if (!isWithinRoot(realFile) || hasHiddenSegment(realFile)) { res.writeHead(403); return res.end(); }
    fs.readFile(realFile, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      /* test hook: a `solstice_sw_variant=<n>` cookie makes sw.js be served
         with a different cache version, so e2e tests can stage a "new version
         available" update on demand (SW script fetches bypass page route
         interception but do send cookies) */
      const m = /(?:^|;\s*)solstice_sw_variant=(\d+)/.exec(req.headers.cookie || '');
      if (p === '/sw.js' && m) {
        data = String(data).replace(/const CACHE = 'solstice-v\d+';/, `const CACHE = 'solstice-v${m[1]}';`);
      }
      res.writeHead(200, Object.assign({}, SECURITY_HEADERS, {
        'Content-Type': MIME[path.extname(realFile)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(data)
      }));
      if (req.method === 'HEAD') return res.end();
      res.end(data);
    });
  });
});

server.listen(PORT, () => {
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : PORT;
  console.log(`Solstice Calendar → http://localhost:${port}`);
});

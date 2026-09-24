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

http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.realpath(file, (realErr, realFile) => {
    if (realErr) { res.writeHead(404); return res.end('not found'); }
    if (!isWithinRoot(realFile)) { res.writeHead(403); return res.end(); }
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
      res.writeHead(200, { 'Content-Type': MIME[path.extname(realFile)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
}).listen(PORT, () => {
  console.log(`Solstice Calendar → http://localhost:${PORT}`);
});

'use strict';
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '0'], {
  stdio: ['ignore', 'pipe', 'inherit']
});
let finished = false;
function finish(code) {
  if (finished) return;
  finished = true;
  server.kill();
  process.exitCode = code;
}
function request(port, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: '/manifest.webmanifest' }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? 'ignored body' : undefined);
  });
}
server.stdout.once('data', async chunk => {
  try {
    const match = String(chunk).match(/:(\d+)$/m);
    assert(match, 'server reports its bound port');
    const port = Number(match[1]);
    const get = await request(port, 'GET');
    assert.equal(get.status, 200);
    assert(get.body.length > 0);
    const head = await request(port, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0, 'HEAD must not include a response body');
    assert.equal(Number(head.headers['content-length']), get.body.length, 'HEAD reports GET content length');
    const post = await request(port, 'POST');
    assert.equal(post.status, 405, 'static server rejects POST');
    assert.equal(post.headers.allow, 'GET, HEAD');
    console.log('server HTTP semantics: ok');
    finish(0);
  } catch (error) {
    console.error(error);
    finish(1);
  }
});
server.on('error', error => { console.error(error); finish(1); });
setTimeout(() => { console.error('server HTTP test timed out'); finish(1); }, 20000).unref();

'use strict';
const assert = require('assert');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(err => err ? reject(err) : resolve(port));
    });
  });
}

function request(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

(async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), String(port)], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not start')), 5000);
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`server exited early (${code}): ${stderr}`));
      });
      child.stdout.once('data', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const malformed = await request(port, '/%E0%A4%A');
    assert.strictEqual(malformed.status, 400, 'malformed percent-encoding returns 400');

    const healthy = await request(port, '/manifest.webmanifest');
    assert.strictEqual(healthy.status, 200, 'server remains available after malformed request');
    assert.match(healthy.body, /Solstice Calendar/, 'subsequent response is the requested asset');

    console.log('server malformed-URL regression: passed');
  } finally {
    child.kill();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

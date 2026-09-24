'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const linkPath = path.join(__dirname, '.server-outside-link');
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solstice-server-'));
const secret = 'outside-root-sentinel-' + Date.now();
fs.writeFileSync(path.join(outsideDir, 'secret.txt'), secret);

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

(async () => {
  let child;
  try {
    fs.rmSync(linkPath, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    const port = 20000 + Math.floor(Math.random() * 20000);
    child = spawn(process.execPath, ['server.js', String(port)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 5000);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
      child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
    });

    const escaped = await request(port, '/tests/.server-outside-link/secret.txt');
    assert.strictEqual(escaped.status, 403, 'symlink escape must be rejected');
    assert.ok(!escaped.body.includes(secret), 'outside-root file contents must not be exposed');

    const normal = await request(port, '/manifest.webmanifest');
    assert.strictEqual(normal.status, 200, 'ordinary in-root files must still be served');
    assert.ok(normal.body.includes('Solstice'), 'normal response should contain manifest data');

    console.log('server symlink containment: 4 passed, 0 failed');
  } finally {
    if (child) child.kill();
    fs.rmSync(linkPath, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

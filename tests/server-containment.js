'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const leakName = path.basename(ROOT) + '-containment-test.txt';
const leakPath = path.join(path.dirname(ROOT), leakName);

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

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 5000);
    child.stdout.on('data', chunk => {
      if (String(chunk).includes('Solstice Calendar')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited before startup (${code})`));
    });
  });
}

(async () => {
  const probe = http.createServer();
  await new Promise((resolve, reject) => probe.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  fs.writeFileSync(leakPath, 'must-not-be-served');
  const child = spawn(process.execPath, ['server.js', String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(child);
    const traversal = await request(port, `/%2e%2e%2F${encodeURIComponent(leakName)}`);
    if (traversal.status !== 403 || traversal.body.includes('must-not-be-served')) {
      throw new Error(`encoded traversal was not blocked (status ${traversal.status})`);
    }

    // Dotfiles must not be reachable, including encoded traversal attempts.
    for (const hidden of ['/.git/config', '/.env.example', '/%2Egit/config',
      '/%2e%2e%2f' + encodeURIComponent(path.basename(ROOT) + '/.git/config')]) {
      const r = await request(port, hidden);
      if (r.status !== 403 || /\[core\]|DATABASE_URL|ref: /.test(r.body)) {
        throw new Error(`hidden path was not blocked: ${hidden} (status ${r.status})`);
      }
    }

    const normal = await request(port, '/manifest.webmanifest');
    if (normal.status !== 200 || !normal.body.includes('Solstice')) {
      throw new Error(`normal in-root request failed (status ${normal.status})`);
    }
    console.log('server containment: 6 passed, 0 failed');
  } finally {
    child.kill();
    fs.rmSync(leakPath, { force: true });
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

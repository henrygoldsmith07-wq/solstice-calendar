'use strict';
// Exercise the real worker against a controllable HTTP server. Page routing
// cannot reliably intercept requests issued by a service worker itself.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { test: base, expect } = require('@playwright/test');

const workerSource = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
const shell = '<!doctype html><html><head><title>Offline test shell</title></head><body>Cached shell</body></html>';
const originalCss = 'body { color: rgb(1, 2, 3); }';

const test = base.extend({
  cacheServer: async ({}, use) => {
    const overrides = new Map();
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const override = overrides.get(pathname);
      const status = override ? override.status : 200;
      let body = override ? override.body : '';
      let type = 'text/plain';
      if (pathname === '/sw.js') {
        body = workerSource;
        type = 'text/javascript';
      } else if (pathname === '/' || pathname === '/index.html') {
        body = shell;
        type = 'text/html';
      } else if (pathname.endsWith('.css')) {
        if (!override) body = originalCss;
        type = 'text/css';
      } else if (pathname.endsWith('.js')) {
        type = 'text/javascript';
      }
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      await use({ origin: `http://127.0.0.1:${server.address().port}`, overrides });
    } finally {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }
});

async function readResource(page, resource) {
  return page.evaluate(async url => {
    const response = await fetch(url);
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
  }, resource);
}

async function readCached(page, resource) {
  return page.evaluate(async url => {
    const response = await caches.match(url);
    return response ? { status: response.status, body: await response.text() } : null;
  }, resource);
}

test.beforeEach(async ({ page, cacheServer }) => {
  await page.goto(cacheServer.origin);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  expect(await readCached(page, '/css/styles.css')).toEqual({ status: 200, body: originalCss });
});

for (const status of [404, 500]) {
  test(`HTTP ${status} preserves the cached asset and offline recovery`, async ({ page, context, cacheServer }) => {
    cacheServer.overrides.set('/css/styles.css', { status, body: 'upstream error' });
    const response = await readResource(page, '/css/styles.css');
    expect(response.status).toBe(200);
    expect(response.body).toBe(originalCss);
    expect(await readCached(page, '/css/styles.css')).toEqual({ status: 200, body: originalCss });
    await context.setOffline(true);
    expect((await readResource(page, '/css/styles.css')).body).toBe(originalCss);
    expect(await readCached(page, '/css/styles.css')).toEqual({ status: 200, body: originalCss });
  });
}

test('successful asset responses refresh the offline cache', async ({ page, context, cacheServer }) => {
  const updated = 'body { color: rgb(4, 5, 6); }';
  cacheServer.overrides.set('/css/styles.css', { status: 200, body: updated });
  expect((await readResource(page, '/css/styles.css')).body).toBe(updated);
  await expect.poll(() => readCached(page, '/css/styles.css')).toEqual({ status: 200, body: updated });
  await context.setOffline(true);
  expect((await readResource(page, '/css/styles.css')).body).toBe(updated);
});

test('uncached HTTP errors retain their status and are not cached', async ({ page, cacheServer }) => {
  cacheServer.overrides.set('/missing.js', { status: 404, body: 'not found' });
  expect((await readResource(page, '/missing.js')).status).toBe(404);
  expect(await readCached(page, '/missing.js')).toBeNull();
});

test('offline asset misses never receive the HTML navigation shell', async ({ page, context }) => {
  await context.setOffline(true);
  for (const resource of ['/missing.js', '/missing.css']) {
    const response = await readResource(page, resource);
    expect(response.status).toBe(503);
    expect(response.type).not.toContain('text/html');
    expect(response.body).not.toContain('Cached shell');
  }
});

test('offline navigation still receives the cached application shell', async ({ page, context, cacheServer }) => {
  await context.setOffline(true);
  const response = await page.goto(`${cacheServer.origin}/uncached-navigation`);
  expect(response.status()).toBe(200);
  await expect(page).toHaveTitle('Offline test shell');
});

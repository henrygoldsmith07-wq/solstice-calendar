/* Solstice Calendar service worker — network-first with offline shell.
   Deployed copies keep working with no connection; the app also registers
   it on localhost so the offline path stays verifiable (never file://). */
'use strict';
const CACHE = 'solstice-v17';
const SHELL = [
  './', './index.html', './css/styles.css', './css/simulator.css', './manifest.webmanifest', './icon.svg',
  './js/util.js', './js/tz.js', './js/recurrence.js', './js/scheduler.js', './js/analytics.js', './js/learning.js', './js/idb.js', './js/store.js', './js/planning.js', './js/ledger.js', './js/recovery.js', './js/monitor.js', './js/nlp.js', './js/ai.js', './js/subscriptions.js', './js/ics.js',
  './js/public-config.js', './js/oauth.js', './js/sync-dates.js', './js/sync-recurrence.js', './js/sync.js', './js/routines.js', './js/calibration.js', './js/views.js', './js/ui.js', './js/ui-tasks.js', './js/reminders.js', './js/assistant.js', './js/today.js', './js/simulator.js', './js/app.js'
];

/* §13: install only precaches — the worker WAITS instead of taking over,
   so an active execution session is never interrupted by an update. The
   page decides when it is safe and sends SKIP_WAITING. */
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
});

self.addEventListener('message', e => {
  if (e && e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function cachedResponse(request) {
  try {
    const cache = await caches.open(CACHE);
    const response = await cache.match(request, { ignoreSearch: true });
    return response && response.ok ? response : undefined;
  } catch {
    // Cache storage may be unavailable; a working network still takes priority.
    return undefined;
  }
}

async function networkFirst(request) {
  let response;
  try {
    response = await fetch(request);
  } catch {
    const cached = await cachedResponse(request);
    if (cached) return cached;
    // Only a navigation may fall back to HTML. Asset misses must remain errors.
    if (request.mode === 'navigate') {
      const shell = await cachedResponse('./index.html');
      if (shell) return shell;
    }
    return new Response('Resource unavailable offline', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  if (!response.ok) {
    // HTTP errors resolve fetch(); never replace a known-good cache entry.
    // Preserve the upstream status when there is no cached representation.
    return (await cachedResponse(request)) || response;
  }

  if (response.status !== 206 && !response.redirected && response.type === 'basic') {
    try {
      const cache = await caches.open(CACHE);
      await cache.put(request, response.clone());
    } catch {
      // Quota/storage failures must not discard a successful network response.
    }
  }
  return response;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const response = networkFirst(req);
  e.respondWith(response);
  // Keep the worker alive until any cache write has completed.
  e.waitUntil(response.then(() => undefined, () => undefined));
});

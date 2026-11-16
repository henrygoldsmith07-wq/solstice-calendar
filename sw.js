/* Solstice Calendar service worker — network-first with offline shell.
   Deployed copies keep working with no connection; the app also registers
   it on localhost so the offline path stays verifiable (never file://). */
'use strict';
const CACHE = 'solstice-v24';
const CACHE_PREFIX = 'solstice-v';
const NAVIGATION_TIMEOUT_MS = 8000;
const SHELL = [
  './', './index.html', './css/styles.css', './css/simulator.css', './css/health.css', './css/product.css', './manifest.webmanifest', './icon.svg',
  './js/boot.js', './js/credentials.js', './js/util.js', './js/tz.js', './js/recurrence.js', './js/scheduler.js', './js/analytics.js', './js/learning.js', './js/explain.js', './js/idb.js', './js/holidays.js', './js/store.js', './js/planning.js', './js/ledger.js', './js/recovery.js', './js/monitor.js', './js/plan-status.js', './js/advisor.js', './js/nlp.js', './js/ai.js', './js/intent.js', './js/subscriptions.js', './js/ics.js',
  './js/public-config.js', './js/oauth.js', './js/sync-dates.js', './js/sync-recurrence.js', './js/sync.js', './js/routines.js', './js/inbox.js', './js/projects.js', './js/calibration.js', './js/account.js', './js/pressure.js', './js/views.js', './js/ui.js', './js/ui-tasks.js', './js/weekly-review.js', './js/onboarding.js', './js/inbox-ui.js', './js/repair-ui.js', './js/projects-ui.js', './js/reminders.js', './js/reminder-status.js', './js/assistant.js', './js/today.js', './js/simulator.js', './js/health.js', './js/app.js'
];
/* SHELL entries are relative to this worker, not the origin root. Resolving
   against origin + '/' breaks every asset when the app is hosted under a
   subpath (GitHub Pages' default /<repo>/, for example). */
const SW_BASE = self.location.href || (self.location.origin + '/sw.js');
const SHELL_URLS = new Set(SHELL.map(path => new URL(path, SW_BASE).href));

/* §13: install only precaches — the worker WAITS instead of taking over,
   so an active execution session is never interrupted by an update. The
   page decides when it is safe and sends SKIP_WAITING. */
self.addEventListener('install', e => {
  // A single missing or briefly failing asset must not abort the whole
  // precache and leave the previous offline shell in place. Cache what we can;
  // runtime fetches fill any gaps on the next online visit.
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(async path => {
    try { await c.add(path); } catch (error) { console.warn('[sw] precache skipped', path, error); }
  }))));
});

self.addEventListener('message', e => {
  if (e && e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function fetchNetwork(req) {
  const isDocument = req.mode === 'navigate' || req.destination === 'document';
  if (!isDocument || typeof AbortController === 'undefined') return fetch(req);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS);
  return fetch(req, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isShellAsset = SHELL_URLS.has(url.href);

  e.respondWith(
    fetchNetwork(req).then(res => {
      // Only persist the explicit offline shell. Same-origin API responses can
      // contain private account/calendar data and must never enter CacheStorage.
      if (res.ok && isShellAsset) {
        const copy = res.clone();
        // Cache writes outlive the response promise. Without waitUntil(), the
        // browser may terminate an idle worker before CacheStorage commits,
        // making a successful online request unavailable on the next offline
        // visit even though it appeared to have been cached.
        e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}));
      }
      return res;
    }).catch(async () => {
      if (isShellAsset) {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
      }

      // Only document navigations may fall back to the app shell. Returning
      // index.html for a missing script/style makes the browser parse HTML as
      // JavaScript/CSS and hides the real missing-asset failure.
      if (req.mode === 'navigate' || req.destination === 'document') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }

      return new Response('Offline resource unavailable', {
        status: 503,
        statusText: 'Offline'
      });
    })
  );
});

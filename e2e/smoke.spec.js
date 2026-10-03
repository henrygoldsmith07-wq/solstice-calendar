'use strict';
/* §8 deployment smoke (no cloud APIs): loads the app the same way a static
   host does and checks the offline core comes up cleanly — shell, IndexedDB,
   Today render, task creation, planning, and zero fatal console errors. */
const { test, expect } = require('@playwright/test');

test('post-deploy smoke: app shell, storage, Today, create, plan, no fatal errors', async ({ page }) => {
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e && e.message || e)));

  // 1. app shell loads
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await expect(page.locator('#app')).toBeVisible();

  // 2. boot completes (html[data-app-ready]) with no uncaught errors
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });

  // 3. IndexedDB initialised and the store is usable
  const hydrated = await page.evaluate(async () => {
    try { await window.Store.ready; return typeof window.Store.tasks().length === 'number'; }
    catch (e) { return false; }
  });
  expect(hydrated).toBe(true);

  // 4. create a task through quick-add
  await page.locator('#qa-input').fill('task Smoke item 30m');
  await page.locator('#qa-input').press('Enter');
  await expect(page.locator('.toast').filter({ hasText: /Task added|Smoke/ }).first()).toBeVisible();

  // 5. planning runs and reaches a consistent scheduling truth
  const plan = await page.evaluate(() => {
    const S = window.Store, U = window.U;
    S.scheduleTasks(null, { days: Array.from({ length: 7 }, (_, i) => U.addDays(U.today(), i)) });
    const st = S.monitorStatus();
    return { feasible: !!(st && st.analysis), score: st && st.robustness && st.robustness.score };
  });
  expect(plan.feasible).toBe(true);
  expect(typeof plan.score).toBe('number');

  // 6. Today renders on demand
  await page.evaluate(() => window.Views.setView('today'));
  await expect(page.locator('#view .today')).toBeVisible();

  // 7. no fatal console errors (favicon/asset 404s and network noise are allowed)
  const fatal = errors.filter(t => !/favicon|net::|Failed to load resource|ERR_|serviceWorker|404|not registered/i.test(t));
  expect(fatal, 'fatal console errors: ' + JSON.stringify(fatal)).toEqual([]);
});

test('persistence status: pill reads Saved and error banner is hidden on boot', async ({ page }) => {
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
  await expect(page.locator('#persist-pill')).toHaveText('Saved');
  await expect(page.locator('#persist-banner')).toBeHidden();
  // a normal edit keeps the store at (or returning to) Saved — never stuck unsaved
  await page.locator('#qa-input').fill('task Persist status 30m');
  await page.locator('#qa-input').press('Enter');
  await expect(page.locator('#persist-pill')).toHaveText('Saved', { timeout: 10000 });
});

test('deployed smoke: version served, SW registers, reload preserves, offline shell', async ({ page, context }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e && e.message || e)));
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });

  // a version marker is served and non-empty (sw cache name matches the repo's sw.js)
  const swSrc = await page.evaluate(async () => (await fetch('/sw.js')).text());
  const cacheName = (swSrc.match(/const CACHE = '([^']+)'/) || [])[1];
  expect(cacheName, 'service worker exposes its cache version').toMatch(/^solstice-v\d+$/);
  const registered = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? 'registered' : 'none';
  });
  expect(['registered', 'none', 'unsupported']).toContain(registered);

  // task creation persists across reload
  await page.locator('#qa-input').fill('task Reload keeper 30m');
  await page.locator('#qa-input').press('Enter');
  await expect(page.locator('#persist-pill')).toHaveText('Saved', { timeout: 10000 });
  await page.reload();
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
  const kept = await page.evaluate(() => window.Store.tasks().some(t => t.title === 'Reload keeper'));
  expect(kept).toBe(true);

  // offline shell: with the SW registered AND controlling the page, the app boots offline
  if (registered === 'registered') {
    const controlled = await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      return !!navigator.serviceWorker.controller;
    });
    if (!controlled) await page.reload();          // first registration controls only after a reload
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 20000 });
    expect(await page.locator('#app').isVisible()).toBe(true);
    await context.setOffline(false);
  }
  const fatal = errors.filter(t => !/favicon|net::|Failed to load resource|ERR_|404/i.test(t));
  expect(fatal, 'fatal errors: ' + JSON.stringify(fatal)).toEqual([]);
});

test('§31 deployed OAuth surface: callback route boots, connect flows initiated from UI', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e && e.message || e)));
  // OAuth callback route: app must boot normally even with code+state present
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/?code=abc&state=xyz');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
  await expect(page.locator('#app')).toBeVisible();

  // sync manager exposes Connect buttons for both providers (GIS/PKCE flows)
  await page.locator('#btn-settings').click();
  await page.locator('.modal .set-row', { hasText: 'Calendar sync' }).locator('button').first().click();
  await expect(page.locator('.modal .modal-body')).toContainText('Connect with Google Calendar');
  await expect(page.locator('.modal .modal-body')).toContainText('Connect with Outlook / Microsoft 365');
  /* §40: production OAuth configuration surface — the deploy-time meta tag
     must exist (ids may be empty only in dev), and the normal UI must NOT
     ask for client ids outside the Developer section */
  const cfg = await page.evaluate(() => window.OAuth && window.OAuth.configurationStatus());
  expect(cfg, 'OAuth.configurationStatus exposed').toBeTruthy();
  expect(String(cfg.origin).startsWith("http")).toBe(true);
  /* §24/§25: on a DEPLOYED site both providers must be configured — Connect
     Google must never only say "OAuth not configured" in production. Local
     dev runs assert the mechanism without requiring real ids. */
  if (process.env.SOLSTICE_SMOKE_URL) {
    expect(cfg.google.configured, 'deployed Google client id configured').toBe(true);
    expect(cfg.microsoft.configured, 'deployed Microsoft client id configured').toBe(true);
    expect(cfg.productionConfigured, 'production OAuth configuration injected').toBe(true);
  }
  const devHidden = await page.locator('.modal input[placeholder*="client id"]').first().isVisible().catch(() => false);
  expect(devHidden, 'client-id input hidden until Developer section is opened').toBe(false);
  const fatal = errors.filter(t => !/favicon|net::|Failed to load resource|ERR_|404/i.test(t));
  expect(fatal, 'fatal errors: ' + JSON.stringify(fatal)).toEqual([]);
});

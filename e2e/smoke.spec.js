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
  await page.goto('/');
  await expect(page.locator('#app')).toBeVisible();

  // 2. boot completes (html[data-app-ready]) with no uncaught errors
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });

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
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await expect(page.locator('#persist-pill')).toHaveText('Saved');
  await expect(page.locator('#persist-banner')).toBeHidden();
  // a normal edit keeps the store at (or returning to) Saved — never stuck unsaved
  await page.locator('#qa-input').fill('task Persist status 30m');
  await page.locator('#qa-input').press('Enter');
  await expect(page.locator('#persist-pill')).toHaveText('Saved', { timeout: 10000 });
});

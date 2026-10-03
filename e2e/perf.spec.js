'use strict';
/* Performance budgets (@perf): boot interactivity, week-plan compute and
   Today render stay within generous CI-safe budgets on both projects.
   Budgets are deliberately loose — they catch regressions (10x blowups,
   hung boot), not machine noise. */
const { test, expect } = require('@playwright/test');

async function seedWorkload(page, n = 20) {
  await page.evaluate(count => {
    const U = window.U, S = window.Store;
    for (let i = 0; i < count; i++) {
      S.addTask({
        title: `Perf workload ${i}`,
        estimatedDuration: 30 + (i % 4) * 30,
        minimumBlock: 25,
        maximumBlock: 120,
        deadline: U.addDays(U.today(), 1 + (i % 6))
      });
    }
    S.scheduleTasks(null);
  }, n);
}

test.describe('performance @perf', () => {
  // Browser/context startup is outside the measured application budgets below
  // and can exceed the repository-wide 15s test timeout on loaded CI runners.
  // Keep a wider harness timeout while preserving the explicit 10s/8s/5s
  // product budgets inside each test.
  test.describe.configure({ timeout: 45000 });

  test('app shell is interactive within budget @perf', async ({ page }) => {
    const t0 = Date.now();
    await page.addInitScript(() => {
    try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
    });
    await page.goto('/');
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
    expect(Date.now() - t0).toBeLessThan(10000);
  });

  test('week plan computes within budget @perf', async ({ page }) => {
    await page.addInitScript(() => {
    try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
    });
    await page.goto('/');
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
    await seedWorkload(page);
    const ms = await page.evaluate(() => {
      const t0 = performance.now();
      const changes = window.Store.proposeSchedule(null, { scope: 'week' });
      return { elapsed: performance.now() - t0, changes: changes.length };
    });
    expect(ms.changes).toBeGreaterThanOrEqual(0);
    expect(ms.elapsed).toBeLessThan(8000);
  });

  test('Today renders within budget @perf', async ({ page }) => {
    await page.addInitScript(() => {
    try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
    });
    await page.goto('/');
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
    await seedWorkload(page);
    const t0 = Date.now();
    await page.keyboard.press('t');
    await expect(page.locator('#view .today')).toBeVisible();
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

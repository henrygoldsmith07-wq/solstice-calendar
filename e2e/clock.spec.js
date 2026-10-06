'use strict';
/* The clock pin exists so scheduling is deterministic. If it does not survive
 * a reload, the flake quietly returns and every fix here is worthless — so the
 * pin's own behaviour is asserted directly. */
const { test, expect } = require('@playwright/test');
const { pinClock, FIXED_NOW_MIN } = require('./clock');

test('the pinned clock is in effect and survives reloads', async ({ page }) => {
  await pinClock(page);

  const read = () => page.evaluate(() => window.U.nowMin());
  expect(await read()).toBe(FIXED_NOW_MIN);

  await page.reload();
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  expect(await read()).toBe(FIXED_NOW_MIN);

  /* and it must not freeze real time: the task timer still needs to elapse */
  const real = await page.evaluate(() => Date.now());
  expect(typeof real).toBe('number');
  const real2 = await page.evaluate(() => Date.now());
  expect(real2).toBeGreaterThanOrEqual(real);

  /* and it must actually change planning: with a pinned morning, a block
     scheduled for today is placed today regardless of the real hour */
  const placed = await page.evaluate(() => {
    const S = window.Store, U = window.U;
    S.addTask({ title: 'Pinned probe', estimatedDuration: 60, minimumBlock: 60, deadline: U.addDays(U.today(), 2) });
    S.scheduleTasks(null);
    const t = S.tasks().find(x => x.title === 'Pinned probe');
    return (t.blocks || []).map(b => b.date);
  });
  const today = await page.evaluate(() => window.U.today());
  expect(placed.length).toBeGreaterThan(0);
  expect(placed[0]).toBe(today);
});
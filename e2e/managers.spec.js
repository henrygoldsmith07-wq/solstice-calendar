'use strict';
/* Settings-surface e2e: sync manager (local-only stays untouched), routine
   manager (creates sessions through the scheduler), calibration panel. */
const { test, expect } = require('@playwright/test');

async function openSettings(page) {
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.locator('#btn-settings').click();
  await expect(page.locator('.modal h2')).toHaveText('Settings');
}

test('sync manager shows providers disconnected by default; nothing syncs', async ({ page }) => {
  await openSettings(page);
  await page.locator('.modal .set-row', { hasText: 'Calendar sync' }).locator('button').click();
  await expect(page.locator('.modal h2')).toHaveText('Calendar sync');
  await expect(page.locator('.modal .modal-body')).toContainText('Google Calendar');
  await expect(page.locator('.modal .modal-body')).toContainText('Outlook / Microsoft 365');
  // privacy statement is visible; no connected pills
  await expect(page.locator('.modal .modal-body')).toContainText('Sync is optional and off until you connect');
  await expect(page.locator('.modal .persist-pill[data-state="saved"]')).toHaveCount(0);
});

test('routine manager creates a routine and schedules sessions via the scheduler', async ({ page }) => {
  test.setTimeout(30000);
  await openSettings(page);
  await page.locator('.modal .set-row', { hasText: 'Routines' }).locator('button').click();
  await expect(page.locator('.modal h2')).toHaveText('Routines');
  await page.locator('.modal input[type="text"]').fill('Gym');
  await page.locator('.modal input[type="number"]').first().fill('1');
  await page.locator('.modal button', { hasText: 'Add routine' }).click();
  await expect(page.locator('.modal .modal-body')).toContainText('this period: 0 done, 1 planned');
  // the occurrence is a real scheduled task through the authoritative scheduler
  const occ = await page.evaluate(() => {
    const r = window.Routines.listRoutines()[0];
    return window.Store.tasks().filter(t => t.routineId === r.id)
      .map(t => (t.blocks || []).length);
  });
  expect(occ.length).toBe(1);
  expect(occ[0]).toBe(1);
  // editing re-renders the summary; node specs cover pruning deterministically
  await page.locator('.modal button', { hasText: 'Edit' }).click();
  await expect(page.locator('.modal button', { hasText: 'Save changes' })).toBeVisible();
});

test('calibration panel refuses to over-claim without history', async ({ page }) => {
  await openSettings(page);
  await page.locator('.modal .set-row', { hasText: 'Calibration' }).locator('button').click();
  await expect(page.locator('.modal h2')).toHaveText('Calibration');
  await expect(page.locator('.modal .modal-body')).toContainText('Not enough history yet');
});

test('crashed-owner session claim expires and the block can be reclaimed', async ({ page }) => {
  test.setTimeout(70000);
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  const res = await page.evaluate(async () => {
    const S = window.Store, U = window.U;
    const t = S.addTask({ title: 'Claim expiry', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 5) });
    S.scheduleTasks([t.id], { days: [0, 1, 2, 3].map(d => U.addDays(U.today(), d)) });
    await S.flush();
    // simulate a REMOTE tab claiming the session, then going silent (crash)
    const chan = new BroadcastChannel('solstice-sync');
    chan.postMessage({ type: 'session', kind: 'start', key: t.id + '|0', owner: 'tab-crashed' });
    await new Promise(r => setTimeout(r, 150));
    const refused = S.startBlock(t.id, 0) === null;
    return { refused, t: t.id };
  });
  expect(res.refused).toBe(true);
  // no heartbeats arrive → after the TTL the claim is dropped locally
  await page.waitForFunction(([id]) => {
    return window.Store.startBlock(id, 0) !== null;
  }, [res.t], { timeout: 45000 });
});

test('sync/routine/calibration modals are accessible @a11y', async ({ page }) => {
  test.setTimeout(30000);
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  for (const [rowText, heading] of [['Calendar sync', 'Calendar sync'], ['Routines', 'Routines'], ['Calibration', 'Calibration']]) {
    await page.locator('#btn-settings').click();
    await page.locator('.modal .set-row', { hasText: rowText }).locator('button').click();
    const dlg = page.locator('.scrim [role="dialog"]');
    await expect(dlg).toBeVisible();
    await expect(dlg.locator('h2')).toHaveText(heading);
    // every button in the modal has an accessible name
    const unnamed = await dlg.locator('button').evaluateAll(btns =>
      btns.filter(b => !(b.textContent || '').trim() && !(b.getAttribute('aria-label'))).length);
    expect(unnamed).toBe(0);
    await dlg.locator('.modal-foot button, button:has-text("Done")').first().click();
    await page.waitForTimeout(100);
  }
});

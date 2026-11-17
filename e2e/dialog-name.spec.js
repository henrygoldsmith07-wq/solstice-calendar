const { test, expect } = require('@playwright/test');

/* Accessible-name regression: every dialog wrapper must declare a name that
   resolves to visible text, otherwise assistive tech announces just "dialog". */
test('dialogs expose an accessible name @a11y', async ({ page }) => {
  await page.goto('/');
  // On narrow viewports the create button lives in the collapsed sidebar; the
  // floating plus is the visible equivalent.
  const create = page.viewportSize().width < 900 ? '#fab-plus' : '#btn-create';
  for (const trigger of [create, '#btn-help', '#btn-health', '#btn-simulator']) {
    await page.click(trigger);
    const dialog = page.locator('.modal[role="dialog"]');
    await expect(dialog).toBeVisible();
    const id = await dialog.getAttribute('aria-labelledby');
    expect(id, `${trigger} dialog needs aria-labelledby`).toBeTruthy();
    const labelText = await page.locator('#' + id).textContent();
    expect(labelText.trim().length, `${trigger} dialog label must have text`).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
});

test('every product manager dialog is named and replaces Settings @a11y', async ({ page }) => {
  await page.goto('/');
  for (const label of ['Inbox', 'Projects', 'Weekly review', 'Subscriptions']) {
    await page.click('#btn-settings');
    await page.locator('.set-row').filter({ hasText: label }).first().locator('button').last().click();
    const dialogs = page.locator('.modal[role="dialog"]');
    await expect(dialogs).toHaveCount(1);
    await expect(dialogs.first()).toHaveAccessibleName(/.+/);
    await page.keyboard.press('Escape');
    await expect(dialogs).toHaveCount(0);
  }
});

test('dialogs keep Tab focus inside @a11y', async ({ page }) => {
  await page.goto('/');
  const create = page.viewportSize().width < 900 ? '#fab-plus' : '#btn-create';
  for (const trigger of [create, '#btn-settings', '#btn-help']) {
    await page.click(trigger);
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => {
        const scrim = document.querySelector('.scrim');
        return !!(scrim && scrim.contains(document.activeElement));
      });
      expect(inside, `${trigger} focus escaped on Tab ${i + 1}`).toBe(true);
    }
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.querySelector('.scrim').contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
  }
});

test('time-grid zoom shortcuts change the hour height', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => Store.ready);
  // Clear focus so the app's global shortcuts are active rather than typing.
  await page.evaluate(() => document.activeElement.blur());
  const before = await page.evaluate(() => Store.settings().hourH);
  await page.keyboard.press('+');
  await expect.poll(() => page.evaluate(() => Store.settings().hourH)).toBe(before + 8);
  await page.keyboard.press('-');
  await expect.poll(() => page.evaluate(() => Store.settings().hourH)).toBe(before);
});

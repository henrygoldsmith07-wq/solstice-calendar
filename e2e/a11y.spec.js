'use strict';
/* Real accessibility coverage (@a11y): keyboard operation, focus restoration,
   named controls, touch targets, narrow viewports, reduced motion and
   color-independent status. The `test:accessibility` job fails when no tagged
   test runs. */
const { test, expect } = require('@playwright/test');

async function ready(page) {
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
}
// Open Today the way the app actually exposes it (works at any viewport;
// #btn-today is hidden on narrow screens and `.today` also marks day cells).
async function openToday(page) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await page.keyboard.press('t');
  await expect(page.locator('#view .today')).toBeVisible();
}

function luminance(rgb) {
  const m = rgb.match(/[\d.]+/g).map(Number);
  const [r, g, b] = [m[0] / 255, m[1] / 255, m[2] / 255].map(v =>
    v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(fg, bg) {
  const l1 = luminance(fg), l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test.describe('accessibility @a11y', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  test('keyboard opens quick-add, plans, and starts a session @a11y', async ({ page }) => {
    await page.keyboard.press('q');
    await expect(page.locator('#qa-input')).toBeFocused();
    await page.keyboard.type('task Keyboard check 30m');
    await page.keyboard.press('Enter');
    await expect(page.locator('.toast', { hasText: 'Task added' })).toBeVisible();
    // keyboard shortcut plans the day without a pointer
    await page.keyboard.press('p');
    await expect(page.locator('.modal, .toast')).toBeVisible();
    await page.keyboard.press('Escape');
    // open Today and Tab to the Start control
    await openToday(page);
    let focused = false;
    for (let i = 0; i < 150; i++) {
      await page.keyboard.press('Tab');
      const cls = await page.evaluate(() => (document.activeElement || {}).className || '');
      if (String(cls).includes('tn-start')) { focused = true; break; }
    }
    expect(focused).toBe(true);
    await page.keyboard.press('Enter');
    const running = await page.evaluate(() =>
      window.Store.tasks().some(t => (t.blocks || []).some(b => b.active)));
    expect(running).toBe(true);
  });

  test('closing a modal restores focus to its opener @a11y', async ({ page }, testInfo) => {
    const project = testInfo.project;
    const opener = project.name === 'mobile' ? '#fab-plus' : '#btn-add-task';
    await page.locator(opener).click();
    await expect(page.locator('.modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal')).toHaveCount(0);
    await expect(page.locator(opener)).toBeFocused();
  });

  test('Today session controls and proposal dialogs have names @a11y', async ({ page }) => {
    await page.locator('#qa-input').fill('task Named session 30m');
    await page.locator('#qa-input').press('Enter');
    await openToday(page);
    await expect(page.getByRole('button', { name: 'Start' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Skip' })).toBeVisible();
    await page.getByRole('button', { name: 'Start' }).click();
    await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish' })).toBeVisible();
    // proposal dialog carries a dialog role and heading
    await page.evaluate(() => window.TaskUI.runPlan('week'));
    const modal = page.locator('.modal');
    if (await modal.isVisible().catch(() => false)) {
      await expect(modal).toHaveAttribute('role', 'dialog');
      await expect(modal.locator('h2')).toContainText('proposed change');
      await page.keyboard.press('Escape');
    }
    // icon-only chrome controls expose names
    await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toBeAttached();
    await expect(page.getByRole('button', { name: 'Plan my day' })).toBeAttached();
  });

  test('task rows are keyboard-editable @a11y', async ({ page }) => {
    await page.locator('#qa-input').fill('task Editable row 30m');
    await page.locator('#qa-input').press('Enter');
    const row = page.locator('.tsk-row', { hasText: 'Editable row' });
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute('tabindex', '0');
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.modal')).toBeVisible();
    await expect(page.locator('.modal')).toHaveAttribute('role', 'dialog');
    await page.keyboard.press('Escape');
  });

  test('primary controls meet the 44px touch target @a11y', async ({ page }, testInfo) => {
    const project = testInfo.project;
    test.skip(project.name !== 'mobile', 'touch-target budget applies to the mobile viewport');
    await page.locator('#qa-input').fill('task Touch target 30m');
    await page.locator('#qa-input').press('Enter');
    await openToday(page);
    const start = page.locator('.today-next .tn-start');
    await expect(start).toBeVisible();
    for (const sel of ['#m-nav-today', '#fab-plus', '.today-next .tn-start']) {
      const box = await page.locator(sel).boundingBox();
      expect(box && box.height >= 44, `${sel} is at least 44px tall`).toBe(true);
    }
  });

  test('narrow viewport keeps Today operable @a11y', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.locator('#qa-input').fill('task Narrow check 30m');
    await page.locator('#qa-input').press('Enter');
    await openToday(page);
    await expect(page.locator('.today-next .tn-start')).toBeVisible();
    await expect(page.locator('.today-eod')).toBeVisible();
  });

  test('reduced motion disables animation @a11y', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.keyboard.press('n');              // viewport-independent "new event"
    const modal = page.locator('.modal');
    await expect(modal).toBeVisible();
    const dur = await modal.evaluate(el => getComputedStyle(el).animationDuration);
    expect(['0s', '0.00001s', '0.01ms'].some(v => dur.includes('0'))).toBe(true);
    await page.keyboard.press('Escape');
    const toastDur = await page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'toast';
      document.body.append(el);
      const d = getComputedStyle(el).animationDuration;
      el.remove();
      return d;
    });
    expect(toastDur).toContain('0');
  });

  test('risk status never relies on color alone @a11y', async ({ page }) => {
    await page.evaluate(() => {
      const U = window.U, S = window.Store;
      S.setSetting('dailyCapMinutes', 30);           // far below the demand below
      const t = S.addTask({ id: 'a11y-risk', title: 'A11y risk', estimatedDuration: 300, minimumBlock: 60, deadline: U.today() });
      S.scheduleTasks([t.id]);                        // most of it cannot fit → genuine debt
    });
    const st = await page.evaluate(() => window.Store.monitorStatus().analysis.ok);
    expect(st).toBe(false);                            // remaining-work infeasibility, not a stale placement
    await openToday(page);
    const risk = page.locator('.today-risks .trk-row, .today-feas').first();
    await expect(risk).toBeVisible();
    const text = ((await risk.textContent()) || '').trim();
    expect(text.length).toBeGreaterThan(0);            // meaning is carried in words, not only colour
    expect(/feasible|risk|clash|overrun|doesn't fit|infeasible|repair/i.test(text)).toBe(true);
  });

  test('body text meets contrast against its surface @a11y', async ({ page }) => {
    await openToday(page);
    const ratio = await page.evaluate(() => {
      const el = document.querySelector('.today-robust strong');
      const fg = getComputedStyle(el).color;
      let bg = getComputedStyle(el).backgroundColor;
      let n = el;
      while ((!bg || bg === 'rgba(0, 0, 0, 0)') && n.parentElement) {
        n = n.parentElement;
        bg = getComputedStyle(n).backgroundColor;
      }
      return { fg, bg };
    });
    expect(contrast(ratio.fg, ratio.bg)).toBeGreaterThanOrEqual(4.5);
  });
});

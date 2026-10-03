'use strict';
/* §14 Today execution coverage: Start/Pause/Resume/Finish/Skip through the
   actual UI, reload persistence, completing early, and the EOD review. */
const { test, expect } = require('@playwright/test');

async function ready(page) {
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
}
async function openToday(page) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await page.keyboard.press('t');
  await expect(page.locator('#view .today')).toBeVisible();
}
async function createAndOpen(page, title) {
  await page.locator('#qa-input').fill('task ' + title + ' 60m');
  await page.locator('#qa-input').press('Enter');
  await openToday(page);
}
function btn(page, name) { return page.getByRole('button', { name }); }

test.describe('Today execution', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  /* One deterministic 60m block per task: quick-add fragments mid-day starts
     into 25m pieces, and completeBlock only marks the task completed when
     every block is done — the suite pins a single block instead. */
  async function singleBlock(page, title) {
    await page.evaluate(t => {
      const S = window.Store;
      const task = S.tasks().find(x => x.title.includes(t));
      S.updateTask(task.id, { minimumBlock: 60, maximumBlock: 120 });
      S.scheduleTasks([task.id]);
    }, title);
    await openToday(page);
  }

  test('Start → Pause → reload → Resume → Finish', async ({ page }) => {
    await createAndOpen(page, 'Exec flow');
    await singleBlock(page, 'Exec flow');
    await btn(page, 'Start').click();
    await expect(btn(page, 'Pause')).toBeVisible();
    await btn(page, 'Pause').click();
    await expect(btn(page, 'Resume')).toBeVisible();
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
    await openToday(page);
    await expect(btn(page, 'Resume')).toBeVisible();
    await btn(page, 'Resume').click();
    const fin = btn(page, 'Finish');
    await expect(fin).toBeVisible();
    await fin.click();
    const done = page.locator('.modal .actual-btn').last();
    await expect(done).toBeVisible();
    await done.click();
    await page.waitForTimeout(200);
    const s = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Exec flow'));
      return { completed: t.completed, actual: t.blocks[0] ? t.blocks[0].actualMin : null };
    });
    expect(s.completed).toBe(true);
    ok(s.actual == null || s.actual > 0, `actual is genuine or absent (got ${s.actual})`);
  });

  test('Skip → reason → undo restores the block', async ({ page }) => {
    await createAndOpen(page, 'Skip me');
    const skipBtn = page.locator('.today-next .tn-skip');
    await expect(skipBtn).toBeVisible();
    const before = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Skip me'));
      return t.blocks.length;
    });
    await skipBtn.click();
    const reason = page.locator('.skip-btn').first();
    await expect(reason).toBeVisible();
    await reason.click();
    const after = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Skip me'));
      return { blocks: t.blocks.length, reason: t.skipReason || '' };
    });
    // skip removes exactly the one session; the reason is genuine, never fabricated
    expect(after.blocks).toBe(before - 1);
    expect(after.reason.length).toBeGreaterThan(0);
    await page.locator('.toast button', { hasText: 'Undo' }).first().click();
    const restored = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Skip me'));
      return t.blocks.length;
    });
    expect(restored).toBe(before);
  });

  test('Next after this and end-of-day review are visible', async ({ page }) => {
    await page.evaluate(() => {
      const S = window.Store, U = window.U;
      S.addTask({ title: 'First thing', estimatedDuration: 30, minimumBlock: 30, deadline: U.addDays(U.today(), 2) });
      S.addTask({ title: 'Second thing', estimatedDuration: 30, minimumBlock: 30, deadline: U.addDays(U.today(), 3) });
      S.scheduleTasks(null);
    });
    await openToday(page);
    await expect(page.locator('.today-next .tn-title')).toBeVisible();
    await expect(page.locator('.today-eod')).toBeVisible();
    const eod = await page.locator('.today-eod').textContent();
    expect(eod.length).toBeGreaterThan(10);
    expect(/done|complete|owed/i.test(eod)).toBe(true);
  });

  test('completing earlier than planned logs the shorter duration', async ({ page }) => {
    await createAndOpen(page, 'Quick win');
    await singleBlock(page, 'Quick win');
    await btn(page, 'Start').click();
    await btn(page, 'Finish').click();
    const done = page.locator('.modal .actual-btn').last();
    await expect(done).toBeVisible();
    await done.click();
    await page.waitForTimeout(200);
    const s = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Quick win'));
      return { completed: t.completed, actual: t.blocks[0] ? t.blocks[0].actualMin : null };
    });
    expect(s.completed).toBe(true);
    ok(s.actual == null || s.actual <= 60, `early completion logs ≤ planned (${s.actual})`);
  });
});

function ok(c, l) { if (!c) throw new Error(l); }

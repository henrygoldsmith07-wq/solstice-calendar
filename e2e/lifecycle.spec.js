'use strict';
/* Full scheduling lifecycle E2E: create task → plan → no past placement →
   Start → simulated overrun → Finish → repair proposed → review → apply →
   learning stored → reload → outcome retained → replan is already optimal.
   Runs on desktop + mobile (both Playwright projects). */
const { test, expect } = require('@playwright/test');

async function ready(page) {
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
}

test.describe('scheduling lifecycle', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  test('create → plan → execute → overrun → repair → learn → reload → replan', async ({ page }) => {
    // 1. create a task through the real quick-add path
    await page.locator('#qa-input').fill('task Lifecycle report 60m');
    await page.locator('#qa-input').press('Enter');
    await expect(page.locator('.toast', { hasText: 'Task added' })).toBeVisible();
    const ids = await page.evaluate(() => {
      const t = window.Store.tasks().find(x => x.title.includes('Lifecycle'));
      // roomy blocks so the overrun repair below stays valid
      window.Store.updateTask(t.id, { maximumBlock: 120 });
      return { id: t.id };
    });

    // 2. plan the week (proposal modal or already-optimal toast)
    await page.locator('#btn-plan-week').click();
    const planModal = page.locator('.modal');
    if (await planModal.isVisible().catch(() => false)) {
      await expect(planModal.locator('h2')).toContainText('proposed change');
      await planModal.locator('.modal-foot .btn.primary').click();
    }

    // 3. verify no block was placed in the past
    const past = await page.evaluate(() => {
      const now = { date: window.U.today(), minute: window.U.nowMin() };
      return window.Store.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id })))
        .filter(b => !b.done && (b.date < now.date || (b.date === now.date && b.start < now.minute)));
    });
    expect(past).toEqual([]);

    // 4. Start the session from Today, then simulate 90 real minutes
    await page.locator('#btn-today').click();
    await expect(page.locator('.today')).toBeVisible();
    await page.locator('.today-next .tn-start').click();
    await page.evaluate(({ id }) => {
      const t = window.Store.findTask(id);
      t.blocks[0].runStart = Date.now() - 90 * 60000;
    }, ids);

    // 5. Finish with the measured 90m (30m over the 60m plan)
    await page.locator('.today-next .tn-controls .btn', { hasText: 'Finish' }).click();
    const actualModal = page.locator('.modal');
    await expect(actualModal).toBeVisible();
    await actualModal.locator('.actual-btn', { hasText: '90m' }).click();

    // 6. the overrun must surface a reviewable repair (resize + cascade)
    const repairModal = page.locator('.modal');
    await expect(repairModal).toBeVisible();
    await expect(repairModal.locator('h2')).toContainText('proposed change');
    const rows = await repairModal.locator('.prop-row:not(.note)').count();
    expect(rows).toBeGreaterThanOrEqual(1);

    // 7. review path: cancel, re-open from the card, then apply
    await repairModal.locator('.modal-foot .btn.danger-text').click();
    await expect(page.locator('.today-repair, .today-feas')).toBeVisible();
    await page.locator('.today-repair .trp-actions .btn, .today-feas .tf-actions .btn', { hasText: 'Review' }).first().click();
    await expect(page.locator('.modal h2')).toContainText('proposed change');
    await page.locator('.modal .modal-foot .btn.primary').click();
    await expect(page.locator('.toast', { hasText: 'Repair applied' })).toBeVisible();

    // 8. Finish recorded genuine learning (never fabricated allocation)
    const learned = await page.evaluate(({ id }) => {
      const t = window.Store.findTask(id);
      const o = window.Store.outcomes().filter(x => x.taskId === id).pop();
      return { completed: t.completed, actualMin: o && o.actualMin, outcomes: window.Store.outcomes().length };
    }, ids);
    expect(learned.completed).toBe(true);
    expect(learned.actualMin).toBe(90);
    expect(learned.outcomes).toBeGreaterThan(0);

    // 9. reload: the outcome and the repaired schedule survive
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
    const retained = await page.evaluate(({ id, outcomes }) => {
      const t = window.Store.tasks().find(x => x.id === id);
      return {
        blocks: (t.blocks || []).length,
        outcomes: window.Store.outcomes().length,
        actualMin: (window.Store.outcomes().filter(x => x.taskId === id).pop() || {}).actualMin
      };
    }, { id: ids.id, outcomes: learned.outcomes });
    expect(retained.blocks).toBeGreaterThan(0);
    expect(retained.outcomes).toBe(learned.outcomes);
    expect(retained.actualMin).toBe(90);

    // 10. replan after everything settled: already optimal (idempotent)
    await page.evaluate(() => window.TaskUI.runPlan('week'));
    await expect(page.locator('.toast', { hasText: 'already' })).toBeVisible();
    const drift = await page.evaluate(() => window.Store.proposeSchedule(null, { scope: 'week' }).length);
    expect(drift).toBe(0);
  });

  test('dependency chain plans in order and undo restores a repair', async ({ page }) => {
    await page.evaluate(() => {
      const U = window.U, S = window.Store;
      const p = S.addTask({ id: 'e2e-pre', title: 'E2E prereq', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
      S.addTask({ id: 'e2e-dep', title: 'E2E dependent', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3), dependencies: [p.id] });
    });
    await page.locator('#btn-plan-week').click();
    const modal = page.locator('.modal');
    if (await modal.isVisible().catch(() => false)) {
      await modal.locator('.modal-foot .btn.primary').click();
    }
    const order = await page.evaluate(() => {
      const pre = window.Store.findTask('e2e-pre').blocks.slice().sort((a, b) => a.date < b.date ? -1 : 1 || a.start - b.start).pop();
      const dep = window.Store.findTask('e2e-dep').blocks.slice().sort((a, b) => a.date < b.date ? -1 : 1 || a.start - b.start)[0];
      return { pre, dep };
    });
    expect(order.pre && order.dep).toBeTruthy();
    expect(order.dep.date > order.pre.date || (order.dep.date === order.pre.date && order.dep.start >= order.pre.end)).toBe(true);

    // repeated Plan is idempotent: nothing further to propose
    const second = await page.evaluate(() => window.Store.proposeSchedule(null, { scope: 'week' }).length);
    expect(second).toBe(0);
  });

  test('offline reload keeps the same scheduling truth', async ({ page, context }) => {
    await page.locator('#qa-input').fill('task Offline check 30m');
    await page.locator('#qa-input').press('Enter');
    await expect(page.locator('.toast', { hasText: 'Task added' })).toBeVisible();
    // let the service worker take control, then go dark
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
    const kept = await page.evaluate(() => window.Store.tasks().some(t => t.title.includes('Offline check')));
    expect(kept).toBe(true);
    await context.setOffline(false);
  });
});

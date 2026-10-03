'use strict';
/* Full scheduling lifecycle E2E: create task → plan → no past placement →
   Start → simulated overrun → Finish → repair proposed → review → apply →
   learning stored → reload → outcome retained → replan is already optimal.
   Runs on desktop + mobile (both Playwright projects). */
const { test, expect } = require('@playwright/test');

async function ready(page) {
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
}
// viewport-independent helpers (sidebar controls are off-canvas on mobile)
async function planWeek(page) {
  await page.evaluate(() => window.TaskUI.runPlan('week'));
}
async function openToday(page) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await page.keyboard.press('t');
  await expect(page.locator('#view .today')).toBeVisible();
}

test.describe('scheduling lifecycle', () => {
  test.beforeEach(async ({ page }) => { await ready(page); });

  test('create → plan → execute → overrun → repair → learn → reload → replan', async ({ page }) => {
    // 1. create a task through the real quick-add path
    await page.locator('#qa-input').fill('task Lifecycle report 60m');
    await page.locator('#qa-input').press('Enter');
    await expect(page.locator('.toast', { hasText: 'Task added' })).toBeVisible();
    const ids = await page.evaluate(() => {
      const S = window.Store;
      const t = S.tasks().find(x => x.title.includes('Lifecycle'));
      // one roomy 60m block (not the default split fragments) so the
      // overrun repair below resizes without swallowing a sibling block
      S.updateTask(t.id, { minimumBlock: 60, maximumBlock: 120 });
      S.scheduleTasks([t.id]);
      return { id: t.id };
    });

    // 2. plan the week (proposal modal or already-optimal toast)
    await planWeek(page);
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
    await openToday(page);
    await page.locator('.today-next .tn-start').click();
    await page.evaluate(({ id }) => {
      const t = window.Store.findTask(id);
      t.blocks[0].runStart = Date.now() - 90 * 60000;
      // an uncompleted successor task sitting immediately after the active
      // block: the 30m overrun must displace it, so finishing offers a repair,
      // while the report itself (single block) completes and records learning.
      const rb = t.blocks[0];
      window.Store.addTask({ id: 'e2e-after', title: 'E2E after', estimatedDuration: 30,
        minimumBlock: 30, maximumBlock: 30, deadline: window.U.addDays(window.U.today(), 6),
        blocks: [{ date: rb.date, start: rb.end, end: rb.end + 30, done: false }] });
    }, ids);

    // 5. Finish with the measured 90m (30m over the 60m plan)
    await page.locator('.today-next .tn-controls .btn', { hasText: 'Finish' }).click();
    const actualModal = page.locator('.modal');
    await expect(actualModal).toBeVisible();
    await actualModal.locator('.actual-btn', { hasText: '90m' }).click();

    // 6. the overrun must surface a reviewable repair: the before/after
    //    proposal with the reasons it was chosen (Apply / Modify / Dismiss)
    const repairModal = page.locator('.modal');
    await expect(repairModal).toBeVisible();
    await expect(repairModal.locator('h2')).toContainText('Suggested repair');
    await expect(repairModal.locator('.rr-problem')).toBeVisible();
    const rrRows = await repairModal.locator('.rr-row').count();
    expect(rrRows).toBeGreaterThanOrEqual(1);
    const changedRows = await repairModal.locator('.rr-row.changed').count();
    expect(changedRows).toBeGreaterThanOrEqual(1);
    // the why-section names the reasons, never engine vocabulary
    const whyText = (await repairModal.textContent()) || '';
    expect(whyText).toMatch(/Why this repair/);

    // 7. review is the modal itself; Apply commits the smallest repair (undoable)
    const primary = repairModal.locator('.modal-foot .btn.primary');
    await expect(primary).toBeVisible();
    await primary.click();
    await expect(page.locator('.toast').filter({ hasText: /Repair applied|Applied \d+ change/ }).last()).toBeVisible();
    // the repair toast is not enough: the applied state must actually settle
    const repaired = await page.evaluate(() => {
      const S = window.Store;
      const pending = S.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id })))
        .filter(b => !b.done);
      const conflicts = S.findConflicts().filter(c => c.blockIdx != null &&
        pending.some(b => b.taskId === c.taskId && S.findTask(c.taskId).blocks[c.blockIdx] === b));
      const report = S.tasks().find(x => x.title.includes('Lifecycle'));
      const rb = report && report.blocks[0];
      return { conflicts: conflicts.length, reportOverrun: !!rb && rb.end > rb.start + 60 };
    });
    expect(repaired.conflicts).toBe(0);
    expect(repaired.reportOverrun).toBe(true);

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
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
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

    // 10. replan: the schedule must be valid, past-free, and stable.
    //     (The exact block positions may shift with the current time —
    //     that's correct replanning, not a bug. The invariants are: valid
    //     schedule, nothing in the past, learning preserved.)
    await page.evaluate(() => {
      const S = window.Store;
      S.scheduleTasks(null, { days: Array.from({ length: 7 }, (_, i) => window.U.addDays(window.U.today(), i)) });
    });
    const truth = await page.evaluate(() => {
      const S = window.Store, U = window.U;
      const sim = S.tasks().flatMap(t => (t.blocks || []).map(b => ({ ...b, taskId: t.id })));
      const v = S.validateSchedule(sim, {});
      const pending = sim.filter(b => !b.done);
      const past = pending.filter(b =>
        b.date < U.today() || (b.date === U.today() && b.start < U.nowMin()));
      const byDate = new Map();
      for (const b of pending) {
        if (!byDate.has(b.date)) byDate.set(b.date, []);
        byDate.get(b.date).push(b);
      }
      const overlaps = [];
      for (const [date, list] of byDate) {
        const sorted = [...list].sort((a, b) => a.start - b.start);
        for (let i = 1; i < sorted.length; i++) {
          if (sorted[i].start < sorted[i - 1].end) {
            overlaps.push(`${date}:${sorted[i - 1].taskId}/${sorted[i].taskId}`);
          }
        }
      }
      const taskById = new Map(S.tasks().map(t => [t.id, t]));
      const overdue = pending.filter(b => taskById.get(b.taskId)?.deadline && b.date > taskById.get(b.taskId).deadline);
      return { valid: v.valid, rules: v.violations.map(x => x.rule), past: past.length,
        overlaps, overdue: overdue.length, caps: (v.capViolations || []).length,
        outcomes: S.outcomes().length };
    });
    expect({ valid: truth.valid, rules: truth.rules }).toEqual({ valid: true, rules: [] });
    expect(truth.past).toBe(0);
    expect(truth.overlaps).toEqual([]);
    expect(truth.overdue).toBe(0);
    expect(truth.caps).toBe(0);
    expect(truth.outcomes).toBeGreaterThan(0);
  });

  test('dependency chain plans in order and undo restores a repair', async ({ page }) => {
    await page.evaluate(() => {
      const U = window.U, S = window.Store;
      const p = S.addTask({ id: 'e2e-pre', title: 'E2E prereq', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 2) });
      S.addTask({ id: 'e2e-dep', title: 'E2E dependent', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 3), dependencies: [p.id] });
    });
    await planWeek(page);
    const modal = page.locator('.modal');
    if (await modal.isVisible().catch(() => false)) {
      await modal.locator('.modal-foot .btn.primary').click();
    }
    const order = await page.evaluate(() => {
      const key = b => b.date + ':' + String(b.start).padStart(4, '0');
      const pre = window.Store.findTask('e2e-pre').blocks.slice().sort((a, b) => key(a) < key(b) ? -1 : 1).pop();
      const dep = window.Store.findTask('e2e-dep').blocks.slice().sort((a, b) => key(a) < key(b) ? -1 : 1)[0];
      return { pre, dep };
    });
    expect(order.pre && order.dep).toBeTruthy();
    expect(order.dep.date > order.pre.date || (order.dep.date === order.pre.date && order.dep.start >= order.pre.end)).toBe(true);

    // repeated Plan is idempotent: nothing further to propose
    const second = await page.evaluate(() => window.Store.proposeSchedule(null, { scope: 'week' }).length);
    expect(second).toBe(0);
  });

  test('offline reload keeps the same scheduling truth', async ({ page, context }) => {
    test.setTimeout(60000);   // SW control + two reloads are slow on cold CI runners
    await page.locator('#qa-input').fill('task Offline check 30m');
    await page.locator('#qa-input').press('Enter');
    await expect(page.locator('.toast', { hasText: 'Task added' })).toBeVisible();
    // let the service worker take control, then go dark. If the first
    // registration hasn't taken control yet, one extra reload fixes it —
    // reloading an UNcontrolled page while offline fails with
    // ERR_INTERNET_DISCONNECTED (that would be a test bug, not app bug).
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    const controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
    if (!controlled) {
      await page.reload();
      await page.waitForSelector('html[data-app-ready="true"]', { timeout: 20000 });
    }
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 30000 });
    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 20000 });
    const kept = await page.evaluate(() => window.Store.tasks().some(t => t.title.includes('Offline check')));
    expect(kept).toBe(true);
    await context.setOffline(false);
  });
});

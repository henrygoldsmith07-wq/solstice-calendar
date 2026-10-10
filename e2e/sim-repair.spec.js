'use strict';
/* §30 The simulator's recovery card must hand off to a REAL repair.
 *
 * The card's own numbers come from a Monte-Carlo lens. Before this, its
 * suggested moves were inert text in a card labelled "read-only" — advice with
 * no way to act on it. The handoff now opens Today's before/after review of the
 * smallest safe repair the engine would actually make.
 *
 * Two things are asserted here:
 *   1. the button appears when the lens shows a deficit, and
 *   2. clicking it opens the engine's review — the SAME modal the intervention
 *      card uses — and mutates nothing until the user applies.
 *
 * Time is pinned (§27) so "today" is deterministic. */
const { test, expect } = require('@playwright/test');
const { pinClock } = require('./clock');

test.describe('simulator → real repair handoff', () => {
  test('recovery card hands off to the engine\'s repair review, mutating nothing', async ({ page }) => {
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await pinClock(page);

    /* Over-commit the horizon so the lens has a genuine deficit (a roomy plan
       correctly reports "absorbed" and shows no handoff button), and plant a
       collision so the engine has an actionable repair to hand off.
       Order matters: schedule FIRST, then plant the colliding block — scheduling
       afterwards would simply move the task out of the clash, leaving nothing
       to repair. */
    await page.evaluate(() => {
      const S = window.Store, U = window.U, today = U.today();
      for (let i = 0; i < 14; i++) {
        S.addTask({ title: 'Heavy ' + i, estimatedDuration: 180, minimumBlock: 60, deadline: U.addDays(today, 1) });
      }
      S.scheduleTasks(null);
      /* now create a real, unscheduled clash the engine must resolve */
      S.addEvent({ title: 'Hard meeting', date: today, start: 17 * 60, end: 17 * 60 + 30 });
      const t = S.addTask({ title: 'Conflicted task', estimatedDuration: 60, minimumBlock: 30 });
      t.blocks = [{ date: today, start: 17 * 60 + 10, end: 18 * 60 + 10, done: false }];
    });

    /* open the simulator through its real launcher */
    await page.locator('#btn-simulator').click();
    await expect(page.locator('.simulator-sheet')).toBeVisible();

    /* the recovery card is present, and shows a deficit (not "absorbed") */
    const card = page.locator('.sim-recovery-card');
    await expect(card).toBeVisible();
    const output = card.locator('.sim-recovery-output');
    await expect(output).not.toHaveClass(/absorbed/);

    const handoff = card.locator('[data-sim-review-repair]');
    await expect(handoff).toBeVisible();
    await expect(handoff).toContainText(/Review the real repair/i);

    /* capture plan state so we can prove review mutates nothing */
    const before = await page.evaluate(() => JSON.stringify(window.Store.tasks()));

    await handoff.click();

    /* the simulator closes and the ENGINE's review modal opens */
    await expect(page.locator('.simulator-sheet')).toHaveCount(0);
    const modal = page.locator('.modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('h2')).toContainText(/proposed change/i);
    /* before/after table proves it is the real proposal, not a stub */
    await expect(modal.locator('.rp-table')).toBeVisible();
    await expect(modal.locator('.rp-why')).toBeVisible();

    /* reviewing is not applying */
    expect(await page.evaluate(() => JSON.stringify(window.Store.tasks()))).toBe(before);

    /* dismissing leaves the plan untouched too */
    await modal.locator('.modal-foot .btn.ghost').click();
    await expect(modal).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify(window.Store.tasks()))).toBe(before);

    expect(errors).toEqual([]);
  });

  test('a roomy plan offers no handoff button (nothing to repair)', async ({ page }) => {
    await pinClock(page);
    await page.evaluate(() => {
      const S = window.Store, U = window.U;
      S.addTask({ title: 'Light task', estimatedDuration: 30, minimumBlock: 30, deadline: U.addDays(U.today(), 3) });
      S.scheduleTasks(null);
    });

    await page.locator('#btn-simulator').click();
    await expect(page.locator('.simulator-sheet')).toBeVisible();

    /* with slack, the card says "absorbed" and must NOT offer a repair */
    await expect(page.locator('.sim-recovery-output.absorbed')).toBeVisible();
    await expect(page.locator('[data-sim-review-repair]')).toHaveCount(0);
  });
});

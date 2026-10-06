'use strict';
/* §24 Advisor smoke: the planning copilot must load and answer with NO cloud
 * provider configured. If this ever needs a network call, the privacy posture
 * of the product has been broken. */
const { test, expect } = require('@playwright/test');
const { pinClock } = require('./clock');

test('advisor answers planning questions offline', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  /* §27 pinned so room-left-today does not depend on the hour CI runs at */
  await pinClock(page);

  await page.evaluate(() => {
    const S = window.Store, U = window.U;
    S.addTask({ title: 'Essay', estimatedDuration: 120, minimumBlock: 30, deadline: U.addDays(U.today(), 3) });
    S.addTask({ title: 'Reading', estimatedDuration: 60, minimumBlock: 30, deadline: U.addDays(U.today(), 4) });
    S.scheduleTasks(null);
  });

  const r = await page.evaluate(() => ({
    advisor: typeof window.Advisor,
    classify: window.Advisor.classify('Which task am I most likely to underestimate?'),
    answer: window.Advisor.answer('Is my week realistic?'),
    capacity: window.Advisor.answer('Can I fit 5 hours of revision before Friday?'),
    aiOn: window.AI ? window.AI.isEnabled() : null
  }));

  expect(r.advisor).toBe('object');
  expect(r.classify).toBe('underestimation');
  expect(r.answer && r.answer.answer.length).toBeGreaterThan(0);
  expect(r.answer.facts.length).toBeGreaterThan(0);
  expect(r.answer.evidence.length).toBeGreaterThan(0);
  expect(r.capacity && r.capacity.answer.length).toBeGreaterThan(0);
  /* the point: answered with no provider, and nothing threw */
  expect(r.aiOn).toBeFalsy();
  expect(errors).toEqual([]);
});
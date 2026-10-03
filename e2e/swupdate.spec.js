'use strict';
/* §13/§14 safe service-worker updates. Proves: a new worker DOWNLOADS AND
   WAITS (never force-activated), the "Update now" prompt is DEFERRED while
   a timer runs or persistence is not saved, and completing the work,
   persisting, then updating + reloading retains the recorded outcome. */
const { test, expect } = require('@playwright/test');

test('update waits, defers around active work, applies after Finish + persist', async ({ page }) => {
  test.setTimeout(180000);   // SW install + adoption can be slow on cold CI runners
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });

  // get the first worker controlling the page
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) { location.reload(); }
  });
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 10000 });

  // start real work on a block
  const taskId = await page.evaluate(async () => {
    const S = window.Store, U = window.U;
    const t = S.addTask({ title: 'SW Update work', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: U.addDays(U.today(), 5) });
    S.scheduleTasks([t.id], { days: [0, 1, 2, 3].map(d => U.addDays(U.today(), d)) });
    await S.flush();
    S.startBlock(t.id, 0);
    return t.id;
  });
  expect(await page.evaluate(([i]) => window.Store.sessionState(i, 0).running, [taskId])).toBe(true);

  // a NEW service worker becomes available (cookie makes the server serve a
  // bumped cache version; the SW update fetch sends cookies)
  await page.evaluate(async () => {
    document.cookie = 'solstice_sw_variant=99; path=/';
    const reg = await navigator.serviceWorker.ready;
    await reg.update();
  });
  await page.waitForFunction(() => !!window.App && window.App._swUpdate.pending(), null, { timeout: 15000 });
  expect(await page.evaluate(() => window.App._swUpdate.unsafe())).toBe(true); // timer running → unsafe

  // requesting activation while unsafe is DEFERRED — worker must not take over
  await page.evaluate(() => window.App._swUpdate.activate());
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller &&
    !window.App._swUpdate.pending())).toBe(false); // still pending, not activated

  // finish the work and persist
  await page.evaluate(async ([i]) => {
    window.Store.completeBlock(i, 0);
    await window.Store.flush();
  }, [taskId]);
  expect(await page.evaluate(([i]) => window.Store.sessionState(i, 0).done, [taskId])).toBe(true);
  expect(await page.evaluate(() => window.Store.persistenceStatus().state)).toBe('saved');
  expect(await page.evaluate(() => window.App._swUpdate.unsafe())).toBe(false);

  // now the update applies and the page adopts the new version. The reload
  // can destroy the execution context mid-evaluate on slow runners — that is
  // EXPECTED and harmless; the app-ready wait below covers the new page.
  test.setTimeout(180000);
  /* Do NOT await the activate evaluate: it triggers location.reload() and the
     promise may never settle — fire it, tolerate context destruction, and
     wait for the new page instead. */
  const reload = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 });
  page.evaluate(() => { try { window.App._swUpdate.activate(); } catch (e) { /* reload race */ } })
    .catch(() => { /* context destroyed by the adoption reload */ });
  await reload;
  await page.waitForFunction(() =>
    document.documentElement.dataset.appReady === 'true' && !!window.Store,
  null, { timeout: 60000 });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 60000 });

  // outcome retained after the update + reload
  const kept = await page.evaluate(([i]) => {
    const S = window.Store;
    const b = S.findTask(i) && S.findTask(i).blocks[0];
    return { done: !!(b && b.done), actual: b ? b.actualMin : null, title: S.findTask(i) && S.findTask(i).title };
  }, [taskId]);
  expect(kept.done).toBe(true);
  expect(kept.actual).not.toBeNull();
});

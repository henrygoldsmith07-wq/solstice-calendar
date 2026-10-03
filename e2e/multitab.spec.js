'use strict';
/* §8 cross-tab safety (two pages, one shared browser context = one origin /
   one IndexedDB / one BroadcastChannel bus). Proves: edits propagate,
   stale tabs cannot silently overwrite newer state, active execution
   sessions are single-owner, and a tab closed mid-write breaks nothing. */
const { test, expect } = require('@playwright/test');

async function openTab(context) {
  const page = await context.newPage();
  await page.addInitScript(() => {
  try { localStorage.setItem('solstice.prefs', JSON.stringify({ onboardingDone: true })); } catch (e) { /* private mode */ }
  });
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]');
  await page.evaluate(() => { try { window.Store.setSetting('onboardingDone', true); } catch (e) { /* older context */ } });
  await page.evaluate(async () => { await window.Store.ready; });
  return page;
}

test('task edit in tab A is detected in tab B (commit broadcast → auto-rebase)', async ({ context }) => {
  const a = await openTab(context);
  const b = await openTab(context);
  const id = await a.evaluate(() => {
    const t = window.Store.addTask({ title: 'CrossTab', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: null });
    window.Store.flush(); return t.id;
  });
  await expect.poll(() => b.evaluate(id2 => !!(window.Store.findTask(id2) && window.Store.persistenceStatus().state === 'saved'), id), {
    timeout: 8000, message: 'tab B should adopt tab A\'s committed task automatically'
  }).toBe(true);
  const bTitle = await b.evaluate(id2 => window.Store.findTask(id2) && window.Store.findTask(id2).title, id);
  expect(bTitle).toBe('CrossTab');
});

test('stale tab: write from an old revision is rejected, newer state not clobbered', async ({ context }) => {
  // Two full app boots plus a contended flush; context teardown for two pages
  // can also overrun the repository default. This is harness headroom, not a
  // relaxed product budget.
  test.setTimeout(30000);
  const a = await openTab(context);
  const b = await openTab(context);
  // B commits; A's knowledge is now behind (simulated: B writes under A's feet)
  const bTask = await b.evaluate(() => {
    const t = window.Store.addTask({ title: 'NewerTab', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: null });
    window.Store.flush(); return t.id;
  });
  // A attempts a write while still on its old revision (block A's rebase by
  // writing in B, then immediately writing in A)
  const outcome = await a.evaluate(async () => {
    const t = window.Store.addTask({ title: 'StaleAttempt', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: null });
    try { await window.Store.flush(); return { ok: true }; }
    catch (e) { return { ok: false, stale: !!window.Store.persistenceStatus().stale, msg: String(e.message) }; }
  });
  // Either A rebased in time and committed cleanly, OR it was rejected as
  // stale — it must NEVER report durable success falsely or clobber B.
  if (!outcome.ok) {
    expect(outcome.stale).toBe(true);
    expect(outcome.msg).toMatch(/stale/i);
    // B's newer task survives untouched
    const still = await b.evaluate(id => window.Store.findTask(id) && window.Store.findTask(id).title, bTask);
    expect(still).toBe('NewerTab');
  } else {
    expect(await b.evaluate(() => window.Store.persistenceStatus().state)).toBe('saved');
  }
  // Close explicitly: leaving two booted app pages for the fixture to tear down
  // made teardown itself the slowest (and flakiest) part of this test.
  await a.close();
  await b.close();
});

test('active timer ownership: only one tab owns the running session', async ({ context }) => {
  test.setTimeout(45000);
  const a = await openTab(context);
  const b = await openTab(context);
  const id = await a.evaluate(() => {
    const t = window.Store.addTask({ title: "SoloTimer", estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: window.U.addDays(window.U.today(), 3) });
    window.Store.flush(); return t.id;
  });
  await expect.poll(() => b.evaluate(i => !!window.Store.findTask(i), id), { timeout: 8000 }).toBe(true);
  const startA = await a.evaluate(([i]) => {
    window.Store.scheduleTasks([i], { days: [0, 1, 2, 3].map(d => window.U.addDays(window.U.today(), d)) });
    return window.Store.flush().then(() => window.Store.startBlock(i, 0));
  }, [id]);
  expect(startA && startA.startedAt != null).toBe(true);
  // B must see the remote claim and refuse to double-start; under suite load
  // the broadcast/probe may need a moment, so poll the rebase outcome
  const startB = await b.evaluate(async ([i]) => {
    for (let n = 0; n < 8; n++) {
      await window.Store.rebase();
      const st = window.Store.sessionState(i, 0);
      if (st && !st.running) return window.Store.startBlock(i, 0);
      await new Promise(r => setTimeout(r, 150));
    }
    return window.Store.startBlock(i, 0);
  }, [id]);
  expect(startB).toBe(null);
  const runningB = await b.evaluate(([i]) => window.Store.sessionState(i, 0) && window.Store.sessionState(i, 0).running, [id]);
  expect(runningB).toBe(false);
});

test('tab closed mid-write: other tab unaffected, revision stays consistent', async ({ context }) => {
  const a = await openTab(context);
  const b = await openTab(context);
  await a.evaluate(() => { window.Store.addTask({ title: 'DyingTab', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: null }); }); // no await on flush
  await a.close();
  const res = await b.evaluate(async () => {
    const t = window.Store.addTask({ title: 'Survivor', estimatedDuration: 60, minimumBlock: 60, maximumBlock: 60, deadline: null });
    try { await window.Store.flush(); return { saved: window.Store.persistenceStatus().state === 'saved', has: !!window.Store.findTask(t.id) }; }
    catch (e) { return { saved: false, err: String(e.message) }; }
  });
  expect(res.saved).toBe(true);
  expect(res.has).toBe(true);
});

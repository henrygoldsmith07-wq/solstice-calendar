'use strict';
/* §27 Deterministic planning time for the browser suite.
 *
 * A scheduling test that runs against the real wall clock is not a test.
 * `U.nowMin()` is a plain exported function and every call site invokes it as
 * `U.nowMin()`, so overriding it pins EVERY scheduling decision — placement,
 * "is this block now", the now floor, day capacity — without touching real
 * time.
 *
 * That split matters. execution.spec.js measures a task timer that has to
 * genuinely elapse, so the whole clock must NOT be frozen (Playwright's
 * `page.clock` would freeze setTimeout and hang it). Pinning only the app's
 * notion of the current minute keeps scheduling deterministic while leaving
 * elapsed-time behaviour real.
 *
 * Without this, a run that starts after the task window has closed schedules
 * today's work into tomorrow, and the test fails on timing rather than on
 * behaviour — a different test each time, which is the worst failure mode a
 * suite can have.
 *
 * Installed as an init script so it survives every reload and navigation;
 * re-pinning by hand after each `page.reload()` is exactly the kind of thing
 * that gets forgotten once and silently reintroduces the flake.
 */

/* 09:30 local. Comfortably inside any plausible task window, and far enough
 * past midnight that "today" cannot roll over mid-test. */
const FIXED_NOW_MIN = 9 * 60 + 30;

/* U is assigned by a later script, so the override has to wait for it and then
 * stop waiting — hence the self-clearing poll rather than a bare assignment. */
function pinSource(min) {
  const apply = () => {
    try {
      if (window.U && typeof window.U.nowMin === 'function') {
        window.U.nowMin = () => min;
        return true;
      }
    } catch (_) { /* not ready yet */ }
    return false;
  };
  if (apply()) return;
  const iv = setInterval(() => { if (apply()) clearInterval(iv); }, 10);
  setTimeout(() => clearInterval(iv), 15000);
}

/* Install the pin, then boot the app. Call instead of `page.goto('/')`. */
async function pinClock(page) {
  await page.addInitScript(pinSource, FIXED_NOW_MIN);
  await page.goto('/');
  await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
  return page;
}

module.exports = { FIXED_NOW_MIN, pinClock, pinSource };

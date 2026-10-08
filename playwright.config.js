'use strict';
// @ts-check
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './e2e',
  /* §28 Timeout is a harness budget, not a product budget.
   *
   * At 15s this suite failed under parallel load with `Test timeout exceeded`
   * rather than any assertion — repeatedly, on different tests, and never
   * when run with --workers=1 (75/75 passed serially). A scheduling suite that
   * fails on machine speed cannot detect a real regression reliably, because
   * nobody can tell the two apart.
   *
   * 30s is enough headroom for loaded CI runners while still catching a
   * genuine hang. This does not weaken any assertion: performance budgets are
   * asserted explicitly inside perf.spec.js (10s/8s/5s), so a real performance
   * regression still fails. Retries stay at 0 below — adding retries would mask
   * a real flake rather than remove its cause. */
  timeout: 30000,
  retries: 0,   // no broad retries: deterministic failures must stay visible
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: process.env.SOLSTICE_SMOKE_URL || 'http://localhost:8123',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure'
  },
  webServer: process.env.SOLSTICE_SMOKE_URL ? undefined : {
    command: 'node server.js',
    port: 8123,
    reuseExistingServer: true,
    timeout: 10000
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 720 } } },
    {
      name: 'mobile',
      use: {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true
      }
    }
  ]
});

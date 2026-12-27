'use strict';
/* Browser performance + screenshot probe for the violent-refactor rounds.
 *
 *   node benchmarks/probe.cjs [--out <dir>] [--json <file>] [--port 8123]
 *
 * Starts the static server, opens Chromium (Playwright), and measures the
 * real user-facing hot paths in-page with performance.now(): boot to
 * interactive, view renders (Today / Week / Month / Year / Agenda), dialog
 * opens (Settings / Health / Simulator / Projects / Inbox / Weekly review),
 * a 20-task workload (week plan + Today render), JS heap, DOM node count and
 * encoded resource bytes. Screenshots of every surface are written to --out
 * (default /tmp/solstice-probe) for the before/after gallery.
 *
 * Not part of `npm test` — run explicitly on a machine with Playwright
 * browsers installed (the codespace / CI), never on the shared device.
 */
const { chromium } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PORT = +arg('--port', '8123');
const OUT = arg('--out', '/tmp/solstice-probe');
const JSON_OUT = arg('--json', '');

function waitForServer(url, timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, res => { res.resume(); resolve(); });
      req.on('error', () => {
        if (Date.now() - t0 > timeoutMs) reject(new Error('server did not start'));
        else setTimeout(tick, 100);
      });
    };
    tick();
  });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const server = spawn(process.execPath, ['server.js', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
  const base = `http://127.0.0.1:${PORT}`;
  await waitForServer(base + '/', 10000);

  const browser = await chromium.launch({ headless: true });
  const metrics = {};
  const shots = [];

  const newPage = async (viewport) => {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    return { ctx, page };
  };
  const shot = async (page, name) => {
    const file = path.join(OUT, name + '.png');
    await page.screenshot({ path: file });
    shots.push(file);
  };
  const inPage = (page, fn, arg2) => page.evaluate(fn, arg2);

  /* ---------- desktop: boot + views + dialogs ---------- */
  {
    const { ctx, page } = await newPage({ width: 1440, height: 900 });
    const t0 = Date.now();
    await page.goto(base + '/', { waitUntil: 'load' });
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
    metrics.bootWallMs = Date.now() - t0;
    metrics.bootReadyAtMs = Math.round(await inPage(page, () => performance.now()));
    metrics.resourceBytes = await inPage(page, () => {
      const nav = performance.getEntriesByType('navigation')[0];
      const res = performance.getEntriesByType('resource');
      const sum = r => (r.encodedBodySize || r.transferSize || 0);
      return (nav ? sum(nav) : 0) + res.reduce((s, r) => s + sum(r), 0);
    });
    metrics.resourceCount = await inPage(page, () => performance.getEntriesByType('resource').length);
    metrics.domNodesBoot = await inPage(page, () => document.querySelectorAll('*').length);
    metrics.heapMB = await inPage(page, () => performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null);

    const timeView = async (key, selector) => {
      const ms = await inPage(page, k => {
        const t = performance.now();
        window.Views.setView(k);
        return performance.now() - t;
      }, key);
      await page.waitForSelector(selector, { timeout: 5000 });
      return +ms.toFixed(1);
    };
    metrics.viewWeekMs = await timeView('week', '#view .gv-cols');
    metrics.viewMonthMs = await timeView('month', '#view .mcell');
    metrics.viewYearMs = await timeView('year', '#view .ymonth');
    metrics.viewAgendaMs = await timeView('agenda', '#view .agenda');
    metrics.viewTodayMs = await inPage(page, () => {
      const t = performance.now();
      window.Views.openToday();
      return performance.now() - t;
    }).then(v => +v.toFixed(1));
    await page.waitForSelector('#view .today', { timeout: 5000 });

    const timeDialog = async (openExpr, selector) => {
      const ms = await inPage(page, expr => {
        const t = performance.now();
        // eslint-disable-next-line no-new-func
        new Function(expr)();
        return performance.now() - t;
      }, openExpr);
      await page.waitForSelector(selector, { timeout: 5000 });
      return +ms.toFixed(1);
    };
    const closeTop = () => inPage(page, () => { window.UI.closeTop(); });
    metrics.settingsMs = await timeDialog('window.UI.openSettings()', '.modal');
    await closeTop();
    metrics.healthMs = await timeDialog('window.HealthUI.open()', '.health-sheet');
    await closeTop();
    metrics.simulatorMs = await timeDialog('window.SimUI.open()', '.simulator-sheet');
    await closeTop();
    metrics.projectsMs = await timeDialog('window.ProjectsUI.open()', '.pj-wrap');
    await closeTop();
    metrics.inboxMs = await timeDialog('window.InboxUI.open()', '.ib-wrap');
    await closeTop();
    metrics.weeklyMs = await timeDialog('window.WeeklyReview.open()', '.wr-wrap');
    await closeTop();

    /* ---------- 20-task workload ---------- */
    await inPage(page, () => {
      const U = window.U, S = window.Store;
      for (let i = 0; i < 20; i++) {
        S.addTask({
          title: `Perf workload ${i}`,
          estimatedDuration: 30 + (i % 4) * 30,
          minimumBlock: 25,
          maximumBlock: 120,
          deadline: U.addDays(U.today(), 1 + (i % 6))
        });
      }
    });
    metrics.weekPlanMs = await inPage(page, () => {
      const t = performance.now();
      const changes = window.Store.proposeSchedule(null, { scope: 'week' });
      return { ms: +(performance.now() - t).toFixed(1), changes: changes.length };
    }).then(r => { metrics.weekPlanChanges = r.changes; return r.ms; });
    await inPage(page, () => window.Store.scheduleTasks(null));
    metrics.todayWorkloadMs = await inPage(page, () => {
      const t = performance.now();
      window.Views.openToday();
      return +(performance.now() - t).toFixed(1);
    });
    await page.waitForSelector('#view .today', { timeout: 5000 });
    metrics.domNodesToday = await inPage(page, () => document.querySelectorAll('*').length);
    metrics.heapTodayMB = await inPage(page, () => performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null);

    /* ---------- screenshots (desktop) ---------- */
    await shot(page, 'desktop-today');
    await timeView('week', '#view .gv-cols'); await shot(page, 'desktop-week');
    await timeView('month', '#view .mcell'); await shot(page, 'desktop-month');
    await timeView('agenda', '#view .agenda'); await shot(page, 'desktop-agenda');
    await timeDialog('window.UI.openSettings()', '.modal'); await shot(page, 'desktop-settings'); await closeTop();
    await timeDialog('window.HealthUI.open()', '.health-sheet'); await shot(page, 'desktop-health'); await closeTop();
    await timeDialog('window.SimUI.open()', '.simulator-sheet'); await shot(page, 'desktop-simulator'); await closeTop();
    await timeDialog('window.ProjectsUI.open()', '.pj-wrap'); await shot(page, 'desktop-projects'); await closeTop();
    await timeDialog('window.InboxUI.open()', '.ib-wrap'); await shot(page, 'desktop-inbox'); await closeTop();
    await timeDialog('window.WeeklyReview.open()', '.wr-wrap'); await shot(page, 'desktop-weekly'); await closeTop();
    await ctx.close();
  }

  /* ---------- mobile: boot + views + screenshots ---------- */
  {
    const { ctx, page } = await newPage({ width: 390, height: 844 });
    const t0 = Date.now();
    await page.goto(base + '/', { waitUntil: 'load' });
    await page.waitForSelector('html[data-app-ready="true"]', { timeout: 15000 });
    metrics.mobileBootWallMs = Date.now() - t0;
    await inPage(page, () => {
      const U = window.U, S = window.Store;
      for (let i = 0; i < 8; i++) {
        S.addTask({ title: `Mobile task ${i}`, estimatedDuration: 45, minimumBlock: 25, maximumBlock: 90, deadline: U.addDays(U.today(), 1 + (i % 4)) });
      }
      S.scheduleTasks(null);
      window.Views.openToday();
    });
    await page.waitForSelector('#view .today', { timeout: 5000 });
    await shot(page, 'mobile-today');
    await inPage(page, () => window.Views.setView('week'));
    await page.waitForSelector('#view .gv-cols', { timeout: 5000 });
    await shot(page, 'mobile-week');
    await inPage(page, () => window.Views.setView('month'));
    await page.waitForSelector('#view .mcell', { timeout: 5000 });
    await shot(page, 'mobile-month');
    await inPage(page, () => window.UI.openSettings());
    await page.waitForSelector('.modal', { timeout: 5000 });
    await shot(page, 'mobile-settings');
    await ctx.close();
  }

  await browser.close();
  server.kill();

  const out = { generatedAt: new Date().toISOString(), node: process.version, viewport: '1440x900 + 390x844', metrics, screenshots: shots };
  console.log(JSON.stringify(out, null, 2));
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(out, null, 2) + '\n');
}

main().catch(e => { console.error(e); process.exit(1); });

'use strict';
/* Recurring-miss gate. One command, four checks — run it before every PR:
 *
 *   node scripts/check-misses.cjs
 *
 * 1. Palette discipline — a colour literal outside the token blocks in css/ is
 *    a hard-coded palette, the cause of light values leaking into dark mode.
 * 2. Contrast — the core text/surface token pairs meet WCAG AA in both themes.
 * 3. Module wiring — every js/ module is loaded by index.html and exists.
 * 4. Test harness wiring — every js/ module is evaluated by the jsdom
 *    integration test, so a screen cannot render in the app and stay untested.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const fails = [];
const notes = [];

/* Debt that predates this gate. Anything listed here is tolerated; anything
 * new fails. Shrink the lists as the debt is paid — never grow them. */
const BASELINE = {
  paletteLiterals: ['#f08c00', '#b26a00', '#ffcb7d', '#fff'],
  unwiredModules: ['account.js', 'advisor.js', 'calibration.js', 'explain.js', 'health.js', 'inbox-ui.js',
    'inbox.js', 'oauth.js', 'plan-status.js', 'projects-ui.js', 'projects.js', 'public-config.js',
    'reminder-status.js', 'repair-ui.js', 'routines.js', 'simulator.js',
    'sync-dates.js', 'sync-recurrence.js', 'sync.js', 'weekly-review.js',
    /* wired by PR #99 (goal → blocker → payoff onboarding tests) */ 'onboarding.js']
};

const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ---------- helpers ---------- */

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
}
const channel = c => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const luminance = rgb => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
function contrast(a, b) {
  const [l1, l2] = [luminance(hexToRgb(a)), luminance(hexToRgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/* ---------- 1. palette discipline ---------- */

const cssFiles = fs.readdirSync(path.join(ROOT, 'css')).filter(f => f.endsWith('.css'));
let literalOutsideTokens = 0;
for (const f of cssFiles) {
  const text = read(path.join('css', f));
  /* blank out the token blocks (:root and data-theme) so their literals are allowed */
  const stripped = text.replace(/(^|\n)(:root|\[data-theme="[a-z]+"\])\s*\{[^}]*\}/g, '\n');
  const hits = [...stripped.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)];
  for (const h of hits) {
    literalOutsideTokens++;
    if (BASELINE.paletteLiterals.includes(h[0].toLowerCase())) continue;
    if (literalOutsideTokens <= 12) fails.push(`palette: css/${f} uses a colour literal outside the tokens — ${h[0]}`);
  }
}
if (!literalOutsideTokens) notes.push('palette: no colour literals outside the token blocks');

/* ---------- 2. contrast ---------- */

const styles = read('css/styles.css');
const tokenBlock = sel => {
  const i = styles.indexOf(sel);
  if (i < 0) return {};
  const body = styles.slice(i, styles.indexOf('}', i));
  const out = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{3,8})/g)) out[m[1]] = m[2];
  return out;
};
const light = Object.assign(tokenBlock(':root {'), tokenBlock(':root{'));
const dark = tokenBlock('[data-theme="dark"] {');
const lightTokens = Object.keys(light).length ? light : tokenBlock(':root');
const pairs = [
  ['--text', '--bg', 4.5],
  ['--text', '--surface', 4.5],
  ['--text-dim', '--surface', 4.5],
  ['--text-dim', '--surface-2', 4.5],
  ['--accent', '--surface', 3],
  ['--danger', '--surface', 3],
  ['--ok', '--surface', 3],
];
for (const [themeName, tokens] of [['light', lightTokens], ['dark', dark]]) {
  for (const [fg, bg, min] of pairs) {
    if (!tokens[fg] || !tokens[bg]) { fails.push(`contrast: ${themeName} is missing ${fg} or ${bg}`); continue; }
    const ratio = contrast(tokens[fg], tokens[bg]);
    if (ratio < min) fails.push(`contrast: ${themeName} ${fg} on ${bg} is ${ratio.toFixed(2)}:1, below ${min}:1`);
  }
  if (tokens['--text-faint'] && tokens['--surface']) {
    const ratio = contrast(tokens['--text-faint'], tokens['--surface']);
    if (ratio < 4.5) notes.push(`contrast: ${themeName} --text-faint on --surface is ${ratio.toFixed(2)}:1 (known, faint helper text)`);
  }
}

/* ---------- 3. module wiring ---------- */

const html = read('index.html');
const scriptSrcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);
const jsFiles = fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'));
for (const f of jsFiles) {
  if (!scriptSrcs.includes('js/' + f)) fails.push(`wiring: js/${f} is not loaded by index.html (it would never run)`);
}
for (const src of scriptSrcs) {
  if (!src.endsWith('.js')) continue;
  if (!fs.existsSync(path.join(ROOT, src))) fails.push(`wiring: index.html loads ${src}, which does not exist`);
}

/* ---------- 4. test harness wiring ---------- */

const integ = read('tests/integration.js');
const evalList = (integ.match(/for \(const f of \[([\s\S]*?)\]\)/) || [])[1] || '';
const evaluated = [...evalList.matchAll(/'([a-z0-9-]+\.js)'/g)].map(m => m[1]);
for (const f of jsFiles) {
  if (f === 'sw.js') continue; // service worker: browser-only, never in jsdom
  if (BASELINE.unwiredModules.includes(f)) continue;
  if (!evaluated.includes(f)) fails.push(`harness: js/${f} is not evaluated by tests/integration.js (screen could render and stay untested)`);
}

/* ---------- report ---------- */

for (const n of notes) console.log('note  ' + n);
if (fails.length) {
  for (const f of fails) console.error('FAIL  ' + f);
  console.error(`\ncheck-misses: ${fails.length} problem(s)`);
  process.exit(1);
}
console.log('check-misses: all clear');
